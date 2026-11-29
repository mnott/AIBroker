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
  assert.match(line!, /routed/);
  assert.equal(deps.captured.routed.length, 1);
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
  const deps = makeDeps("hi");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0, durationMs: 12_000, audioBase64: AUDIO, sessionId: "s1" });
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: T0 + 12_000, durationMs: 12_000, audioBase64: AUDIO, sessionId: "s1" });
  await h.handle({ type: "meeting_stop", meetingId: "m1", sessionId: "s1", lastSeq: 2 });

  assert.deepEqual(deps.captured.assembled[0].files.map((f) => f.split("/").pop()), ["1.wav", "2.wav"]);
  assert.match(readFileSync(h.transcriptPath("m1"), "utf8"), /\[09:00:00 \+00:00\] hi\n\[09:00:12 \+00:12\] hi\n$/);
});

test("pcmWav header round-trips through wavDurationSeconds", () => {
  assert.equal(wavDurationSeconds(pcmWav(new Int16Array(32_000))), 2);
});

test("three fragments within 2 s without final punctuation -> one routed message", async () => {
  const frags = ["we can", "like on the watch", "do it."];
  let k = 0;
  const deps = makeDeps(() => frags[k++] ?? "next");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });

  for (let i = 1; i <= 3; i++) {
    nowMs = T0 + i * 1_500; // 1.5 s apart, total span < idle gap
    await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: i, startedAt: nowMs, audioBase64: AUDIO, sessionId: "s1" });
  }
  assert.equal(deps.captured.routed.length, 0);

  // Idle gap after the last fragment routes the merged text as one message.
  nowMs = T0 + 3 * 1_500 + 2_500;
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 4, startedAt: nowMs, audioBase64: AUDIO, sessionId: "s1" });
  assert.equal(deps.captured.routed.length, 1);
  assert.equal(deps.captured.routed[0], "s1|[PAILot:meeting] we can like on the watch do it.");
});

test("sentence end + 2.5 s gap -> two messages", async () => {
  const texts = ["first sentence.", "second sentence.", "third."];
  let n = 0;
  const deps = makeDeps(() => texts[n++] ?? "");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });

  nowMs = T0 + 1_000;
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: nowMs, audioBase64: AUDIO, sessionId: "s1" });
  assert.equal(deps.captured.routed.length, 0); // sentence ends but gap not yet reached

  nowMs = T0 + 3_500; // 2.5 s idle after the last turn -> flush #1
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: nowMs, audioBase64: AUDIO, sessionId: "s1" });
  assert.equal(deps.captured.routed.length, 1);
  assert.equal(deps.captured.routed[0], "s1|[PAILot:meeting] first sentence.");

  nowMs = T0 + 6_000; // another 2.5 s idle -> flush #2
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 3, startedAt: nowMs, audioBase64: AUDIO, sessionId: "s1" });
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
  const deps = makeDeps(() => "word");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });

  // Time cap: 20 s since the first buffered turn, fragments 1.5 s apart (never idle).
  for (let i = 1; i <= 15; i++) {
    nowMs = T0 + i * 1_500;
    await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: i, startedAt: nowMs, audioBase64: AUDIO, sessionId: "s1" });
  }
  assert.equal(deps.captured.routed.length, 1); // forced at the 20 s mark

  // Char cap: a buffer reaching >= 400 chars routes immediately.
  const longDeps = makeDeps(() => "x".repeat(250));
  const h2 = new MeetingHandler(longDeps);
  await h2.handle({ type: "meeting_start", meetingId: "m2", sessionId: "s1", startedAt: T0 });
  await h2.handle({ type: "meeting_chunk", meetingId: "m2", seq: 1, startedAt: T0 + 500, audioBase64: AUDIO, sessionId: "s1" });
  assert.equal(longDeps.captured.routed.length, 0);
  await h2.handle({ type: "meeting_chunk", meetingId: "m2", seq: 2, startedAt: T0 + 1_000, audioBase64: AUDIO, sessionId: "s1" });
  assert.equal(longDeps.captured.routed.length, 1); // 501 chars >= cap
});

test("transcript keeps per-turn lines even when routing is merged", async () => {
  const deps = makeDeps(() => "fragment");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  for (let i = 1; i <= 3; i++) {
    nowMs = T0 + i * 1_500;
    await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: i, startedAt: nowMs, audioBase64: AUDIO, sessionId: "s1" });
  }
  const body = readFileSync(h.transcriptPath("m1"), "utf8");
  assert.equal(body.split("\n").filter(Boolean).length, 3);
  assert.match(body, /\[09:00:01 \+00:01\] fragment/);
});
