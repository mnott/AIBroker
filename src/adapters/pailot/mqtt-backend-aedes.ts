/**
 * adapters/pailot/mqtt-backend-aedes.ts — the in-process aedes MQTT broker
 * (the default backend). Behaviour is the code that used to live in
 * mqtt-broker.ts: options/auth/authorize, events, TLS server, loopback.
 */

import { createServer as createTlsServer } from "node:tls";
import { type Server } from "node:net";
import { log } from "../../core/log.js";
import { ensureTlsCert } from "./mqtt-tls.js";
import { startLoopback, type Loopback } from "./mqtt-loopback.js";
import type { MqttBackend, MqttBackendHooks, MqttBackendStartOpts } from "./mqtt-backend.js";

// aedes is an ESM package — use dynamic import with named export
let AedesFactory: any;
let aedesLoaded = false;

async function loadAedes(): Promise<boolean> {
  if (aedesLoaded) return !!AedesFactory;
  aedesLoaded = true;
  try {
    const mod: any = await import("aedes");
    AedesFactory = mod.Aedes;
    if (!AedesFactory?.createBroker) {
      log("[MQTT] aedes.Aedes.createBroker not found — wrong version?");
      return false;
    }
    return true;
  } catch (err) {
    log(`[MQTT] failed to load aedes: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

/** Returns "ip:port" for a connected client, or "unknown" if unavailable. */
function remoteOf(client: any): string {
  const addr = client?.conn?.remoteAddress;
  if (!addr) return "unknown";
  const ip = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  const port = client?.conn?.remotePort;
  return port ? `${ip}:${port}` : ip;
}

export function createAedesBackend(credentialsValid: (token: string, user: string | undefined, pw: Buffer | undefined) => boolean): MqttBackend {
  let broker: any = null;
  let server: Server | null = null;
  let loopback: Loopback | null = null;
  let usesTls = false;
  const clients = new Set<string>();

  return {
    name: "aedes",

    async start(opts: MqttBackendStartOpts, hooks: MqttBackendHooks): Promise<void> {
      if (!await loadAedes() || !AedesFactory) throw new Error("aedes not available");
      const { port: MQTT_PORT, token: MQTT_TOKEN, bindHost } = opts;

      const aedesOpts: Record<string, unknown> = {
        // Allow large payloads (files, images) — 50MB max
        maxPayload: 50 * 1024 * 1024,
      };

      // Authentication: only enforce if MQTT_TOKEN is set
      if (MQTT_TOKEN) {
        aedesOpts.authenticate = (
          _client: any,
          username: string | undefined,
          password: Buffer | undefined,
          callback: (error: Error | null, authenticated: boolean) => void,
        ) => {
          const valid = credentialsValid(MQTT_TOKEN, username, password);
          if (!valid) log(`[MQTT] auth failed for user="${username ?? "(none)"}"`);
          callback(null, valid);
        };
      }

      // Authorization: only allow pailot/ topics
      aedesOpts.authorizePublish = (_client: any, packet: any, callback: (error: Error | null) => void) => {
        if (packet.topic.startsWith("pailot/")) callback(null);
        else callback(new Error("Unauthorized topic"));
      };
      aedesOpts.authorizeSubscribe = (_client: any, sub: any, callback: (error: Error | null, sub: any) => void) => {
        if (sub.topic.startsWith("pailot/")) callback(null, sub);
        else callback(new Error("Unauthorized topic"), sub);
      };

      broker = await AedesFactory.createBroker(aedesOpts);

      // Inbound messages from app clients
      broker.on("publish", (packet: any, client: any) => hooks.inbound(packet, client));

      // Delivery confirmation: log when broker delivers to a subscriber
      broker.on("delivered", (packet: any, client: any) => {
        log(`[TRACE] delivered to ${client?.id ?? "unknown"} on ${packet?.topic ?? "?"}`);
      });

      // No connect throttle: closing a fast reconnect makes the app reconnect
      // again and turns one duplicate into an endless connect/close flap. The
      // app serializes its own connects, and aedes already evicts a stale
      // session when a new connection arrives with the same client id.
      broker.on("client", (client: any) => {
        const id = client?.id ?? "unknown";
        clients.add(id);
        hooks.clientChanged(id, true, remoteOf(client), clients.size);
      });
      broker.on("clientDisconnect", (client: any) => {
        const id = client?.id ?? "unknown";
        clients.delete(id);
        hooks.clientChanged(id, false, remoteOf(client), clients.size);
      });
      broker.on("clientError", (client: any, err: Error) => {
        log(`[MQTT] client error (${client?.id ?? "unknown"} from ${remoteOf(client)}): ${err.message}`);
      });

      const tlsCreds = ensureTlsCert();
      usesTls = !!tlsCreds;
      if (tlsCreds) {
        server = createTlsServer({ key: tlsCreds.key, cert: tlsCreds.cert }, broker.handle) as unknown as Server;
        log("[MQTT] TLS enabled");
      } else {
        // Fallback: plain TCP if TLS setup fails (openssl not available, etc.)
        log("[MQTT] WARNING: TLS setup failed — falling back to plain TCP (not recommended)");
        const { createServer: createTcpServer } = await import("node:net");
        server = createTcpServer(broker.handle);
      }
      server.on("error", (err: Error) => log(`[MQTT] server error: ${err.message}`));

      await new Promise<void>((resolve, reject) => {
        const onListening = () => {
          server!.off("error", reject);
          resolve();
        };
        server!.once("error", reject);
        if (bindHost) server!.listen(MQTT_PORT, bindHost, onListening);
        else server!.listen(MQTT_PORT, onListening);
      });
      log(`[MQTT] broker listening on port ${MQTT_PORT}${MQTT_TOKEN ? " (auth enabled)" : " (no auth)"}${tlsCreds ? " [TLS]" : " [PLAIN TCP]"}`);

      // broker.publish() doesn't deliver to MQTT protocol clients in aedes 1.0.x.
      loopback = await startLoopback(MQTT_PORT, MQTT_TOKEN, !!tlsCreds);
    },

    stop(): void {
      loopback?.end();
      loopback = null;
      if (broker) {
        broker.close(() => log("[MQTT] broker closed"));
        broker = null;
      }
      if (server) { server.close(); server = null; }
      clients.clear();
    },

    publish(topic, json, { qos, retain }): void {
      if (!broker) return;
      if (loopback?.ready()) {
        loopback.publish(topic, json, { qos: qos as 0 | 1 | 2, retain }, (err) => {
          if (err) log(`[MQTT] loopback publish error on ${topic}: ${err.message}`);
        });
        return;
      }
      broker.publish(
        { topic, payload: Buffer.from(json), qos, retain, cmd: "publish" },
        (err: Error | null) => { if (err) log(`[MQTT] publish error on ${topic}: ${err.message}`); },
      );
    },

    isRunning: () => broker !== null,
    clientIds: () => [...clients],
    loopbackReady: () => !!loopback?.ready(),
    tls: () => usesTls,
  };
}
