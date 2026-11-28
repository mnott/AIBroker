import "./home-guard.js";
/**
 * A goal session is never idle, so the typed handover ask never fired and the
 * session compacted at 931k with nothing written. The ask is now a marker the
 * handover-due hook delivers once; the trigger comes from the project's
 * lowest measured compaction.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handoverDue, measuredCompactForProject, effectiveCompactK, bandOf, writeHandoverMarker, handoverMarkerPath, compactionReading, handoverMissed } from "../src/daemon/manage.js";

const session = (over = {}) => ({ sessionId: "s", name: "S", objective: "", pending: [], history: [], ...over }) as import("../src/daemon/manage.js").ManagedSession;

const HOOK = join(import.meta.dirname, "..", "hooks", "handover-due.mjs");

test("band due while busy: typed decision holds off, ungated decision is due", () => {
  const base = { contextK: 925, effectiveK: 931, handoverDoneK: undefined, lastAskAt: undefined, now: Date.now() };
  assert.equal(handoverDue({ ...base, idleMs: 0 }).due, false);
  assert.equal(handoverDue({ ...base, idleMs: Number.MAX_SAFE_INTEGER }).due, true);
});

test("hook returns the marker as additionalContext once, then nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "hdue-"));
  process.env.AIBROKER_HANDOVER_DIR = dir;
  writeHandoverMarker("SESS-1", { contextK: 925, triggerK: 931, target: "Notes/TODO.md", path: null, askedAt: 1 });
  const run = () =>
    spawnSync("node", [HOOK], {
      env: { ...process.env, AIBROKER_HANDOVER_DIR: dir, ITERM_SESSION_ID: "w0t0p0:SESS-1", PAI_WORKER: "" },
      input: JSON.stringify({ hook_event_name: "PostToolUse" }),
      encoding: "utf8",
      timeout: 5000,
    });
  const first = run();
  const out = JSON.parse(first.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(out.hookSpecificOutput.additionalContext, /Context at 925k of ~931k: update your handover now \(Notes\/TODO\.md\)/);
  assert.equal(existsSync(handoverMarkerPath("SESS-1")), false);
  assert.equal(run().stdout.trim(), "");
});

test("hook ignores another session's marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "hdue-"));
  process.env.AIBROKER_HANDOVER_DIR = dir;
  writeHandoverMarker("OTHER", { contextK: 1, triggerK: 2, target: "x", path: null, askedAt: 1 });
  const r = spawnSync("node", [HOOK], {
    env: { ...process.env, AIBROKER_HANDOVER_DIR: dir, ITERM_SESSION_ID: "w0t0p0:MINE", PAI_WORKER: "" },
    input: "{}", encoding: "utf8", timeout: 5000,
  });
  assert.equal(r.stdout.trim(), "");
  assert.equal(existsSync(handoverMarkerPath("OTHER")), true);
});

test("trigger estimate takes the project minimum over other sessions' transcripts", () => {
  const dir = mkdtempSync(join(tmpdir(), "proj-"));
  const ev = (pre: number, at: string) =>
    JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: at, compactMetadata: { trigger: "auto", preTokens: pre } }) + "\n";
  writeFileSync(join(dir, "a.jsonl"), ev(931_356, "2026-11-23T10:00:00Z"));
  writeFileSync(join(dir, "b.jsonl"), ev(905_000, "2026-11-20T10:00:00Z"));
  writeFileSync(join(dir, "mine.jsonl"), "{}\n");
  assert.equal(measuredCompactForProject(join(dir, "mine.jsonl"))?.k, 905);
});

function projFiles(others: Record<string, { model: string; pre: number }>, mineModel = "m-big") {
  const dir = mkdtempSync(join(tmpdir(), "proj-"));
  const asst = (model: string) => JSON.stringify({ type: "assistant", message: { model } }) + "\n";
  const ev = (pre: number) =>
    JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: "2026-11-24T10:00:00Z", compactMetadata: { trigger: "auto", preTokens: pre } }) + "\n";
  for (const [n, o] of Object.entries(others)) writeFileSync(join(dir, `${n}.jsonl`), asst(o.model) + ev(o.pre));
  writeFileSync(join(dir, "mine.jsonl"), asst(mineModel));
  return join(dir, "mine.jsonl");
}

test("a smaller-window session's 259k compaction does not pull this session's trigger down", () => {
  const mine = projFiles({ small: { model: "m-small", pre: 259_000 }, samemodel: { model: "m-big", pre: 259_000 } });
  const m = measuredCompactForProject(mine, 1000);
  assert.equal(m, undefined);
  const k = effectiveCompactK({ windowK: 1000, overridePct: 95, measuredK: m?.k });
  assert.equal(k, 950);
  assert.equal(bandOf(676, k, 50), "below");
});

test("same-model same-window project measurement is used", () => {
  const mine = projFiles({ a: { model: "m-big", pre: 931_000 }, b: { model: "m-small", pre: 259_000 } });
  const m = measuredCompactForProject(mine, 1000);
  assert.equal(m?.k, 931);
  assert.equal(m?.source, "project");
  assert.equal(effectiveCompactK({ windowK: 1000, overridePct: 95, measuredK: m?.k }), 931);
});

/**
 * Live 2026-11-28: Capgemini (1M window) read its trigger as ~259k from one
 * 258,845-token event and asked for handovers every ~6 minutes all afternoon.
 * An event under half of THIS session's known window cannot be its compaction;
 * it is dropped and the trigger comes from the configured value instead.
 */
test("a far-below-window measured event is dropped, not trusted as the trigger", () => {
  const dir = mkdtempSync(join(tmpdir(), "drop-"));
  const asst = JSON.stringify({ type: "assistant", message: { model: "m-big" } }) + "\n";
  const ev = (pre: number) =>
    JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: "2026-11-28T10:00:00Z", compactMetadata: { trigger: "auto", preTokens: pre } }) + "\n";
  writeFileSync(join(dir, "mine.jsonl"), asst + ev(258_845));
  const m = session({ contextWindowK: 1000 });
  const r = compactionReading(m, null, join(dir, "mine.jsonl"), 95);
  assert.match(r.label, /dropped 1 event far below this session's 1,000k window/);
  assert.match(r.label, /trigger from test override=95 instead/);
  assert.equal(r.effectiveK, 950); // not ~259 — the outlier is refused
});

test("a kept event still sets the trigger when only an outlier is dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "drop-"));
  const asst = JSON.stringify({ type: "assistant", message: { model: "m-big" } }) + "\n";
  const ev = (pre: number, at: string) =>
    JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: at, compactMetadata: { trigger: "auto", preTokens: pre } }) + "\n";
  writeFileSync(join(dir, "mine.jsonl"), asst + ev(931_000, "2026-11-27T10:00:00Z") + ev(258_845, "2026-11-28T10:00:00Z"));
  const m = session({ contextWindowK: 1000 });
  const r = compactionReading(m, null, join(dir, "mine.jsonl"), 95);
  assert.match(r.label, /dropped 1 event/);
  assert.equal(r.effectiveK, 931); // the kept real measurement wins, outlier ignored
});

/**
 * The miss is logged every cycle but must buzz once per episode and then at
 * most hourly; the resolve says so once. Live: 34 identical pushes in 20 min.
 */
test("missed handover notifies once per episode, then hourly, and once on resolve", () => {
  const now = Date.now();
  const m = session({ contextWindowK: 1000 });
  assert.equal(m.handoverMisses, undefined);
  handoverMissed(m, "asked for a handover and did not get one", now);
  assert.equal(m.handoverMisses, 1);
  assert.ok(m.handoverMissedAt === now); // first miss notifies (episode started)

  handoverMissed(m, "asked for a handover and did not get one", now + 6 * 60_000);
  assert.equal(m.handoverMisses, 2);
  assert.ok(m.handoverMissedAt === now); // within the hour: logged only, no re-alert

  handoverMissed(m, "asked for a handover and did not get one", now + 3_600_000);
  assert.equal(m.handoverMisses, 3);
  assert.ok(m.handoverMissedAt === now + 3_600_000); // hourly heartbeat re-notifies

  // Resolve: the episode fields are cleared so a later episode starts fresh.
  delete m.handoverMisses;
  delete m.handoverMissedAt;
  handoverMissed(m, "asked for a handover and did not get one", now + 7_200_000);
  assert.equal(m.handoverMisses, 1); // new episode notifies again
});

test("immediate band honours the re-ask gap and new-work floor after a handover landed", () => {
  const now = Date.now();
  const base = { contextK: 685, effectiveK: 690, idleMs: Number.MAX_SAFE_INTEGER, now };
  const held = handoverDue({ ...base, lastAskAt: now - 20_000, handoverDoneK: 676 });
  assert.equal(held.due, false);
  assert.equal(handoverDue({ ...base, lastAskAt: now - 20 * 60_000, handoverDoneK: 676 }).due, false);
  assert.equal(handoverDue({ ...base, lastAskAt: now - 20 * 60_000, handoverDoneK: 640 }).due, true);
  assert.equal(handoverDue({ ...base }).due, true);
});
