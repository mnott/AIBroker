import "./home-guard.js";
/**
 * pailot/control/in must reach the dedicated control branch, not the
 * session-id regex (which used to match "control" as a session id and
 * skip the hello / debug_state_response interception — see mqtt-broker.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleInboundPublish, setMqttInboundHandler, startAedesRetrying } from "../src/adapters/pailot/mqtt-broker.js";
import { renderNatsPlist } from "../src/adapters/pailot/nats-setup.js";

function packet(topic: string, payload: Record<string, unknown>) {
  return { topic, payload: Buffer.from(JSON.stringify(payload)) };
}

const client = { id: "pailot-test-client", conn: { remoteAddress: "127.0.0.1", remotePort: 1234 } };

/** Capture log() output (writes straight to stderr) for one call. */
function captureLog(fn: () => void): string {
  const orig = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = ((chunk: any) => { out += chunk.toString(); return true; }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = orig;
  }
  return out;
}

test("hello on pailot/control/in is logged and not forwarded to the hub", () => {
  let forwarded: unknown = undefined;
  setMqttInboundHandler((sessionId, type, payload) => { forwarded = { sessionId, type, payload }; });

  const out = captureLog(() => {
    handleInboundPublish(
      packet("pailot/control/in", { msgId: "hello-1", type: "command", command: "hello", args: { device: "iPhone", os: "iOS 18" } }),
      client,
    );
  });

  assert.match(out, /\[MQTT\] hello from pailot-test-client/);
  assert.equal(forwarded, undefined, "hello must not be forwarded to the hub");
});

test("catch_up on pailot/control/in is forwarded exactly as before", () => {
  let forwarded: { sessionId: string | undefined; type: string; payload: Record<string, unknown> } | undefined;
  setMqttInboundHandler((sessionId, type, payload) => { forwarded = { sessionId, type, payload }; });

  const payload = { msgId: "catchup-1", type: "command", command: "catch_up", args: { since: 0 } };
  handleInboundPublish(packet("pailot/control/in", payload), client);

  assert.ok(forwarded, "catch_up must reach the hub");
  assert.equal(forwarded!.sessionId, undefined, "control commands carry no sessionId");
  assert.equal(forwarded!.type, "command");
  assert.equal((forwarded!.payload as Record<string, unknown>).command, "catch_up");
});

import { mqttCredentialsValid, resolveMqttBindHost } from "../src/adapters/pailot/mqtt-broker.js";

test("mqtt-auth: exact token accepted, wrong/short/long/missing rejected", () => {
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", Buffer.from("s3cr3t")), true);
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", Buffer.from("s3cr3x")), false);
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", Buffer.from("s3c")), false);
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", Buffer.from("s3cr3t!")), false);
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", undefined), false);
  assert.equal(mqttCredentialsValid("s3cr3t", "other", Buffer.from("s3cr3t")), false);
});

test("mqtt-bind: no token still binds network (warning), MQTT_BIND overrides", () => {
  assert.equal(resolveMqttBindHost(undefined, undefined), undefined);
  assert.equal(resolveMqttBindHost(undefined, "127.0.0.1"), "127.0.0.1");
  assert.equal(resolveMqttBindHost(undefined, "0.0.0.0"), "0.0.0.0");
  assert.equal(resolveMqttBindHost("tok", undefined), undefined);
  assert.equal(resolveMqttBindHost("tok", "0.0.0.0"), "0.0.0.0");
});

/**
 * UTF-8 integrity on the app -> hub TEXT path (worker/20261128-234829-69116).
 * Root cause of the reported corruption ("Qualit?t"): mqtt_client's
 * MqttClientPayloadBuilder.addString() writes UTF-16 code units — "ä" ships
 * as the single byte 0xE4, which the hub's utf8 decode maps to U+FFFD.
 * The app must publish with addUTF8String(); these tests pin the hub side:
 * a valid utf8 payload must survive decode intact, and latin1-encoded bytes
 * (the old app behaviour) must NOT round-trip — so any regression that
 "re-latin1s" the wire is caught here.
 */
const UMLAUTS = "Qualität äöüß éèç ąęł";

test("utf8 text payload decodes intact through handleInboundPublish", () => {
  let received: Record<string, unknown> | undefined;
  setMqttInboundHandler((_sessionId, _type, payload) => { received = payload; });

  const wire = Buffer.from(JSON.stringify({ msgId: "u1", type: "text", sessionId: "s-1", content: UMLAUTS }), "utf8");
  handleInboundPublish({ topic: "pailot/s-1/in", payload: wire }, client);

  assert.ok(received, "text payload must reach the hub handler");
  assert.equal(received!.content, UMLAUTS, "umlauts must survive utf8 decode byte-for-byte");
});

test("latin1-encoded payload (old addString behaviour) corrupts umlauts — proves wire must be utf8", () => {
  let received: Record<string, unknown> | undefined;
  setMqttInboundHandler((_sessionId, _type, payload) => { received = payload; });

  // Simulate the broken app encode: UTF-16 code units written as raw bytes.
  const json = JSON.stringify({ msgId: "u2", type: "text", sessionId: "s-1", content: UMLAUTS });
  const broken = Buffer.alloc(json.length);
  for (let i = 0; i < json.length; i++) broken[i] = json.charCodeAt(i) & 0xff;

  handleInboundPublish({ topic: "pailot/s-1/in", payload: broken }, client);

  assert.ok(received, "broken payload must still be dispatched");
  const content = received!.content as string;
  assert.notEqual(content, UMLAUTS, "latin1 wire bytes must NOT round-trip (guards the app-side fix)");
  assert.ok(content.includes("Qualit�"), 'the reported corruption: "ä" -> U+FFFD');
});

/**
 * PAILot cockpit bridge (Package A): pai.workers.list / pai.worker.act /
 * pai.limits / pai.flow proxied to the PAI router, plus the hub-side
 * /pai/flow page. Tests use a fake router — never the real one on :8790.
 */
import { handleRouterCommand, validateWorkerAct, proxyRouterPage, routerBase, DEFAULT_ROUTER_BASE } from "../src/adapters/pailot/router-proxy.js";
import { tokenMatches, createFlowPageServer } from "../src/adapters/pailot/flow-page-server.js";

type FakeCall = { url: string; method: string; body?: string };

function fakeRouter(routes: Record<string, { status?: number; body: string; contentType?: string }>) {
  const calls: FakeCall[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
    const r = routes[path];
    if (!r) return new Response("not found", { status: 404 });
    return new Response(r.body, { status: r.status ?? 200, headers: { "content-type": r.contentType ?? "application/json" } });
  };
  return { fetch, calls };
}

const QUEUE = JSON.stringify({ now: 1, sessions: [], plans: [], panes: [{ id: "pane-1", label: "x" }] });
const LIMITS = JSON.stringify({ now: 2, limits: [{ provider: "anthropic", kind: "plan" }] });
const FLOW = JSON.stringify({ nodes: [{ id: "session:A", state: "live" }] });

test("pai.workers.list proxies GET /cockpit/queue and returns parsed JSON", async () => {
  const { fetch, calls } = fakeRouter({ "/cockpit/queue": { body: QUEUE } });
  const reply = await handleRouterCommand({ fetch }, "pai.workers.list");
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.data, JSON.parse(QUEUE));
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, `${DEFAULT_ROUTER_BASE}/cockpit/queue`);
});

test("pai.limits proxies GET /cockpit/limits", async () => {
  const { fetch, calls } = fakeRouter({ "/cockpit/limits": { body: LIMITS } });
  const reply = await handleRouterCommand({ fetch }, "pai.limits");
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.data, JSON.parse(LIMITS));
  assert.equal(calls[0].url, `${DEFAULT_ROUTER_BASE}/cockpit/limits`);
});

test("pai.flow proxies GET /cockpit/flow.json", async () => {
  const { fetch, calls } = fakeRouter({ "/cockpit/flow.json": { body: FLOW } });
  const reply = await handleRouterCommand({ fetch }, "pai.flow");
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.data, JSON.parse(FLOW));
  assert.equal(calls[0].url, `${DEFAULT_ROUTER_BASE}/cockpit/flow.json`);
});

test("pai.worker.act POSTs the validated body to /cockpit/queue/act", async () => {
  const { fetch, calls } = fakeRouter({ "/cockpit/queue/act": { body: JSON.stringify({ ok: true, message: "paused" }) } });
  const reply = await handleRouterCommand(
    { fetch },
    "pai.worker.act",
    { id: "20261130-050859-46421", action: "pause" },
  );
  assert.equal(reply.ok, true);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, `${DEFAULT_ROUTER_BASE}/cockpit/queue/act`);
  assert.deepEqual(JSON.parse(calls[0].body!), { id: "20261130-050859-46421", action: "pause" });
});

test("pai.worker.act passes level only when it is an integer", async () => {
  const { fetch, calls } = fakeRouter({ "/cockpit/queue/act": { body: JSON.stringify({ ok: true }) } });
  await handleRouterCommand({ fetch }, "pai.worker.act", { id: "20261130-050859-46421", action: "priority", level: 3 });
  assert.deepEqual(JSON.parse(calls[0].body!), { id: "20261130-050859-46421", action: "priority", level: 3 });

  calls.length = 0;
  await handleRouterCommand({ fetch }, "pai.worker.act", { id: "20261130-050859-46421", action: "priority" });
  assert.deepEqual(JSON.parse(calls[0].body!), { id: "20261130-050859-46421", action: "priority" });
});

test("validateWorkerAct rejects bad ids, unknown actions and non-integer levels", () => {
  const reject = (args: Record<string, unknown>): string => {
    const v = validateWorkerAct(args);
    assert.ok("ok" in v, `expected rejection for ${JSON.stringify(args)}`);
    return (v as { code?: string }).code!;
  };
  assert.equal(reject({ id: "bogus", action: "pause" }), "bad_id");
  assert.equal(reject({ id: "20261130-050859-x", action: "pause" }), "bad_id"); // non-digit third segment
  assert.equal(reject({ id: 7, action: "pause" }), "bad_id"); // non-string
  assert.equal(reject({ id: "20261130-050859-46421", action: "kill" }), "bad_action");
  assert.equal(reject({ id: "20261130-050859-46421", action: "pause", level: 1.5 }), "bad_level");
  const ok = validateWorkerAct({ id: "20261130-050859-46421", action: "stop" });
  assert.equal("ok" in ok, false);
});

test("a rejected act never reaches the router", async () => {
  const { fetch, calls } = fakeRouter({ "/cockpit/queue/act": { body: JSON.stringify({ ok: true }) } });
  const reply = await handleRouterCommand({ fetch }, "pai.worker.act", { id: "not-a-worker", action: "stop" });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, "bad_id");
  assert.equal(calls.length, 0, "validation must reject before any router call");
});

test("router HTTP error -> router_error; unreachable -> router_unreachable", async () => {
  const { fetch } = fakeRouter({ "/cockpit/queue": { status: 500, body: "boom" } });
  const errReply = await handleRouterCommand({ fetch }, "pai.workers.list");
  assert.equal(errReply.ok, false);
  assert.equal(errReply.code, "router_error");
  assert.match(errReply.message!, /HTTP 500/);

  const throwing = async (): Promise<Response> => { throw new Error("ECONNREFUSED"); };
  const unreachable = await handleRouterCommand({ fetch: throwing }, "pai.limits");
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.code, "router_unreachable");
});

test("unknown command is refused without touching the router", async () => {
  const { fetch, calls } = fakeRouter({ "/cockpit/queue": { body: QUEUE } });
  const reply = await handleRouterCommand({ fetch }, "pai.shutdown");
  assert.equal(reply.ok, false);
  assert.equal(reply.code, "unknown_command");
  assert.equal(calls.length, 0);
});

test("routerBase: config wins over env, env over default", () => {
  const saved = process.env.PAI_ROUTER_URL;
  try {
    delete process.env.PAI_ROUTER_URL;
    assert.equal(routerBase({}), DEFAULT_ROUTER_BASE);
    process.env.PAI_ROUTER_URL = "http://example.test:9000";
    assert.equal(routerBase({}), "http://example.test:9000");
    assert.equal(routerBase({ routerBase: "http://cfg.test:1" }), "http://cfg.test:1");
  } finally {
    if (saved === undefined) delete process.env.PAI_ROUTER_URL; else process.env.PAI_ROUTER_URL = saved;
  }
});

test("/pai/flow proxies the HTML page and rewrites router fetches to /pai/", async () => {
  const html = `<html><script>fetch("/cockpit/flow.json"); fetch("/cockpit/queue?x=1");</script></html>`;
  const { fetch, calls } = fakeRouter({ "/cockpit/flow": { body: html, contentType: "text/html" } });
  const page = await proxyRouterPage({ fetch }, "/pai/flow");
  assert.ok(page);
  assert.equal(page.status, 200);
  const out = page.body.toString("utf8");
  assert.match(out, /fetch\("\/pai\/flow\.json"\)/);
  assert.doesNotMatch(out, /\/cockpit\//, "no absolute router path may survive");
  assert.equal(calls[0].url, `${DEFAULT_ROUTER_BASE}/cockpit/flow`);
});

test("/pai/flow.json is proxied verbatim", async () => {
  const { fetch } = fakeRouter({ "/cockpit/flow.json": { body: FLOW } });
  const page = await proxyRouterPage({ fetch }, "/pai/flow.json");
  assert.ok(page);
  assert.equal(page.body.toString("utf8"), FLOW);
});

test("proxyRouterPage refuses every other path without calling the router", async () => {
  const { fetch, calls } = fakeRouter({ "/cockpit/queue": { body: QUEUE }, "/cockpit/limits": { body: LIMITS } });
  for (const p of ["/pai/queue", "/pai/limits", "/pai/act", "/", "/cockpit/flow", "/pai/flow/../cockpit/queue"]) {
    assert.equal(await proxyRouterPage({ fetch }, p), null, `${p} must not be proxied`);
  }
  assert.equal(calls.length, 0, "refused paths must produce zero router calls");
});

test("tokenMatches: exact accepted, wrong/short/long/missing rejected", () => {
  assert.equal(tokenMatches("s3cr3t", "s3cr3t"), true);
  assert.equal(tokenMatches("s3cr3t", "s3cr3x"), false);
  assert.equal(tokenMatches("s3cr3t", "s3c"), false);
  assert.equal(tokenMatches("s3cr3t", "s3cr3t!"), false);
  assert.equal(tokenMatches("s3cr3t", undefined), false);
});

/** Drive the flow page server over a real loopback socket against a fake router. */
async function withFlowPage(
  token: string,
  routes: Record<string, { status?: number; body: string; contentType?: string }>,
  run: (base: string, calls: FakeCall[]) => Promise<void>,
): Promise<void> {
  const { fetch, calls } = fakeRouter(routes);
  const server = createFlowPageServer(token, { fetch });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}`, calls);
  } finally {
    await new Promise<void>((resolve) => server.close(resolve));
  }
}

test("flow page: 401 without the device token, 401 with a wrong one", async () => {
  await withFlowPage("secret-token", { "/cockpit/flow.json": { body: FLOW } }, async (base) => {
    const noAuth = await fetch(`${base}/pai/flow.json`);
    assert.equal(noAuth.status, 401);
    const wrong = await fetch(`${base}/pai/flow.json`, { headers: { "x-pailot-auth": "nope" } });
    assert.equal(wrong.status, 401);
  });
});

test("flow page: valid token serves /pai/flow.json and /pai/flow", async () => {
  const html = `<html><script>fetch("/cockpit/flow.json");</script></html>`;
  await withFlowPage(
    "secret-token",
    { "/cockpit/flow.json": { body: FLOW }, "/cockpit/flow": { body: html, contentType: "text/html" } },
    async (base) => {
      const auth = { "x-pailot-auth": "secret-token" };
      const json = await fetch(`${base}/pai/flow.json`, { headers: auth });
      assert.equal(json.status, 200);
      assert.deepEqual(await json.json(), JSON.parse(FLOW));
      const page = await fetch(`${base}/pai/flow`, { headers: auth });
      assert.equal(page.status, 200);
      const body = await page.text();
      assert.match(body, /fetch\("\/pai\/flow\.json"\)/);
      assert.doesNotMatch(body, /\/cockpit\//);
    },
  );
});

test("flow page: other paths are 404 and never reach the router", async () => {
  await withFlowPage(
    "secret-token",
    { "/cockpit/queue": { body: QUEUE }, "/cockpit/limits": { body: LIMITS } },
    async (base, calls) => {
      const auth = { "x-pailot-auth": "secret-token" };
      for (const p of ["/pai/queue", "/pai/limits", "/", "/install/pailot/"]) {
        const res = await fetch(`${base}${p}`, { headers: auth });
        assert.equal(res.status, 404, `${p} must be refused`);
      }
      assert.equal(calls.length, 0);
    },
  );
});

test("flow page: non-GET methods are 405", async () => {
  await withFlowPage("secret-token", { "/cockpit/queue/act": { body: JSON.stringify({ ok: true }) } }, async (base) => {
    const res = await fetch(`${base}/pai/flow.json`, { method: "POST", headers: { "x-pailot-auth": "secret-token" } });
    assert.equal(res.status, 405);
  });
});

// --- broker backend selection + nats pure helpers ---
import { writeFileSync, mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPailotBroker } from "../src/adapters/pailot/mqtt-broker.js";
import { renderNatsConf, renderNatsPlist, writeNatsSetup, confMqttUnauthenticated, natsHome } from "../src/adapters/pailot/nats-setup.js";
import { subjectToTopic, mqttClientIdsFromConnz } from "../src/adapters/pailot/mqtt-backend-nats.js";

test("loadPailotBroker: nats only on an explicit pailot.broker=nats", () => {
  const dir = mkdtempSync(join(tmpdir(), "broker-cfg-"));
  const f = join(dir, "config.json");
  assert.equal(loadPailotBroker(f), "aedes"); // missing file
  writeFileSync(f, "{not json");
  assert.equal(loadPailotBroker(f), "aedes");
  writeFileSync(f, JSON.stringify({ pailot: { broker: "other" } }));
  assert.equal(loadPailotBroker(f), "aedes");
  writeFileSync(f, JSON.stringify({}));
  assert.equal(loadPailotBroker(f), "aedes");
  writeFileSync(f, JSON.stringify({ pailot: { broker: "nats" } }));
  assert.equal(loadPailotBroker(f), "nats");
});

test("renderNatsConf: same cert/key, user pailot, loopback-only client+monitor, no token => no auth", () => {
  const base = { serverName: "h", clientPort: 4222, monitorPort: 8222, mqttPort: 8765, tlsCert: "/c/cert.pem", tlsKey: "/c/key.pem", storeDir: "/s/js" };
  const withTok = renderNatsConf({ ...base, token: "sekret", mqttHost: "127.0.0.1" });
  assert.match(withTok, /cert_file: "\/c\/cert.pem"/);
  assert.match(withTok, /key_file: "\/c\/key.pem"/);
  assert.match(withTok, /listen: 127\.0\.0\.1:4222/);
  assert.match(withTok, /http: 127\.0\.0\.1:8222/);
  assert.match(withTok, /port: 8765/);
  assert.match(withTok, /user: pailot/);
  assert.match(withTok, /password: "sekret"/);
  assert.match(withTok, /host: "127\.0\.0\.1"/);
  assert.match(withTok, /# leafnodes \{/);
  assert.doesNotMatch(withTok, /^leafnodes/m);
  const noTok = renderNatsConf(base);
  assert.doesNotMatch(noTok, /authorization|password|user:/);
  assert.doesNotMatch(noTok, /^\s*host:/m);
  assert.doesNotMatch(noTok, /contains the MQTT token/, "header claims a token only when one is written");
  assert.match(noTok, /keep mode 0600/);
  assert.match(withTok, /contains the MQTT token/);
  const plist = renderNatsPlist({ natsServer: "/x/nats-server", confPath: "/x/nats.conf", logDir: "/x/logs" });
  assert.match(plist, /com\.aibroker\.nats/);
  assert.match(plist, /<string>-c<\/string>/);
  assert.match(plist, /nats\.err\.log/);
});

test("nats setup: no MQTT_TOKEN => refusal, nothing written; token => authorization block", () => {
  const saved: Record<string, string | undefined> = {
    MQTT_TOKEN: process.env.MQTT_TOKEN,
    MQTT_PORT: process.env.MQTT_PORT,
    PAILOT_PORT: process.env.PAILOT_PORT,
  };
  delete process.env.MQTT_TOKEN;
  delete process.env.MQTT_PORT;
  delete process.env.PAILOT_PORT;
  try {
    // The token must not be findable in ~/.aibroker/env either.
    assert.throws(
      () => writeNatsSetup("/opt/homebrew/bin/nats-server"),
      /MQTT_TOKEN is not set; NATS would accept anyone on port 8765\. Set MQTT_TOKEN \(the PAILot app needs the same token\) and run again\./,
    );
    assert.equal(existsSync(join(natsHome(), "nats.conf")), false, "no conf without a token");

    process.env.MQTT_TOKEN = 'to"k,en';
    process.env.MQTT_PORT = "8766";
    const { conf } = writeNatsSetup("/opt/homebrew/bin/nats-server");
    const text = readFileSync(conf, "utf-8");
    assert.match(text, /authorization \{/);
    assert.match(text, /user: pailot/);
    assert.match(text, /password: "to\\"k,en"/, "password is JSON-quoted");
    assert.match(text, /port: 8766/);
    assert.match(text, /contains the MQTT token/);
    assert.equal(confMqttUnauthenticated(text), false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("start guard: conf with an open mqtt block is unauthenticated, an authorized one is not", () => {
  const open = renderNatsConf({ serverName: "h", clientPort: 4222, monitorPort: 8222, mqttPort: 8765, tlsCert: "/c.pem", tlsKey: "/k.pem", storeDir: "/s/js" });
  const authed = renderNatsConf({ serverName: "h", clientPort: 4222, monitorPort: 8222, mqttPort: 8765, token: "t", tlsCert: "/c.pem", tlsKey: "/k.pem", storeDir: "/s/js" });
  assert.equal(confMqttUnauthenticated(open), true);
  assert.equal(confMqttUnauthenticated(authed), false);
  assert.equal(confMqttUnauthenticated("server_name: x\n"), false, "no mqtt block at all");
  assert.equal(confMqttUnauthenticated("# mqtt { open in a comment only\nserver_name: x\n"), false);
});

test("nats helpers: subject->topic and connz mqtt client ids", () => {
  assert.equal(subjectToTopic("pailot.s1.in"), "pailot/s1/in");
  assert.equal(subjectToTopic("pailot.device.token"), "pailot/device/token");
  assert.deepEqual(
    mqttClientIdsFromConnz({ connections: [{ mqtt_client: "pailot-1" }, { mqtt_client: "" }, { cid: 3 }, { mqtt_client: "aibroker-loopback" }] }),
    ["pailot-1", "aibroker-loopback"],
  );
  assert.deepEqual(mqttClientIdsFromConnz(null), []);
});

test("nats plist: RunAtLoad/KeepAlive false unless autostart (broker=nats)", () => {
  const base = { natsServer: "/x/nats-server", confPath: "/x/nats.conf", logDir: "/x/logs" };
  const off = renderNatsPlist(base);
  assert.match(off, /<key>RunAtLoad<\/key><false\/>/);
  assert.match(off, /<key>KeepAlive<\/key><false\/>/);
  const on = renderNatsPlist({ ...base, autostart: true });
  assert.match(on, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(on, /<key>KeepAlive<\/key><true\/>/);
});

test("aedes EADDRINUSE: logs holder, hints nats stop, retries until bound", async () => {
  let calls = 0, waits = 0;
  const fake = (fail: boolean) => ({
    start: async () => { if (fail) throw new Error("listen EADDRINUSE: address already in use :::8765"); },
    stop: () => {},
  }) as any;
  const orig = process.stderr.write.bind(process.stderr);
  let logged = "";
  process.stderr.write = ((c: any) => { logged += c.toString(); return true; }) as typeof process.stderr.write;
  let got: unknown = null;
  try {
    got = await startAedesRetrying({ port: 8765 }, "aedes", {
      create: () => fake(++calls <= 2),
      holder: () => ({ pid: "42", command: "nats-server" }),
      wait: async () => { waits++; },
    });
  } finally { process.stderr.write = orig; }
  assert.ok(got);
  assert.equal(calls, 3);
  assert.equal(waits, 2);
  assert.match(logged, /pid 42 \(nats-server\)/);
  assert.match(logged, /aibroker nats stop/);
});

test("aedes non-EADDRINUSE failure disables the broker without retry", async () => {
  let waits = 0;
  const got = await startAedesRetrying({ port: 8765 }, "aedes", {
    create: () => ({ start: async () => { throw new Error("boom"); }, stop: () => {} }) as any,
    holder: () => null,
    wait: async () => { waits++; },
  });
  assert.equal(got, null);
  assert.equal(waits, 0);
});
