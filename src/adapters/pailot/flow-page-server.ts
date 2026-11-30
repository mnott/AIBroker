/**
 * adapters/pailot/flow-page-server.ts — hub-side /pai/flow page for the PAI cockpit.
 *
 * The PAI router serves the flow page on :8790, which only the hub machine can
 * reach. This small HTTP server mirrors exactly two routes:
 *   GET /pai/flow      -> router GET /cockpit/flow      (HTML, fetches rewritten)
 *   GET /pai/flow.json -> router GET /cockpit/flow.json
 * Any other path is refused — no router path is ever exposed beyond these two.
 *
 * Auth: the device token the PAILot app already holds (MQTT_TOKEN). The install
 * page on the OTA hub is unauthenticated (tailnet-only), so this route requires
 * the token instead of inheriting nothing: header `X-PAILot-Auth: <token>`.
 * Env: PAILOT_FLOW_PAGE_PORT (default 0 = disabled), PAILOT_FLOW_PAGE_BIND.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { timingSafeEqual } from "node:crypto";
import { log } from "../../core/log.js";
import { proxyRouterPage } from "./router-proxy.js";

/** Constant-time compare; a length mismatch rejects. */
export function tokenMatches(expected: string, given: string | undefined): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Build the server. `deps.fetch` is injected so tests can fake the router. */
export function createFlowPageServer(token: string, deps: { fetch: (url: string, init?: RequestInit) => Promise<Response> }): Server {
  return createServer(async (req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "GET") { res.writeHead(405).end("method not allowed"); return; }
    const hdr = req.headers["x-pailot-auth"];
    if (!tokenMatches(token, typeof hdr === "string" ? hdr : undefined)) {
      log(`[FlowPage] 401 for ${path} from ${req.socket.remoteAddress ?? "?"}`);
      res.writeHead(401).end("unauthorized");
      return;
    }
    const page = await proxyRouterPage({ fetch: deps.fetch }, path);
    if (!page) { res.writeHead(404).end("not found"); return; }
    res.writeHead(page.status, { "content-type": page.contentType, "content-length": page.body.length }).end(page.body);
  });
}

let server: Server | null = null;
let activePort = 0;

export function getFlowPagePort(): number { return activePort; }
export function isFlowPageRunning(): boolean { return server !== null && activePort > 0; }

export function startFlowPageServer(env: NodeJS.ProcessEnv = process.env): boolean {
  const port = Number(env.PAILOT_FLOW_PAGE_PORT ?? 0);
  const token = env.MQTT_TOKEN;
  if (!Number.isInteger(port) || port <= 0) { log("[FlowPage] PAILOT_FLOW_PAGE_PORT not set — flow page disabled"); return false; }
  if (!token) { log("[FlowPage] MQTT_TOKEN not set — flow page disabled"); return false; }
  if (server) return true;
  const s = createFlowPageServer(token, { fetch: globalThis.fetch });
  s.on("error", (e) => { log(`[FlowPage] server error: ${e.message}`); if (server === s) { server = null; activePort = 0; } });
  s.listen(port, env.PAILOT_FLOW_PAGE_BIND || "127.0.0.1", () => {
    activePort = (s.address() as AddressInfo).port;
    log(`[FlowPage] listening on ${env.PAILOT_FLOW_PAGE_BIND || "127.0.0.1"}:${activePort} (auth: device token)`);
  });
  server = s;
  activePort = port;
  return true;
}

export function stopFlowPageServer(): void {
  server?.close();
  server = null;
  activePort = 0;
}
