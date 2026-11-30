/**
 * adapters/pailot/router-proxy.ts — hub verbs over the PAI local router.
 *
 * The Mac app talks to the router (http://127.0.0.1:8790) directly for cockpit
 * data: queue rows, worker actions, limits, flow diagrams. A phone off the
 * tailnet has no route to that port, so the hub relays the same four endpoints
 * as MQTT verbs on the existing pailot/control channel — the app sends a
 * command and reads the reply it already knows how to parse.
 *
 * Deliberately narrow: `worker.act` accepts ONLY worker-scoped actions against
 * an explicit id. Machine-wide shapes ({action, all:true}) are rejected here
 * even though the router would honour them — the hub is not a place to fan out
 * stop/pause across every job from a phone.
 *
 * Every fetch is bounded (~3s) and every failure becomes an ok:false reply;
 * nothing here may throw into the daemon's MQTT dispatch loop.
 */

import { log } from "../../core/log.js";
import { mqttPublishControl } from "./mqtt-broker.js";

/** Router base URL; PAI_ROUTER_URL overrides (same env as the OTA proxy). */
export function routerBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.PAI_ROUTER_URL ?? "http://127.0.0.1:8790").replace(/\/+$/, "");
}

/** Fetch timeout for every router call — a dead router must not hang the hub. */
export const ROUTER_TIMEOUT_MS = 3000;

/** Worker-scoped actions the app may perform through the hub. No machine-wide verbs. */
export const WORKER_ACTIONS: ReadonlySet<string> = new Set([
  "pause",
  "start-now",
  "stop",
  "prio-low",
  "prio-normal",
  "prio-high",
  "prio-now",
]);

/** Worker ids on the wire: opaque tokens, nothing else. */
const WORKER_ID_RE = /^[A-Za-z0-9._-]+$/;

export interface RouterFetchResult {
  ok: boolean;
  status: number;
  body: string;
}

/**
 * Validate a worker.act request. Returns the action to forward, or an error
 * message explaining what was rejected. Machine-wide shapes (all:true) and
 * unknown actions never reach the router.
 */
export function validateWorkerAct(
  args: Record<string, unknown>,
): { action: string; id: string } | { error: string } {
  if (args.all !== undefined && args.all !== false) {
    return { error: "machine-wide actions are not allowed through the hub" };
  }
  const action = args.action;
  if (typeof action !== "string" || !WORKER_ACTIONS.has(action)) {
    return { error: `unknown worker action: ${String(action)}` };
  }
  const id = args.id;
  if (typeof id !== "string" || !WORKER_ID_RE.test(id)) {
    return { error: "worker act requires a valid id" };
  }
  return { action, id };
}

/**
 * GET a router endpoint with a bounded timeout. Never throws: a refused or
 * timed-out router comes back ok:false so callers reply instead of crashing.
 */
export async function routerGet(
  path: string,
  fetchImpl: typeof fetch = fetch,
  base: string = routerBaseUrl(),
): Promise<RouterFetchResult> {
  try {
    const res = await fetchImpl(`${base}${path}`, { signal: AbortSignal.timeout(ROUTER_TIMEOUT_MS) });
    return { ok: res.ok, status: res.status, body: await res.text() };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

/** POST a router endpoint with a JSON body, bounded timeout, never throws. */
export async function routerPost(
  path: string,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  base: string = routerBaseUrl(),
): Promise<RouterFetchResult> {
  try {
    const res = await fetchImpl(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(ROUTER_TIMEOUT_MS),
    });
    return { ok: res.ok, status: res.status, body: await res.text() };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

function parseJson(body: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(body);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Handle a hub verb over MQTT. Returns true if the command was ours, false if
 * the caller should continue with its own dispatch. Replies are published on
 * pailot/control/out; failures reply ok:false and never throw.
 */
export async function handleRouterVerb(
  command: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  switch (command) {
    case "workers.list": {
      const r = await routerGet("/cockpit/queue", fetchImpl);
      if (!r.ok) {
        mqttPublishControl({ type: "workers_list_error", ok: false, error: r.body || `router status ${r.status}` });
        break;
      }
      const data = parseJson(r.body);
      if (!data) {
        mqttPublishControl({ type: "workers_list_error", ok: false, error: "router returned non-JSON queue" });
        break;
      }
      mqttPublishControl({ type: "workers_list", ok: true, rows: Array.isArray(data.rows) ? data.rows : [] });
      break;
    }
    case "worker.act": {
      const v = validateWorkerAct(args);
      if ("error" in v) {
        mqttPublishControl({ type: "worker_act_result", ok: false, error: v.error });
        break;
      }
      const r = await routerPost("/cockpit/queue/act", { action: v.action, id: v.id }, fetchImpl);
      if (!r.ok) {
        mqttPublishControl({ type: "worker_act_result", ok: false, error: r.body || `router status ${r.status}` });
        break;
      }
      const data = parseJson(r.body);
      // Forward the router's own verdict when it is JSON; a bare 2xx counts as ok.
      mqttPublishControl({
        type: "worker_act_result",
        ok: data ? data.ok !== false : true,
        ...(data?.error ? { error: String(data.error) } : {}),
      });
      break;
    }
    case "limits.get": {
      const r = await routerGet("/cockpit/limits", fetchImpl);
      if (!r.ok) {
        mqttPublishControl({ type: "limits_error", ok: false, error: r.body || `router status ${r.status}` });
        break;
      }
      const data = parseJson(r.body);
      if (!data) {
        mqttPublishControl({ type: "limits_error", ok: false, error: "router returned non-JSON limits" });
        break;
      }
      mqttPublishControl({ type: "limits", ok: true, data });
      break;
    }
    case "flow.json": {
      const r = await routerGet("/cockpit/flow.json", fetchImpl);
      if (!r.ok) {
        mqttPublishControl({ type: "flow_json_error", ok: false, error: r.body || `router status ${r.status}` });
        break;
      }
      const data = parseJson(r.body);
      if (!data) {
        mqttPublishControl({ type: "flow_json_error", ok: false, error: "router returned non-JSON flow" });
        break;
      }
      mqttPublishControl({ type: "flow_json", ok: true, data });
      break;
    }
    default:
      return false;
  }
  log(`[PAILot] hub verb ${command} handled`);
  return true;
}
