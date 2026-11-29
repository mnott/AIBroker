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
 * Hub → session agent: turns are merged into one routed message until the text
 * ends a sentence (., ?, !, …) AND ~2.5 s pass without a new turn, or a hard
 * cap (20 s / 400 chars) is reached — continuous speech split by short breaths
 * must not arrive as several agent messages. The transcript file keeps the
 * per-turn lines (with timestamps) as today; only routing to the session and
 * the app echo are merged. On stop the open buffer is flushed before the
 * `"[PAILot:meeting] ended, transcript: <path>, recording: <path>"` message.
 *
 * Transcript: `<appDir>/meetings/<meetingId>.md`, append-only, lines
 * `[HH:MM:SS +MM:SS] text` and `[HH:MM:SS-HH:MM:SS] -- gap (reason) --`. The
 * `+MM:SS` is the offset into the assembled recording. Out-of-order chunks are
 * appended in arrival order with their own timestamps.
 *
 * Recording: each chunk's WAV is kept under `<appDir>/meetings/<meetingId>/`
 * as `<seq>.wav`; on stop they are concatenated (in seq order, silence filled
 * for gaps) into one `<appDir>/meetings/<meetingId>.m4a` (AAC mono ~32 kbps)
 * via ffmpeg, then the per-chunk files are removed. Gaps become silence so the
 * transcript offsets stay truthful against the recording. Audio is stored even
 * when STT returns nothing — a silent chunk still advances the timeline. A
 * disk guard skips storing (logged once per meeting) below a free-space floor;
 * transcription and routing keep working regardless.
 */

import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, readdirSync, rmSync, statfsSync } from "node:fs";
import { writeFile, unlink } from "node:fs/promises";
import { getAppDir } from "../../core/persistence.js";
import { appendPrivate } from "../../core/private-file.js";
import { resolveFfmpegBin } from "../../core/bins.js";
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

/** Refuse to store audio below this many bytes free on the app-dir volume. */
const MIN_FREE_BYTES = 200 * 1024 * 1024;

/** Concatenate WAVs into one AAC mono m4a via ffmpeg. Resolves only on success. */
export async function defaultAssembleAudio(files: string[], outPath: string): Promise<void> {
  if (!files.length) return;
  const args = ["-y", "-loglevel", "error"];
  for (const f of files) args.push("-i", f);
  const n = files.length;
  const pad = Array.from({ length: n }, (_, i) => `[${i}:a]`).join("");
  args.push(
    "-filter_complex", `${pad}concat=n=${n}:v=0:a=1[a]`,
    "-map", "[a]",
    "-c:a", "aac", "-b:a", "32k", "-ac", "1",
    outPath,
  );
  await new Promise<void>((resolve, reject) => {
    execFile(resolveFfmpegBin(), args, { timeout: 120_000 }, (err) => {
      if (err) reject(err instanceof Error ? err : new Error(String(err)));
      else resolve();
    });
  });
}

/** Bytes free on the volume holding `dir`, or null when it cannot be read. */
export function defaultFreeSpace(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    // Node's StatsFs reports bavail/bsize in bytes on macOS/Linux.
    return Number(s.bavail) * Number(s.bsize ?? 1);
  } catch {
    return null;
  }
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
  if (/^[*[(][^\s[\]()*]+[*)\]]$/.test(t)) return true;
  // Music glyphs only (♪, ♫).
  if (/^[♪♫\s]+$/.test(t)) return true;
  // Strip every annotation token; what remains must have no letters/digits.
  const stripped = t.replace(/[*[(][^\s[\]()*]+[*)\]]/g, "").replace(/[♪♫]/g, "");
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
  if (!/^(amen\.?|thank you\.?|thanks for watching\.?|you\.?|bye\.?|goodbye\.?)$/i.test(t)) return false;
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

/** mm:ss (or h:mm:ss past an hour) offset into a recording, from epoch ms. */
export function formatOffset(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** WAV duration in seconds from the header (RIFF/WAVE, fmt + data chunks). */
export function wavDurationSeconds(buf: Buffer): number {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return 0;
  let off = 12;
  let bytesPerSec = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") {
      bytesPerSec = buf.readUInt32LE(off + 16);
    } else if (id === "data") {
      return bytesPerSec > 0 ? Math.min(size, buf.length - off - 8) / bytesPerSec : 0;
    }
    off += 8 + size + (size % 2);
  }
  return 0;
}

/** Raw little-endian PCM16 mono WAV from samples — used for gap silence. */
export function pcmWav(samples: Int16Array, rate = 16_000): Buffer {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "meeting";
}

interface MeetingState {
  sessionId: string;
  startedAt?: number;
  /** seq → chunk audio as received (kept until stop). */
  chunks: Map<number, Buffer>;
  /** seq → wall-clock start of the chunk. */
  starts: Map<number, number>;
  /** seq → chunk duration in ms (message durationMs, else WAV header). */
  durations: Map<number, number>;
  /** Gap intervals [from,to] recorded between chunks. */
  gaps: Array<[number, number]>;
  diskWarned: boolean;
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
  /** Write chunk audio to disk (mkdir included). Rejected failures are non-fatal. */
  writeFile: (path: string, data: Buffer) => Promise<void>;
  /** Concatenate stored WAVs into one m4a at outPath. */
  assembleAudio: (files: string[], outPath: string) => Promise<void>;
  /** Remove the per-chunk directory after a successful assemble. */
  removeDir: (dir: string) => void;
  /** List filenames in a directory ("" entries tolerated). */
  listDir: (dir: string) => string[];
  /** Bytes free on the app-dir volume, or null when unknown. */
  freeSpace: () => number | null;
}

/** Sentence-final punctuation (incl. ellipsis) — marks a complete utterance. */
const SENTENCE_END = /[.?!…]\s*$/;

/** Idle gap after which a sentence-complete buffer is routed (ms). */
export const MEETING_FLUSH_IDLE_MS = 2500;
/** Hard cap: force-route even without sentence end (ms since first buffered turn). */
export const MEETING_MAX_BUFFER_MS = 20_000;
/** Hard cap: force-route even without sentence end (chars of buffered text). */
export const MEETING_MAX_BUFFER_CHARS = 400;

export class MeetingHandler {
  private deps: MeetingDeps;
  /** (meetingId, seq) already processed — idempotent against app retries. */
  private seen = new Set<string>();
  private active = new Map<string, MeetingState>();
  /** Per-meeting merge buffer: fragments awaiting a sentence end + idle gap. */
  private buffers = new Map<string, { text: string; firstAt: number; lastAt: number }>();

  constructor(deps: MeetingDeps) {
    this.deps = deps;
  }

  transcriptPath(meetingId: string): string {
    return join(getAppDir(), "meetings", `${safeId(meetingId)}.md`);
  }

  /** Directory holding the per-chunk WAVs for a meeting. */
  audioDir(meetingId: string): string {
    return join(getAppDir(), "meetings", safeId(meetingId));
  }

  /** Assembled recording path for a meeting. */
  recordingPath(meetingId: string): string {
    return join(getAppDir(), "meetings", `${safeId(meetingId)}.m4a`);
  }

  /** Ensure the meetings directory exists before the first append. */
  private ensureTranscriptDir(): void {
    mkdirSync(join(getAppDir(), "meetings"), { recursive: true });
  }

  /** Store chunk audio unless the volume is too full; warn once per meeting. */
  private async storeChunk(state: MeetingState, meetingId: string, seq: number, wav: Buffer): Promise<void> {
    const free = this.deps.freeSpace();
    if (free !== null && free < MIN_FREE_BYTES) {
      if (!state.diskWarned) {
        state.diskWarned = true;
        console.warn(`[PAILot] meeting ${meetingId}: disk low (${Math.round(free / 1024 / 1024)} MB free) — audio storage disabled for this meeting`);
      }
      return;
    }
    try {
      await this.deps.writeFile(join(this.audioDir(meetingId), `${seq}.wav`), wav);
      state.chunks.set(seq, wav); // only count what actually landed on disk
    } catch (e) {
      console.warn(`[PAILot] meeting ${meetingId} seq ${seq}: audio store failed: ${e instanceof Error ? e.message : String(e)}`);
    }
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
          chunks: new Map(),
          starts: new Map(),
          durations: new Map(),
          gaps: [],
          diskWarned: false,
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
          return "[PAILot] meeting ${meetingId} seq ${msg.seq}: bad audio — dropped";
        }

        const ts = typeof msg.startedAt === "number" ? msg.startedAt : this.deps.now();
        let state = this.active.get(meetingId);
        if (!state) {
          state = { sessionId, startedAt: ts, chunks: new Map(), starts: new Map(), durations: new Map(), gaps: [], diskWarned: false };
          this.active.set(meetingId, state);
        }
        state.starts.set(msg.seq, ts);
        state.durations.set(
          msg.seq,
          typeof msg.durationMs === "number" ? msg.durationMs : Math.round(wavDurationSeconds(wav) * 1000),
        );
        await this.storeChunk(state, meetingId, msg.seq, wav);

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
        const offset = state.startedAt != null ? ` +${formatOffset(ts - state.startedAt)}` : "";
        this.ensureTranscriptDir();
        await this.deps.appendFile(this.transcriptPath(meetingId), `[${stamp}${offset}] ${text}\n`);
        await this.bufferTurn(meetingId, text, ts);
        return `[PAILot] meeting ${meetingId} seq ${msg.seq}: buffered "${text}"`;
      }

      case "meeting_gap": {
        const meetingId = typeof msg.meetingId === "string" ? msg.meetingId : "";
        if (!meetingId) return "[PAILot] meeting_gap: missing meetingId — dropped";
        const from = typeof msg.startedAt === "number" ? msg.startedAt : this.deps.now();
        const to = typeof msg.endedAt === "number" ? msg.endedAt : this.deps.now();
        const reason = typeof msg.reason === "string" && msg.reason.trim() ? msg.reason.trim() : "unspecified";
        const state = this.active.get(meetingId);
        if (state) state.gaps.push([from, to]);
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
        const state = this.active.get(meetingId);
        this.active.delete(meetingId);
        // Drop the dedup set for this meeting so a reused id starts clean.
        for (const k of this.seen) {
          if (k.startsWith(`${meetingId}:`)) this.seen.delete(k);
        }

        // Flush any incomplete utterance still in the merge buffer.
        await this.flushBuffer(meetingId, sessionId, this.deps.now());
        const transcript = this.transcriptPath(meetingId);
        let recording: string | null = null;
        if (state && state.chunks.size > 0) {
          const outPath = this.recordingPath(meetingId);
          try {
            const files = await this.collectFiles(state, meetingId);
            await this.deps.assembleAudio(files, outPath);
            recording = outPath;
            this.deps.removeDir(this.audioDir(meetingId));
          } catch (e) {
            console.warn(`[PAILot] meeting ${meetingId}: audio assembly failed: ${e instanceof Error ? e.message : String(e)} — kept chunk files`);
          }
        }

        const suffix = recording ? `, recording: ${recording}` : "";
        await this.deps.routeToSession(sessionId, `[PAILot:meeting] ended, transcript: ${transcript}${suffix}`);
        await this.deps.replyToApp(sessionId, `[Meeting ended] transcript: ${transcript}${suffix}`, meetingId);
        return `[PAILot] meeting ${meetingId} stopped (lastSeq ${msg.lastSeq ?? "?"}) → ${transcript}${recording ? ` + ${recording}` : ""}`;
      }

      default:
        return `[PAILot] unknown meeting type "${type}" — dropped`;
    }
  }

  /** Ordered WAV list for ffmpeg concat: stored chunks by seq, silence for gaps. */
  private async collectFiles(state: MeetingState, meetingId: string): Promise<string[]> {
    const dir = this.audioDir(meetingId);
    const files: string[] = [];
    // Prefer what is actually on disk (write failures skipped it), in seq order.
    let onDisk: number[];
    try {
      onDisk = this.deps.listDir(dir)
        .filter((f) => /^\d+\.wav$/.test(f))
        .map((f) => Number(f.slice(0, -4)))
        .sort((a, b) => a - b);
    } catch {
      onDisk = [...state.chunks.keys()].sort((a, b) => a - b);
    }
    if (!onDisk.length) return [];

    let cursor = state.startedAt ?? state.starts.get(onDisk[0]) ?? 0;
    for (const seq of onDisk) {
      const start = state.starts.get(seq) ?? cursor;
      if (start > cursor) {
        // Fill the gap with silence so transcript offsets match the recording.
        const gapMs = Math.min(start - cursor, 60_000);
        const silPath = join(dir, `gap-${cursor}.wav`);
        try {
          await this.deps.writeFile(silPath, pcmWav(new Int16Array(Math.floor((gapMs / 1000) * 16_000))));
          files.push(silPath);
        } catch { /* silence best-effort; offsets stay close */ }
      }
      files.push(join(dir, `${seq}.wav`));
      // Timeline advances by the chunk's audio length, not just to its start.
      cursor = Math.max(cursor, start + (state.durations.get(seq) ?? 0));
    }
    return files;
  }

  /** Append a fragment to the merge buffer and route it if the flush rule fires. */
  private async bufferTurn(meetingId: string, text: string, ts: number): Promise<void> {
    // An arriving fragment proves the speaker paused: if the buffered text ended a
    // sentence and the gap since its last turn is long enough, route it first.
    const prev = this.buffers.get(meetingId);
    if (prev && SENTENCE_END.test(prev.text) && ts - prev.lastAt >= MEETING_FLUSH_IDLE_MS) {
      await this.flushBuffer(meetingId, "", ts);
    }
    let buf = this.buffers.get(meetingId);
    if (!buf) {
      buf = { text, firstAt: ts, lastAt: ts };
      this.buffers.set(meetingId, buf);
    } else {
      buf.text += " " + text;
      buf.lastAt = ts;
    }
    // A trailing fragment with no successor is flushed by meeting_stop.
    if (ts - buf.firstAt >= MEETING_MAX_BUFFER_MS || buf.text.length >= MEETING_MAX_BUFFER_CHARS) {
      await this.flushBuffer(meetingId, "", ts);
    }
  }

  /** Route the buffered text as one message and clear it. No-op when empty. */
  private async flushBuffer(meetingId: string, sessionId: string, ts: number): Promise<void> {
    const buf = this.buffers.get(meetingId);
    if (!buf || !buf.text.trim()) {
      this.buffers.delete(meetingId);
      return;
    }
    this.buffers.delete(meetingId);
    const active = this.active.get(meetingId);
    const sid = sessionId || active?.sessionId || "";
    if (!sid) return;
    await this.deps.routeToSession(sid, `[PAILot:meeting] ${buf.text}`);
    await this.deps.replyToApp(sid, `[Meeting ${formatTime(ts)}] ${buf.text}`, meetingId);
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
    writeFile: async (path, data) => {
      mkdirSync(join(path, ".."), { recursive: true });
      await writeFile(path, data);
    },
    assembleAudio: defaultAssembleAudio,
    removeDir: (dir) => { rmSync(dir, { recursive: true, force: true }); },
    listDir: (dir) => readdirSync(dir),
    freeSpace: () => defaultFreeSpace(getAppDir()),
  });
}
