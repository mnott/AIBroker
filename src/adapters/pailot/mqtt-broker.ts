/**
 * adapters/pailot/mqtt-broker.ts — Embedded MQTT broker for PAILot app connections.
 *
 * Runs an aedes MQTT broker in-process alongside the existing WebSocket gateway.
 * Phase 1: dual-publish — the hub publishes to both WS and MQTT. The MQTT broker
 * also handles inbound messages from app clients and routes them to the hub
 * command handler (same path as WebSocket).
 *
 * See Notes/SPEC-mqtt-pailot.md for the full protocol specification.
 */

import { createServer as createTlsServer } from "node:tls";
import { type Server } from "node:net";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { log } from "../../core/log.js";
import { hostname } from "node:os";
import { enqueue } from "./message-queue.js";
import { listLocalAddresses, startAdvertising, stopAdvertising, watchAddresses } from "./hub-discovery.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const require = createRequire(import.meta.url);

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

// --- TLS certificate management ---

const TLS_DIR = join(process.env.HOME ?? "/tmp", ".aibroker", "tls");
const TLS_CERT = join(TLS_DIR, "cert.pem");
const TLS_KEY = join(TLS_DIR, "key.pem");

/**
 * Ensure a self-signed TLS certificate exists at ~/.aibroker/tls/.
 * Generates one using openssl if missing. Returns { key, cert } buffers.
 */
function ensureTlsCert(): { key: Buffer; cert: Buffer } | null {
  try {
    if (!existsSync(TLS_CERT) || !existsSync(TLS_KEY)) {
      log("[MQTT] TLS: generating self-signed certificate...");
      mkdirSync(TLS_DIR, { recursive: true });

      // Generate a 2048-bit RSA key and a self-signed cert valid for 10 years
      execFileSync("openssl", [
        "req",
        "-x509",
        "-newkey", "rsa:2048",
        "-keyout", TLS_KEY,
        "-out", TLS_CERT,
        "-days", "3650",
        "-nodes",
        "-subj", "/CN=aibroker.local/O=AIBroker/C=CH",
        "-addext", "subjectAltName=DNS:aibroker.local,DNS:localhost,IP:127.0.0.1",
      ], { stdio: "pipe" });

      log(`[MQTT] TLS: certificate generated at ${TLS_DIR}`);
    } else {
      log("[MQTT] TLS: using existing certificate");
    }

    return {
      key: readFileSync(TLS_KEY),
      cert: readFileSync(TLS_CERT),
    };
  } catch (err) {
    log(`[MQTT] TLS: certificate setup failed: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

// --- Loopback MQTT client for server-side publishing ---
let loopbackClient: any = null;
let loopbackReady = false;

// --- State ---

let broker: any = null;
let mqttServer: Server | null = null;
let stopAddressWatch: (() => void) | null = null;
let hubPort = 0;
let hubTls = false;
let hubVersion = "";

/** Returns "ip:port" for a connected client, or "unknown" if unavailable. */
function remoteOf(client: any): string {
  const addr = client?.conn?.remoteAddress;
  if (!addr) return "unknown";
  const ip = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  const port = client?.conn?.remotePort;
  return port ? `${ip}:${port}` : ip;
}

/** Set of currently connected MQTT client IDs. */
const connectedClients = new Set<string>();

/** Returns the number of currently connected MQTT clients. */
export function getMqttClientCount(): number {
  return connectedClients.size;
}

/**
 * How many of those are actually the app, rather than the hub talking to itself.
 *
 * The hub keeps a loopback client on its own broker, so the raw count is never
 * zero and "is anyone connected" answered with it is always yes. Anything that
 * decides whether to bother a human must ask THIS instead.
 *
 * An allowlist rather than "not the loopback": the id prefix is already how a
 * real app client is recognised elsewhere here, and a denylist would silently
 * start counting the next internal client somebody adds.
 */
export function getMqttAppClientCount(): number {
  let n = 0;
  for (const id of connectedClients) if (id.startsWith("pailot")) n++;
  return n;
}

/** Dedup set for inbound messages from app clients. */
const seenInboundIds = new Set<string>();
const SEEN_MAX = 500;

function evictOldIds(): void {
  if (seenInboundIds.size > SEEN_MAX) {
    // Remove oldest entries (Set iteration order = insertion order)
    const toRemove = seenInboundIds.size - SEEN_MAX;
    let removed = 0;
    for (const id of seenInboundIds) {
      if (removed >= toRemove) break;
      seenInboundIds.delete(id);
      removed++;
    }
  }
}

// --- MQTT publish helpers ---

/** Tap called for every outbound publish, even with no broker/clients (BLE bridge). */
export interface MqttOutResult { skipMqtt?: boolean }
export type MqttOutTap = (topic: string, json: string, opts: { qos: number; retain: boolean }) => MqttOutResult | void;
const outTaps = new Map<string, MqttOutTap>();

/** Install (or with null remove) the outbound tap in a named slot (default "ble"; p2p uses "p2p"). */
export function setMqttOutTap(fn: MqttOutTap | null, slot = "ble"): void {
  if (fn) outTaps.set(slot, fn); else outTaps.delete(slot);
}

function mqttPublish(topic: string, payload: Record<string, unknown>, opts?: { qos?: number; retain?: boolean }): void {
  const json = JSON.stringify(payload);
  let skip = false;
  for (const tap of outTaps.values()) {
    try {
      const r = tap(topic, json, { qos: opts?.qos ?? 1, retain: opts?.retain ?? false });
      if (r && r.skipMqtt) skip = true;
    }
    catch (err) { log(`[MQTT] out tap error on ${topic}: ${err}`); }
  }
  if (skip) return;
  if (!broker) { log(`[MQTT] publish skipped (no broker): ${topic}`); return; }
  log(`[MQTT] → ${topic} (${json.length} bytes)`);
  const qos = opts?.qos ?? 1;
  const retain = opts?.retain ?? false;

  if (loopbackClient && loopbackReady) {
    loopbackClient.publish(topic, json, { qos, retain }, (err: Error | null) => {
      if (err) log(`[MQTT] loopback publish error on ${topic}: ${err.message}`);
    });
    return;
  }

  const buf = Buffer.from(json);
  broker.publish(
    { topic, payload: buf, qos, retain, cmd: "publish" },
    (err: Error | null) => {
      if (err) log(`[MQTT] publish error on ${topic}: ${err.message}`);
    },
  );
}

/** Publish a text message to a session output topic. */
export function mqttPublishText(sessionId: string, content: string, messageId?: string, flags?: { meeting?: boolean; meetingId?: string; silent?: boolean }): { msgId: string; seq: number } {
  const msgId = messageId ?? randomUUID();
  const payload: Record<string, unknown> = {
    msgId,
    type: "text",
    sessionId,
    content,
    ts: Date.now(),
    ...(flags ?? {}),
  };
  const seq = enqueue(sessionId, "text", payload);
  if (seq > 0) payload.seq = seq;
  mqttPublish("pailot/out", payload);
  return { msgId, seq };
}

/**
 * Publish one activity event on the session's activity topic
 * (`pailot/<session>/activity`, mirroring the `pailot/<session>/in|out` scheme).
 *
 * QoS 0 and no enqueue: activity is a live view, not a catch-up stream — a
 * client that reconnects reads the tail from ~/.aibroker/activity.jsonl
 * instead. No APNs push is ever triggered from this path.
 *
 * This is THE publish helper for activity: a later transport swap (aedes →
 * NATS) changes mqttPublish only, so nothing else calls the broker directly.
 */
export function mqttPublishActivity(session: string, payload: Record<string, unknown>): void {
  mqttPublish(`pailot/${session}/activity`, payload, { qos: 0 });
}

/** Publish a voice message to a session output topic. */
export function mqttPublishVoice(
  sessionId: string,
  audioBase64: string,
  transcript: string,
  messageId?: string,
  chunkMeta?: { groupId: string; chunkIndex: number; totalChunks: number },
): { msgId: string; seq: number } {
  const msgId = messageId ?? randomUUID();
  const payload: Record<string, unknown> = {
    msgId,
    type: "voice",
    sessionId,
    audioBase64,
    transcript,
    ts: Date.now(),
  };
  if (chunkMeta) {
    payload.groupId = chunkMeta.groupId;
    payload.chunkIndex = chunkMeta.chunkIndex;
    payload.totalChunks = chunkMeta.totalChunks;
  }
  const seq = enqueue(sessionId, "voice", payload);
  if (seq > 0) payload.seq = seq;
  mqttPublish("pailot/out", payload);
  return { msgId, seq };
}

/** Publish an image message to a session output topic. */
export function mqttPublishImage(sessionId: string, imageBase64: string, caption?: string, messageId?: string, mimeType?: string): void {
  const msgId = messageId ?? randomUUID();
  const payload: Record<string, unknown> = {
    msgId,
    type: "image",
    sessionId,
    imageBase64,
    mimeType: mimeType ?? "image/png",
    caption: caption ?? "",
    ts: Date.now(),
  };
  const seq = enqueue(sessionId, "image", payload);
  if (seq > 0) payload.seq = seq;
  mqttPublish("pailot/out", payload);
}

/**
 * Re-publish a queued message on the live topic (catch_up attachment replay).
 * Keeps its original msgId and seq: clients that already have it drop it, the
 * one that missed it shows it once.
 */
export function mqttPublishReplay(payload: Record<string, unknown>): void {
  mqttPublish("pailot/out", payload);
}

/** Publish a typing indicator (QoS 0, no msgId — ephemeral). */
export function mqttPublishTyping(sessionId: string, active: boolean): void {
  mqttPublish("pailot/out", {
    type: "typing",
    sessionId,
    active,
    ts: Date.now(),
  }, { qos: 0 });
}

/** Publish the session list (retained). */
export function mqttPublishSessions(sessions: unknown[]): void {
  mqttPublish("pailot/sessions", {
    msgId: randomUUID(),
    type: "sessions",
    sessions,
    ts: Date.now(),
  }, { retain: true });
}

/** Publish a screenshot for a session.
 * NOT retained — screenshots are large (often MB) and dumping them on every
 * subscribe overwhelms the TLS buffer, causing iOS clients to drop the
 * connection ~28ms after subscribing. Use the offline queue for delivery.
 */
export function mqttPublishScreenshot(sessionId: string, imageBase64: string): void {
  mqttPublish("pailot/out", {
    msgId: randomUUID(),
    type: "screenshot",
    sessionId,
    imageBase64,
    mimeType: "image/png",
    ts: Date.now(),
  });
}

/** Publish a voice transcript reflection. */
export function mqttPublishTranscript(messageId: string, content: string, sessionId?: string): void {
  mqttPublish("pailot/out", {
    msgId: randomUUID(),
    type: "transcript",
    messageId,
    ...(sessionId && { sessionId }),
    content,
    ts: Date.now(),
  });
}

/** Publish daemon status (retained). */
export function buildStatusPayload(status: string, version?: string): Record<string, unknown> {
  return {
    msgId: randomUUID(),
    type: "status",
    status,
    ...(version && { version }),
    addresses: listLocalAddresses(),
    port: hubPort,
    tls: hubTls,
    hubId: hostname(),
    ts: Date.now(),
  };
}

export function mqttPublishStatus(status: string, version?: string): void {
  mqttPublish("pailot/status", buildStatusPayload(status, version), { retain: true });
}

/** Publish a control response (command results, unread, errors). */
export function mqttPublishControl(payload: Record<string, unknown>): void {
  mqttPublish("pailot/control/out", {
    msgId: randomUUID(),
    ...payload,
    ts: Date.now(),
  });
}

// --- Debug-state request/response (pailot_debug_state MCP tool) ---

type DebugStateResolver = (payload: Record<string, unknown>) => void;
const pendingDebugRequests = new Map<string, { resolve: DebugStateResolver; timer: ReturnType<typeof setTimeout> }>();

/**
 * Send a debug_state_request to the PAILot app and await its response.
 * Returns the parsed response payload, or throws on timeout.
 */
export function mqttRequestDebugState(timeoutMs = 5000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const timer = setTimeout(() => {
      pendingDebugRequests.delete(requestId);
      reject(new Error("pailot_debug_state: app did not respond within timeout"));
    }, timeoutMs);
    pendingDebugRequests.set(requestId, { resolve, timer });
    mqttPublish("pailot/control/out", {
      msgId: randomUUID(),
      type: "debug_state_request",
      requestId,
      ts: Date.now(),
    });
    log(`[MQTT] debug_state_request sent (requestId=${requestId})`);
  });
}

// --- Broker lifecycle ---

export type MqttInboundHandler = (
  sessionId: string | undefined,
  type: string,
  payload: Record<string, unknown>,
) => void;

let inboundHandler: MqttInboundHandler | null = null;

/**
 * Set the handler for inbound MQTT messages from app clients.
 * Called for messages on pailot/+/in and pailot/control/in.
 */
export function setMqttInboundHandler(handler: MqttInboundHandler): void {
  inboundHandler = handler;
}

/**
 * Route one inbound publish from an app client to the hub.
 * Exported (not inlined in startMqttBroker) so the topic-dispatch logic is
 * testable without spinning up a real broker, TLS cert, and port.
 */
export function handleInboundPublish(packet: any, client: any): void {
  // Ignore messages published by the broker itself (no client = server-side publish)
  if (!client) return;

  const topic = packet.topic as string;

  // Reserved ids ("control", "device") must never fall into the session
  // regex below — pailot/control/in matches it (sessionId="control") and
  // steals hello/debug_state_response before their dedicated interception
  // runs, forwarding them to the hub as an "unknown command". Check the
  // fixed control/device topics first.

  // Match pailot/{sessionId}/in — inbound text/voice/image from app
  const sessionInMatch = topic.match(/^pailot\/([^/]+)\/in$/);
  if (sessionInMatch && sessionInMatch[1] !== "control" && sessionInMatch[1] !== "device") {
    try {
      // Strip control characters (0x00-0x1F) except \t before parsing.
      // Raw 0x0A and 0x0D are invalid inside JSON strings — the Flutter
      // client occasionally emits them when serialising large pasted text.
      // Escape them as \n / \r so JSON.parse accepts them and the resulting
      // string preserves the original line breaks.
      const raw = packet.payload.toString();
      const sanitized = raw
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
        .replace(/\r\n/g, "\\n")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\n");
      const payload = JSON.parse(sanitized) as Record<string, unknown>;
      const msgId = payload.msgId as string | undefined;

      // Dedup
      if (msgId) {
        if (seenInboundIds.has(msgId)) return;
        seenInboundIds.add(msgId);
        evictOldIds();
      }

      const sessionId = sessionInMatch[1];
      const type = (payload.type as string) ?? "text";
      log(`[MQTT] <- ${type} from session ${sessionId.slice(0, 8)}...`);
      inboundHandler?.(sessionId, type, payload);
    } catch (err) {
      const raw = packet.payload.toString();
      log(`[MQTT] invalid inbound message on ${topic}: ${err} — payload: ${raw.slice(0, 200)}`);
    }
    return;
  }

  // Match pailot/device/token — APNs device token registration from app
  if (topic === "pailot/device/token") {
    try {
      const raw = packet.payload.toString();
      const sanitized = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
      const payload = JSON.parse(sanitized) as Record<string, unknown>;
      const token = payload.token as string | undefined;
      if (token) {
        inboundHandler?.(undefined, "apns_token", { token });
      }
    } catch (err) {
      log(`[MQTT] invalid device token message: ${err}`);
    }
    return;
  }

  // Match pailot/control/in — commands from app
  if (topic === "pailot/control/in") {
    try {
      // Strip control characters (0x00-0x1F) except \t before parsing.
      // Raw 0x0A and 0x0D are invalid inside JSON strings — the Flutter
      // client occasionally emits them when serialising large pasted text.
      // Escape them as \n / \r so JSON.parse accepts them and the resulting
      // string preserves the original line breaks.
      const raw = packet.payload.toString();
      const sanitized = raw
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
        .replace(/\r\n/g, "\\n")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\n");
      const payload = JSON.parse(sanitized) as Record<string, unknown>;
      const msgId = payload.msgId as string | undefined;

      // Dedup
      if (msgId) {
        if (seenInboundIds.has(msgId)) return;
        seenInboundIds.add(msgId);
        evictOldIds();
      }

      const command = (payload.command as string) ?? (payload.type as string);

      if (command === "hello") {
        const args = (payload.args as Record<string, unknown>) ?? {};
        log(`[MQTT] hello from ${client.id} at ${remoteOf(client)}: device=${args.device} os=${args.os} app=${args.app} route=${args.route} host=${args.host} attempt=${args.attempt}`);
        return;
      }

      log(`[MQTT] <- command: ${command}`);

      // Intercept debug_state_response — resolve pending promise, don't forward
      if (command === "debug_state_response") {
        const requestId = payload.requestId as string | undefined;
        if (requestId && pendingDebugRequests.has(requestId)) {
          const { resolve, timer } = pendingDebugRequests.get(requestId)!;
          clearTimeout(timer);
          pendingDebugRequests.delete(requestId);
          resolve(payload);
          log(`[MQTT] debug_state_response resolved (requestId=${requestId})`);
        } else {
          log(`[MQTT] debug_state_response: unknown requestId=${requestId ?? "(none)"}`);
        }
        return;
      }

      inboundHandler?.(undefined, "command", payload);
    } catch (err) {
      const raw = packet.payload.toString();
      log(`[MQTT] invalid control message: ${err} — payload: ${raw.slice(0, 200)}`);
    }
    return;
  }
}

/** Constant-time MQTT credential check; a length mismatch rejects. */
export function mqttCredentialsValid(
  token: string, username: string | undefined, password: Buffer | string | undefined,
): boolean {
  if (username !== "pailot" || password === undefined) return false;
  const given = Buffer.isBuffer(password) ? password : Buffer.from(password);
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** Pick the listen host: MQTT_BIND if set, else all interfaces (undefined). */
export function resolveMqttBindHost(_token: string | undefined, bindEnv?: string): string | undefined {
  return bindEnv || undefined;
}

/**
 * Start the embedded aedes MQTT broker.
 * @param version — daemon version string for status messages
 */
export async function startMqttBroker(version?: string): Promise<void> {
  if (!await loadAedes() || !AedesFactory) {
    log("[MQTT] aedes not available — MQTT broker disabled");
    return;
  }

  const MQTT_PORT = parseInt(process.env.MQTT_PORT ?? process.env.PAILOT_PORT ?? "8765", 10);
  const MQTT_TOKEN = process.env.MQTT_TOKEN;
  const bindHost = resolveMqttBindHost(MQTT_TOKEN, process.env.MQTT_BIND);
  log(`[MQTT] bind host: ${bindHost ?? "all interfaces"}`);
  if (!MQTT_TOKEN) log("[MQTT] no MQTT_TOKEN: unauthenticated broker on all interfaces (TLS); set MQTT_TOKEN to require auth");

  // Build aedes options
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
      const valid = mqttCredentialsValid(MQTT_TOKEN, username, password);
      if (!valid) {
        log(`[MQTT] auth failed for user="${username ?? "(none)"}"`);
      }
      callback(null, valid);
    };
  }

  // Authorization: only allow pailot/ topics
  aedesOpts.authorizePublish = (
    _client: any,
    packet: any,
    callback: (error: Error | null) => void,
  ) => {
    // Allow pailot/ topics and the device token registration topic
    if (packet.topic.startsWith("pailot/")) {
      callback(null);
    } else {
      callback(new Error("Unauthorized topic"));
    }
  };

  aedesOpts.authorizeSubscribe = (
    _client: any,
    sub: any,
    callback: (error: Error | null, sub: any) => void,
  ) => {
    if (sub.topic.startsWith("pailot/")) {
      callback(null, sub);
    } else {
      callback(new Error("Unauthorized topic"), sub);
    }
  };

  broker = await AedesFactory.createBroker(aedesOpts);

  // --- Handle inbound messages from app clients ---
  broker.on("publish", handleInboundPublish);

  // --- Delivery confirmation: log when broker delivers to a subscriber ---
  broker.on("delivered", (packet: any, client: any) => {
    const clientId = client?.id ?? "unknown";
    const topic = packet?.topic ?? "?";
    log(`[TRACE] delivered to ${clientId} on ${topic}`);
  });

  // No connect throttle: closing a fast reconnect makes the app reconnect
  // again and turns one duplicate into an endless connect/close flap. The
  // app serializes its own connects, and aedes already evicts a stale
  // session when a new connection arrives with the same client id.

  // --- Connection events ---
  broker.on("client", (client: any) => {
    const id = client?.id ?? "unknown";
    connectedClients.add(id);
    log(`[MQTT] client connected: ${id} from ${remoteOf(client)} (total: ${connectedClients.size})`);
    // Clear the home-screen badge when a real PAILot app connects: resets the
    // in-memory counter AND sends a silent push so iOS repaints the icon to 0.
    if (id.startsWith("pailot")) {
      import("../../apns/client.js").then(m => m.sendBadgeClear()).catch(() => {});
    }
  });

  broker.on("clientDisconnect", (client: any) => {
    const id = client?.id ?? "unknown";
    connectedClients.delete(id);
    log(`[MQTT] client disconnected: ${id} from ${remoteOf(client)} (total: ${connectedClients.size})`);
  });

  broker.on("clientError", (client: any, err: Error) => {
    log(`[MQTT] client error (${client?.id ?? "unknown"} from ${remoteOf(client)}): ${err.message}`);
  });

  // --- Start TLS server ---
  const tlsCreds = ensureTlsCert();
  if (tlsCreds) {
    mqttServer = createTlsServer({ key: tlsCreds.key, cert: tlsCreds.cert }, broker.handle) as unknown as Server;
    log("[MQTT] TLS enabled");
  } else {
    // Fallback: plain TCP if TLS setup fails (openssl not available, etc.)
    log("[MQTT] WARNING: TLS setup failed — falling back to plain TCP (not recommended)");
    const { createServer: createTcpServer } = await import("node:net");
    mqttServer = createTcpServer(broker.handle);
  }

  mqttServer.on("error", (err: Error) => {
    log(`[MQTT] server error: ${err.message}`);
  });

  const onListening = async () => {
    log(`[MQTT] broker listening on port ${MQTT_PORT}${MQTT_TOKEN ? " (auth enabled)" : " (no auth)"}${tlsCreds ? " [TLS]" : " [PLAIN TCP]"}`);

    // Start loopback MQTT client for server-side publishing.
    // broker.publish() doesn't deliver to MQTT protocol clients in aedes 1.0.x.
    try {
      const mqtt = await import("mqtt");
      const connectOpts: Record<string, unknown> = {
        clientId: "aibroker-loopback",
        clean: true,
        connectTimeout: 3000,
      };
      if (MQTT_TOKEN) {
        connectOpts.username = "pailot";
        connectOpts.password = MQTT_TOKEN;
      }
      const protocol = tlsCreds ? "mqtts" : "mqtt";
      if (tlsCreds) connectOpts.rejectUnauthorized = false;
      loopbackClient = mqtt.connect(`${protocol}://127.0.0.1:${MQTT_PORT}`, connectOpts);
      loopbackClient.on("connect", () => {
        loopbackReady = true;
        log("[MQTT] loopback client connected");
      });
      loopbackClient.on("error", (err: Error) => log(`[MQTT] loopback error: ${err.message}`));
      loopbackClient.on("close", () => { loopbackReady = false; });
    } catch (err) {
      log(`[MQTT] loopback client failed: ${err instanceof Error ? err.message : err}`);
    }

    // Publish initial "ready" status — delay for loopback to connect
    setTimeout(() => mqttPublishStatus("ready", version), 500);

    // Clear any stale retained screenshot from previous versions.
    // Retained screenshots cause iOS clients to drop the TLS connection
    // immediately on subscribe due to the large payload.
    setTimeout(() => {
      if (loopbackClient && loopbackReady) {
        loopbackClient.publish("pailot/out", "", { qos: 0, retain: true });
        log("[MQTT] cleared retained pailot/out (screenshot purge)");
      }
    }, 700);

    // Advertise via Bonjour/mDNS so PAILot app can auto-discover on any shared network
    hubPort = MQTT_PORT;
    hubTls = !!tlsCreds;
    hubVersion = version ?? "";
    const adv = { port: MQTT_PORT, tls: !!tlsCreds, version: hubVersion, hubId: hostname() };
    startAdvertising(adv);
    stopAddressWatch?.();
    stopAddressWatch = watchAddresses(() => {
      log("[MQTT] local addresses changed, re-announcing");
      mqttPublishStatus("ready", hubVersion);
      startAdvertising(adv);
    });
  };
  if (bindHost) mqttServer.listen(MQTT_PORT, bindHost, onListening);
  else mqttServer.listen(MQTT_PORT, onListening);
}

/**
 * Stop the MQTT broker and TCP server.
 */
export function stopMqttBroker(): void {
  if (loopbackClient) {
    try { loopbackClient.end(true); } catch { /* ignore */ }
    loopbackClient = null;
    loopbackReady = false;
  }
  stopAddressWatch?.();
  stopAddressWatch = null;
  stopAdvertising();
  if (broker) {
    // Publish shutting_down before closing
    mqttPublishStatus("shutting_down");

    broker.close(() => {
      log("[MQTT] broker closed");
    });
    broker = null;
  }
  if (mqttServer) {
    mqttServer.close();
    mqttServer = null;
  }
}

/** Returns true if the MQTT broker is running. */
export function isMqttRunning(): boolean {
  return broker !== null;
}
