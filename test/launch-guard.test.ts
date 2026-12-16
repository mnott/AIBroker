import "./home-guard.js";
/**
 * test/launch-guard.test.ts — a launch must never write into a pane that is
 * already running something (Claude included).
 *
 * Real fault, 2026-09-23: a scheduled dispatch found no live session for
 * "Jobs Alpha" (enumeration had briefly failed) and fell through to
 * launchResolvedPaiProject() -> createClaudeSession(), which landed its
 * `claude --name ... $'/Name ...'` launch command in the project's own
 * already-running Claude pane instead of a fresh shell.
 *
 * openSessionScript() now embeds an `is at shell prompt` guard — the same
 * iTerm primitive isClaudeRunningInSession() uses — inside the single
 * AppleScript call that resolves the target and writes to it, so there is no
 * window between "looks like a fresh tab" and "type into it". These tests
 * drive the JS-side handling of that guard's sentinel; the AppleScript text
 * itself is not executed here (no real iTerm), matching how core.ts is
 * exercised elsewhere in this suite.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { _internal } from "../src/adapters/iterm/core.js";
import { createClaudeSession, createTerminalTab } from "../src/adapters/iterm/sessions.js";

function stubAppleScript(result: string | null) {
  const original = _internal.runItermJxa;
  _internal.runItermJxa = () => result;
  return () => { _internal.runItermJxa = original; };
}

test("createClaudeSession refuses a target that was not at a shell prompt", async () => {
  const restore = stubAppleScript("busy:F5EBF70A-16EC-4F83-AE79-3670AB764C9B");
  try {
    const id = await createClaudeSession("claude --name x");
    assert.equal(id, null, "must not report success for a write it refused to make");
  } finally {
    restore();
  }
});

test("createClaudeSession returns the session id on a genuine fresh tab", async () => {
  const restore = stubAppleScript("F5EBF70A-16EC-4F83-AE79-3670AB764C9B");
  try {
    const id = await createClaudeSession("claude --name x");
    assert.equal(id, "F5EBF70A-16EC-4F83-AE79-3670AB764C9B");
  } finally {
    restore();
  }
});

test("createTerminalTab refuses a busy target the same way", async () => {
  const restore = stubAppleScript("busy:S1");
  try {
    assert.equal(await createTerminalTab("echo hi"), null);
  } finally {
    restore();
  }
});

test("launch script clears the input line before writing the command", async () => {
  const original = _internal.runItermJxa;
  const scripts: string[] = [];
  _internal.runItermJxa = ((s: string) => { scripts.push(s); return "S1"; }) as typeof original;
  try {
    await createTerminalTab("echo hi");
    await createTerminalTab("");
  } finally {
    _internal.runItermJxa = original;
  }
  const withCmd = scripts[0];
  const clear = withCmd.indexOf('session.write({ text: "\\u0015", newline: false });');
  const cmd = withCmd.indexOf('session.write({ text: "echo hi" });');
  assert.ok(clear >= 0 && cmd > clear, "Ctrl-U (no newline) precedes the command");
  assert.ok(!scripts[1].includes("u0015"), "no clear without a command");
});

test("launch script polls for the shell prompt instead of sleeping a fixed 1.5s", async () => {
  // Real fault, 2026-11-25: under machine load a freshly created tab's zsh
  // took longer than the fixed 1.5 s settle to report `is at shell prompt`,
  // so the guard refused a perfectly fresh tab and closed it (the launch
  // failed even though two immediate retries succeeded). The settle must be
  // a bounded poll that writes as soon as the prompt appears, and still
  // refuse (closing only what this call opened) once the deadline passes.
  const original = _internal.runItermJxa;
  const scripts: string[] = [];
  _internal.runItermJxa = ((s: string) => { scripts.push(s); return "S1"; }) as typeof original;
  try {
    await createTerminalTab("echo hi");
  } finally {
    _internal.runItermJxa = original;
  }
  const script = scripts[0];
  assert.ok(!script.includes("sleepForTimeInterval(1.5)"), "no fixed 1.5 s settle left");
  assert.match(script, /while \(Date\.now\(\) < deadline\)/, "prompt check is polled in a loop");
  assert.match(script, /deadline = Date\.now\(\) \+ \d+/, "the poll has a bounded deadline");
  assert.ok(script.indexOf("session.isAtShellPrompt()") > script.indexOf("var before = {}"),
    "the prompt check runs after the tab is resolved");
  // The busy branch must still close only what THIS call opened.
  assert.match(script, /if \(!before\[sid\]\) \{ try \{ session\.close\(\); \} catch \(e\) \{\}/);
  assert.ok(script.indexOf("session.isAtShellPrompt()") < script.indexOf('session.write({ text: "\\u0015", newline: false });'),
    "the guard still runs before any write");
});

// ── folder trust pre-accept (2026-12-16 SpritzPub: trust dialog took Enter as "No, exit") ──
import { mkdtempSync, writeFileSync as wf, readFileSync as rf, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pjoin } from "node:path";
import { ensureProjectTrusted } from "../src/core/claude-trust.js";

test("ensureProjectTrusted trusts the path, leaves other keys and projects untouched", () => {
  const dir = mkdtempSync(pjoin(tmpdir(), "trust-"));
  const f = pjoin(dir, "claude.json");
  const before = { numStartups: 7, projects: { "/a/other": { hasTrustDialogAccepted: false, x: 1 }, "/a/mine": { allowedTools: ["t"] } } };
  wf(f, JSON.stringify(before));
  assert.equal(ensureProjectTrusted("/a/mine", f), true);
  const after = JSON.parse(rf(f, "utf-8"));
  assert.equal(after.projects["/a/mine"].hasTrustDialogAccepted, true);
  assert.deepEqual(after.projects["/a/mine"].allowedTools, ["t"]);
  assert.deepEqual(after.projects["/a/other"], before.projects["/a/other"]);
  assert.equal(after.numStartups, 7);
  assert.deepEqual(readdirSync(dir), ["claude.json"], "no temp file left behind");
});

test("ensureProjectTrusted does not write a corrupt file", () => {
  const dir = mkdtempSync(pjoin(tmpdir(), "trust-"));
  const f = pjoin(dir, "claude.json");
  wf(f, "{ not json");
  assert.equal(ensureProjectTrusted("/a/mine", f), false);
  assert.equal(rf(f, "utf-8"), "{ not json");
});
