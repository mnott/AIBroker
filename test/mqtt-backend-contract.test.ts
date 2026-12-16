import "./home-guard.js";
/**
 * The PAILot app wire contract (MQTT over TLS, user "pailot", QoS1, retained
 * status, inbound routing, client counts) must hold on BOTH broker backends.
 * The nats leg spawns a real nats-server on random ports; skipped when absent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mqtt from "mqtt";
import {
  startMqttBroker, stopMqttBroker, setMqttInboundHandler, mqttPublishControl,
  getMqttAppClientCount, getMqttClientCount, mqttBackendName,
} from "../src/adapters/pailot/mqtt-broker.js";
import { ensureTlsCert, tlsPaths } from "../src/adapters/pailot/mqtt-tls.js";
import { renderNatsConf, findNatsServer } from "../src/adapters/pailot/nats-setup.js";

const TOKEN = "contract-token-1234";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = (s.address() as any).port; s.close(() => resolve(p)); });
  });
}

async function until(fn: () => boolean, ms = 10_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(100); }
  assert.fail(`timeout waiting for ${what}`);
}

function connect(port: number, clientId: string, password: string): Promise<mqtt.MqttClient> {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(`mqtts://127.0.0.1:${port}`, {
      clientId, username: "pailot", password, rejectUnauthorized: false, reconnectPeriod: 0, connectTimeout: 5000,
    });
    c.once("connect", () => resolve(c));
    c.once("error", (e) => { c.end(true); reject(e); });
  });
}

async function runContract(kind: "aedes" | "nats"): Promise<void> {
  const mqttPort = await freePort();
  const clientPort = await freePort();
  const monitorPort = await freePort();
  const home = process.env.HOME!;
  const saved = { ...process.env };
  let natsProc: ChildProcess | null = null;
  const clients: mqtt.MqttClient[] = [];
  try {
    Object.assign(process.env, {
      MQTT_PORT: String(mqttPort), MQTT_TOKEN: TOKEN, MQTT_BIND: "127.0.0.1",
      AIBROKER_NATS_PORT: String(clientPort), AIBROKER_NATS_MONITOR: String(monitorPort),
    });
    delete process.env.PAILOT_PORT;
    mkdirSync(join(home, ".aibroker"), { recursive: true });
    const cfg = join(home, ".aibroker", "config.json");
    if (kind === "nats") writeFileSync(cfg, JSON.stringify({ pailot: { broker: "nats" } }));
    else rmSync(cfg, { force: true });
    assert.ok(ensureTlsCert(), "tls cert");

    if (kind === "nats") {
      const dir = mkdtempSync(join(tmpdir(), "nats-contract-"));
      const tls = tlsPaths();
      const conf = join(dir, "nats.conf");
      writeFileSync(conf, renderNatsConf({
        serverName: "contract", clientPort, monitorPort, mqttPort, mqttHost: "127.0.0.1", token: TOKEN,
        tlsCert: tls.cert, tlsKey: tls.key, storeDir: join(dir, "js"),
      }));
      natsProc = spawn(findNatsServer()!, ["-c", conf], { stdio: "ignore" });
    }

    const inbound: Array<{ s: string | undefined; type: string; payload: Record<string, unknown> }> = [];
    setMqttInboundHandler((s, type, payload) => { inbound.push({ s, type, payload }); });
    await startMqttBroker("test");
    assert.equal(mqttBackendName(), kind);
    await sleep(1200); // initial retained "ready" status is published after 500ms

    // retained status reaches a LATE subscriber
    const sub = await connect(mqttPort, "pailot-x", TOKEN);
    clients.push(sub);
    const got: Array<{ topic: string; payload: string; retain: boolean; qos: number }> = [];
    sub.on("message", (topic, payload, pkt) => got.push({ topic, payload: payload.toString(), retain: pkt.retain, qos: pkt.qos }));
    await new Promise<void>((res, rej) => sub.subscribe(["pailot/status", "pailot/control/out"], { qos: 1 }, (e) => e ? rej(e) : res()));
    await until(() => got.some((m) => m.topic === "pailot/status"), 5000, "retained status");
    const st = got.find((m) => m.topic === "pailot/status")!;
    assert.equal(st.retain, true);
    assert.equal(JSON.parse(st.payload).status, "ready");

    // hub -> app at QoS1
    mqttPublishControl({ type: "contract_ping", n: 1 });
    await until(() => got.some((m) => m.topic === "pailot/control/out"), 5000, "control/out");
    const out = got.find((m) => m.topic === "pailot/control/out")!;
    assert.equal(out.qos, 1);
    assert.equal(JSON.parse(out.payload).type, "contract_ping");

    // app -> hub
    sub.publish("pailot/s1/in", JSON.stringify({ msgId: `m-${kind}`, type: "text", content: "hi" }), { qos: 1 });
    sub.publish("pailot/control/in", JSON.stringify({ msgId: `c-${kind}`, command: "ping" }), { qos: 1 });
    await until(() => inbound.length >= 2, 5000, "inbound dispatch");
    assert.deepEqual(inbound.find((i) => i.s === "s1")?.payload.content, "hi");
    assert.equal(inbound.find((i) => i.type === "command")?.payload.command, "ping");

    // client counts (nats: polled every 2s)
    await until(() => getMqttAppClientCount() === 1, 8000, "app client count 1");
    assert.ok(getMqttClientCount() >= 2, "loopback is counted in the raw count");
    await new Promise<void>((r) => sub.end(false, {}, () => r()));
    await until(() => getMqttAppClientCount() === 0, 8000, "app client count 0");

    // wrong password rejected
    await assert.rejects(connect(mqttPort, "pailot-bad", "wrong-token"));
  } finally {
    for (const c of clients) { try { c.end(true); } catch { /* ignore */ } }
    stopMqttBroker();
    natsProc?.kill();
    await sleep(300);
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(join(home, ".aibroker", "config.json"), { force: true });
  }
}

test("contract: aedes backend", async () => { await runContract("aedes"); });

test("contract: nats backend", { skip: findNatsServer() ? false : "nats-server binary not found" }, async () => {
  await runContract("nats");
});
