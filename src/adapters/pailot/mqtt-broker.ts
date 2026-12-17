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

import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { log } from "../../core/log.js";
import { enqueue } from "./message-queue.js";
import { listLocalAddresses, startAdvertising, stopAdvertising, watchAddresses } from "./hub-discovery.js";
import type { MqttBackend, MqttBackendHooks } from "./mqtt-backend.js";
import { createAedesBackend } from "./mqtt-backend-aedes.js";

export type PailotBrokerKind = "aedes" | "nats";

/**
 * Which backend serves the app: key `pailot.broker` in ~/.aibroker/config.json.
 * Anything but "nats" (missing key, missing or invalid file) is "aedes".
 */
export function loadPailotBroker(path: string = join(homedir(), ".aibroker", "config.json")): PailotBrokerKind {
  try {
    const v = (JSON.parse(readFileSync(path, "utf8")) as { pailot?: { broker?: unknown } }).pailot?.broker;
    return v === "nats" ? "nats" : "aedes";
  } catch { return "aedes"; }
}

// --- State ---

let backend: MqttBackend | null = null;
let stopAddressWatch: (() => void) | null = null;
let hubPort = 0;
let hubTls = false;
let hubVersion = "";

/** Returns the number of currently connected MQTT clients. */
export function getMqttClientCount(): number {
  return backend?.clientIds().length ?? 0;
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
  for (const id of backend?.clientIds() ?? []) if (id.startsWith("pailot")) n++;
  return n;
}

/** Test hook: the active backend name, or null when none runs. */
export function mqttBackendName(): string | null {
  return backend?.name ?? null;
}

/** Returns "ip:port" for a connected client, or "unknown" if unavailable. */
function remoteOf(client: any): string {
  const addr = client?.conn?.remoteAddress;
  if (!addr) return "unknown";
  const ip = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  const port = client?.conn?.remotePort;
  return port ? `${ip}:${port}` : ip;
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
  if (!backend) { log(`[MQTT] publish skipped (no broker): ${topic}`); return; }
  log(`[MQTT] → ${topic} (${json.length} bytes)`);
  backend.publish(topic, json, { qos: opts?.qos ?? 1, retain: opts?.retain ?? false });
}

/** Publish a text message to a session output topic. */
export function mqttPublishText(sessionId: string, content: string, messageId?: string, flags?: { meeting?: boolean; meetingId?: string }): { msgId: string; seq: number } {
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

const hooks: MqttBackendHooks = {
  inbound: (packet, client) => handleInboundPublish(packet, client),
  clientChanged(id, connected, remote, total) {
    if (connected) {
      log(`[MQTT] client connected: ${id} from ${remote} (total: ${total})`);
      // Clear the home-screen badge when a real PAILot app connects: resets the
      // in-memory counter AND sends a silent push so iOS repaints the icon to 0.
      if (id.startsWith("pailot")) {
        import("../../apns/client.js").then(m => m.sendBadgeClear()).catch(() => {});
      }
    } else {
      log(`[MQTT] client disconnected: ${id} from ${remote} (total: ${total})`);
    }
  },
};

/** Listener (pid + command) on a TCP port, via lsof; null when unknown. */
export function findPortHolder(port: number): { pid: string; command: string } | null {
  try {
    const r = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { encoding: "utf8" });
    const out = r.stdout ?? "";
    const pid = /^p(\d+)/m.exec(out)?.[1];
    const command = /^c(.+)$/m.exec(out)?.[1];
    return pid ? { pid, command: command ?? "?" } : null;
  } catch { return null; }
}

export const BIND_RETRY_MS = 10_000;

export interface AedesRetryDeps {
  create: () => MqttBackend;
  holder: (port: number) => { pid: string; command: string } | null;
  wait: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

/**
 * Start aedes. On EADDRINUSE log the port holder and retry every 10 s (a
 * stray nats-server at boot must not disable the broker for the daemon's
 * lifetime); any other failure disables the broker.
 */
export async function startAedesRetrying(
  startOpts: { port: number; token?: string; bindHost?: string; version?: string },
  kind: PailotBrokerKind,
  deps: AedesRetryDeps = {
    create: () => createAedesBackend(mqttCredentialsValid),
    holder: findPortHolder,
    wait: (ms) => new Promise(r => setTimeout(r, ms)),
  },
): Promise<MqttBackend | null> {
  for (let attempt = 1; ; attempt++) {
    const aedes = deps.create();
    try { await aedes.start(startOpts, hooks); return aedes; }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      aedes.stop();
      if (!/EADDRINUSE/.test(msg)) {
        log(`[MQTT] aedes not available — MQTT broker disabled: ${msg}`);
        return null;
      }
      const h = deps.holder(startOpts.port);
      log(`[MQTT] port ${startOpts.port} in use by ${h ? `pid ${h.pid} (${h.command})` : "unknown process"}: ${msg}`);
      if (h && /nats-server/.test(h.command) && kind !== "nats") {
        log("[MQTT] NATS holds the PAILot port; run `aibroker nats stop`");
      }
      if (deps.maxAttempts && attempt >= deps.maxAttempts) return null;
      log(`[MQTT] retrying bind in ${BIND_RETRY_MS / 1000}s`);
      await deps.wait(BIND_RETRY_MS);
    }
  }
}

/**
 * Start the PAILot MQTT broker on the backend chosen by pailot.broker in
 * config.json (aedes by default). A nats backend that cannot start falls back
 * to aedes so the app is never left without a broker.
 * @param version — daemon version string for status messages
 */
export async function startMqttBroker(version?: string): Promise<void> {
  const MQTT_PORT = parseInt(process.env.MQTT_PORT ?? process.env.PAILOT_PORT ?? "8765", 10);
  const MQTT_TOKEN = process.env.MQTT_TOKEN;
  const bindHost = resolveMqttBindHost(MQTT_TOKEN, process.env.MQTT_BIND);
  log(`[MQTT] bind host: ${bindHost ?? "all interfaces"}`);
  if (!MQTT_TOKEN) log("[MQTT] no MQTT_TOKEN: unauthenticated broker on all interfaces (TLS); set MQTT_TOKEN to require auth");
  const startOpts = { port: MQTT_PORT, token: MQTT_TOKEN, bindHost, version };

  const kind = loadPailotBroker();
  log(`[MQTT] broker backend: ${kind}`);
  let chosen: MqttBackend | null = null;
  if (kind === "nats") {
    const { createNatsBackend } = await import("./mqtt-backend-nats.js");
    const nats = createNatsBackend();
    try { await nats.start(startOpts, hooks); chosen = nats; }
    catch (err) {
      log(`[MQTT] !!! nats backend failed to start (${err instanceof Error ? err.message : err}) — FALLING BACK to aedes`);
      nats.stop();
    }
  }
  if (!chosen) {
    chosen = await startAedesRetrying(startOpts, kind);
    if (!chosen) return;
  }
  backend = chosen;

  // Publish initial "ready" status — delay for loopback to connect
  setTimeout(() => mqttPublishStatus("ready", version), 500);

  // Clear any stale retained screenshot from previous versions.
  // Retained screenshots cause iOS clients to drop the TLS connection
  // immediately on subscribe due to the large payload.
  setTimeout(() => {
    if (backend?.loopbackReady()) {
      backend.publish("pailot/out", "", { qos: 0, retain: true });
      log("[MQTT] cleared retained pailot/out (screenshot purge)");
    }
  }, 700);

  // Advertise via Bonjour/mDNS so PAILot app can auto-discover on any shared network
  hubPort = MQTT_PORT;
  hubTls = chosen.tls();
  hubVersion = version ?? "";
  const adv = { port: MQTT_PORT, tls: hubTls, version: hubVersion, hubId: hostname() };
  startAdvertising(adv);
  stopAddressWatch?.();
  stopAddressWatch = watchAddresses(() => {
    log("[MQTT] local addresses changed, re-announcing");
    mqttPublishStatus("ready", hubVersion);
    startAdvertising(adv);
  });
}

/**
 * Stop the MQTT broker.
 */
export function stopMqttBroker(): void {
  stopAddressWatch?.();
  stopAddressWatch = null;
  stopAdvertising();
  if (backend) {
    // Publish shutting_down before closing
    mqttPublishStatus("shutting_down");
    const b = backend;
    backend = null;
    // Give the loopback publish a moment to flush before tearing down.
    b.stop();
  }
}

/** Returns true if the MQTT broker is running. */
export function isMqttRunning(): boolean {
  return backend !== null;
}
