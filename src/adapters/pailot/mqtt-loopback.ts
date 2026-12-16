/**
 * adapters/pailot/mqtt-loopback.ts — the hub's own MQTT client on its broker.
 * Server-side publishing goes through it so QoS1 + retain reach app clients
 * (aedes broker.publish() does not deliver to protocol clients; NATS core
 * publish is QoS0-only and cannot retain).
 */

import { log } from "../../core/log.js";

export interface Loopback {
  ready(): boolean;
  publish(topic: string, payload: string, opts: { qos: 0 | 1 | 2; retain: boolean }, cb?: (err: Error | null) => void): void;
  end(): void;
}

export async function startLoopback(port: number, token: string | undefined, tls: boolean): Promise<Loopback | null> {
  try {
    const mqtt = await import("mqtt");
    const connectOpts: Record<string, unknown> = {
      clientId: "aibroker-loopback",
      clean: true,
      connectTimeout: 3000,
    };
    if (token) {
      connectOpts.username = "pailot";
      connectOpts.password = token;
    }
    if (tls) connectOpts.rejectUnauthorized = false;
    const client: any = mqtt.connect(`${tls ? "mqtts" : "mqtt"}://127.0.0.1:${port}`, connectOpts);
    let ready = false;
    client.on("connect", () => { ready = true; log("[MQTT] loopback client connected"); });
    client.on("error", (err: Error) => log(`[MQTT] loopback error: ${err.message}`));
    client.on("close", () => { ready = false; });
    return {
      ready: () => ready,
      publish: (topic, payload, opts, cb) => client.publish(topic, payload, opts, cb),
      end: () => { try { client.end(true); } catch { /* ignore */ } ready = false; },
    };
  } catch (err) {
    log(`[MQTT] loopback client failed: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}
