/**
 * adapters/pailot/gateway.ts — Gateway for PAILot app connections (MQTT + legacy WS).
 *
 * Runs alongside any transport's watcher (Whazaa, Telex, etc.). When the
 * PAILot iOS app connects via MQTT, incoming messages are routed through
 * the same handleMessage() path as the transport's native messages. Outbound
 * messages from Claude are broadcast to all connected clients.
 *
 * The gateway also supports structured commands (sessions, screenshot,
 * navigation keys) so the app can interact with the watcher without
 * going through text-based slash commands.
 *
 * Messages are persisted to disk via message-queue.ts so they survive daemon
 * restarts. The app requests catch_up with its lastSeq on reconnect.
 */

import { WebSocketServer, WebSocket } from "ws";
import { join } from "node:path";
import { writeFileSync, readFileSync, existsSync, unlinkSync, appendFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir, homedir } from "node:os";

const DEBUG_LOG = process.env.PAILOT_DEBUG ? "/tmp/pailot-ws-debug.log" : null;
function dbg(msg: string): void {
  if (DEBUG_LOG) appendPrivate(DEBUG_LOG, `[${new Date().toISOString()}] ${msg}\n`);
}
import { transcribeFile, SttAudioError, noSpeechReply } from "../../core/stt.js";
import { randomUUID } from "node:crypto";
import { appendPrivate } from "../../core/private-file.js";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { log } from "../../core/log.js";
import { successorOf } from "../../core/session-history.js";
import { WHISPER_MODEL } from "../kokoro/media.js";
import { resolveWhisperBin, resolveFfmpegBin, resolveBin } from "../../core/bins.js";
import {
  setMessageSource,
  activeItermSessionId,
  setActiveItermSessionId,
  lastRoutedSessionId,
  setLastRoutedSessionId,
  getAibpBridge,
  claudeSessionOfId,
  liveSessionFor,
} from "../../core/state.js";
import { setItermSessionVar, setItermTabName, setItermBadge, autoTabName, createClaudeSession, killSession } from "../iterm/sessions.js";
import { withChannelFlag } from "../../core/claude-launch.js";
import { listPaiProjects, launchPaiProject } from "../../daemon/pai-projects.js";
import { runItermJxa, withSessionJxa, sendKeystrokeToSession, sendEscapeSequenceToSession, invalidateSnapshotCache, isClaudeRunningInSession, watchDevChannelsDialog } from "../iterm/core.js";
import { pasteTextIntoSession, snapshotAllSessions, typeIntoSession } from "../../transport/sync-facade.js";
import { hybridManager } from "../../core/hybrid.js";
import {
  mqttPublishText,
  mqttPublishVoice,
  mqttPublishImage,
  mqttPublishReplay,
  mqttPublishTyping,
  mqttPublishScreenshot,
  mqttPublishSessions,
  mqttPublishTranscript,
  mqttPublishStatus as mqttPubStatus,
  mqttPublishControl,
  isMqttRunning,
  getMqttClientCount,
  getMqttAppClientCount,
} from "./mqtt-broker.js";
import { handleRouterCommand, proxyRouterPage } from "./router-proxy.js";
import { sendPush as apnsSendPush } from "../../apns/client.js";
import { cachePushAudio, isPushAudioEnabled, getPushAudioPort } from "./push-audio-server.js";
import { readAttachment, withNote, type AttachmentRef, getAfter as mqGetAfter, getLatestSeq as mqGetLatestSeq, enqueue as mqEnqueue, isContentType as mqIsContentType } from "./message-queue.js";
import { addTrace } from "../../daemon/trace-log.js";
import { getAllPersistentSessionNames, getPersistentSessionName, lookupPersistentName, setPersistentSessionName } from "../../core/persistence.js";
import { claimItermSessionName } from "../../daemon/session-naming.js";
import { discoverLiveSessions, isClaudeRelated, listedLiveIds, resumableSessionsForDir } from "../../core/session-discovery.js";
import { resolveLaunchDir } from "../../core/launch-dir.js";

/**
 * Enrich snapshots with paiName from the persistent JSON store.
 *
 * Now an alias for the shared discovery in core: this used to be one of two
 * implementations, and the copy the channel commands could not reach is how a
 * WhatsApp session list came to disagree with the MCP one.
 */
const enrichedSnapshots = discoverLiveSessions;

const WS_PORT = parseInt(process.env.PAILOT_PORT ?? "8765", 10);

/** Session data sent to PAILot app */
interface WsSession {
  index: number;
  name: string;
  type: "claude" | "terminal";
  kind: "api" | "visual";
  isActive: boolean;
  id: string;
  /**
   * A session that is not open in a tab but can be resumed there (its recorded
   * project directory matches a directory the client searched). The tray renders
   * these as resumable rows; without them a folder search offers only a fresh
   * launch and hides the earlier session that already worked there.
   */
  resumable?: boolean;
}

// --- State ---

let wss: WebSocketServer | null = null;
const clients = new Set<WebSocket>();

/** Maps PAILot session ID → iTerm session ID for explicit reply routing.
 *  When PAILot sends a message tagged with sessionId, we record it here so
 *  outbound replies go back tagged with the same sessionId — regardless of
 *  which iTerm tab happens to be focused on the Mac at response time.
 */
const pailotReplyMap = new Map<string, string>();

/** The session that last sent something to PAILot: where an unknown id's text goes. */
let lastOutboundSessionId: string | undefined;

/**
 * Where a text for a dead, unrecorded session id goes: the live session that
 * last sent to PAILot, else the active one, else the newest live one.
 */
export function fallbackLiveSession<T extends { backendSessionId: string; createdAt: number }>(
  live: T[],
  activeId?: string,
): { session: T; rule: string } | undefined {
  const by = (id?: string) => (id ? live.find(s => s.backendSessionId === id) : undefined);
  const sender = by(lastOutboundSessionId);
  if (sender) return { session: sender, rule: "last sender to PAILot" };
  const active = by(activeId);
  if (active) return { session: active, rule: "active session" };
  const newest = [...live].sort((a, b) => b.createdAt - a.createdAt)[0];
  return newest && { session: newest, rule: "newest live session" };
}
/** Track which session each WebSocket client is currently viewing.
 *  Messages tagged with a different sessionId are NOT delivered to that client.
 *  This prevents cross-session content bleed in multi-session PAILot views.
 */
const clientActiveSession = new Map<WebSocket, string>();
/** Track when each client last proved it's alive (pong, message, or connect). */
const clientLastActive = new Map<WebSocket, number>();
/** Consider a client "alive" if it responded within this window. */
const CLIENT_ALIVE_THRESHOLD = 90_000; // 90s (3x the 30s heartbeat)

// --- Sequence-based message log ---
// Every broadcast message gets a monotonic sequence number. The log is a circular
// buffer of the last N messages. Clients track their lastSeq and request catch_up
// on connect or foreground resume. This replaces the old outbox system entirely —
// no per-client state, fully idempotent, works regardless of reconnection path.
const MESSAGE_LOG_SIZE = 200;
// nextSeq for in-memory log is lazily synced from persistent queue on first use
let nextSeq = 1;
let nextSeqSynced = false;

interface LogEntry {
  seq: number;
  msg: Record<string, unknown>;
  timestamp: number;
}
const messageLog: LogEntry[] = [];

/** Append a message to the in-memory log with a sequence number. Returns the seq (0 for ephemeral).
 *  Content messages (text, voice, image) are persisted to the disk queue via mqtt-broker's enqueue.
 *  The in-memory log handles non-content messages (catch_up responses, screenshots, transcripts)
 *  that don't survive restarts but are useful during the current daemon lifetime.
 */
function appendToLog(msg: Record<string, unknown>): number {
  // Sync in-memory nextSeq from persistent queue on first call
  if (!nextSeqSynced) {
    nextSeqSynced = true;
    const latestPersisted = mqGetLatestSeq();
    if (latestPersisted >= nextSeq) {
      nextSeq = latestPersisted + 1;
    }
  }

  const type = msg.type as string;
  // Don't log ephemeral/meta messages
  if (type === "typing" || type === "pong" || type === "sessions"
    || type === "session_switched" || type === "unread" || type === "status") return 0;

  // Content messages already have a seq from the persistent queue (assigned in mqttPublish*)
  // Just add them to the in-memory log for WS catch_up during this daemon lifetime
  if (msg.seq && typeof msg.seq === "number") {
    const seq = msg.seq as number;
    messageLog.push({ seq, msg, timestamp: Date.now() });
    if (messageLog.length > MESSAGE_LOG_SIZE) messageLog.shift();
    if (seq >= nextSeq) nextSeq = seq + 1;
    return seq;
  }

  // Non-content messages get an in-memory seq (not persisted)
  const seq = nextSeq++;
  messageLog.push({ seq, msg: { ...msg, seq }, timestamp: Date.now() });
  if (messageLog.length > MESSAGE_LOG_SIZE) messageLog.shift();
  return seq;
}

/** Return all log entries with seq > afterSeq, optionally filtered by session. */
function getMessagesAfter(afterSeq: number, sessionId?: string): LogEntry[] {
  return messageLog.filter(e => {
    if (e.seq <= afterSeq) return false;
    // Session filter: if client has a session and message has a different one, skip
    const msgSession = e.msg.sessionId as string | undefined;
    if (sessionId && msgSession && msgSession !== sessionId) return false;
    return true;
  });
}

/**
 * A ceiling on ONE message inside a catch-up.
 *
 * The total cap below cannot do this job alone: it always admits the first
 * message whatever its size, because a cap that can return nothing is worse
 * than no cap. So a single enormous message walks straight through it. That is
 * not hypothetical — a catch-up reply of 203,179,518 bytes went out over MQTT,
 * and anything of that order kills the connection carrying it.
 *
 * Above this size a message keeps its shape and loses its payload: the phone
 * learns that an image was there and can ask for it, which is the part that
 * matters for reading back a conversation.
 */
const ONE_MESSAGE_MAX_BYTES = 256 * 1024;

/** A ceiling on the whole reply. See buildCatchUp for why both exist. */
const CATCH_UP_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Spilled attachments handed back after a catch-up, as separate live messages.
 * Bounded in count and total bytes so a long absence cannot rebuild the reply
 * that once reached 194 MB; older images beyond the bound stay placeholders.
 */
const REPLAY_MAX_IMAGES = 10;
const REPLAY_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Captions the app treats as Navigate-screen screenshots and keeps out of the
 * chat. The progress text used to be listed here too, but this set is only
 * consulted for image captions — a stored text message named the same way was
 * never silenced by it, which is how "Capturing screenshot..." filled every
 * device's chat. The hub no longer sends that text at all (daemon/screenshot.ts
 * now signals progress with an ephemeral typing indicator).
 */
const SILENT_CAPTIONS = new Set(["Screenshot"]);

/**
 * Make a catch-up batch a phone can actually receive.
 *
 * THE FAILURE THIS PREVENTS IS SELF-SUSTAINING, which is what makes it worth a
 * shared function rather than a check at each call site. The client asks from
 * its last sequence; if the reply is too big to take, the socket dies partway;
 * the client reconnects and asks from the SAME sequence, because it never
 * finished; and it is handed the identical payload again. Observed as a loop of
 * connect, 172 KB reply, ECONNRESET three seconds later, repeat — for as long
 * as the phone was on the network.
 *
 * Both transports go through here. The cap used to live only on the WebSocket
 * path, which was the one being retired; the MQTT path that replaced it had
 * none, so the protection stayed with the transport nobody used any more. A
 * limit that lives on one of two paths is a limit that will be discovered by
 * the path it is missing from.
 *
 * Trimming takes the newest first: if not everything fits, the recent end is
 * what keeps a conversation coherent.
 */
export function buildCatchUp(missed: Array<{ payload: Record<string, unknown> }>): {
  messages: Record<string, unknown>[];
  bytes: number;
  withheld: number;
  lightened: number;
  /** Full image messages to publish live after the reply, oldest first. */
  replays: Record<string, unknown>[];
} {
  const messages: Record<string, unknown>[] = [];
  const replays: Record<string, unknown>[] = [];
  let bytes = 0;
  let withheld = 0;
  let lightened = 0;
  let replayBytes = 0;

  for (let i = missed.length - 1; i >= 0; i--) {
    const p: Record<string, unknown> = { ...missed[i].payload };

    // A spilled attachment is delivered as its own live message (same msgId and
    // seq as the original, so the app's dedup shows it exactly once) and the
    // message leaves the reply — otherwise the app would show a placeholder AND
    // the image. Past the bounds, or with the file gone, it stays a placeholder.
    const ref = p.attachment as AttachmentRef | undefined;
    delete p.attachment;
    if (ref) {
      if (replays.length < REPLAY_MAX_IMAGES && replayBytes + ref.bytes <= REPLAY_MAX_BYTES) {
        const data = readAttachment(ref);
        if (data !== undefined) {
          const caption = p.caption;
          replays.unshift({
            ...p,
            [ref.field]: data,
            caption: typeof caption === "string" && SILENT_CAPTIONS.has(caption) ? `${caption} (missed)` : caption,
          });
          replayBytes += ref.bytes;
          continue;
        }
      }
      p.omitted = ref.field;
      p.caption = withNote(p.caption);
    }

    // Audio never survives a replay: it is large, and the transcript carries
    // what the message meant. Downgrading to text says so honestly rather than
    // sending a voice note that cannot be played.
    if (p.type === "voice" && p.audioBase64) {
      delete p.audioBase64;
      if (!p.content && p.transcript) p.content = p.transcript;
      p.type = "text";
    }

    let size = JSON.stringify(p)?.length ?? 0;
    if (size > ONE_MESSAGE_MAX_BYTES) {
      // Keep the message, drop the weight. `omitted` is what lets the app say
      // "an image was here" instead of showing a gap it cannot explain.
      for (const field of ["imageBase64", "data"]) {
        if (p[field] !== undefined) {
          delete p[field];
          p.omitted = field;
        }
      }
      // An attachment with nothing written on it would otherwise disappear:
      // the app drops a message with neither text nor image, so a stripped,
      // uncaptioned picture leaves no trace at all. Giving it words keeps it
      // in the history, and does so through a path every existing client
      // already renders — which is worth more here than a field they would
      // have to be taught.
      if (p.omitted && !p.content && !p.transcript && !p.caption) {
        p.content = "(an image from this conversation was too large to replay)";
      }
      lightened++;
      size = JSON.stringify(p)?.length ?? 0;
    }

    if (bytes + size > CATCH_UP_MAX_BYTES && messages.length > 0) {
      withheld = i + 1;
      break;
    }
    messages.unshift(p);
    bytes += size;
  }

  return { messages, bytes, withheld, lightened, replays };
}

/** Handle catch_up command: replay missed messages to the client.
 *  Uses the persistent disk queue so messages survive daemon restarts.
 */
function handleCatchUp(ws: WebSocket, args?: Record<string, unknown>): void {
  const lastSeq = typeof args?.lastSeq === "number" ? args.lastSeq : 0;
  const clientSession = clientActiveSession.get(ws);
  const currentSeq = mqGetLatestSeq();

  // Use persistent queue for content messages (survives restarts)
  const missed = mqGetAfter(lastSeq, clientSession);

  if (missed.length === 0) {
    // Still send response so client can update its epoch/seq tracking
    sendTo(ws, { type: "catch_up", messages: [], serverSeq: currentSeq });
    return;
  }

  // A fresh install asks from seq 0, so "everything you missed" is the entire
  // buffer. That is how a phone was handed 117 MB in one reply, wrote it to its
  // local store, and was killed by the watchdog on the next launch — twice,
  // because reinstalling asks from 0 again.
  const { messages: payloads, bytes, withheld: skipped, lightened, replays } = buildCatchUp(missed);
  if (skipped > 0) {
    log(`[PAILot] catch_up: withheld ${skipped} older message(s) — over ${Math.round(CATCH_UP_MAX_BYTES / 1048576)} MB`);
  }
  if (lightened > 0) {
    log(`[PAILot] catch_up: ${lightened} message(s) sent without their attachment — over ${Math.round(ONE_MESSAGE_MAX_BYTES / 1024)} KB each`);
  }

  log(`[PAILot] catch_up: replaying ${payloads.length} messages, ${Math.round(bytes / 1024)} KB (client lastSeq=${lastSeq}, server seq=${currentSeq})`);
  sendTo(ws, {
    type: "catch_up",
    messages: payloads,
    serverSeq: currentSeq,
    // Say when the reply is partial, so "that is all there was" and "that is all
    // you are getting" are not the same silence.
    ...(skipped > 0 ? { truncated: true, withheld: skipped } : {}),
  });
  for (const r of replays) sendTo(ws, r);
}

function isClientAlive(ws: WebSocket): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  const lastActive = clientLastActive.get(ws) ?? 0;
  return (Date.now() - lastActive) < CLIENT_ALIVE_THRESHOLD;
}

// Reference to the screenshot handler — set via setScreenshotHandler()
// to avoid circular imports (screenshot.ts imports from state.ts which
// would create a cycle if we imported it here directly).
let screenshotHandler: ((source?: "whatsapp" | "pailot", sessionId?: string) => Promise<void>) | null = null;

/**
 * Provide the screenshot handler so ws-gateway can trigger screenshots
 * for navigation commands without a circular import.
 */
export function setScreenshotHandler(handler: (source?: "whatsapp" | "pailot", sessionId?: string) => Promise<void>): void {
  screenshotHandler = handler;
}

// --- Structured command handling ---

/**
 * Filter: include only Claude-related sessions.
 * A session qualifies if it has paiName, name contains "claude",
 * or is not at shell prompt (has a process running — likely Claude).
 */
// isClaudeRelated now lives in core/session-discovery.js — see the import above.
// It was duplicated here, which is half of why two session lists could differ.

/** Detect which iTerm2 session is currently focused and sync the hybrid manager to it.
 *  If the client passes activeSessionId, preserve that selection instead of
 *  jumping to whatever iTerm has focused on the Mac.
 */
async function handleSyncCommand(ws: WebSocket, args?: Record<string, unknown>): Promise<void> {
  if (!hybridManager) {
    await handleSessionsCommand(ws);
    return;
  }

  const clientActiveId = typeof args?.activeSessionId === "string" ? args.activeSessionId : undefined;

  // Auto-discover Claude-related iTerm2 tabs so freshly-started daemons can match
  const liveSnapshots = await enrichedSnapshots();
  const liveIds = listedLiveIds(liveSnapshots);
  if (liveSnapshots.length > 0) {
    hybridManager.pruneDeadVisualSessions(liveIds);
  }
  const knownIds = new Set(await (await hybridManager.listAsync()).map(s => s.backendSessionId));
  const seenTabs = new Set<string>();
  for (const snap of liveSnapshots) {
    if (!isClaudeRelated(snap)) continue;
    const displayName = snap.paiName ?? snap.tabTitle ?? snap.name;
    if (seenTabs.has(displayName)) continue;
    seenTabs.add(displayName);
    if (!knownIds.has(snap.id)) {
      hybridManager.registerVisualSession(displayName, "", snap.id);
    }
  }

  // If the client had a session open, try to restore it
  if (clientActiveId) {
    // First pass: check if it was already registered (by auto-discovery above or a prior sync)
    let sessions = await hybridManager.listAsync();
    let idx = sessions.findIndex(s => s.backendSessionId === clientActiveId);

    // Second pass: the session may exist in liveSnapshots but wasn't registered because
    // isClaudeRelated() returned false (e.g. session is at a shell prompt between Claude runs
    // after a daemon restart). Since the client explicitly asked for this session by ID, register
    // it unconditionally if it is still alive in iTerm.
    if (idx < 0 && liveIds.has(clientActiveId)) {
      const snap = liveSnapshots.find(s => s.id === clientActiveId);
      if (snap) {
        const displayName = snap.paiName ?? snap.tabTitle ?? snap.name;
        hybridManager.registerVisualSession(displayName, "", clientActiveId);
        sessions = await hybridManager.listAsync();
        idx = sessions.findIndex(s => s.backendSessionId === clientActiveId);
        log(`[PAILot] sync: force-registered client session "${displayName}" (${clientActiveId.slice(0, 8)}...)`);
      }
    }

    if (idx >= 0) {
      hybridManager.switchToIndex(idx + 1);
      setActiveItermSessionId(clientActiveId);
      setLastRoutedSessionId(clientActiveId);
      clientActiveSession.set(ws, clientActiveId);
      log(`[PAILot] sync: restored client session "${sessions[idx].name}" (${clientActiveId.slice(0, 8)}...)`);
      await handleSessionsCommand(ws);
      return;
    }
    // Client's session no longer exists in iTerm — fall through to iTerm focus
    log(`[PAILot] sync: client session ${clientActiveId.slice(0, 8)}... not found in live iTerm — falling back to focused session`);
  }

  // No client preference (or client's session is gone) — ask iTerm2 which session is focused
  const focusedId = (await runItermJxa(`  try { return app.currentWindow().currentTab().currentSession().id(); } catch (e) { return ""; }`))?.trim() ?? "";

  if (focusedId) {
    // Find this session in the hybrid manager and activate it.
    // If it wasn't registered by the Claude-related filter, register it now since the
    // user is actively looking at it.
    let sessions = await hybridManager.listAsync();
    let idx = sessions.findIndex(s => s.backendSessionId === focusedId);
    if (idx < 0 && liveIds.has(focusedId)) {
      const snap = liveSnapshots.find(s => s.id === focusedId);
      if (snap) {
        const displayName = snap.paiName ?? snap.tabTitle ?? snap.name;
        hybridManager.registerVisualSession(displayName, "", focusedId);
        sessions = await hybridManager.listAsync();
        idx = sessions.findIndex(s => s.backendSessionId === focusedId);
      }
    }
    if (idx >= 0) {
      hybridManager.switchToIndex(idx + 1);
      setActiveItermSessionId(focusedId);
      setLastRoutedSessionId(focusedId);
      clientActiveSession.set(ws, focusedId);
      log(`[PAILot] sync: activated focused session "${sessions[idx].name}" (${focusedId.slice(0, 8)}...)`);
    } else {
      log(`[PAILot] sync: focused session ${focusedId.slice(0, 8)}... not found in live iTerm`);
    }
  }

  // Last resort: if nothing is active yet but we have registered sessions, activate the first one
  if (!hybridManager.activeSession) {
    const sessions = await hybridManager.listAsync();
    if (sessions.length > 0) {
      hybridManager.switchToIndex(1);
      setActiveItermSessionId(sessions[0].backendSessionId);
      setLastRoutedSessionId(sessions[0].backendSessionId);
      clientActiveSession.set(ws, sessions[0].backendSessionId);
      log(`[PAILot] sync: no focused session found — defaulting to first session "${sessions[0].name}"`);
    }
  }

  // Return sessions with updated active state
  await handleSessionsCommand(ws);
}

/**
 * The pane to use for an id PAILot (or a caller) names. A dead pane whose
 * Claude session now runs behind a `claude attach` pane maps to that pane; the
 * snapshot is only read when the session of the id is known.
 */
export async function liveSession(id: string): Promise<string>;
export async function liveSession(id: string | undefined): Promise<string | undefined>;
export async function liveSession(id: string | undefined): Promise<string | undefined> {
  if (!id || !claudeSessionOfId(id)) return id;
  const live = liveSessionFor(id, await snapshotAllSessions());
  if (live !== id) log(`[PAILot] session ${id.slice(0, 8)} is dead — redirected to attach pane ${live.slice(0, 8)}`);
  return live;
}

/**
 * Resolve an id the client holds to a session in the current list.
 *
 * A Claude session or iTerm restart gives the tab a NEW iTerm UUID, so the id
 * the app kept finds nothing. The name survives the restart — it lives in the
 * persistent store — so a stale id is mapped through its chosen name to the
 * live session carrying that name. Returns the 1-based index, or undefined
 * when the id is unknown or its name matches no live session.
 */
function resolveSessionIndexById(sessions: { backendSessionId: string; name: string }[], sessionId: string): number | undefined {
  const direct = sessions.findIndex(s => s.backendSessionId === sessionId);
  if (direct >= 0) return direct + 1;
  const name = getPersistentSessionName(sessionId);
  if (!name) return undefined;
  const byName = sessions.findIndex(s => s.name === name);
  if (byName < 0) return undefined;
  log(`[PAILot] stale session id ${sessionId.slice(0, 8)}... resolved to live session "${name}" (${sessions[byName].backendSessionId.slice(0, 8)}...) via persistent name`);
  return byName + 1;
}

/**
 * A session-not-found reply must resync the client.
 *
 * The app keys its sessions by backendSessionId, which a restart invalidates.
 * An error alone leaves it holding the same stale id forever — every retry
 * misses the same way, which is the "nothing recovers" the operator hit. The
 * fresh sessions list lets the app replace its stale ids.
 */
async function sendSessionNotFoundError(ws: WebSocket, message: string): Promise<void> {
  sendTo(ws, { type: "error", message });
  await handleSessionsCommand(ws);
}

async function handleSessionsCommand(ws: WebSocket, opts: { fresh?: boolean } = {}): Promise<void> {
  if (!hybridManager) {
    sendTo(ws, { type: "sessions", sessions: [] });
    return;
  }

  // Prune visual sessions whose iTerm2 tabs have been closed.
  // ONLY prune if snapshotAllSessions returns results — an empty result
  // likely means AppleScript failed, not that all sessions are gone.
  const liveSnapshots = await discoverLiveSessions(opts);
  if (liveSnapshots.length > 0) {
    const liveIds = listedLiveIds(liveSnapshots);
    hybridManager.pruneDeadVisualSessions(liveIds);
  }

  // Auto-discover Claude-related iTerm2 tabs not yet in the hybrid manager,
  // and sync names of existing sessions from live iTerm state.
  // Deduplicate by tab title — only register first session per tab.
  const knownIds = new Set(await (await hybridManager.listAsync()).map(s => s.backendSessionId));
  const seenTabs = new Set<string>();
  for (const snap of liveSnapshots) {
    if (!isClaudeRelated(snap)) continue;
    const displayName = snap.paiName ?? snap.tabTitle ?? snap.name;
    if (seenTabs.has(displayName)) continue; // skip split panes in same tab
    seenTabs.add(displayName);
    if (!knownIds.has(snap.id)) {
      hybridManager.registerVisualSession(displayName, "", snap.id);
    } else {
      // Sync name from iTerm (handles double-click renames)
      hybridManager.updateName(snap.id, displayName);
    }
  }

  const hybridSessions = await hybridManager.listAsync();
  const active = hybridManager.activeSession;

  const sessions: WsSession[] = hybridSessions.map((s, i) => ({
    index: i + 1,
    name: s.name,
    type: "claude" as const,
    kind: s.kind,
    isActive: active ? s.id === active.id : false,
    id: s.backendSessionId,
  }));

  // Offer earlier sessions that can be RESUMED in the directory the client is
  // looking at, not just a fresh launch of it. A session recorded in a
  // directory but not open in a tab is listed as resumable so the tray shows
  // the operator's existing session for that folder (live 2026-11-24: a search
  // of "~" offered only a new "Home", hiding the Home session that already
  // existed). Home is deliberately not a PAI project, but that must not hide
  // the sessions recorded in it — the persistent store is the record, not the
  // project registry.
  const liveIds = listedLiveIds(liveSnapshots);
  for (const snap of liveSnapshots) {
    if (!snap.cwd) continue;
    for (const r of resumableSessionsForDir(snap.cwd, liveIds)) {
      sessions.push({
        index: sessions.length + 1,
        name: r.name,
        type: "claude" as const,
        kind: "visual",
        isActive: false,
        id: r.id,
        resumable: true,
      });
    }
  }

  const payload = JSON.stringify({ type: "sessions", sessions });
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(payload);
  }

  // MQTT dual-publish session list (retained) — Phase 1
  if (isMqttRunning()) {
    mqttPublishSessions(sessions);
  }
}

async function handleSwitchCommand(ws: WebSocket, args: Record<string, unknown>): Promise<void> {
  const sessionIndex = args.index as number | undefined;
  const sessionId = args.sessionId as string | undefined;
  const newName = args.name as string | undefined;

  if (!hybridManager) {
    sendTo(ws, { type: "error", message: "No session manager" });
    return;
  }

  // Resolve which session to switch to. Prefer sessionId over index: an index
  // shifts when sessions close or are discovered in a different order after a
  // restart, while an id — even a stale one resolved through the persistent
  // name — names the session the user actually picked.
  let targetIndex: number | undefined;
  if (sessionId) {
    targetIndex = resolveSessionIndexById(await hybridManager.listAsync(), sessionId);
  }
  if (!targetIndex && sessionIndex) {
    targetIndex = sessionIndex;
  }

  if (!targetIndex) {
    await sendSessionNotFoundError(ws, "Missing session index or ID");
    return;
  }

  const session = hybridManager.switchToIndex(targetIndex);
  if (!session) {
    await sendSessionNotFoundError(ws, "Session not found — it may have closed.");
    return;
  }

  // For visual sessions, also focus the iTerm2 tab
  if (session.kind === "visual") {
    setActiveItermSessionId(session.backendSessionId);
    await runItermJxa(withSessionJxa(session.backendSessionId, `          aSession.select();\n          return "focused";`));
  }

  if (newName) {
    // Explicit rename: persist, or the daemon's chosen-name re-assert would
    // revert it within a minute. A refused claim (name held by a live session)
    // changes nothing — not the store, not the visuals, not the row's name.
    if (!(await setPersistentSessionName(session.backendSessionId, newName)).ok) {
      sendTo(ws, { type: "error", message: `Name "${newName}" is held by another live session — nothing was changed.` });
      return;
    }
    session.name = newName;
    if (session.kind === "visual") {
      await setItermSessionVar(session.backendSessionId, newName);
      setItermTabName(session.backendSessionId, newName);
      await setItermBadge(session.backendSessionId, newName);
    }
  }

  // Record this as the last routed session so outbound replies go here,
  // regardless of which iTerm tab is focused on the Mac.
  setLastRoutedSessionId(session.backendSessionId);
  clientActiveSession.set(ws, session.backendSessionId);
  sendTo(ws, { type: "session_switched", name: session.name, sessionId: session.backendSessionId });
  log(`[PAILot] switched to ${session.kind} session "${session.name}" (${session.id})`);

  // MQTT dual-publish control response (Phase 1)
  if (isMqttRunning()) {
    mqttPublishControl({ type: "session_switched", sessionId: session.backendSessionId, name: session.name });
  }

  // Auto-drain: replay any messages for the new session that were skipped while
  // the client was viewing a different session. Uses lastSeq=0 which is safe
  // because getMessagesAfter filters by sessionId — only messages for this
  // session are returned. The client deduplicates via seenSeqsRef.
  handleCatchUp(ws, { lastSeq: 0 });
}

async function handleRenameCommand(ws: WebSocket, args: Record<string, unknown>): Promise<void> {
  const sessionId = args.sessionId as string | undefined;
  const name = args.name as string | undefined;

  if (!sessionId || !name || !hybridManager) {
    sendTo(ws, { type: "error", message: "Missing sessionId or name" });
    return;
  }

  // Find the hybrid session by backendSessionId
  const sessions = await hybridManager.listAsync();
  const session = sessions.find(s => s.backendSessionId === sessionId);
  if (session) {
    // Explicit rename: persist like the MQTT rename path does, or the
    // chosen-name re-assert reverts it. A refused claim leaves everything as it
    // was — the live holder keeps the name.
    if (!(await setPersistentSessionName(sessionId, name)).ok) {
      sendTo(ws, { type: "error", message: `Name "${name}" is held by another live session — nothing was changed.` });
      return;
    }
    session.name = name;
    if (session.kind === "visual") {
      await setItermSessionVar(sessionId, name);
      setItermTabName(sessionId, name);
      await setItermBadge(sessionId, name);
    }
  }

  sendTo(ws, { type: "session_renamed", sessionId, name });
  // MQTT dual-publish control response (Phase 1)
  if (isMqttRunning()) {
    mqttPublishControl({ type: "session_renamed", sessionId, name });
  }
  // Send updated sessions list so PAILot refreshes the header
  await handleSessionsCommand(ws);
  log(`[PAILot] renamed session ${sessionId} to "${name}"`);
}

async function handleRemoveCommand(ws: WebSocket, args: Record<string, unknown>): Promise<void> {
  const sessionId = args.sessionId as string | undefined;

  if (!sessionId || !hybridManager) {
    sendTo(ws, { type: "error", message: "Missing sessionId" });
    return;
  }

  // Find session by backendSessionId; a stale id (restart gave the tab a new
  // UUID) resolves through the persistent name before failing.
  const sessions = await hybridManager.listAsync();
  const resolved = resolveSessionIndexById(sessions, sessionId);
  const idx = resolved ? resolved - 1 : -1;
  if (idx < 0) {
    await sendSessionNotFoundError(ws, "Session not found");
    return;
  }

  const target = sessions[idx];
  // Clean exit: send "/exit" to the Claude session so it terminates at the
  // source (works for iTerm and tmux — typeIntoSession routes by id). Once CC
  // exits, the tab/pane is back at a shell and enumeration no longer reports a
  // Claude session, so it drops on its own — no record to "delete" and have
  // rediscovered. If the tab was already closed this is a harmless no-op and the
  // prune in handleSessionsCommand removes the ghost.
  //
  // A tab that never started Claude (a failed launch left it on a bare shell)
  // has nothing to /exit: the guard below must not block removal. Close the tab
  // outright so a re-enumeration cannot resurrect the row.
  const running = target.backendSessionId ? await isClaudeRunningInSession(target.backendSessionId) : false;
  if (target.backendSessionId && running) {
    await typeIntoSession(target.backendSessionId, "/exit");
  }
  const removed = hybridManager.removeByIndex(idx + 1);
  if (removed) {
    log(`[PAILot] ${running ? "exited" : "closed"} ${removed.kind} session "${removed.name}" (${removed.id})`);
  }
  if (target.backendSessionId && !running) {
    try { await killSession(target.backendSessionId); } catch (e) { log(`[PAILot] killSession failed: ${e}`); }
    invalidateSnapshotCache();
  }

  // Send updated session list
  await handleSessionsCommand(ws);
}

/**
 * Guard against the "new" button spawning a burst of tabs. A retained/replayed
 * MQTT command or an app retry can deliver several creates at once; ignore any
 * create within 3s of the last so exactly one session is started.
 */
let lastCreateAt = 0;
function createThrottled(): boolean {
  const now = Date.now();
  if (now - lastCreateAt < 3000) {
    log("[PAILot] create throttled — duplicate within 3s ignored");
    return true;
  }
  lastCreateAt = now;
  return false;
}

/**
 * Poll until an iTerm session is back at a shell prompt (foreground process is no
 * longer node/Claude — atPrompt heuristic), then run cb. Used so a re-home waits
 * for a proper /exit + end-session finalization to finish instead of guessing a
 * fixed delay. Falls through after ~24s so a stuck exit can't hang the tab.
 */
async function whenAtShellPrompt(sessionId: string, cb: () => void, attempts = 30): Promise<void> {
  const snap = (await snapshotAllSessions()).find(s => s.id === sessionId);
  if ((snap && snap.atPrompt) || attempts <= 0) { cb(); return; }
  setTimeout(() => { void whenAtShellPrompt(sessionId, cb, attempts - 1); }, 800);
}

/**
 * Build the shell command to launch Claude in `cwd`, replicating PAI's launcher:
 * `claude --name <name>` sets the session label, and the single initial-prompt
 * arg `$'/Name <name>'` advance-enters the /Name skill (tab + /resume label)
 * — deterministic, no timing. `--dangerously-skip-permissions`
 * so PAILot can drive the session without permission prompts.
 */
function claudeLaunchCommand(cwd: string, name: string): string {
  const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;          // POSIX single-quote
  const ansiC = name.replace(/'/g, "");                                // keep the $'...' simple
  // Double backslash: createClaudeSession embeds this in an AppleScript string
  // literal, which collapses `\\n` → `\n`; zsh's $'...' then turns `\n` into a
  // real newline (unused here: a single queued input).
  const prompt = `$'/Name ${ansiC}'`;
  // PAILot sends the home directory as the literal "~"; single-quoting it
  // stops the shell from expanding it, so expand before quoting (core/launch-dir).
  const dir = resolveLaunchDir(cwd);
  return withChannelFlag(`cd ${sq(dir)} && claude --name ${sq(name)} --dangerously-skip-permissions ${prompt}`);
}

async function handleCreateCommand(ws: WebSocket, args: Record<string, unknown> = {}): Promise<void> {
  const projectName = args.project as string | undefined;
  const path = args.path as string | undefined;
  const requestedName = typeof args.name === "string" ? args.name.trim() : "";

  // PAI project launch — async path
  if (projectName) {
    handleCreateFromProject(ws, projectName);
    return;
  }

  if (createThrottled()) { await handleSessionsCommand(ws); return; }

  // Launch via clc (the user's launcher: pins model + skip-perms so PAILot can
  // drive the session without a permission prompt). cd into path first if given.
  // A literal "~" from PAILot is expanded before quoting, and a directory that
  // does not exist is refused instead of opening a tab that fails on `cd`.
  let command = "clc";
  let fallbackName = "Claude";
  if (path) {
    let dir: string;
    try {
      dir = resolveLaunchDir(path);
    } catch (err) {
      sendTo(ws, { type: "error", message: err instanceof Error ? err.message : String(err) });
      return;
    }
    command = `cd ${dir.replace(/"/g, '\\"')} && clc`;
    fallbackName = dir.split("/").filter(Boolean).pop() ?? "Claude";
  }

  const sessionId = await createClaudeSession(command);
  if (!sessionId) {
    sendTo(ws, { type: "error", message: "Failed to create new session" });
    return;
  }

  // createClaudeSession can be handed a reused live tab; a generated name
  // must not displace a chosen one there.
  const name = requestedName || autoTabName(sessionId, fallbackName);

  await setItermSessionVar(sessionId, name);
  setItermTabName(sessionId, name);
  await setItermBadge(sessionId, name);

  if (hybridManager) {
    hybridManager.registerVisualSession(name, "", sessionId);
    const sessions = await hybridManager.listAsync();
    const idx = sessions.findIndex(s => s.backendSessionId === sessionId);
    if (idx >= 0) {
      hybridManager.switchToIndex(idx + 1);
      setActiveItermSessionId(sessionId);
      setLastRoutedSessionId(sessionId);
    }
  }

  log(`[PAILot] created new session "${name}" (${sessionId.slice(0, 8)}...)`);
  sendTo(ws, { type: "session_switched", name, sessionId });
  await handleSessionsCommand(ws);
}

async function handleCreateFromProject(ws: WebSocket, projectName: string): Promise<void> {
  try {
    const { itermSessionId } = await launchPaiProject(projectName);
    const displayName = projectName;

    if (hybridManager) {
      hybridManager.registerVisualSession(displayName, "", itermSessionId);
      const sessions = await hybridManager.listAsync();
      const idx = sessions.findIndex(s => s.backendSessionId === itermSessionId);
      if (idx >= 0) {
        hybridManager.switchToIndex(idx + 1);
        setActiveItermSessionId(itermSessionId);
      }
    }

    log(`[PAILot] launched PAI project "${projectName}" (${itermSessionId.slice(0, 8)}...)`);
    sendTo(ws, { type: "session_switched", name: displayName, sessionId: itermSessionId });
    await handleSessionsCommand(ws);
  } catch (err) {
    log(`[PAILot] project launch failed: ${err}`);
    sendTo(ws, { type: "error", message: `Failed to launch project: ${err instanceof Error ? err.message : String(err)}` });
  }
}

async function handleProjectsCommand(ws: WebSocket): Promise<void> {
  try {
    const projects = await listPaiProjects(true);
    const list = projects.map(p => ({
      name: p.displayName || p.name,
      slug: p.slug,
      path: p.rootPath,
      sessions: p.sessionCount,
    }));
    sendTo(ws, { type: "projects", projects: list });
  } catch (err) {
    log(`[PAILot] projects list failed: ${err}`);
    sendTo(ws, { type: "projects", projects: [] });
  }
}

async function handleNavCommand(ws: WebSocket, args: Record<string, unknown>): Promise<void> {
  const key = args.key as string | undefined;
  if (!key) return;

  // Guard: nav commands only work with visual sessions
  if (hybridManager?.activeSession?.kind === "api") {
    sendTo(ws, { type: "error", message: "Keyboard commands need a visual session." });
    return;
  }

  const targetSession = activeItermSessionId;
  if (!targetSession) {
    sendTo(ws, { type: "error", message: "No active session" });
    return;
  }

  // Map key names to actions
  // sendKeystrokeToSession takes ASCII code: 13=enter, 9=tab, 27=escape
  // sendEscapeSequenceToSession takes ANSI direction char: A=up, B=down, C=right, D=left
  const keyMap: Record<string, () => Promise<unknown>> = {
    // Arrow keys (descriptive names)
    up: () => sendEscapeSequenceToSession(targetSession, "A"),
    down: () => sendEscapeSequenceToSession(targetSession, "B"),
    left: () => sendEscapeSequenceToSession(targetSession, "D"),
    right: () => sendEscapeSequenceToSession(targetSession, "C"),
    // Vim-style arrow keys (Flutter nav screen sends these)
    k: () => sendEscapeSequenceToSession(targetSession, "A"),
    j: () => sendEscapeSequenceToSession(targetSession, "B"),
    h: () => sendEscapeSequenceToSession(targetSession, "D"),
    l: () => sendEscapeSequenceToSession(targetSession, "C"),
    // Action keys
    enter: () => sendKeystrokeToSession(targetSession, 13),
    Return: () => sendKeystrokeToSession(targetSession, 13),
    tab: () => sendKeystrokeToSession(targetSession, 9),
    Tab: () => sendKeystrokeToSession(targetSession, 9),
    escape: () => sendKeystrokeToSession(targetSession, 27),
    Escape: () => sendKeystrokeToSession(targetSession, 27),
    "ctrl-c": async () => {
      // Send Ctrl+C (ETX, ASCII 3)
      await runItermJxa(withSessionJxa(targetSession, `          aSession.write({ text: String.fromCharCode(3), newline: false });\n          return "ok";`));
    },
    "ctrl+c": async () => {
      await runItermJxa(withSessionJxa(targetSession, `          aSession.write({ text: String.fromCharCode(3), newline: false });\n          return "ok";`));
    },
  };

  const action = keyMap[key];
  if (action) {
    await action();
  } else {
    // Send each character individually (vi keys like "dd" need separate keystrokes)
    for (const ch of key) {
      await pasteTextIntoSession(targetSession, ch);
    }
  }
  log(`[PAILot] nav: sent ${key} to session ${targetSession.slice(0, 8)}...`);

  // Auto-screenshot after navigation key with a brief delay for render
  if (screenshotHandler) {
    await new Promise((r) => setTimeout(r, 600));
    await triggerScreenshotForPailot();
  }
}

async function triggerScreenshotForPailot(sessionId?: string): Promise<void> {
  if (!screenshotHandler) return;
  await screenshotHandler("pailot", sessionId);
}

// --- Helpers ---

function sendTo(ws: WebSocket, msg: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function broadcast(msg: Record<string, unknown>, direct?: boolean): void {
  // MQTT dual-publish typing indicators (Phase 1)
  // Other message types are published by their specific broadcast* functions.
  if (isMqttRunning() && msg.type === "typing") {
    const sid = msg.sessionId as string | undefined;
    if (sid) mqttPublishTyping(sid, !!msg.typing);
  }

  // Append to message log FIRST — every non-ephemeral message gets a seq number.
  // Clients that miss it will catch up via the catch_up command.
  const seq = appendToLog(msg);
  if (seq > 0) msg = { ...msg, seq };

  // Session filtering: if the message carries a sessionId, only deliver to
  // clients viewing that session. This prevents cross-session content bleed.
  // When a message is gated, notify live clients so they can show an unread badge.
  // Exception: "direct" messages (explicit pailot_send replies) bypass the gate —
  // the user expects to see responses from any session they interact with.
  const msgSessionId = msg.sessionId as string | undefined;
  let delivered = 0;
  let skippedDead = 0;
  let skippedSession = 0;
  const gatedClients: WebSocket[] = [];
  const payload = JSON.stringify(msg);
  for (const ws of clients) {
    if (!isClientAlive(ws)) { skippedDead++; continue; }
    if (msgSessionId && !direct) {
      const clientSession = clientActiveSession.get(ws);
      if (clientSession && clientSession !== msgSessionId) {
        skippedSession++;
        gatedClients.push(ws);
        continue;
      }
    }
    ws.send(payload);
    delivered++;
  }
  log(`[PAILot] broadcast type=${msg.type} seq=${seq} session=${msgSessionId ?? "none"}: delivered=${delivered} skippedDead=${skippedDead} skippedSession=${skippedSession}${direct ? " DIRECT" : ""}`);
  // Debug: log payload for text messages to diagnose app-side rendering issues
  if (msg.type === "text" && delivered > 0) {
    log(`[PAILot] DEBUG payload: ${payload.slice(0, 200)}`);
  }

  // Notify live clients viewing other sessions about unread messages
  if (delivered === 0 && gatedClients.length > 0 && msg.type !== "typing") {
    const unreadNotification = JSON.stringify({
      type: "unread",
      sessionId: msgSessionId,
    });
    for (const ws of gatedClients) {
      ws.send(unreadNotification);
    }
  }
}

import { createVoiceBatcher } from "./voice-batch.js";
import { getSharedMeetingHandler, isMeetingMessage, type MeetingMessage } from "./meeting.js";

/**
 * Route one inbound meeting_* message (app → hub). Returns a log line, or null
 * for non-meeting types. Replies are text-only (`broadcastText` with
 * `meeting:true` + `meetingId`) — no TTS/voice is ever generated for meetings.
 */
export async function handleMeetingMessage(msg: MeetingMessage): Promise<string | null> {
  if (!isMeetingMessage(msg.type)) return null;
  const handler = getSharedMeetingHandler(
    (sessionId, text) => {
      const bridge = getAibpBridge();
      if (bridge && sessionId) {
        bridge.routeFromMobile(sessionId, text);
      } else {
        setMessageSource("pailot");
        onMessageRef(text, Date.now());
        setMessageSource("whatsapp");
      }
    },
    async (sessionId, text, meetingId) => {
      // Text-only: broadcastText publishes to pailot/out with the flags;
      // broadcastVoice/mqttPublishVoice are never reached for meeting replies.
      await broadcastText(text, sessionId, undefined, { meeting: true, meetingId });
    },
  );
  return handler.handle(msg);
}

/** The transport's handleMessage, captured when the WS gateway starts. */
let onMessageRef: ((text: string, timestamp: number) => void | Promise<void>) = () => {};
// --- Voice message batching ---
// When multiple voice messages arrive within voice batch window, we combine their
// transcripts into a single onMessage call so Claude sees them as one input.

const voiceBatcher = createVoiceBatcher(() => flushVoiceBatch());
let voiceBatchTranscripts: string[] = [];
let voiceBatchOnMessage: ((text: string, timestamp: number) => void | Promise<void>) | null = null;
/** iTerm session ID resolved when the first voice chunk of this batch arrived. */
let voiceBatchSessionId: string = "";

/** Set the voice batch session from external callers (MQTT path). */
export function setVoiceBatchSession(sessionId: string): void {
  if (!voiceBatchSessionId) voiceBatchSessionId = sessionId;
}

function flushVoiceBatch(): void {
  if (voiceBatchTranscripts.length === 0) return;
  const combined = voiceBatchTranscripts.join(" ");
  const handler = voiceBatchOnMessage;
  const batchSession = voiceBatchSessionId;
  voiceBatchTranscripts = [];
  voiceBatchOnMessage = null;
  voiceBatchSessionId = "";

  const routeSession = batchSession || activeItermSessionId;
  log(`[PAILot] Flushing voice batch (${combined.length} chars) → session=${routeSession?.slice(0, 8) ?? "none"} (batch=${batchSession?.slice(0, 8) ?? "none"}, active=${activeItermSessionId?.slice(0, 8) ?? "none"})`);
  if (routeSession) {
    pailotReplyMap.set(routeSession, routeSession);
    setLastRoutedSessionId(routeSession);
  }

  const bridge = getAibpBridge();
  if (bridge && routeSession) {
    bridge.routeFromMobile(routeSession, `[PAILot:voice] ${combined}`);
  } else if (handler) {
    setMessageSource("pailot");
    handler(`[PAILot:voice] ${combined}`, Date.now());
    setMessageSource("whatsapp");
  }
}

// --- Voice transcription for PAILot ---

const execFileAsync = promisify(execFile);

export async function transcribeAndRoute(
  audioBase64: string,
  onMessage: (text: string, timestamp: number) => void | Promise<void>,
  messageId?: string,
): Promise<void> {
  const base = `pailot-voice-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const audioFile = join(tmpdir(), `${base}.m4a`);
  const filesToClean = [
    audioFile,
    join(tmpdir(), `${base}.txt`),
    join(tmpdir(), `${base}.json`),
    join(tmpdir(), `${base}.vtt`),
    join(tmpdir(), `${base}.srt`),
    join(tmpdir(), `${base}.tsv`),
  ];

  try {
    dbg(`transcribeAndRoute: base64 length=${audioBase64.length}`);
    const buffer = Buffer.from(audioBase64, "base64");
    writeFileSync(audioFile, buffer);
    dbg(`Audio saved: ${audioFile} (${buffer.length} bytes)`);
    log(`[PAILot] Voice note saved (${buffer.length} bytes), transcribing...`);

    let transcript = "";
    try {
      const res = await transcribeFile(audioFile);
      transcript = res.text;
      if (res.noSpeech) {
        broadcast({ type: "text", content: noSpeechReply(res.lang) });
        return;
      }
    } catch (err) {
      if (err instanceof SttAudioError) {
        log(`[PAILot] Voice note rejected: ${err.message} (${buffer.length} bytes)`);
        return;
      }
      throw err;
    }
    if (!transcript) {
      log(`[PAILot] Empty transcript`);
      return;
    }

    log(`[PAILot] Transcription: ${transcript.slice(0, 80)}${transcript.length > 80 ? "..." : ""}`);

    // Reflect transcript back to the app so the voice bubble shows text
    if (messageId) {
      broadcast({ type: "transcript", messageId, content: transcript });
      // MQTT dual-publish (Phase 1)
      if (isMqttRunning()) {
        mqttPublishTranscript(messageId, transcript);
      }
    }

    // Batch: accumulate transcripts and reset the timer
    voiceBatchTranscripts.push(transcript);
    voiceBatchOnMessage = onMessage;
    voiceBatcher.add(transcript);
  } catch (err) {
    log(`[PAILot] Whisper transcription failed: ${err}`);
  } finally {
    for (const f of filesToClean) {
      try { unlinkSync(f); } catch { /* ignore */ }
    }
  }
}

// --- Public API ---

/**
 * Start the WebSocket gateway.
 * @param onMessage — the same handleMessage(text, timestamp) used by the transport
 */
export async function startWsGateway(onMessage: (text: string, timestamp: number) => void | Promise<void>): Promise<void> {
  onMessageRef = onMessage;
  wss = new WebSocketServer({ port: WS_PORT });

  // Server-side ping: keep connections alive and detect dead iOS clients.
  // iOS suspends backgrounded apps but keeps the TCP socket "open" — without
  // server pings, ws.readyState stays OPEN indefinitely even though the app is gone.
  const pingInterval = setInterval(() => {
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }
  }, 30_000);

  wss.on("close", () => {
    clearInterval(pingInterval);
  });

  wss.on("listening", () => {
    log(`WebSocket gateway listening on ws://0.0.0.0:${WS_PORT}`);

    // Pre-populate hybrid manager with live iTerm sessions so messages
    // can be tagged with sessionId even before a PAILot client connects.
    if (hybridManager) {
      void (async () => {
      try {
        const liveSnapshots = await enrichedSnapshots();
        const knownIds = new Set((await hybridManager.listAsync()).map(s => s.backendSessionId));
        const seenTabs = new Set<string>();
        for (const snap of liveSnapshots) {
          if (!isClaudeRelated(snap)) continue;
          const displayName = snap.paiName ?? snap.tabTitle ?? snap.name;
          if (seenTabs.has(displayName)) continue;
          seenTabs.add(displayName);
          if (!knownIds.has(snap.id)) {
            hybridManager.registerVisualSession(displayName, "", snap.id);
          }
        }
        // Also set the active session based on current iTerm focus
        const focusedId = (await runItermJxa(`  try { return app.currentWindow().currentTab().currentSession().id(); } catch (e) { return ""; }`))?.trim() ?? "";
        if (focusedId) {
          const sessions = await hybridManager.listAsync();
          const idx = sessions.findIndex(s => s.backendSessionId === focusedId);
          if (idx >= 0) {
            hybridManager.switchToIndex(idx + 1);
            setActiveItermSessionId(focusedId);
          }
        }
        log(`Pre-registered ${(await hybridManager.listAsync()).length} session(s) from live iTerm`);
      } catch (err) {
        log(`Failed to pre-register sessions: ${err}`);
      }
      })();
    }
  });

  wss.on("connection", (ws, req) => {
    const addr = req.socket.remoteAddress ?? "unknown";
    log(`PAILot client connected from ${addr}`);
    clients.add(ws);
    clientLastActive.set(ws, Date.now());
    // App is online → user is reading. Clear the home-screen badge.
    import("../../apns/client.js").then(m => m.sendBadgeClear()).catch(() => {});

    ws.on("pong", () => {
      clientLastActive.set(ws, Date.now());
    });

    ws.on("message", async (raw) => {
      clientLastActive.set(ws, Date.now());
      try {
        const rawStr = raw.toString();
        const msg = JSON.parse(rawStr);
        dbg(`RAW msg (${rawStr.length} chars): type=${msg.type}, hasAudio=${!!msg.audioBase64}, content=${(msg.content ?? "").slice(0, 50)}`);

        // Meeting mode — streamed STT chunks from the PAILot app. Dispatched
        // before session validation: a meeting belongs to its own session id,
        // and per-turn routing must not depend on iTerm focus.
        if (isMeetingMessage(msg.type)) {
          const line = await handleMeetingMessage(msg as MeetingMessage);
          if (line) log(line);
          return;
        }

        // Heartbeat ping — reply with pong immediately.
        // The clientLastActive update above already covers liveness.
        if (msg.type === "ping") {
          sendTo(ws, { type: "pong" });
          return;
        }

        // Structured commands from PAILot app
        if (msg.type === "command") {
          const command = msg.command as string;
          const args = (msg.args ?? {}) as Record<string, unknown>;
          log(`[PAILot] ← command: ${command}`);

          switch (command) {
            case "sessions":
              await handleSessionsCommand(ws);
              return;
            case "sync":
              await handleSyncCommand(ws, args);
              return;
            case "catch_up":
              handleCatchUp(ws, args);
              return;
            case "switch":
              await handleSwitchCommand(ws, args);
              return;
            case "rename":
              await handleRenameCommand(ws, args);
              return;
            case "refresh":
              // Force a fresh enumeration + prune + re-push (closed tabs drop here).
              await handleSessionsCommand(ws, { fresh: true });
              return;
            case "remove":
              await handleRemoveCommand(ws, args);
              return;
            case "create":
              await handleCreateCommand(ws, args);
              return;
            case "projects":
              handleProjectsCommand(ws);
              return;
            case "screenshot":
              // For API sessions, send text status instead of screenshot
              if (hybridManager?.activeSession?.kind === "api") {
                const status = hybridManager.formatActiveStatus();
                if (status) {
                  sendTo(ws, { type: "text", content: status });
                }
              } else {
                triggerScreenshotForPailot().catch((err) => {
                  log(`[PAILot] screenshot error: ${err}`);
                });
              }
              return;
            case "nav":
              handleNavCommand(ws, args).catch((err) => {
                log(`[PAILot] nav error: ${err}`);
              });
              return;
            default:
              break;
          }
        }

        // Extract the session ID that PAILot says this message belongs to.
        // This is the iTerm session ID the user was viewing when they typed/spoke.
        // We use it for routing instead of guessing from activeItermSessionId.
        const pailotSessionId = typeof msg.sessionId === "string" ? await liveSession(msg.sessionId) : undefined;

        // Validate against the live session list. A stale id (e.g. a Claude Code
        // session was restarted and got a new id) would otherwise silently fall
        // back to the active session and the message would land in the wrong tab.
        // Refuse to route, push a fresh session list, and tell the user.
        if (pailotSessionId && hybridManager) {
          const known = (await hybridManager.listAsync()).some(s => s.backendSessionId === pailotSessionId);
          if (!known) {
            log(`[PAILot] Rejecting message — sessionId=${pailotSessionId.slice(0, 8)} is stale (no matching session). Refreshing client list.`);
            mqttPublishControl({ type: "session_not_found", sessionId: pailotSessionId });
            await handleMqttCommand("sessions");
            mqttPublishText(pailotSessionId, "⚠️ That session no longer exists on the host. Pick a session from the refreshed list and resend.");
            return;
          }
        }

        // Helper: resolve the routing target for this message.
        // Prefers the explicit PAILot session ID; falls back to active session.
        const routeTarget = pailotSessionId || activeItermSessionId;

        // If PAILot told us the session, switch iTerm to it (for stdin routing)
        // and record it in the reply map so outbound replies go to the same session.
        if (pailotSessionId) {
          pailotReplyMap.set(pailotSessionId, pailotSessionId);
          setLastRoutedSessionId(pailotSessionId);
          // Switch iTerm to the correct session if it differs from the active one
          if (pailotSessionId !== activeItermSessionId) {
            setActiveItermSessionId(pailotSessionId);
            if (hybridManager) {
              const sessions = await hybridManager.listAsync();
              const idx = sessions.findIndex(s => s.backendSessionId === pailotSessionId);
              if (idx >= 0) hybridManager.switchToIndex(idx + 1);
            }
          }
        }

        // Voice message — transcribe with Whisper then route
        if (msg.type === "voice" && msg.audioBase64) {
          dbg(`Voice message received, audioBase64 length: ${(msg.audioBase64 as string).length}`);
          broadcast({ type: "typing", typing: true, ...(routeTarget && { sessionId: routeTarget }) });
          const voiceMsgId = typeof msg.messageId === "string" ? msg.messageId : undefined;
          // Capture the routing session for this batch (first chunk wins)
          if (!voiceBatchSessionId && routeTarget) voiceBatchSessionId = routeTarget;
          transcribeAndRoute(msg.audioBase64 as string, onMessage, voiceMsgId).catch((err) => {
            log(`[PAILot] voice transcription error: ${err}`);
          });
          return;
        }

        // Image message — save to temp file, convert HEIC→JPEG if needed, route caption as text
        if (msg.type === "image" && msg.imageBase64) {
          const mime = (msg.mimeType ?? "image/jpeg").toLowerCase();
          const imgBuf = Buffer.from(msg.imageBase64 as string, "base64");
          let imgPath: string;

          if (mime.includes("heic") || mime.includes("heif")) {
            // HEIC/HEIF: save with real extension, convert to JPEG via macOS sips
            const heicPath = join(tmpdir(), `pailot-img-${Date.now()}-${randomUUID().slice(0, 8)}.heic`);
            imgPath = heicPath.replace(/\.heic$/, ".jpg");
            writeFileSync(heicPath, imgBuf);
            try {
              execFileSync("sips", ["-s", "format", "jpeg", heicPath, "--out", imgPath], { timeout: 10000 });
              unlinkSync(heicPath);
              log(`[PAILot] HEIC→JPEG converted (${imgBuf.length} bytes) → ${imgPath}`);
            } catch (err) {
              log(`[PAILot] HEIC conversion failed: ${err}, keeping original`);
              imgPath = heicPath;
            }
          } else {
            const ext = mime.includes("png") ? "png" : "jpg";
            imgPath = join(tmpdir(), `pailot-img-${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`);
            writeFileSync(imgPath, imgBuf);
            log(`[PAILot] Image saved (${imgBuf.length} bytes) → ${imgPath}`);
          }
          const caption = (msg.caption as string) || "";
          // Embed the path inside parentheses so Claude Code doesn't auto-attach
          // the .jpg as an image (which corrupts the session if the API rejects it).
          // Claude can still use the Read tool to view it.
          const routeText = caption
            ? `${caption} (image at ${imgPath})`
            : `(image at ${imgPath})`;
          if (!pailotSessionId) setLastRoutedSessionId(activeItermSessionId);

          const imgBridge = getAibpBridge();
          if (imgBridge && routeTarget) {
            imgBridge.routeFromMobile(routeTarget, routeText, "IMAGE", {
              imageBase64: msg.imageBase64 as string,
              mimeType: msg.mimeType ?? "image/jpeg",
            });
          } else {
            setMessageSource("pailot");
            onMessage(routeText, Date.now());
            setMessageSource("whatsapp");
          }
          return;
        }

        // Plain text message — route through AIBP bridge (or legacy fallback)
        const text = msg.content ?? "";
        if (!text.trim()) return;

        log(`[PAILot] ← ${text.slice(0, 80)}${text.length > 80 ? "..." : ""}`);

        broadcast({ type: "typing", typing: true, ...(routeTarget && { sessionId: routeTarget }) });
        if (!pailotSessionId) setLastRoutedSessionId(activeItermSessionId);

        const bridge = getAibpBridge();
        if (bridge && routeTarget) {
          bridge.routeFromMobile(routeTarget, text);
        } else {
          // Fallback to legacy routing
          setMessageSource("pailot");
          onMessage(text, Date.now());
          setMessageSource("whatsapp");
        }
      } catch (parseErr) {
        log(`[PAILot] Invalid message from ${addr}: ${parseErr instanceof Error ? parseErr.message : String(parseErr)} — raw: ${String(raw).slice(0, 300)}`);
      }
    });

    ws.on("close", () => {
      log(`PAILot client disconnected from ${addr}`);
      clients.delete(ws);
      clientLastActive.delete(ws);
      clientActiveSession.delete(ws);
    });

    ws.on("error", (err) => {
      log(`[PAILot] WebSocket error: ${err.message}`);
      clients.delete(ws);
      clientLastActive.delete(ws);
      clientActiveSession.delete(ws);
    });

    // Outbox drains after client sends "sync" command or next ping
    // (so activeSessionId is set before messages arrive)
  });

  wss.on("error", (err) => {
    log(`WebSocket gateway error: ${err.message}`);
  });
}

/**
 * Broadcast a text message to all connected PAILot clients.
 * @param sessionId — iTerm session ID of the originating Claude session
 */
function resolveSessionId(sessionId?: string): string | undefined {
  const id = resolveSessionIdRaw(sessionId);
  if (!id || !hybridManager) return id;
  const known = hybridManager.knownSessions();
  if (known.length === 0 || known.some(s => s.backendSessionId === id)) return id;
  // The id is from before a restart: attribute the message to the session that took over its name.
  const next = successorOf(id, known, undefined, getPersistentSessionName(id));
  if (next) log(`[PAILot] outbound session ${id.slice(0, 8)} is stale — attributed to "${next.name}" (${next.backendSessionId.slice(0, 8)})`);
  return next?.backendSessionId ?? id;
}

function resolveSessionIdRaw(sessionId?: string): string | undefined {
  // If an explicit sessionId was passed (from MCP detectSessionId), check the reply map
  // first — the reply map records which session the user was actually talking to,
  // which may differ from whatever iTerm tab is currently focused on the Mac.
  if (sessionId) {
    const mapped = pailotReplyMap.get(sessionId);
    if (mapped) return mapped;
    return sessionId;
  }
  // Prefer the session that last received user input from PAILot —
  // this survives session switches that happen while Claude is thinking.
  if (lastRoutedSessionId) return lastRoutedSessionId;
  if (activeItermSessionId) return activeItermSessionId;
  // Last resort: ask hybrid manager for the active session's backend ID
  return hybridManager?.activeSession?.backendSessionId || undefined;
}

export async function broadcastText(
  text: string,
  sessionId?: string,
  direct?: boolean,
  flags?: { meeting?: boolean; meetingId?: string; silent?: boolean },
): Promise<void> {
  const resolvedSession = await liveSession(sessionId || resolveSessionId(sessionId));
  if (resolvedSession) lastOutboundSessionId = resolvedSession;
  const traceId = randomUUID().slice(0, 8);
  const contentPreview = text.replace(/\s+/g, " ").trim().slice(0, 80);

  let pushIds: { msgId: string; seq?: number } = { msgId: randomUUID() };
  broadcast({ type: "typing", typing: false, ...(resolvedSession && { sessionId: resolvedSession }) }, direct);
  broadcast({ type: "text", content: text, ...(resolvedSession && { sessionId: resolvedSession }), ...(flags ?? {}) }, direct);

  // MQTT publish — always publish when broker is running
  if (isMqttRunning()) {
    if (resolvedSession) mqttPublishTyping(resolvedSession, false);
    const payloadBytes = Buffer.byteLength(text, "utf8");
    const r = mqttPublishText(resolvedSession ?? "global", text, undefined, flags);
    pushIds = { msgId: r.msgId, seq: r.seq > 0 ? r.seq : undefined };
    log(`[TRACE ${traceId}] published to pailot/${resolvedSession ?? "global"}/out (${payloadBytes} bytes)`);
    addTrace({ traceId, event: "published_text", sessionId: resolvedSession, content_preview: contentPreview });

    const clientCount = getMqttClientCount();
    if (clientCount > 0) {
      log(`[TRACE ${traceId}] APNs push sent (clientCount=${clientCount})`);
      addTrace({ traceId, event: "apns_push_sent", sessionId: resolvedSession, details: { clientCount } });
    } else {
      log(`[TRACE ${traceId}] APNs push sent (clientCount=0)`);
      addTrace({ traceId, event: "apns_push_sent_no_clients", sessionId: resolvedSession, details: { clientCount: 0 } });
    }
  } else {
    log(`[TRACE ${traceId}] MQTT not running — text not published`);
    addTrace({ traceId, event: "mqtt_not_running_text", sessionId: resolvedSession, content_preview: contentPreview });
  }

  // APNs push — always send. iOS suppresses the notification if the app is in foreground.
  // We can't reliably detect background state because iOS suspends the TCP socket
  // but the MQTT keepalive timeout (30s) hasn't fired yet.
  //
  // Exception: silent:true (the Activity feed) never pushes. The message still
  // reaches connected clients over WS/MQTT; only the notification is skipped,
  // so the chat stays visible without a badge or a wake.
  if (flags?.silent) {
    log(`[TRACE ${traceId}] silent text — APNs push skipped`);
    addTrace({ traceId, event: "apns_push_skipped_silent", sessionId: resolvedSession, content_preview: contentPreview });
  } else {
    let sessionName = "PAI";
    if (resolvedSession) {
      // Try hybrid manager first; if empty, scan iTerm directly for session name
      if (hybridManager && hybridManager.knownSessions().length > 0) {
        const match = hybridManager.knownSessions().find(s => s.backendSessionId.startsWith(resolvedSession) || resolvedSession.startsWith(s.backendSessionId));
        if (match) sessionName = match.name;
      } else {
        // Fallback: scan iTerm tabs for the session name
        const snaps = await enrichedSnapshots();
        const snap = snaps.find(s => s.id.startsWith(resolvedSession) || resolvedSession.startsWith(s.id));
        if (snap) sessionName = snap.paiName ?? snap.tabTitle ?? snap.name;
      }
    }
    const preview = text.replace(/\s+/g, " ").trim().slice(0, 100);
    // Alert + mutable-content already wakes the notification extension; a silent
    // content-available push is deliberately not used (iOS throttles those).
    void apnsSendPush(sessionName, preview || "(no content)", { sessionId: resolvedSession }, undefined, {
      msgId: pushIds.msgId, seq: pushIds.seq, sessionId: resolvedSession ?? "global", type: "text",
      content: text, sessionName, ts: Date.now(),
    }).catch(() => {});
  }
}

/**
 * Broadcast a voice note to all connected PAILot clients.
 * Converts OGG Opus to M4A (AAC) since iOS can't play OGG natively.
 * @param sessionId — iTerm session ID of the originating Claude session
 */
export async function broadcastVoice(
  audioBuffer: Buffer,
  transcript: string,
  sessionId?: string,
  direct?: boolean,
  chunkMeta?: { groupId: string; chunkIndex: number; totalChunks: number },
): Promise<void> {
  const resolvedSession = await liveSession(sessionId || resolveSessionId(sessionId));
  if (resolvedSession) lastOutboundSessionId = resolvedSession;
  const traceId = randomUUID().slice(0, 8);
  const contentPreview = transcript.replace(/\s+/g, " ").trim().slice(0, 80);
  broadcast({ type: "typing", typing: false, ...(resolvedSession && { sessionId: resolvedSession }) }, direct);
  let m4aBuffer: Buffer | undefined;
  let audioSecs: number | undefined;
  let sendBuffer = audioBuffer;

  // Convert OGG Opus → M4A for iOS compatibility
  try {
    const uid = randomUUID().slice(0, 8);
    const oggPath = join(tmpdir(), `pailot-conv-${uid}.ogg`);
    const m4aPath = join(tmpdir(), `pailot-conv-${uid}.m4a`);
    writeFileSync(oggPath, audioBuffer);
    await execFileAsync(resolveFfmpegBin(), [
      "-y", "-i", oggPath, "-c:a", "aac", "-b:a", "128k",
      "-af", "apad=pad_dur=0.3", // Pad 300ms silence to prevent truncation
      m4aPath,
    ]);
    if (existsSync(m4aPath)) {
      sendBuffer = readFileSync(m4aPath);
      m4aBuffer = sendBuffer;
      if (isPushAudioEnabled()) {
        try {
          const { stdout } = await execFileAsync(resolveBin("ffprobe"), ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", m4aPath]);
          const d = parseFloat(String(stdout).trim());
          if (Number.isFinite(d)) audioSecs = Math.round(d * 10) / 10;
        } catch { /* duration is best effort */ }
      }
      try { unlinkSync(oggPath); unlinkSync(m4aPath); } catch { /* ignore */ }
    }
  } catch (err) {
    log(`[PAILot] OGG→M4A conversion failed, sending raw: ${err}`);
  }

  const voiceBase64 = sendBuffer.toString("base64");
  broadcast({
    type: "voice",
    content: transcript,
    audioBase64: voiceBase64,
    ...(resolvedSession && { sessionId: resolvedSession }),
    ...(chunkMeta && { groupId: chunkMeta.groupId, chunkIndex: chunkMeta.chunkIndex, totalChunks: chunkMeta.totalChunks }),
  }, direct);

  let voiceIds: { msgId: string; seq?: number } = { msgId: randomUUID() };
  if (isMqttRunning()) {
    if (resolvedSession) mqttPublishTyping(resolvedSession, false);
    const voiceBytes = Buffer.byteLength(voiceBase64, "utf8");
    const vr = mqttPublishVoice(resolvedSession ?? "global", voiceBase64, transcript, undefined, chunkMeta);
    voiceIds = { msgId: vr.msgId, seq: vr.seq > 0 ? vr.seq : undefined };
    const chunkInfo = chunkMeta ? ` chunk=${chunkMeta.chunkIndex + 1}/${chunkMeta.totalChunks}` : "";
    log(`[TRACE ${traceId}] published voice to pailot/${resolvedSession ?? "global"}/out (${voiceBytes} bytes${chunkInfo})`);
    addTrace({ traceId, event: "published_voice", sessionId: resolvedSession, content_preview: contentPreview, details: chunkMeta ? { chunkIndex: chunkMeta.chunkIndex, totalChunks: chunkMeta.totalChunks } : undefined });

    const clientCount = getMqttClientCount();
    if (clientCount > 0) {
      log(`[TRACE ${traceId}] APNs push sent (clientCount=${clientCount})`);
      addTrace({ traceId, event: "apns_push_sent_voice", sessionId: resolvedSession, details: { clientCount } });
    } else {
      log(`[TRACE ${traceId}] APNs push sent (clientCount=0)`);
      addTrace({ traceId, event: "apns_push_sent_voice_no_clients", sessionId: resolvedSession, details: { clientCount: 0 } });
    }
  } else {
    log(`[TRACE ${traceId}] MQTT not running — voice not published`);
    addTrace({ traceId, event: "mqtt_not_running_voice", sessionId: resolvedSession, content_preview: contentPreview });
  }

  // APNs push for voice — always send (iOS suppresses if app is in foreground)
  if (transcript) {
    let voiceSessionName = "PAI";
    if (resolvedSession) {
      if (hybridManager && hybridManager.knownSessions().length > 0) {
        const match = hybridManager.knownSessions().find(s => s.backendSessionId.startsWith(resolvedSession) || resolvedSession.startsWith(s.backendSessionId));
        if (match) voiceSessionName = match.name;
      } else {
        const snaps = await enrichedSnapshots();
        const snap = snaps.find(s => s.id.startsWith(resolvedSession) || resolvedSession.startsWith(s.id));
        if (snap) voiceSessionName = snap.paiName ?? snap.tabTitle ?? snap.name;
      }
    }
    const preview = transcript.replace(/\s+/g, " ").trim().slice(0, 100);
    const audio = m4aBuffer && cachePushAudio(voiceIds.msgId, m4aBuffer)
      ? { audioPath: `/pailot/audio/${voiceIds.msgId}`, audioPort: getPushAudioPort(), ...(audioSecs !== undefined && { audioSecs }) }
      : {};
    void apnsSendPush(`${voiceSessionName} (voice)`, preview, { sessionId: resolvedSession, type: "voice" }, undefined, {
      msgId: voiceIds.msgId, seq: voiceIds.seq, sessionId: resolvedSession ?? "global", type: "voice",
      content: transcript, sessionName: voiceSessionName, ts: Date.now(), ...audio,
    }).catch(() => {});
  }
}

/**
 * Broadcast a screenshot/image to all connected PAILot clients.
 * @param sessionId — iTerm session ID of the originating Claude session
 */
export async function broadcastImage(imageBuffer: Buffer, caption?: string, sessionId?: string, direct?: boolean, mimeType?: string): Promise<void> {
  const resolvedSession = await liveSession(sessionId || resolveSessionId(sessionId));
  if (resolvedSession) lastOutboundSessionId = resolvedSession;
  const imgBase64 = imageBuffer.toString("base64");
  broadcast({
    type: "image",
    imageBase64: imgBase64,
    caption: caption ?? "Screenshot",
    mimeType: mimeType ?? "image/png",
    ...(resolvedSession && { sessionId: resolvedSession }),
  }, direct);

  if (isMqttRunning()) {
    const target = resolvedSession ?? "global";
    mqttPublishImage(target, imgBase64, caption ?? "Screenshot", undefined, mimeType);
    if ((caption ?? "Screenshot").toLowerCase().includes("screenshot")) {
      mqttPublishScreenshot(target, imgBase64);
    }
  }
}

/**
 * Broadcast a status change to all connected PAILot clients.
 * Used to signal compaction, reconnection, etc.
 */
export function broadcastStatus(status: string): void {
  broadcast({ type: "status", status });

  // MQTT dual-publish (Phase 1)
  if (isMqttRunning()) {
    mqttPubStatus(status);
  }
}

/**
 * Returns true if any PAILot clients are connected, by EITHER transport.
 *
 * Counting only the WebSocket set was right when that was the only way in, and
 * became wrong without changing: the app moved to MQTT, so a phone sitting
 * connected registers in `connectedClients` over there and not in `clients`
 * here. The failure mode is quiet in the worst way — a caller asking "is anyone
 * listening" is told no, and correctly declines to send, so what goes missing is
 * a message nobody ever sees not being sent.
 *
 * App clients only. The hub holds a loopback client on its own broker, so the
 * raw MQTT count is never zero and using it here would answer yes forever —
 * turning a gate into a piece of scenery.
 */
export function hasPailotClients(): boolean {
  return clients.size > 0 || getMqttAppClientCount() > 0;
}

/**
 * Stop the WebSocket gateway.
 */
export function stopWsGateway(): void {
  if (wss) {
    for (const ws of clients) ws.close();
    clients.clear();
    wss.close();
    wss = null;
  }
}

/**
 * Handle a command from MQTT (no WebSocket needed).
 * Replicates the WS command dispatcher for MQTT-only clients.
 */
export async function handleMqttCommand(command: string, args: Record<string, unknown> = {}): Promise<void> {
  if (!hybridManager) {
    log(`[MQTT] command ${command} — no hybridManager`);
    return;
  }

  switch (command) {
    case "refresh":
    case "sessions": {
      // Prune dead sessions and publish current list via MQTT
      const liveSnapshots = await enrichedSnapshots();
      const liveIds = listedLiveIds(liveSnapshots);
      if (liveSnapshots.length > 0) {
        hybridManager.pruneDeadVisualSessions(liveIds);
      }
      const knownIds = new Set(await (await hybridManager.listAsync()).map(s => s.backendSessionId));
      const seenTabs = new Set<string>();
      for (const snap of liveSnapshots) {
        if (!isClaudeRelated(snap)) continue;
        const displayName = snap.paiName ?? snap.tabTitle ?? snap.name;
        if (seenTabs.has(displayName)) continue;
        seenTabs.add(displayName);
        if (!knownIds.has(snap.id)) {
          hybridManager.registerVisualSession(displayName, "", snap.id);
        } else {
          const existing = (await hybridManager.listAsync()).find(s => s.backendSessionId === snap.id);
          if (existing && existing.name !== displayName) existing.name = displayName;
        }
      }
      const active = hybridManager.activeSession;
      const sessions = await (await hybridManager.listAsync()).map((s, i) => ({
        index: i + 1,
        name: s.name,
        type: "claude" as const,
        kind: s.kind,
        isActive: active ? s.id === active.id : false,
        id: s.backendSessionId,
      }));
      mqttPublishSessions(sessions);
      break;
    }
    case "sync": {
      // Sync is sessions + set active from client preference
      const clientActiveId = args.activeSessionId as string | undefined;
      if (clientActiveId) {
        const sessions = await hybridManager.listAsync();
        const idx = sessions.findIndex(s => s.backendSessionId === clientActiveId);
        if (idx >= 0) {
          hybridManager.switchToIndex(idx + 1);
          setActiveItermSessionId(clientActiveId);
          setLastRoutedSessionId(clientActiveId);
        }
      }
      await handleMqttCommand("sessions");
      break;
    }
    case "switch": {
      const sessionId = await liveSession(args.sessionId as string | undefined);
      const sessionIndex = args.index as number | undefined;
      let targetIndex: number | undefined;
      if (sessionIndex) {
        targetIndex = sessionIndex;
      } else if (sessionId) {
        const sessions = await hybridManager.listAsync();
        const idx = sessions.findIndex(s => s.backendSessionId === sessionId);
        if (idx >= 0) targetIndex = idx + 1;
      }
      if (targetIndex) {
        const session = hybridManager.switchToIndex(targetIndex);
        if (session?.kind === "visual") {
          setActiveItermSessionId(session.backendSessionId);
        }
        setLastRoutedSessionId(session?.backendSessionId ?? "");
        mqttPublishControl({ type: "session_switched", sessionId: session?.backendSessionId, name: session?.name });
        await handleMqttCommand("sessions");
      }
      break;
    }
    case "screenshot": {
      const ssSessionId = await liveSession(args.sessionId as string | undefined);
      log(`[MQTT] screenshot command: requested session=${ssSessionId?.slice(0, 8) ?? "none"}`);
      if (ssSessionId) {
        setActiveItermSessionId(ssSessionId);
        setLastRoutedSessionId(ssSessionId);
      }
      triggerScreenshotForPailot(ssSessionId).catch((err) => {
        log(`[MQTT] screenshot error: ${err}`);
      });
      break;
    }
    case "nav": {
      handleNavCommand(null as any, args).catch((err) => {
        log(`[MQTT] nav error: ${err}`);
      });
      break;
    }
    case "rename": {
      const sessionId = await liveSession(args.sessionId as string | undefined);
      const name = args.name as string | undefined;
      if (sessionId && name) {
        // Persist so the rename survives re-enumeration: enrichedSnapshots reads
        // paiName from ~/.aibroker/session-names.json and it wins over the tab
        // title — without this the name reverts on the next sessions refresh.
        // A refused claim (name held by a live session) changes nothing.
        if (!(await setPersistentSessionName(sessionId, name)).ok) {
          mqttPublishControl({ type: "error", message: `Name "${name}" is held by another live session — nothing was changed.` });
          break;
        }
        const sessions = await hybridManager.listAsync();
        const session = sessions.find(s => s.backendSessionId === sessionId);
        if (session) {
          session.name = name;
          if (session.kind === "visual") {
            await setItermSessionVar(sessionId, name);
            setItermTabName(sessionId, name);
            await setItermBadge(sessionId, name);
          }
        }
        mqttPublishControl({ type: "session_renamed", sessionId, name });
        await handleMqttCommand("sessions");
      }
      break;
    }
    case "remove": {
      const sessionId = await liveSession(args.sessionId as string | undefined);
      if (sessionId) {
        const sessions = await hybridManager.listAsync();
        const idx = sessions.findIndex(s => s.backendSessionId === sessionId);
        if (idx >= 0) {
          const target = sessions[idx];
          const sid = target.backendSessionId;
          // Graceful Claude shutdown first (/exit preserves /resume), then hard-
          // close the iTerm tab so a re-enumeration can't resurrect it. Refresh
          // the list only AFTER the tab is gone — an immediate refresh re-adds the
          // still-open tab (the "it reappears" bug).
          // A tab at a bare shell prompt (Claude never started or already exited)
          // has nothing to /exit — the guard must not block removal; kill it.
          const running = sid ? await isClaudeRunningInSession(sid) : false;
          if (sid && running) await typeIntoSession(sid, "/exit");
          hybridManager.removeByIndex(idx + 1);
          setTimeout(async () => {
            try { if (sid) await killSession(sid); } catch (e) { log(`[MQTT] killSession failed: ${e}`); }
            // The kill just happened; the memoized enumeration (up to
            // SNAPSHOT_TTL_MS old) can predate it and would resurrect the tab.
            invalidateSnapshotCache();
            setTimeout(() => { void handleMqttCommand("sessions"); }, 600);
          }, 2000);
        } else {
          await handleMqttCommand("sessions");
        }
      }
      break;
    }
    case "create": {
      // PAI project launch — opens Claude in the project's rootPath.
      const projectName = args.project as string | undefined;
      if (projectName) {
        const projectDisplay = (typeof args.name === "string" && args.name.trim()) ? args.name.trim() : projectName;
        (async () => {
          try {
            const { itermSessionId } = await launchPaiProject(projectName);
            hybridManager!.registerVisualSession(projectDisplay, "", itermSessionId);
            const list = await hybridManager!.listAsync();
            const pidx = list.findIndex(s => s.backendSessionId === itermSessionId);
            if (pidx >= 0) {
              hybridManager!.switchToIndex(pidx + 1);
              setActiveItermSessionId(itermSessionId);
              setLastRoutedSessionId(itermSessionId);
            }
            // A launch may not steal a live session's name: a refused claim
            // leaves the binding where it is and says so — the new tab still
            // runs, it just does not own the name. Keyed through the shared
            // naming path so an explicit operator name also lands in the
            // durable per-directory store.
            if (!(await claimItermSessionName(itermSessionId, projectDisplay)).ok) {
              mqttPublishControl({ type: "error", message: `Name "${projectDisplay}" is held by another live session — launched, but not renamed.` });
            }
            mqttPublishControl({ type: "session_switched", name: projectDisplay, sessionId: itermSessionId });
            await handleMqttCommand("sessions");
          } catch (err) {
            log(`[MQTT] project launch failed: ${err}`);
            mqttPublishControl({ type: "error", message: `Failed to launch project: ${err instanceof Error ? err.message : String(err)}` });
          }
        })();
        break;
      }
      if (createThrottled()) { await handleMqttCommand("sessions"); break; }
      const path = args.path as string | undefined;
      const requestedName = typeof args.name === "string" ? args.name.trim() : "";
      let fallbackName = "Claude";
      let command: string;
      try {
        const dir = resolveLaunchDir(path ?? "~");
        fallbackName = dir.split("/").filter(Boolean).pop() ?? "Claude";
        command = claudeLaunchCommand(dir, requestedName || fallbackName);
      } catch (err) {
        mqttPublishControl({ type: "error", message: err instanceof Error ? err.message : String(err) });
        break;
      }
      const sessionId = await createClaudeSession(command);
      if (!sessionId) { log("[MQTT] create: failed to create session"); break; }
      // Same guard as the WS create: a reused live tab keeps its chosen name.
      const name = requestedName || autoTabName(sessionId, fallbackName);
      await setItermSessionVar(sessionId, name);
      setItermTabName(sessionId, name);
      await setItermBadge(sessionId, name);
      hybridManager.registerVisualSession(name, "", sessionId);
      const sessions = await hybridManager.listAsync();
      const idx = sessions.findIndex(s => s.backendSessionId === sessionId);
      if (idx >= 0) {
        hybridManager.switchToIndex(idx + 1);
        setActiveItermSessionId(sessionId);
        setLastRoutedSessionId(sessionId);
      }
      if (!(await setPersistentSessionName(sessionId, name)).ok) {
        mqttPublishControl({ type: "error", message: `Name "${name}" is held by another live session — launched, but not renamed.` });
      }
      mqttPublishControl({ type: "session_switched", name, sessionId });
      await handleMqttCommand("sessions");
      break;
    }
    case "rehome": {
      // "Switch topic": re-home an EXISTING tab to a new directory without
      // spawning a session. A live Claude owns the TTY, so we exit it gracefully
      // (/exit preserves /resume), then relaunch clc in the new dir in the SAME
      // iTerm tab — the session id is unchanged, so the app keeps following it.
      const rid = args.sessionId as string | undefined;
      const rpath = args.path as string | undefined;
      if (!rid || !rpath) { await handleMqttCommand("sessions"); break; }
      // Re-home default name: autoTabName keeps a chosen name over the
      // path-basename guess — re-homing re-topics a session, it does not
      // unname it.
      const rname = (typeof args.name === "string" && args.name.trim())
        ? args.name.trim()
        : autoTabName(rid, rpath.split("/").filter(Boolean).pop() ?? "Session");
      await typeIntoSession(rid, "/exit");
      // Wait for /exit to fully finalize (tab back at a shell prompt) before
      // relaunching, so the end-session work isn't cut short. Short initial delay
      // lets /exit register, then poll atPrompt.
      let rdir: string;
      try {
        rdir = resolveLaunchDir(rpath);
      } catch (err) {
        mqttPublishControl({ type: "error", message: err instanceof Error ? err.message : String(err) });
        await handleMqttCommand("sessions");
        break;
      }
      setTimeout(() => { void whenAtShellPrompt(rid, async () => {
        await typeIntoSession(rid, claudeLaunchCommand(rdir, rname));
        watchDevChannelsDialog(rid);
        await setItermSessionVar(rid, rname);
        setItermTabName(rid, rname);
        await setItermBadge(rid, rname);
        const s = (await hybridManager!.listAsync()).find(x => x.backendSessionId === rid);
        if (s) s.name = rname;
        if (!(await setPersistentSessionName(rid, rname)).ok) {
          mqttPublishControl({ type: "error", message: `Name "${rname}" is held by another live session — re-homed, but the name stays with its holder.` });
        }
        setActiveItermSessionId(rid);
        setLastRoutedSessionId(rid);
        mqttPublishControl({ type: "session_switched", name: rname, sessionId: rid });
        await handleMqttCommand("sessions");
      }); }, 1200);
      break;
    }
    case "projects": {
      // Return ALL active PAI projects (not just the curated shortlist) so the
      // app's incremental search can find anything with history — see gateway
      // `listPaiProjects(true)`.
      (async () => {
        try {
          const projects = await listPaiProjects(true);
          const list = projects.map(p => ({
            name: p.displayName || p.name,   // shown in the picker
            launch: p.name,                  // canonical key for create {project}
            slug: p.slug,
            path: p.rootPath,
            sessions: p.sessionCount,
            lastActive: p.lastActive,
          }));
          mqttPublishControl({ type: "projects", projects: list });
        } catch (err) {
          log(`[MQTT] projects list failed: ${err}`);
          mqttPublishControl({ type: "projects", projects: [] });
        }
      })();
      break;
    }
    case "catch_up": {
      let lastSeq = typeof args.lastSeq === "number" ? args.lastSeq : 0;
      const currentSeq = mqGetLatestSeq();

      // If client's lastSeq is ahead of server (server restarted with fresh queue),
      // replay all queued messages and let the client sync to the new seq
      if (lastSeq > currentSeq) {
        log(`[MQTT] catch_up: client lastSeq=${lastSeq} > server seq=${currentSeq} — replaying all`);
        lastSeq = 0;
      }

      const missed = mqGetAfter(lastSeq);
      log(`[MQTT] catch_up: lastSeq=${lastSeq} currentSeq=${currentSeq} missed=${missed.length}`);

      // Same builder as the WebSocket path. The assumption that used to live
      // here — audio stripped, "images kept intact (typically <500KB)" — is
      // what produced a 194 MB reply and the reconnect loop that followed it.
      const { messages: lightPayloads, bytes, withheld, lightened, replays } = buildCatchUp(missed);
      if (withheld > 0) {
        log(`[MQTT] catch_up: withheld ${withheld} older message(s) — over ${Math.round(CATCH_UP_MAX_BYTES / 1048576)} MB`);
      }
      if (lightened > 0) {
        log(`[MQTT] catch_up: ${lightened} message(s) sent without their attachment — over ${Math.round(ONE_MESSAGE_MAX_BYTES / 1024)} KB each`);
      }
      log(`[MQTT] catch_up: replaying ${lightPayloads.length} messages, ${Math.round(bytes / 1024)} KB`);

      mqttPublishControl({
        type: "catch_up",
        messages: lightPayloads,
        serverSeq: currentSeq,
        // A partial reply must say so, or "that is all there was" and "that is
        // all you are getting" are the same silence.
        ...(withheld > 0 ? { truncated: true, withheld } : {}),
      });
      for (const r of replays) mqttPublishReplay(r);

      await handleMqttCommand("sessions");
      break;
    }
    case "pai.workers.list":
    case "pai.worker.act":
    case "pai.limits":
    case "pai.flow": {
      // PAI cockpit views: proxy to the local router and answer on pailot/control/out.
      const reply = await handleRouterCommand({ fetch: globalThis.fetch }, command, args);
      mqttPublishControl({ type: command, requestId: (args.requestId as string | undefined), ...reply });
      break;
    }
    default:
      log(`[MQTT] unknown command: ${command}`);
  }
}
