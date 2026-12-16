/**
 * adapters/pailot/mqtt-backend-nats.ts — nats-server with its native MQTT
 * listener as the PAILot broker (see nats-setup.ts for the conf/launchd side).
 *
 * - OUT: through the MQTT loopback client (QoS1 + retain work; a NATS core
 *   publish is QoS0-only and cannot retain). NATS routes it onto subject
 *   pailot.<x>.out for any NATS subscriber or leaf node.
 * - IN: core NATS subscriptions pailot.*.in + pailot.device.token (MQTT topic
 *   pailot/s1/in arrives as subject pailot.s1.in).
 * - CLIENTS: the monitor port's /connz, polled into a cache.
 */

import { log } from "../../core/log.js";
import { startLoopback, type Loopback } from "./mqtt-loopback.js";
import type { MqttBackend, MqttBackendHooks, MqttBackendStartOpts } from "./mqtt-backend.js";

export const NATS_INBOUND_SUBJECTS = ["pailot.*.in", "pailot.device.token"] as const;
export const CONNZ_POLL_MS = 2000;
export const NATS_READY_TIMEOUT_MS = 5000;

export function natsPorts(env: Record<string, string | undefined> = process.env): { clientPort: number; monitorPort: number } {
  const n = (v: string | undefined, d: number) => { const x = parseInt(v ?? "", 10); return x > 0 ? x : d; };
  return { clientPort: n(env.AIBROKER_NATS_PORT, 4222), monitorPort: n(env.AIBROKER_NATS_MONITOR, 8222) };
}

/** NATS subject pailot.s1.in -> MQTT topic pailot/s1/in. */
export function subjectToTopic(subject: string): string {
  return subject.replace(/\./g, "/");
}

/** MQTT client ids out of a /connz body: connections with a non-empty mqtt_client. */
export function mqttClientIdsFromConnz(body: unknown): string[] {
  const conns = (body as { connections?: Array<{ mqtt_client?: unknown }> } | null)?.connections;
  if (!Array.isArray(conns)) return [];
  const ids: string[] = [];
  for (const c of conns) if (typeof c?.mqtt_client === "string" && c.mqtt_client) ids.push(c.mqtt_client);
  return ids;
}

export function createNatsBackend(opts2: { clientPort?: number; monitorPort?: number; pollMs?: number } = {}): MqttBackend {
  const ports = natsPorts();
  const clientPort = opts2.clientPort ?? ports.clientPort;
  const monitorPort = opts2.monitorPort ?? ports.monitorPort;
  const pollMs = opts2.pollMs ?? CONNZ_POLL_MS;

  let nc: any = null;
  let loopback: Loopback | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let cache = new Set<string>();

  async function poll(hooks: MqttBackendHooks): Promise<void> {
    try {
      const res = await fetch(`http://127.0.0.1:${monitorPort}/connz?subs=0`);
      if (!res.ok) return;
      const now = new Set(mqttClientIdsFromConnz(await res.json()));
      const prev = cache;
      cache = now;
      for (const id of now) if (!prev.has(id)) hooks.clientChanged(id, true, "nats", now.size);
      for (const id of prev) if (!now.has(id)) hooks.clientChanged(id, false, "nats", now.size);
    } catch { /* monitor unreachable: keep the last cache */ }
  }

  async function connectNats(): Promise<any> {
    const { connect } = await import("nats");
    const deadline = Date.now() + NATS_READY_TIMEOUT_MS;
    let last: unknown;
    while (Date.now() < deadline) {
      try {
        return await connect({ servers: `127.0.0.1:${clientPort}`, timeout: 1000, reconnect: true, maxReconnectAttempts: -1 });
      } catch (err) {
        last = err;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    throw new Error(`nats-server not reachable on 127.0.0.1:${clientPort} within ${NATS_READY_TIMEOUT_MS}ms: ${last instanceof Error ? last.message : last}`);
  }

  return {
    name: "nats",

    async start(opts: MqttBackendStartOpts, hooks: MqttBackendHooks): Promise<void> {
      nc = await connectNats();
      try {
        for (const subject of NATS_INBOUND_SUBJECTS) {
          const sub = nc.subscribe(subject);
          (async () => {
            for await (const m of sub) {
              try { hooks.inbound({ topic: subjectToTopic(m.subject), payload: Buffer.from(m.data) }, { id: "nats", conn: {} }); }
              catch (err) { log(`[MQTT] nats inbound error on ${m.subject}: ${err}`); }
            }
          })().catch((err) => log(`[MQTT] nats subscription ${subject} ended: ${err}`));
        }
        loopback = await startLoopback(opts.port, opts.token, true);
        await poll(hooks);
        timer = setInterval(() => { void poll(hooks); }, pollMs);
        timer.unref?.();
        running = true;
        log(`[MQTT] nats backend up (client 127.0.0.1:${clientPort}, monitor 127.0.0.1:${monitorPort}, mqtt ${opts.port})`);
      } catch (err) {
        this.stop();
        throw err;
      }
    },

    stop(): void {
      if (timer) { clearInterval(timer); timer = null; }
      loopback?.end();
      loopback = null;
      if (nc) { nc.close().catch(() => {}); nc = null; }
      running = false;
      cache = new Set();
    },

    publish(topic, json, { qos, retain }): void {
      if (!loopback?.ready()) { log(`[MQTT] nats publish dropped (loopback not ready): ${topic}`); return; }
      loopback.publish(topic, json, { qos: qos as 0 | 1 | 2, retain }, (err) => {
        if (err) log(`[MQTT] loopback publish error on ${topic}: ${err.message}`);
      });
    },

    isRunning: () => running,
    clientIds: () => [...cache],
    loopbackReady: () => !!loopback?.ready(),
    tls: () => true,
  };
}
