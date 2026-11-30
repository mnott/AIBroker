/**
 * adapters/pailot/router-proxy.ts — PAILot app <-> PAI router cockpit bridge.
 *
 * The Mac app's views (workers, limits, flow) read the PAI router on
 * http://127.0.0.1:8790. The app cannot reach that port directly from outside
 * the hub machine, so requests arrive as PAILot control commands and are
 * proxied here; the hub's HTTPS server additionally mirrors the flow page at
 * /pai/flow so a browser on the tailnet can open it.
 *
 * Only these router paths are ever touched:
 *   GET  /cockpit/queue        -> verb pai.workers.list
 *   POST /cockpit/queue/act    -> verb pai.worker.act (validated first)
 *   GET  /cockpit/limits       -> verb pai.limits
 *   GET  /cockpit/flow.json    -> verb pai.flow, and the hub route /pai/flow.json
 *   GET  /cockpit/flow         -> hub route /pai/flow (HTML page)
 * Anything else is refused.
 */

import { log } from "../../core/log.js";

export const DEFAULT_ROUTER_BASE = "http://127.0.0.1:8790";

/** Worker ids the router uses: 8 digits, dash, 6 digits, dash, digits. */
const WORKER_ID_RE = /^\d{8}-\d{6}-\d+$/;
export const WORKER_ACTIONS = ["pause", "continue", "stop", "priority"] as const;
export type WorkerAction = (typeof WORKER_ACTIONS)[number];

export interface RouterProxyDeps {
  fetch(url: string, init?: RequestInit): Promise<Response>;
  routerBase?: string;
  timeoutMs?: number;
}

export interface ProxyReply {
  ok: boolean;
  code?: string;
  message?: string;
  data?: unknown;
}

const err = (code: string, message: string): ProxyReply => ({ ok: false, code, message });

/** Router base from config/env with the documented default. */
export function routerBase(deps: Pick<RouterProxyDeps, "routerBase">): string {
  return deps.routerBase ?? process.env.PAI_ROUTER_URL ?? DEFAULT_ROUTER_BASE;
}

async function fetchJson(
  deps: RouterProxyDeps,
  path: string,
  init?: RequestInit,
): Promise<ProxyReply> {
  const base = routerBase(deps);
  const url = `${base}${path}`;
  const timeoutMs = deps.timeoutMs ?? 5000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await deps.fetch(url, { ...init, signal: ac.signal });
    const text = await res.text();
    if (!res.ok) return err("router_error", `router ${path} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
    try {
      return { ok: true, data: JSON.parse(text) };
    } catch {
      return err("router_error", `router ${path} returned non-JSON`);
    }
  } catch (e) {
    const msg = e instanceof Error ? (e.name === "AbortError" ? "timeout" : e.message) : String(e);
    return err("router_unreachable", `router unreachable at ${url}: ${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Validate a pai.worker.act payload; returns the action on success. */
export function validateWorkerAct(args: Record<string, unknown>): { id: string; action: WorkerAction; level?: number } | ProxyReply {
  const id = args.id;
  if (typeof id !== "string" || !WORKER_ID_RE.test(id)) return err("bad_id", `invalid worker id ${JSON.stringify(id)}`);
  const action = args.action;
  if (typeof action !== "string" || !(WORKER_ACTIONS as readonly string[]).includes(action)) {
    return err("bad_action", `action must be one of ${WORKER_ACTIONS.join(", ")}`);
  }
  const out: { id: string; action: WorkerAction; level?: number } = { id, action: action as WorkerAction };
  if (args.level !== undefined) {
    if (typeof args.level !== "number" || !Number.isInteger(args.level)) return err("bad_level", "level must be an integer");
    out.level = args.level;
  }
  return out;
}

/** Dispatch one PAILot control command to the router. Returns the reply payload. */
export async function handleRouterCommand(
  deps: RouterProxyDeps,
  command: string,
  args: Record<string, unknown> = {},
): Promise<ProxyReply> {
  switch (command) {
    case "pai.workers.list":
      return fetchJson(deps, "/cockpit/queue");
    case "pai.worker.act": {
      const v = validateWorkerAct(args);
      if ("ok" in v) return v;
      log(`[RouterProxy] act ${v.action} on ${v.id}`);
      return fetchJson(deps, "/cockpit/queue/act", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(v),
      });
    }
    case "pai.limits":
      return fetchJson(deps, "/cockpit/limits");
    case "pai.flow":
      return fetchJson(deps, "/cockpit/flow.json");
    default:
      return err("unknown_command", `unknown router command ${JSON.stringify(command)}`);
  }
}

/** The only hub routes that proxy to the router. */
const PROXY_ROUTES: Record<string, string> = {
  "/pai/flow": "/cockpit/flow",
  "/pai/flow.json": "/cockpit/flow.json",
};

export interface ProxyPageResult {
  status: number;
  body: Buffer;
  contentType: string;
}

/**
 * Serve a hub-side proxied page. Returns null when the path is not one of the
 * two allowed routes (caller must then handle it itself / reject).
 */
export async function proxyRouterPage(
  deps: RouterProxyDeps,
  path: string,
): Promise<ProxyPageResult | null> {
  const upstream = PROXY_ROUTES[path];
  if (!upstream) return null;
  const base = routerBase(deps);
  try {
    const res = await deps.fetch(`${base}${upstream}`);
    if (!res.ok) return { status: res.status, body: Buffer.from(`router error: HTTP ${res.status}`), contentType: "text/plain; charset=utf-8" };
    let body = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get("content-type") ?? "application/octet-stream";
    if (contentType.includes("text/html")) {
      // The flow page fetches its data from absolute router paths; rewrite them
      // to the hub's own routes so the page works under /pai/ on this server.
      body = Buffer.from(
        body.toString("utf8")
          .replace(/["']\/cockpit\/flow\.json/g, '"/pai/flow.json')
          .replace(/["']\/cockpit\/queue/g, '"/pai/flow.json'),
      );
    }
    return { status: 200, body, contentType };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { status: 502, body: Buffer.from(`router unreachable: ${msg}`), contentType: "text/plain; charset=utf-8" };
  }
}
