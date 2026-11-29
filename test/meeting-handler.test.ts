import "./home-guard.js";
/**
 * Meeting-mode wire contract (PAILot app ↔ hub): meeting_start/chunk/gap/stop.
 * Pins idempotency on (meetingId,seq), empty/hallucinated-STT drops, the
 * transcript line formats, per-turn routing, and the stop message.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, appendFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAppDir } from "../src/core/persistence.js";
import { MeetingHandler, pcmWav, wavDurationSeconds, formatTime, isMeetingMessage, type MeetingDeps } from "../src/adapters/pailot/meeting.js";

const T0 = new Date(2026, 10, 28, 9, 0, 0).getTime(); // 09:00:00 local

interface Captured {
  routed: string[];
  replies: Array<{ sessionId: string; text: string; meetingId: string }>;
  /** Paths passed to assembleAudio, one entry per call. */
  assembled: Array<{ files: string[]; outPath: string }>;
}

function makeDeps(
  transcribeText: string | ((wav: Buffer) => string),
  opts: { freeSpace?: number | null; assembleFail?: boolean } = {},
): MeetingDeps & { captured: Captured } {
  const dir = mkdtempSync(join(tmpdir(), "meeting-test-"));
  setAppDir(dir);
  const captured: Captured = { routed: [], replies: [], assembled: [] };
  return {
    transcribe: async (wav) => (typeof transcribeText === "function" ? transcribeText(wav) : transcribeText),
    appendFile: async (path, data) => {
      // Real handler uses appendPrivate; mirror it against the temp dir.
      appendFileSync(path, data);
    },
    routeToSession: async (sessionId, text) => { captured.routed.push(`${sessionId}|${text}`); },
    replyToApp: async (sessionId, text, meetingId) => { captured.replies.push({ sessionId, text, meetingId }); },
    now: () => nowMs,
    writeFile: async (path, data) => { mkdirSync(join(path, ".."), { recursive: true }); appendFileSync(path, data); },
    assembleAudio: async (files, outPath) => {
      captured.assembled.push({ files, outPath });
      if (opts.assembleFail) throw new Error("ffmpeg exploded");
      appendFileSync(outPath, "fake-m4a");
    },
    removeDir: (d) => { rmSyncSafe(d); },
    listDir: (d) => { try { return readdirSync(d); } catch { return []; } },
    freeSpace: () => opts.freeSpace ?? null,
    captured,
  };
}

function rmSyncSafe(p: string): void {
  try { rmSync(p, { recursive: true, force: true }); } catch { /* mirror real force:true */ }
}

const AUDIO = Buffer.from("fake-wav").toString("base64");

/** Real 16 kHz WAV (0.1 s) whose samples all equal `id` — the mock STT maps merged audio back to chunks. */
const audioOf = (id: number) => pcmWav(new Int16Array(1600).fill(id)).toString("base64");

/** STT mock: text of a (possibly concatenated) WAV = pieces[id-1] of each distinct chunk id in it, joined. */
function piecesStt(pieces: string[] | ((id: number) => string), calls?: Buffer[]): (wav: Buffer) => string {
  return (wav) => {
    calls?.push(wav);
    const ids: number[] = [];
    for (let o = 44; o + 2 <= wav.length; o += 3200) {
      const v = wav.readInt16LE(o);
      if (ids[ids.length - 1] !== v) ids.push(v);
    }
    return ids.map((i) => (typeof pieces === "function" ? pieces(i) : pieces[i - 1])).join(" ");
  };
}

/** Mutable clock: tests drive the merge flush timers through this. */
let nowMs = T0;

test("meeting_start registers the meeting", async () => {
  const deps = makeDeps("hello");
  const h = new MeetingHandler(deps);
  const line = await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  assert.match(line!, /meeting m1 started \(session s1\)/);
});

test("chunk → STT stub → routed message + reply + transcript append", async () => {
  const deps = makeDeps("hello world.");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  const line = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 5_000, audioBase64: AUDIO, sessionId: "s1" });

  assert.match(line!, /buffered "hello world\."/);
  // Merged routing: nothing sent until the idle gap passes (sentence-complete fragment).
  assert.equal(deps.captured.routed.length, 0);
  nowMs = T0 + 5_000 + 2_500;
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: nowMs, audioBase64: AUDIO, sessionId: "s1" });
  assert.deepEqual(deps.captured.routed, ["s1|[PAILot:meeting] hello world."]);
  // Text reply flagged with meetingId (flag enforcement is hub-side in gateway).
  assert.deepEqual(deps.captured.replies, [{ sessionId: "s1", text: "[Meeting 09:00:07] hello world.", meetingId: "m1" }]);

  const path = h.transcriptPath("m1");
  // Group 1 flushed (its line written); group 2 is still buffered until stop.
  assert.match(readFileSync(path, "utf8"), /^\[09:00:05 \+00:05\] hello world\.\n$/);
  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 2 });
  assert.match(readFileSync(path, "utf8"), /\[09:00:05 \+00:05\] hello world\.\n\[09:00:07 \+00:07\] hello world\.\n$/);
});

test("chunk audio is stored under meetings/<id>/<seq>.wav", async () => {
  const deps = makeDeps("hello");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 1_000, audioBase64: AUDIO, sessionId: "s1" });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: T0 + 2_000, audioBase64: AUDIO, sessionId: "s1" });

  assert.ok(existsSync(join(h.audioDir("m1"), "1.wav")));
  assert.ok(existsSync(join(h.audioDir("m1"), "2.wav")));
});

test("stop assembles in seq order and names both paths", async () => {
  const deps = makeDeps("hello");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  // Out-of-order arrival: seq 2 before seq 1.
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: T0 + 1_000, durationMs: 1_000, audioBase64: AUDIO, sessionId: "s1" });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0, durationMs: 1_000, audioBase64: AUDIO, sessionId: "s1" });
  const line = await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 2 });

  assert.equal(deps.captured.assembled.length, 1);
  const { files, outPath } = deps.captured.assembled[0];
  assert.deepEqual(files.map((f) => f.split("/").pop()), ["1.wav", "2.wav"]);
  assert.equal(outPath, h.recordingPath("m1"));

  assert.match(line!, /→ .*meetings\/m1\.md \+ .*meetings\/m1\.m4a/);
  assert.equal(deps.captured.routed.at(-1), `s1|[PAILot:meeting] ended, transcript: ${h.transcriptPath("m1")}, recording: ${h.recordingPath("m1")}`);
  assert.equal(deps.captured.replies.at(-1)!.text, `[Meeting ended] transcript: ${h.transcriptPath("m1")}, recording: ${h.recordingPath("m1")}`);

  // Per-chunk files removed after a successful assemble.
  assert.ok(!existsSync(h.audioDir("m1")));
});

test("gap between chunks is filled with silence in the concat list", async () => {
  const deps = makeDeps("hello");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0, durationMs: 1_000, audioBase64: AUDIO, sessionId: "s1" });
  await h.handle({ type: "meeting_gap", meetingId: "m1", sessionId: "s1", startedAt: T0 + 1_000, endedAt: T0 + 5_000, reason: "silence" });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: T0 + 5_000, durationMs: 1_000, audioBase64: AUDIO, sessionId: "s1" });
  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 2 });

  const names = deps.captured.assembled[0].files.map((f) => f.split("/").pop());
  assert.equal(names.length, 3);
  assert.match(names[1]!, /^gap-\d+\.wav$/); // silence between the two chunks
});

test("disk guard: low free space skips storing but keeps routing", async () => {
  const deps = makeDeps("hello", { freeSpace: 10 * 1024 * 1024 });
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  const line = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 1_000, audioBase64: AUDIO, sessionId: "s1" });

  assert.match(line!, /buffered "hello"/); // transcription unaffected
  assert.ok(!existsSync(h.audioDir("m1")));
  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 1 });
  assert.equal(deps.captured.assembled.length, 0); // nothing to assemble
});

test("assemble failure keeps chunk files and reports only the transcript", async () => {
  const deps = makeDeps("hello", { assembleFail: true });
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 1_000, audioBase64: AUDIO, sessionId: "s1" });
  const line = await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 1 });

  assert.match(line!, /→ .*meetings\/m1\.md$/);
  assert.ok(existsSync(join(h.audioDir("m1"), "1.wav"))); // kept for a retry
});

test("gap marker line written to transcript", async () => {
  const deps = makeDeps("");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  const line = await h.handle({ type: "meeting_gap", meetingId: "m1", sessionId: "s1", startedAt: T0, endedAt: T0 + 30_000, reason: "silence" });

  assert.match(line!, /gap 09:00:00-09:00:30 \(silence\)/);
  assert.match(readFileSync(h.transcriptPath("m1"), "utf8"), /\[09:00:00-09:00:30\] -- gap \(silence\) --\n$/);
});

test("duplicate (meetingId,seq) is ignored — no second route/reply", async () => {
  const deps = makeDeps("hello world");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  const first = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: T0 + 1_000, audioBase64: AUDIO, sessionId: "s1" });
  nowMs = T0 + 3_500; // idle gap passes so the buffered turn routes
  const second = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: T0 + 1_000, audioBase64: AUDIO, sessionId: "s1" });

  assert.match(first!, /buffered/);
  assert.match(second!, /duplicate — ignored/);
  assert.equal(deps.captured.routed.length, 0);
  assert.equal(deps.captured.replies.length, 0);
});

test("empty STT is dropped — nothing routed, replied, or appended", async () => {
  const deps = makeDeps("");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  const line = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 3, startedAt: T0 + 2_000, audioBase64: AUDIO, sessionId: "s1" });

  assert.match(line!, /empty transcript — dropped/);
  assert.equal(deps.captured.routed.length, 0);
  assert.equal(deps.captured.replies.length, 0);
});

test("stop routes the ended message with the transcript path", async () => {
  const deps = makeDeps("hello");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 1_000, audioBase64: AUDIO, sessionId: "s1" });
  const line = await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 1 });

  assert.match(line!, /stopped .*→ .*meetings\/m1\.md \+ .*meetings\/m1\.m4a/);
  // Stop flushes the open buffer first, then the ended message.
  assert.deepEqual(deps.captured.routed, [
    "s1|[PAILot:meeting] hello",
    `s1|[PAILot:meeting] ended, transcript: ${h.transcriptPath("m1")}, recording: ${h.recordingPath("m1")}`,
  ]);
  assert.equal(deps.captured.replies.at(-1)!.text, `[Meeting ended] transcript: ${h.transcriptPath("m1")}, recording: ${h.recordingPath("m1")}`);

  // Dedup set is purged: a reused id starts clean.
  const after = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 3_000, audioBase64: AUDIO, sessionId: "s1" });
  assert.match(after!, /buffered/);
});

test("missing fields are dropped with a reason", async () => {
  const deps = makeDeps("x");
  const h = new MeetingHandler(deps);
  assert.match(await h.handle({ type: "meeting_chunk", seq: 1, audioBase64: AUDIO })!, /missing sessionId/);
  assert.match(await h.handle({ type: "meeting_chunk", meetingId: "m2", sessionId: "s1", audioBase64: AUDIO })!, /missing seq/);
  assert.equal(deps.captured.routed.length, 0);
});

test("delivered text carries [PAILot:meeting] exactly once (no double prefix)", async () => {
  // Regression: the hub used to re-tag meeting turns as "[PAILot] [PAILot:meeting] …"
  // because commands.ts only recognised [PAILot] and [PAILot:voice] as channel tags.
  const deps = makeDeps("hello");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 1_000, audioBase64: AUDIO, sessionId: "s1" });
  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 1 }); // flush the merge buffer
  const delivered = deps.captured.routed[0].split("|")[1];
  assert.equal(delivered.startsWith("[PAILot:meeting] "), true);
  assert.equal(delivered.match(/\[PAILot/g)?.length, 1);
});

test("noise annotation (*thud*, [Music], ♪) is dropped — not routed, replied, or appended", async () => {
  for (const noise of ["*thud*", "[Music]", "(coughs)", "[BLANK_AUDIO]", "♪"]) {
    const deps = makeDeps(noise);
    const h = new MeetingHandler(deps);
    await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
    const line = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 5, startedAt: T0 + 2_000, audioBase64: AUDIO, sessionId: "s1" });
    assert.match(line!, /noise annotation .* — dropped/, `should drop "${noise}"`);
    assert.equal(deps.captured.routed.length, 0, `"${noise}" must not reach the session`);
    assert.equal(deps.captured.replies.length, 0);
  }
});

test("short-chunk Whisper hallucination (\"Amen.\" on a 1 s clip) is dropped", async () => {
  const deps = makeDeps("Amen.");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  const line = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 6, startedAt: T0 + 2_000, durationMs: 1_000, audioBase64: AUDIO, sessionId: "s1" });
  assert.match(line!, /hallucination .* — dropped/);
  assert.equal(deps.captured.routed.length, 0);
});

test("a real \"Amen.\" on a long chunk survives", async () => {
  const deps = makeDeps("Amen.");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  const line = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 7, startedAt: T0 + 2_000, durationMs: 5_000, audioBase64: AUDIO, sessionId: "s1" });
  assert.match(line!, /buffered "Amen\."/);
  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 7 }); // flush
  assert.equal(deps.captured.routed[0], "s1|[PAILot:meeting] Amen.");
});

test("isMeetingMessage gates the four wire types only", () => {
  assert.equal(isMeetingMessage("meeting_start"), true);
  assert.equal(isMeetingMessage("meeting_chunk"), true);
  assert.equal(isMeetingMessage("meeting_gap"), true);
  assert.equal(isMeetingMessage("meeting_stop"), true);
  assert.equal(isMeetingMessage("voice"), false);
  assert.equal(isMeetingMessage(undefined), false);
});

test("formatTime renders local HH:MM:SS", () => {
  assert.equal(formatTime(T0), "09:00:00");
  assert.equal(formatTime(T0 + 61_000), "09:01:01");
});

test("contiguous chunks get no silence; offsets track the recording", async () => {
  const deps = makeDeps(piecesStt(["hi", "ho"]));
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0, durationMs: 12_000, audioBase64: audioOf(1), sessionId: "s1" });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: T0 + 12_000, durationMs: 12_000, audioBase64: audioOf(2), sessionId: "s1" });
  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 2 });

  assert.deepEqual(deps.captured.assembled[0].files.map((f) => f.split("/").pop()), ["1.wav", "2.wav"]);
  assert.match(readFileSync(h.transcriptPath("m1"), "utf8"), /\[09:00:00 \+00:00\] hi\n\[09:00:12 \+00:12\] ho\n$/);
});

test("pcmWav header round-trips through wavDurationSeconds", () => {
  assert.equal(wavDurationSeconds(pcmWav(new Int16Array(32_000))), 2);
});

test("three fragments within 2 s without final punctuation -> one routed message", async () => {
  const frags = ["we can", "like on the watch", "do it.", "next"];
  const deps = makeDeps(piecesStt(frags));
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });

  for (let i = 1; i <= 3; i++) {
    nowMs = T0 + i * 1_500; // 1.5 s apart, total span < idle gap
    await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: i, startedAt: nowMs, audioBase64: audioOf(i), sessionId: "s1" });
  }
  assert.equal(deps.captured.routed.length, 0);

  // Idle gap after the last fragment routes the merged text as one message.
  nowMs = T0 + 3 * 1_500 + 2_500;
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 4, startedAt: nowMs, audioBase64: audioOf(4), sessionId: "s1" });
  assert.equal(deps.captured.routed.length, 1);
  assert.equal(deps.captured.routed[0], "s1|[PAILot:meeting] we can like on the watch do it.");
});

test("sentence end + 2.5 s gap -> two messages", async () => {
  const texts = ["first sentence.", "second sentence.", "third."];
  const deps = makeDeps(piecesStt(texts));
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });

  nowMs = T0 + 1_000;
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: nowMs, audioBase64: audioOf(1), sessionId: "s1" });
  assert.equal(deps.captured.routed.length, 0); // sentence ends but gap not yet reached

  nowMs = T0 + 3_500; // 2.5 s idle after the last turn -> flush #1
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: nowMs, audioBase64: audioOf(2), sessionId: "s1" });
  assert.equal(deps.captured.routed.length, 1);
  assert.equal(deps.captured.routed[0], "s1|[PAILot:meeting] first sentence.");

  nowMs = T0 + 6_000; // another 2.5 s idle -> flush #2
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 3, startedAt: nowMs, audioBase64: audioOf(3), sessionId: "s1" });
  assert.equal(deps.captured.routed.length, 2);
  assert.equal(deps.captured.routed[1], "s1|[PAILot:meeting] second sentence.");
});

test("stop flushes the open buffer before the ended message", async () => {
  const deps = makeDeps("incomplete utterance");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 1_000, audioBase64: AUDIO, sessionId: "s1" });
  assert.equal(deps.captured.routed.length, 0);

  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 1 });
  assert.deepEqual(deps.captured.routed, [
    "s1|[PAILot:meeting] incomplete utterance",
    `s1|[PAILot:meeting] ended, transcript: ${h.transcriptPath("m1")}, recording: ${h.recordingPath("m1")}`,
  ]);
});

test("hard caps force a route without sentence end", async () => {
  const deps = makeDeps(piecesStt(() => "word"));
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });

  // Time cap: 20 s since the first buffered turn, fragments 1.5 s apart (never idle).
  for (let i = 1; i <= 15; i++) {
    nowMs = T0 + i * 1_500;
    await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: i, startedAt: nowMs, audioBase64: audioOf(i), sessionId: "s1" });
  }
  assert.equal(deps.captured.routed.length, 1); // forced at the 20 s mark

  // Char cap: a buffer reaching >= 400 chars routes immediately.
  const longDeps = makeDeps(piecesStt(() => "x".repeat(250)));
  const h2 = new MeetingHandler(longDeps);
  await h2.handle({ type: "meeting_start", meetingId: "m2", sessionId: "s1", startedAt: T0 });
  await h2.handle({ type: "meeting_chunk", meetingId: "m2", seq: 1, startedAt: T0 + 500, audioBase64: audioOf(1), sessionId: "s1" });
  assert.equal(longDeps.captured.routed.length, 0);
  await h2.handle({ type: "meeting_chunk", meetingId: "m2", seq: 2, startedAt: T0 + 1_000, audioBase64: audioOf(2), sessionId: "s1" });
  assert.equal(longDeps.captured.routed.length, 1); // 501 chars >= cap
});

test("transcript keeps per-turn lines even when routing is merged", async () => {
  const deps = makeDeps(piecesStt(() => "fragment"));
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  for (let i = 1; i <= 3; i++) {
    nowMs = T0 + i * 1_500;
    await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: i, startedAt: nowMs, durationMs: 1_500, audioBase64: audioOf(i), sessionId: "s1" });
  }
  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 3 });
  const body = readFileSync(h.transcriptPath("m1"), "utf8");
  assert.equal(body.split("\n").filter(Boolean).length, 3);
  assert.match(body, /\[09:00:01 \+00:01\] fragment\n/);
  assert.match(body, /\[09:00:04 \+00:04\] fragment\n/);
});

test("one STT call per sentence group, on the concatenated audio", async () => {
  const calls: Buffer[] = [];
  const deps = makeDeps(piecesStt(["AI, we can", "like on the watch", "do it."], calls));
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  for (let i = 1; i <= 3; i++) {
    nowMs = T0 + i * 1_000;
    await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: i, startedAt: nowMs, audioBase64: audioOf(i), sessionId: "s1" });
  }
  // The group audio grows turn by turn: last call carries all three chunks as one WAV.
  assert.equal(calls.length, 3);
  assert.equal(wavDurationSeconds(calls[2]).toFixed(1), "0.3");
  nowMs = T0 + 3_000 + 2_500;
  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 3 });
  assert.equal(deps.captured.routed[0], "s1|[PAILot:meeting] AI, we can like on the watch do it.");
  assert.equal(calls.length, 3); // flushing does not transcribe again
});

test("audio cap: a group never sends more than 25 s to STT", async () => {
  const calls: Buffer[] = [];
  const deps = makeDeps(piecesStt(() => "word", calls));
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  for (let i = 1; i <= 3; i++) {
    await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: i, startedAt: T0 + i * 1_000, durationMs: 10_000, audioBase64: audioOf(i), sessionId: "s1" });
  }
  assert.ok(calls.every((w) => wavDurationSeconds(w) <= 25));
  assert.equal(deps.captured.routed.length, 1); // third chunk would exceed 25 s -> previous group flushed
});

test("STT gets the transcript tail as prompt and the language locks after p >= 0.8", async () => {
  const seen: Array<{ prompt?: string; language?: string }> = [];
  const probs = [0.5, 0.9, 0.95];
  let n = 0;
  const deps = makeDeps("x");
  deps.transcribe = async (_wav, opts) => {
    seen.push({ prompt: opts?.prompt, language: opts?.language });
    return { text: `sentence number ${n + 1}.`, lang: n === 1 ? "de" : "en", langProb: probs[n++] };
  };
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  for (let i = 1; i <= 4; i++) {
    nowMs = T0 + i * 10_000; // every chunk follows an idle gap -> one group each
    await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: i, startedAt: nowMs, audioBase64: audioOf(i), sessionId: "s1" });
  }
  assert.deepEqual(seen[0], { prompt: undefined, language: undefined });
  assert.equal(seen[1].prompt, "sentence number 1.");
  assert.equal(seen[1].language, undefined); // p = 0.5: not locked
  assert.equal(seen[2].language, "de"); // call 2 detected "de" at 0.9 -> locked for the rest
  assert.equal(seen[3].language, "de"); // later detections (en, 0.95) do not re-lock
  assert.match(seen[3].prompt!, /sentence number 2\./);
  assert.ok(seen[3].prompt!.length <= 200);
});
