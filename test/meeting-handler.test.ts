import "./home-guard.js";
/**
 * Meeting-mode wire contract (PAILot app ↔ hub): meeting_start/chunk/gap/stop.
 * Pins idempotency on (meetingId,seq), empty/hallucinated-STT drops, the
 * transcript line formats, per-turn routing, and the stop message.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAppDir } from "../src/core/persistence.js";
import { MeetingHandler, formatTime, isMeetingMessage, type MeetingDeps } from "../src/adapters/pailot/meeting.js";

const T0 = new Date(2026, 10, 28, 9, 0, 0).getTime(); // 09:00:00 local

interface Captured {
  routed: string[];
  replies: Array<{ sessionId: string; text: string; meetingId: string }>;
}

function makeDeps(transcribeText: string | ((wav: Buffer) => string)): MeetingDeps & { captured: Captured } {
  const dir = mkdtempSync(join(tmpdir(), "meeting-test-"));
  setAppDir(dir);
  const captured: Captured = { routed: [], replies: [] };
  return {
    transcribe: async (wav) => (typeof transcribeText === "function" ? transcribeText(wav) : transcribeText),
    appendFile: async (path, data) => {
      // Real handler uses appendPrivate; mirror it against the temp dir.
      appendFileSync(path, data);
    },
    routeToSession: async (sessionId, text) => { captured.routed.push(`${sessionId}|${text}`); },
    replyToApp: async (sessionId, text, meetingId) => { captured.replies.push({ sessionId, text, meetingId }); },
    now: () => nowMs,
    captured,
  };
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
  const deps = makeDeps("hello world");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });
  const line = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 5_000, audioBase64: AUDIO, sessionId: "s1" });

  assert.match(line!, /buffered "hello world"/);
  // Merged routing: nothing sent until the idle gap passes (sentence-complete fragment).
  assert.equal(deps.captured.routed.length, 0);
  nowMs = T0 + 5_000 + 2_500;
  await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 2, startedAt: nowMs, audioBase64: AUDIO, sessionId: "s1" });
  assert.deepEqual(deps.captured.routed, ["s1|[PAILot:meeting] hello world"]);
  // Text reply flagged with meetingId (flag enforcement is hub-side in gateway).
  assert.deepEqual(deps.captured.replies, [{ sessionId: "s1", text: "[Meeting 09:00:07] hello world", meetingId: "m1" }]);

  const path = h.transcriptPath("m1");
  assert.match(readFileSync(path, "utf8"), /\[09:00:05\] hello world\n$/);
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

  assert.match(first!, /routed/);
  assert.match(second!, /duplicate — ignored/);
  assert.equal(deps.captured.routed.length, 1);
  assert.equal(deps.captured.replies.length, 1);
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

  assert.match(line!, /stopped .*→ .*meetings\/m1\.md/);
  // Stop flushes the open buffer first, then the ended message.
  assert.deepEqual(deps.captured.routed, [
    "s1|[PAILot:meeting] hello",
    `s1|[PAILot:meeting] ended, transcript: ${h.transcriptPath("m1")}`,
  ]);
  assert.equal(deps.captured.replies.at(-1)!.text, `[Meeting ended] transcript: ${h.transcriptPath("m1")}`);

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

test("three fragments within 2 s without final punctuation -> one routed message", async () => {
  const deps = makeDeps(() => "fragment");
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
  assert.equal(deps.captured.routed[0], "s1|[PAILot:meeting] fragment fragment fragment");
});

test("sentence end + 2.5 s gap -> two messages", async () => {
  const texts = ["first sentence.", "second sentence."];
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
    `s1|[PAILot:meeting] ended, transcript: ${h.transcriptPath("m1")}`,
  ]);
});

test("hard caps force a route without sentence end", async () => {
  const deps = makeDeps(() => "word");
  const h = new MeetingHandler(deps);
  await h.handle({ type: "meeting_start", meetingId: "m1", sessionId: "s1", startedAt: T0 });

  // Time cap: 20 s since the first buffered turn, fragments 1.5 s apart (never idle).
  for (let i = 1; i <= 14; i++) {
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
  assert.match(body, /\[09:00:01\] fragment/);
});
