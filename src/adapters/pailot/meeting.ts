/**
 * PAILot meeting mode: hub-side handler for streamed meeting audio.
 *
 * Wire contract (app → hub, on the session's inbound channel):
 *   {type:"meeting_start", meetingId, sessionId, startedAt}
 *   {type:"meeting_chunk", meetingId, seq, startedAt, durationMs, audio:<base64 16kHz mono 16-bit WAV>, sessionId}
 *   {type:"meeting_gap",   meetingId, startedAt, endedAt, reason, sessionId}
 *   {type:"meeting_stop",  meetingId, sessionId, lastSeq}
 *
 * Hub → app: ordinary text messages prefixed `[Meeting HH:MM:SS] `, flagged
 * `meeting:true` + `meetingId`. Text only — never audio/TTS.
 * Hub → session agent: one message per recognized turn, prefixed
 * `[PAILot:meeting] `. Per-turn (not batched until stop): lowest latency, and
 * the agent can react mid-meeting; batching would delay every turn to the end.
 * On stop: `"[PAILot:meeting] ended, transcript: <path>"`.
 *
 * Transcript: `<appDir>/meetings/<meetingId>.md`, append-only, lines
 * `[HH:MM:SS] text` and `[HH:MM:SS-HH:MM:SS] -- gap (reason) --`. Out-of-order
 * chunks are appended in arrival order with their own timestamps.
 */

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync } from "node:fs";
import { writeFile, unlink } from "node:fs/promises";
import { getAppDir } from "../../core/persistence.js";
import { appendPrivate } from "../../core/private-file.js";
import { transcribeFile, noSpeechReply, isHallucination, cleanTranscript, type SttResult } from "../../core/stt.js";

export interface MeetingMessage {
  type?: string;
  meetingId?: string;
  sessionId?: string;
  seq?: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  reason?: string;
  lastSeq?: number;
  audioBase64?: string;
}

/** True for the four meeting_* wire message types (hub-side dispatch gate). */
export function isMeetingMessage(type: unknown): boolean {
  return typeof type === "string" && type.startsWith("meeting_");
}

/** Shared hub-side handler instance. Created lazily by the daemon's inbound path. */
let sharedHandler: MeetingHandler | null = null;

/** Return the singleton meeting handler, wiring it to the hub's real plumbing. */
export function getSharedMeetingHandler(
  routeToSession: (sessionId: string, text: string) => Promise<void> | void,
  replyToApp: (sessionId: string, text: string, meetingId: string) => Promise<void> | void,
): MeetingHandler {
  if (!sharedHandler) sharedHandler = createMeetingHandler(routeToSession, replyToApp);
  return sharedHandler;
}

/** Reset the singleton (tests). */
export function resetSharedMeetingHandler(): void {
  sharedHandler = null;
}

export interface MeetingDeps {
  /** Recognize a WAV buffer → text ("" when empty/no-speech/hallucination). */
  transcribe: (wav: Buffer) => Promise<string>;
  /** Append raw text to the transcript file for this meeting. */
  appendFile: (path: string, data: string) => Promise<void>;
  /** Route recognized text to the session agent (one message per turn). */
  routeToSession: (sessionId: string, text: string) => Promise<void> | void;
  /** Reply to the app. Text only — implementations must not synthesize audio. */
  replyToApp: (sessionId: string, text: string, meetingId: string) => Promise<void> | void;
  now: () => number;
}

/** Default transcribe: temp-file → whisper.cpp path used by voice, language auto, no restriction. */
export async function defaultTranscribe(wav: Buffer): Promise<string> {
  const tmp = join(tmpdir(), `pailot-meeting-${randomBytes(6).toString("hex")}.wav`);
  let res: SttResult;
  try {
    await writeFile(tmp, wav);
    res = await transcribeFile(tmp);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  if (res.noSpeech) return "";
  const cleaned = cleanTranscript(res.text ?? "");
  if (!cleaned || isHallucination(cleaned)) return "";
  return cleaned;
}

/**
 * Whisper annotates noise/silence with bracketed or starred tokens (*thud*,
 * [Music], (coughs), ♪) instead of words. A turn made only of such an
 * annotation carries no speech — drop it before it reaches the session.
 */
export function isNoiseAnnotation(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  // Whole turn is one bracketed/starred parenthetical annotation.
  if (/^[*[(][^\s[\]()*]+[*)]$/.test(t)) return true;
  // Music glyphs only (♪, ♫).
  if (/^[♪♫\s]+$/.test(t)) return true;
  // Strip every annotation token; what remains must have no letters/digits.
  const stripped = t.replace(/[*[(][^\s[\]()*]+[*)]/g, "").replace(/[♪♫]/g, "");
  if (stripped.trim() && !/[\p{L}\p{N}]/u.test(stripped)) return true;
  return false;
}

/**
 * Whisper hallucinations on near-silent clips: short boilerplate that the model
 * emits when there is nothing to hear. Only drop them when the audio itself is
 * weak (short chunk and/or low speech energy) — a real "Amen." in a church
 * service must survive.
 */
export function isShortHallucination(text: string, opts: { durationMs?: number; rms?: number | null }): boolean {
  const t = text.trim();
  if (!/^(amen|thank you\.?|thanks for watching\.?|you\.?|bye\.?|goodbye\.?)$/i.test(t)) return false;
  const short = opts.durationMs !== undefined && opts.durationMs < 2000;
  const quiet = opts.rms !== null && opts.rms !== undefined && opts.rms < 0.012;
  // No audio evidence available: trust the text (matches voice path behaviour).
  if (opts.durationMs === undefined && (opts.rms === null || opts.rms === undefined)) return false;
  return short || quiet;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local HH:MM:SS from epoch ms. */
export function formatTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "meeting";
}

export class MeetingHandler {
  private deps: MeetingDeps;
  /** (meetingId, seq) already processed — idempotent against app retries. */
  private seen = new Set<string>();
  private active = new Map<string, { sessionId: string; startedAt?: number }>();

  constructor(deps: MeetingDeps) {
    this.deps = deps;
  }

  transcriptPath(meetingId: string): string {
    return join(getAppDir(), "meetings", `${safeId(meetingId)}.md`);
  }

  /** Ensure the meetings directory exists before the first append. */
  private ensureTranscriptDir(): void {
    mkdirSync(join(getAppDir(), "meetings"), { recursive: true });
  }

  /** Handle one inbound meeting_* message. Returns a log line or null. */
  async handle(msg: MeetingMessage): Promise<string | null> {
    const type = msg.type;
    if (!type || !type.startsWith("meeting_")) return null;

    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) return "[PAILot] meeting: missing sessionId — dropped";

    switch (type) {
      case "meeting_start": {
        const meetingId = typeof msg.meetingId === "string" ? msg.meetingId : "";
        if (!meetingId) return "[PAILot] meeting_start: missing meetingId — dropped";
        this.active.set(meetingId, {
          sessionId,
          startedAt: typeof msg.startedAt === "number" ? msg.startedAt : this.deps.now(),
        });
        return `[PAILot] meeting ${meetingId} started (session ${sessionId})`;
      }

      case "meeting_chunk": {
        const meetingId = typeof msg.meetingId === "string" ? msg.meetingId : "";
        if (!meetingId || !msg.audioBase64) return "[PAILot] meeting_chunk: missing meetingId/audio — dropped";
        if (typeof msg.seq !== "number") return "[PAILot] meeting_chunk: missing seq — dropped";

        const key = `${meetingId}:${msg.seq}`;
        if (this.seen.has(key)) return `[PAILot] meeting ${meetingId} seq ${msg.seq}: duplicate — ignored`;
        this.seen.add(key);

        let wav: Buffer;
        try {
          wav = Buffer.from(msg.audioBase64, "base64");
        } catch {
          return `[PAILot] meeting ${meetingId} seq ${msg.seq}: bad audio — dropped`;
        }

        const ts = typeof msg.startedAt === "number" ? msg.startedAt : this.deps.now();
        let text = "";
        try {
          text = await this.deps.transcribe(wav);
        } catch (e) {
          return `[PAILot] meeting ${meetingId} seq ${msg.seq}: transcribe failed: ${e instanceof Error ? e.message : String(e)}`;
        }
        if (!text) return `[PAILot] meeting ${meetingId} seq ${msg.seq}: empty transcript — dropped`;

        // Noise annotations (*thud*, [Music], ♪ …) are not speech: keep them out
        // of the session and the transcript file.
        if (isNoiseAnnotation(text)) {
          return `[PAILot] meeting ${meetingId} seq ${msg.seq}: noise annotation "${text}" — dropped`;
        }

        // Whisper boilerplate on near-silent clips ("Amen.", "Thank you."): drop
        // only when the chunk itself is short or quiet.
        const durationMs = typeof msg.durationMs === "number" ? msg.durationMs : undefined;
        if (isShortHallucination(text, { durationMs })) {
          return `[PAILot] meeting ${meetingId} seq ${msg.seq}: hallucination "${text}" on short chunk — dropped`;
        }

        const stamp = formatTime(ts);
        this.ensureTranscriptDir();
        await this.deps.appendFile(this.transcriptPath(meetingId), `[${stamp}] ${text}\n`);
        await this.deps.routeToSession(sessionId, `[PAILot:meeting] ${text}`);
        await this.deps.replyToApp(sessionId, `[Meeting ${stamp}] ${text}`, meetingId);
        return `[PAILot] meeting ${meetingId} seq ${msg.seq}: routed "${text}"`;
      }

      case "meeting_gap": {
        const meetingId = typeof msg.meetingId === "string" ? msg.meetingId : "";
        if (!meetingId) return "[PAILot] meeting_gap: missing meetingId — dropped";
        const from = typeof msg.startedAt === "number" ? msg.startedAt : this.deps.now();
        const to = typeof msg.endedAt === "number" ? msg.endedAt : this.deps.now();
        const reason = typeof msg.reason === "string" && msg.reason.trim() ? msg.reason.trim() : "unspecified";
        this.ensureTranscriptDir();
        await this.deps.appendFile(
          this.transcriptPath(meetingId),
          `[${formatTime(from)}-${formatTime(to)}] -- gap (${reason}) --\n`,
        );
        return `[PAILot] meeting ${meetingId}: gap ${formatTime(from)}-${formatTime(to)} (${reason})`;
      }

      case "meeting_stop": {
        const meetingId = typeof msg.meetingId === "string" ? msg.meetingId : "";
        if (!meetingId) return "[PAILot] meeting_stop: missing meetingId — dropped";
        this.active.delete(meetingId);
        // Drop the dedup set for this meeting so a reused id starts clean.
        for (const k of this.seen) {
          if (k.startsWith(`${meetingId}:`)) this.seen.delete(k);
        }
        const path = this.transcriptPath(meetingId);
        await this.deps.routeToSession(sessionId, `[PAILot:meeting] ended, transcript: ${path}`);
        await this.deps.replyToApp(sessionId, `[Meeting ended] transcript: ${path}`, meetingId);
        return `[PAILot] meeting ${meetingId} stopped (lastSeq ${msg.lastSeq ?? "?"}) → ${path}`;
      }

      default:
        return `[PAILot] unknown meeting type "${type}" — dropped`;
    }
  }
}

/** Default deps wired to the hub's real plumbing. */
export function createMeetingHandler(
  routeToSession: (sessionId: string, text: string) => Promise<void> | void,
  replyToApp: (sessionId: string, text: string, meetingId: string) => Promise<void> | void,
): MeetingHandler {
  return new MeetingHandler({
    transcribe: defaultTranscribe,
    appendFile: async (path, data) => { await appendPrivate(path, data); },
    routeToSession,
    replyToApp,
    now: () => Date.now(),
  });
}
