import "./home-guard.js";
/**
 * Leftover input-line text that Ctrl-U cannot clear (Capgemini, 2026-11-27:
 * 425 identical alerts, never armed): fallback clears or resolves it, and
 * alerts are de-duplicated.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  leftoverMayRetry, leftoverFailed, resetLeftoverState,
} from "../src/daemon/manage.js";

beforeEach(() => resetLeftoverState());

test("N retries of the same leftover alert exactly once, with back-off", () => {
  let alerts = 0;
  let now = 1_000;
  for (let i = 0; i < 25; i++) {
    if (leftoverMayRetry("S", now)) { if (leftoverFailed("S", "same text", now)) alerts++; }
    now += 20_000;
  }
  assert.equal(alerts, 1);
  assert.equal(leftoverFailed("S", "other text", now), true);
});

test("arm input-line gate: counts consecutive deferrals, mailbox note threshold is 10", async () => {
  const { deferArmForInput, ARM_INPUT_DEFER_NOTE_AFTER } = await import("../src/daemon/manage.js");
  let n = 0;
  for (let i = 0; i < ARM_INPUT_DEFER_NOTE_AFTER; i++) n = deferArmForInput("gate-S");
  assert.equal(ARM_INPUT_DEFER_NOTE_AFTER, 10);
  assert.equal(n, 10);
  assert.equal(deferArmForInput("gate-other"), 1);
});

const BOX = (typed: string) => `output\n${"─".repeat(40)}\n❯ ${typed}\n${"─".repeat(40)}\n  status`;

test("arm gate: non-empty input line defers, sends no keystroke, notes the mailbox once at 10", async () => {
  const { armDeferredByInput } = await import("../src/daemon/manage.js");
  const sent: string[] = [];
  const logs: string[] = [];
  const d = { readPane: async () => BOX("go with option 1"), deposit: (t: string) => { sent.push(t); }, log: (t: string) => { logs.push(t); } };
  for (let i = 0; i < 12; i++) assert.equal(await armDeferredByInput("busy-S", "t", d), true);
  assert.ok(logs[0].includes("input line busy, deferred"));
  assert.deepEqual(sent, ["goal not re-armed: your input line has unsent text"]);
});

test("arm gate: empty input line proceeds and resets the streak", async () => {
  const { armDeferredByInput, deferArmForInput } = await import("../src/daemon/manage.js");
  deferArmForInput("empty-S");
  const d = { readPane: async () => BOX(""), deposit: () => { throw new Error("no note"); }, log: () => {} };
  assert.equal(await armDeferredByInput("empty-S", "t", d), false);
  assert.equal(deferArmForInput("empty-S"), 1);
});

const ESC = "\x1b";
const STYLED = (inner: string) => `output\n${"─".repeat(40)}\n❯ ${inner}\n${"─".repeat(40)}\n  status`;
const GHOST = STYLED(`${ESC}[2mpush develop${ESC}[22m`);
const TYPED = STYLED("go with option 1");

test("ghost-only input line (dim / grey) counts as empty: arm proceeds, no note", async () => {
  const { armDeferredByInput, inputLineIsGhost } = await import("../src/daemon/manage.js");
  assert.equal(inputLineIsGhost(GHOST), true);
  assert.equal(inputLineIsGhost(STYLED(`${ESC}[90mpush develop${ESC}[0m`)), true);
  assert.equal(inputLineIsGhost(STYLED(`${ESC}[38;5;244mpush develop${ESC}[0m`)), true);
  assert.equal(inputLineIsGhost(TYPED), false);
  assert.equal(inputLineIsGhost(STYLED(`typed ${ESC}[2mghost${ESC}[22m`)), false);
  // iTerm Python reader format: SGR reset+attrs per run, rstrip'd, trailing reset
  assert.equal(inputLineIsGhost(`out\n${"─".repeat(40)}\n${ESC}[0m❯ ${ESC}[0;2mpush develop${ESC}[0m\n${"─".repeat(40)}`), true);
  assert.equal(inputLineIsGhost(`out\n${"─".repeat(40)}\n${ESC}[0m❯ abc${ESC}[0m\n${"─".repeat(40)}`), false);
  const d = { readPane: async () => BOX("push develop"), readStyled: async () => GHOST, deposit: () => { throw new Error("no note"); }, log: () => {} };
  for (let i = 0; i < 12; i++) assert.equal(await armDeferredByInput("ghost-S", "t", d), false);
});

test("typed text (styled read) defers, sends nothing but the single note after 10", async () => {
  const { armDeferredByInput } = await import("../src/daemon/manage.js");
  const notes: string[] = [];
  const d = { readPane: async () => BOX("go with option 1"), readStyled: async () => TYPED, deposit: (t: string) => { notes.push(t); }, log: () => {} };
  for (let i = 0; i < 9; i++) assert.equal(await armDeferredByInput("typed-S", "t", d), true);
  assert.deepEqual(notes, []);
  assert.equal(await armDeferredByInput("typed-S", "t", d), true);
  for (let i = 0; i < 5; i++) await armDeferredByInput("typed-S", "t", d);
  assert.deepEqual(notes, ["goal not re-armed: your input line has unsent text"]);
});

// Captured Claude Code layout: the input line sits between two rules with the
// status lines BELOW it, not on the bottom screen line.
const RULE = "─".repeat(60);
const LAYOUT = (inner: string) =>
  `● done\n\n${RULE}\n${ESC}[0m❯ ${inner}\n${RULE}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n  ctx 12%  main`;

test("input line is found between the rules, above the status lines", async () => {
  const { inputLineIsGhost, promptUnsentText } = await import("../src/daemon/manage.js");
  assert.equal(inputLineIsGhost(LAYOUT(`${ESC}[0;2mpush develop${ESC}[0m`)), true);
  assert.equal(inputLineIsGhost(LAYOUT(`typed words${ESC}[0m`)), false);
  assert.equal(inputLineIsGhost(LAYOUT("")), false);
  // plain fallback: bare ❯ is empty, anything else is typed
  assert.equal(promptUnsentText(LAYOUT("").replace(/\x1b\[[0-9;]*m/g, "")), null);
  assert.equal(promptUnsentText(LAYOUT("   ").replace(/\x1b\[[0-9;]*m/g, "")), null);
  assert.equal(promptUnsentText(LAYOUT("push develop").replace(/\x1b\[[0-9;]*m/g, "")), "push develop");
});

test("styled read unavailable: plain fallback defers typed, passes empty, still notes at 10", async () => {
  const { armDeferredByInput } = await import("../src/daemon/manage.js");
  const plain = (t: string) => LAYOUT(t).replace(/\x1b\[[0-9;]*m/g, "");
  const notes: string[] = [];
  const typed = { readPane: async () => plain("go ahead"), readStyled: async () => null, deposit: (t: string) => { notes.push(t); }, log: () => {} };
  for (let i = 0; i < 12; i++) assert.equal(await armDeferredByInput("nostyle-S", "t", typed), true);
  assert.equal(notes.length, 1);
  const empty = { readPane: async () => plain(""), readStyled: async () => null, deposit: () => { throw new Error("no note"); }, log: () => {} };
  assert.equal(await armDeferredByInput("nostyle-E", "t", empty), false);
});

test("iterm python resolution: env wins, login shell first, first importer wins, none -> null", async () => {
  const { resolveItermPython, logItermStderr, resetItermErrorLog } = await import("../src/transport/iterm-styled.js");
  const mk = (over: object = {}) => ({ env: {}, loginShellPython: () => "/login/python3", globDirs: () => ["/venv/a/python3", "/venv/b/python3"], hasIterm2: () => false, ...over });
  assert.equal(resolveItermPython(mk({ env: { AIBROKER_ITERM_PYTHON: "/x/py" } })), "/x/py");
  assert.equal(resolveItermPython(mk({ hasIterm2: (p: string) => p !== "/login/python3" })), "/venv/a/python3");
  assert.equal(resolveItermPython(mk({ hasIterm2: (p: string) => p === "/login/python3" })), "/login/python3");
  assert.equal(resolveItermPython(mk({ hasIterm2: (p: string) => p === "/venv/b/python3" })), "/venv/b/python3");
  assert.equal(resolveItermPython(mk()), null);
  resetItermErrorLog();
  const said: string[] = [];
  const err = "Traceback...\nModuleNotFoundError: No module named 'iterm2'\n";
  logItermStderr(err, (t) => said.push(t));
  logItermStderr(err, (t) => said.push(t));
  assert.deepEqual(said, ["iTerm styled read failed: ModuleNotFoundError: No module named 'iterm2'"]);
});

test("pane reused by a resumed session: registry entry moves to the new session, old occupant dropped", async () => {
  const { applySessionStart, paneSuffix } = await import("../src/daemon/pai-session-map.js");
  const map: Record<string, any> = {
    "81444430-old": { uid: "6EFB737B-AAAA", ts: 100, cwd: "/jobs" },
    "91a36aae-prev": { uid: "0657E642-BBBB", ts: 90 },
    "other-pane": { uid: "1111-CCCC", ts: 80 },
  };
  const removed = applySessionStart(map, { claudeSessionId: "5e5e5e5e-new", uid: "w0t0p0:6EFB737B-AAAA", cwd: "/ai/PAI", now: 500 });
  assert.deepEqual(removed, ["81444430-old"]);
  assert.deepEqual(map["5e5e5e5e-new"], { uid: "6EFB737B-AAAA", ts: 500, cwd: "/ai/PAI" });
  assert.ok(map["91a36aae-prev"] && map["other-pane"]);
  assert.equal(paneSuffix(map["5e5e5e5e-new"].uid), "6EFB737B-AAAA");
});

test("nudge: typed text on the input line sends no keystroke; empty line types the nudge", async () => {
  const { typeNudge, armDeferredByInput, NUDGE_TEXT } = await import("../src/daemon/manage.js");
  const m = { sessionId: "nudge-S", name: "n", history: [] } as never;
  const keys: string[] = [];
  const mk = (pane: string) => ({
    deferred: () => armDeferredByInput("nudge-S", "nudge", { readPane: async () => pane, deposit: () => {}, log: () => {} }),
    type: (_id: string, t: string) => { keys.push(t); },
  });
  assert.equal(await typeNudge(m, NUDGE_TEXT, mk(BOX("half typed words"))), false);
  assert.deepEqual(keys, []);
  assert.equal(await typeNudge(m, NUDGE_TEXT, mk(BOX(""))), true);
  assert.deepEqual(keys, [NUDGE_TEXT]);
});
