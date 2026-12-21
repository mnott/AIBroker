import "./home-guard.js";
/**
 * test/manage-api-error-alert.test.ts — the manager alerts the operator ONCE
 * when a managed session's turns keep ending in API errors (live 2026-12-01:
 * 14 consecutive server_error turns over 4h, the manager logged "goal still
 * active" every tick and told nobody; the operator found the hung session by
 * hand). The streak is read from the transcript tail, so it works even while
 * the pane keeps moving (retry entries) — which is why the check sits before
 * the `working` continue in the tick loop.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SID = "99999999-2222-3333-4444-555555555555";
const NOW = new Date(2026, 11, 1, 4, 20, 0).getTime();

// A pane that reads as a live Claude session so the tick reaches the alert.
const PANE = "▄▄▄ ▄▄▄\n\n ● Working…\n";

mock.module("../src/core/session-discovery.js", {
  namedExports: {
    ...(await import("../src/core/session-discovery.js")),
    discoverLiveSessions: () => [{ id: SID, aibrokerId: SID, name: "PAI", paiName: "PAI" }],
    discoverLiveSessionsAsync: async () => [{ id: SID, aibrokerId: SID, name: "PAI", paiName: "PAI" }],
  },
});

// The tick reads the pane through session-content.js; without a mock the read
// fails in the sandbox and the tick skips the session before the alert runs.
mock.module("../src/daemon/session-content.js", {
  namedExports: {
    ...(await import("../src/daemon/session-content.js")),
    readSessionContent: async () => ({ sessionId: SID, name: "PAI", content: PANE, lineCount: 3, atPrompt: false, paiName: "PAI" }),
    readSessionContentAsync: async () => ({ sessionId: SID, name: "PAI", content: PANE, lineCount: 3, atPrompt: false, paiName: "PAI" }),
  },
});

// A reliable enumeration is what keeps the session managed instead of dropped.
mock.module("../src/transport/sync-facade.js", {
  namedExports: {
    ...(await import("../src/transport/sync-facade.js")),
    wasLastEnumerationReliable: () => true,
  },
});

const routed: [string, string, string][] = [];
mock.module("../src/core/state.js", {
  namedExports: {
    ...(await import("../src/core/state.js")),
    getAibpBridge: () => ({ routeToMobile: (id: string, text: string, kind: string) => routed.push([id, text, kind]) }),
  },
});

const M = await import("../src/daemon/manage.js");

const dir = mkdtempSync(join(tmpdir(), "pai-api-err-test-"));
function transcript(lines: string[]): string {
  const file = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(file, lines.map((l) => l + "\n").join(""));
  return file;
}

const ts = (base: number, min: number) => new Date(base + min * 60_000).toISOString();
const errEntry = (base: number, min: number, text: string) =>
  JSON.stringify({ type: "assistant", timestamp: ts(base, min), isApiErrorMessage: true, error: "server_error", message: { content: [{ type: "text", text }] } });
const okEntry = (base: number, min: number) =>
  JSON.stringify({ type: "assistant", timestamp: ts(base, min), message: { content: [{ type: "text", text: "done" }] } });

function entry(file: string): any {
  return {
    sessionId: SID, name: "PAI", objective: "x", pending: [], history: [],
    lastRearmAt: NOW, lastChangeAt: NOW - 3 * 60 * 60_000, lastHash: "", paused: false, startedAt: NOW,
    transcriptFile: file,
  } as any;
}

// ---- pure function tests ----

test("apiErrorStreak finds a trailing run of API-error assistant entries", () => {
  const base = NOW - 25 * 60_000;
  const lines = [
    okEntry(base, 0),
    errEntry(base, 5, "API Error: No response from API (waited 7m)."),
    errEntry(base, 15, "API Error: No response from API (waited 7m)."),
    errEntry(base, 25, "API Error: No response from API (waited 10m on the retry)."),
  ];
  const s = M.apiErrorStreak(lines);
  assert.ok(s, "must find the streak");
  assert.equal(s.count, 3);
  assert.equal(s.firstAt, base + 5 * 60_000);
  assert.match(s.lastText, /^API Error: No response/);
});

test("apiErrorStreak stops at a successful assistant entry", () => {
  const base = NOW - 25 * 60_000;
  const lines = [
    errEntry(base, 0, "API Error: boom"),
    errEntry(base, 10, "API Error: boom"),
    errEntry(base, 20, "API Error: boom"),
    okEntry(base, 24),
  ];
  assert.equal(M.apiErrorStreak(lines), null);
});

test("apiErrorStreak ignores non-assistant entries and unparseable lines", () => {
  const base = NOW - 25 * 60_000;
  const lines = [
    JSON.stringify({ type: "user", timestamp: ts(base, 0), message: { content: "hi" } }),
    "{not json",
    errEntry(base, 5, "API Error: boom"),
    JSON.stringify({ type: "system", subtype: "informational", timestamp: ts(base, 12) }),
    errEntry(base, 15, "API Error: boom"),
    errEntry(base, 25, "API Error: boom"),
  ];
  const s = M.apiErrorStreak(lines);
  assert.ok(s);
  assert.equal(s.count, 3);
});

// ---- tick integration tests ----

test("3 API-error entries over 25 min alert the operator exactly once over two ticks", async () => {
  routed.length = 0;
  const base = NOW - 25 * 60_000;
  const file = transcript([
    okEntry(base, 0),
    errEntry(base, 5, "API Error: No response from API (waited 7m, then 10m on the retry). If a proxy or gateway on your network holds responses until they complete, raise API_TIMEOUT_MS or CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS to wait longer."),
    errEntry(base, 15, "API Error: No response from API (waited 7m)."),
    errEntry(base, 25, "API Error: No response from API (waited 10m on the retry)."),
  ]);
  const e = entry(file);
  await M.runTickForTest(NOW, e);
  await M.runTickForTest(NOW + 60_000, e);
  assert.equal(routed.length, 1, `expected exactly one alert over two ticks, got ${routed.length}: ${JSON.stringify(routed)}`);
  assert.equal(routed[0][0], SID);
  assert.match(routed[0][1], /PAI/);
  assert.match(routed[0][1], /API error/i);
  assert.match(routed[0][1], /20m/);
});

test("2 errors over 25 min: no alert", async () => {
  routed.length = 0;
  const base = NOW - 25 * 60_000;
  const file = transcript([
    okEntry(base, 0),
    errEntry(base, 10, "API Error: boom"),
    errEntry(base, 25, "API Error: boom"),
  ]);
  await M.runTickForTest(NOW, entry(file));
  assert.equal(routed.length, 0);
});

test("3 errors within 5 minutes: no alert", async () => {
  routed.length = 0;
  const base = NOW - 25 * 60_000;
  const file = transcript([
    okEntry(base, 0),
    errEntry(base, 20, "API Error: boom"),
    errEntry(base, 23, "API Error: boom"),
    errEntry(base, 25, "API Error: boom"),
  ]);
  await M.runTickForTest(NOW, entry(file));
  assert.equal(routed.length, 0);
});

test("error streak, then a success, then a new streak: two alerts in total", async () => {
  routed.length = 0;
  const base = NOW - 25 * 60_000;
  // Streak 1: three errors spanning 25 min.
  const file1 = transcript([
    okEntry(base, 0),
    errEntry(base, 5, "API Error: boom one"),
    errEntry(base, 15, "API Error: boom two"),
    errEntry(base, 25, "API Error: boom three"),
  ]);
  await M.runTickForTest(NOW, entry(file1));
  assert.equal(routed.length, 1);

  // A success lands — state clears.
  const file2 = transcript([
    okEntry(base, 0),
    errEntry(base, 5, "API Error: boom one"),
    errEntry(base, 15, "API Error: boom two"),
    errEntry(base, 25, "API Error: boom three"),
    okEntry(base, 30),
  ]);
  await M.runTickForTest(NOW + 6 * 60_000, entry(file2));
  assert.equal(routed.length, 1, "a success must not alert");

  // New streak of three errors spanning 25 min again.
  const file3 = transcript([
    okEntry(base, 0),
    errEntry(base, 5, "API Error: boom one"),
    errEntry(base, 15, "API Error: boom two"),
    errEntry(base, 25, "API Error: boom three"),
    okEntry(base, 30),
    errEntry(base, 35, "API Error: boom four"),
    errEntry(base, 45, "API Error: boom five"),
    errEntry(base, 55, "API Error: boom six"),
  ]);
  await M.runTickForTest(NOW + 31 * 60_000, entry(file3));
  assert.equal(routed.length, 2, `a new streak after a success must alert again, got ${routed.length}`);

  rmSync(dir, { recursive: true, force: true });
});
