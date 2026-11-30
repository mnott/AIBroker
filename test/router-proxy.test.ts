import "./home-guard.js";
/**
 * Hub verbs over the PAI local router (src/adapters/pailot/router-proxy.ts).
 * Guards: worker.act must never forward machine-wide shapes ({action, all:true})
 * or bad ids; every fetch is bounded and failures reply ok:false instead of
 * throwing into the daemon's MQTT dispatch loop. Also pins the OTA hub proxy:
 * /flow passes router HTML through, an unreachable router yields 502 JSON.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  handleRouterVerb,
  routerBaseUrl,
  validateWorkerAct,
  WORKER_ACTIONS,
} from "../src/adapters/pailot/router-proxy.js";
import { setMqttOutTap } from "../src/adapters/pailot/mqtt-broker.js";

/** Run a verb with an out-tap installed; returns the published control replies. */
async function runVerb(
  command: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown>[]> {
  const seen: Record<string, unknown>[] = [];
  setMqttOutTap((_topic, json) => { seen.push(json as Record<string, unknown>); }, "test");
  try {
    await handleRouterVerb(command, args, fetchImpl);
  } finally {
    setMqttOutTap(null, "test");
  }
  return seen;
}

/** Fake router: routes map path → (req body) => {status, body}. Records calls. */
function fakeRouter(routes: Record<string, (body?: unknown) => { status: number; body: string }>) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const path = new URL(url).pathname;
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const handler = routes[path];
    if (!handler) return new Response("not found", { status: 404 });
    const r = handler(init?.body ? JSON.parse(String(init.body)) : undefined);
    return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, calls };
}

describe("router-proxy verbs", () => {
  it("workers.list forwards queue rows from GET /cockpit/queue", async () => {
    const rows = [{ id: "w-1", state: "running" }, { id: "w-2", state: "queued" }];
    const { fetchImpl, calls } = fakeRouter({
      "/cockpit/queue": () => ({ status: 200, body: JSON.stringify({ rows }) }),
    });
    const replies = await runVerb("workers.list", {}, fetchImpl);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].type, "workers_list");
    assert.equal(replies[0].ok, true);
    assert.deepEqual(replies[0].rows, rows);
    assert.equal(calls[0].url, "http://127.0.0.1:8790/cockpit/queue");
    assert.equal(calls[0].method, "GET");
  });

  it("unreachable router replies workers_list_error ok:false, never throws", async () => {
    const failing = async (): Promise<Response> => { throw new Error("connect ECONNREFUSED 127.0.0.1:8790"); };
    const replies = await runVerb("workers.list", {}, failing as typeof fetch);
    assert.equal(replies[0].type, "workers_list_error");
    assert.equal(replies[0].ok, false);
    assert.match(String(replies[0].error), /ECONNREFUSED/);
  });

  it("non-JSON router body replies workers_list_error", async () => {
    const { fetchImpl } = fakeRouter({ "/cockpit/queue": () => ({ status: 200, body: "not json" }) });
    const replies = await runVerb("workers.list", {}, fetchImpl);
    assert.equal(replies[0].type, "workers_list_error");
    assert.equal(replies[0].ok, false);
  });

  it("worker.act POSTs {action,id} to /cockpit/queue/act and forwards the verdict", async () => {
    const { fetchImpl, calls } = fakeRouter({
      "/cockpit/queue/act": (body) => ({ status: 200, body: JSON.stringify({ ok: true, echoed: body }) }),
    });
    const replies = await runVerb("worker.act", { action: "pause", id: "w-1" }, fetchImpl);
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].body, { action: "pause", id: "w-1" });
    assert.equal(replies[0].type, "worker_act_result");
    assert.equal(replies[0].ok, true);
  });

  it("worker.act forwards a router failure verdict as ok:false", async () => {
    const { fetchImpl } = fakeRouter({ "/cockpit/queue/act": () => ({ status: 200, body: JSON.stringify({ ok: false, error: "session gone" }) }) });
    const replies = await runVerb("worker.act", { action: "stop", id: "w-9" }, fetchImpl);
    assert.equal(replies[0].ok, false);
    assert.equal(replies[0].error, "session gone");
  });

  it("validateWorkerAct rejects machine-wide shapes, bad ids and unknown actions", () => {
    assert.match(String(validateWorkerAct({ action: "stop", all: true }).error), /machine-wide/);
    assert.match(String(validateWorkerAct({ action: "all" }).error), /unknown worker action/);
    assert.match(String(validateWorkerAct({ action: "nope", id: "w-1" }).error), /unknown worker action/);
    assert.match(String(validateWorkerAct({ action: "pause" }).error), /valid id/);
    assert.match(String(validateWorkerAct({ action: "pause", id: "../etc/passwd" }).error), /valid id/);
    assert.match(String(validateWorkerAct({ action: "pause", id: "" }).error), /valid id/);
    assert.deepEqual(validateWorkerAct({ action: "prio-now", id: "a.b_c-1" }), { action: "prio-now", id: "a.b_c-1" });
    assert.equal(WORKER_ACTIONS.has("all"), false);
  });

  it("rejected worker.act shapes never reach the router", async () => {
    const { fetchImpl, calls } = fakeRouter({ "/cockpit/queue/act": () => ({ status: 200, body: JSON.stringify({ ok: true }) }) });
    for (const bad of [
      { action: "stop", all: true },
      { action: "stop" },
      { action: "nope", id: "w-1" },
      { action: "pause", id: "../x" },
    ]) {
      const replies = await runVerb("worker.act", bad, fetchImpl);
      assert.equal(replies[0].type, "worker_act_result");
      assert.equal(replies[0].ok, false);
    }
    assert.equal(calls.length, 0, "no rejected shape may be forwarded to the router");
  });

  it("limits.get and flow.json forward payloads under limits / flow_json", async () => {
    const limits = { maxConcurrent: 4, perModel: { opus: 2 } };
    const flow = { nodes: [{ id: "n1" }] };
    const { fetchImpl } = fakeRouter({
      "/cockpit/limits": () => ({ status: 200, body: JSON.stringify(limits) }),
      "/cockpit/flow.json": () => ({ status: 200, body: JSON.stringify(flow) }),
    });
    const l = await runVerb("limits.get", {}, fetchImpl);
    assert.equal(l[0].type, "limits");
    assert.deepEqual(l[0].data, limits);
    const f = await runVerb("flow.json", {}, fetchImpl);
    assert.equal(f[0].type, "flow_json");
    assert.deepEqual(f[0].data, flow);
  });

  it("routerBaseUrl honours PAI_ROUTER_URL and trims trailing slashes", () => {
    assert.equal(routerBaseUrl({}), "http://127.0.0.1:8790");
    assert.equal(routerBaseUrl({ PAI_ROUTER_URL: "http://127.0.0.1:9999" }), "http://127.0.0.1:9999");
    assert.equal(routerBaseUrl({ PAI_ROUTER_URL: "http://host:1/base/" }), "http://host:1/base");
  });

  it("unknown verbs are not ours", async () => {
    assert.equal(await handleRouterVerb("sessions", {}), false);
  });
});

// Import the OTA server with a throwaway DATA_DIR and ports of our own.
const { mkdtempSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");

describe("OTA hub proxy (/flow, /api/flow.json)", () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "ota-proxy-"));

  // Fake router on an ephemeral port serving the cockpit endpoints.
  const fake = createServer((req, res) => {
    if (req.url === "/cockpit/flow") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>flow diagram</body></html>");
      return;
    }
    if (req.url === "/cockpit/flow.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ nodes: [{ id: "n1" }] }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const routerPort = (fake.address() as AddressInfo).port;

  process.env.PAI_ROUTER_URL = `http://127.0.0.1:${routerPort}`;
  process.env.PORT = String((await new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => { resolve((probe.address() as AddressInfo).port); probe.close(); });
  }));

  await import("../docker/ota/src/server.js");

  it("GET /flow passes router HTML through with text/html", async () => {
    const res = await fetch(`http://127.0.0.1:${process.env.PORT}/flow`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(await res.text(), "<html><body>flow diagram</body></html>");
  });

  it("GET /api/flow.json proxies the router JSON", async () => {
    const res = await fetch(`http://127.0.0.1:${process.env.PORT}/api/flow.json`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { nodes: [{ id: "n1" }] });
  });

  it("unreachable router yields 502 JSON, not a hang", async () => {
    // The proxy reads PAI_ROUTER_URL once at import; aim it at a dead port.
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
    const deadPort = (dead.address() as AddressInfo).port;
    await dead.close();

    // Second server instance with the dead router URL.
    process.env.PAI_ROUTER_URL = `http://127.0.0.1:${deadPort}`;
    const port2 = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => { resolve((probe.address() as AddressInfo).port); probe.close(); });
    });
    process.env.PORT = String(port2);
    await import("../docker/ota/src/server.js"); // fresh module instance reads the new env

    const res = await fetch(`http://127.0.0.1:${port2}/api/flow.json`);
    assert.equal(res.status, 502);
    const body = (await res.json()) as { error?: string };
    assert.ok(typeof body.error === "string");
    fake.close();
  });
});
