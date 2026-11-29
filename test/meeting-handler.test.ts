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
    now: () => T0,
    captured,
  };
}

const AUDIO = Buffer.from("fake-wav").toString("base64");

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

  assert.match(line!, /routed "hello world"/);
  // Per-turn routing: exactly one agent message, prefixed.
  assert.deepEqual(deps.captured.routed, ["s1|[PAILot:meeting] hello world"]);
  // Text reply flagged with meetingId (flag enforcement is hub-side in gateway).
  assert.deepEqual(deps.captured.replies, [{ sessionId: "s1", text: "[Meeting 09:00:05] hello world", meetingId: "m1" }]);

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
  const ended = deps.captured.routed.at(-1)!;
  assert.equal(ended, `s1|[PAILot:meeting] ended, transcript: ${h.transcriptPath("m1")}`);
  assert.equal(deps.captured.replies.at(-1)!.text, `[Meeting ended] transcript: ${h.transcriptPath("m1")}`);

  // Dedup set is purged: a reused id starts clean.
  const after = await h.handle({ type: "meeting_chunk", meetingId: "m1", seq: 1, startedAt: T0 + 3_000, audioBase64: AUDIO, sessionId: "s1" });
  assert.match(after!, /routed/);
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
