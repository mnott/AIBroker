import "./home-guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { paneOpen, type PaneRunner } from "../src/adapters/iterm/pane-open.js";

function fake(res: { ok: boolean; stdout: string; stderr?: string }) {
  const calls: { script: string; argv: string[] }[] = [];
  const runner: PaneRunner = async (script, argv) => { calls.push({ script, argv }); return { stderr: "", ...res }; };
  return { runner, calls };
}

test("vertical split: argv, uuid returned with tty", async () => {
  const f = fake({ ok: true, stdout: "NEW-1\t/dev/ttys009" });
  const r = await paneOpen({ hostSession: "HOST-1", label: "w", command: "pai follow", split: "vertical" }, f.runner);
  assert.deepEqual(r, { ok: true, sessionId: "NEW-1", tty: "/dev/ttys009" });
  assert.deepEqual(f.calls[0].argv, ["HOST-1", "pai follow", "", "v", "w"]);
});

test("tab mode, profile, cwd, dir h, targetSession", async () => {
  const f = fake({ ok: true, stdout: "N\t/dev/ttys1" });
  await paneOpen({ hostSession: "H", command: "x", split: "tab", cwd: "/a b", profile: "P", label: "L" }, f.runner);
  assert.deepEqual(f.calls[0].argv, ["H", "cd '/a b' && x", "P", "tab", "L"]);
  await paneOpen({ hostSession: "H", targetSession: "w1t2p3:T", command: "x", split: "vertical", dir: "h" }, f.runner);
  assert.equal(f.calls[1].argv[0], "T");
  assert.equal(f.calls[1].argv[3], "h");
});

test("w0t0p0: prefix is stripped", async () => {
  const f = fake({ ok: true, stdout: "N\t/dev/ttys1" });
  await paneOpen({ hostSession: "w0t0p0:ABC-DEF", command: "x", split: "vertical" }, f.runner);
  assert.equal(f.calls[0].argv[0], "ABC-DEF");
});

test("osascript error and notfound are surfaced", async () => {
  const e = await paneOpen({ hostSession: "H", command: "x", split: "vertical" }, fake({ ok: false, stdout: "", stderr: "execution error: boom (-1708)" }).runner);
  assert.deepEqual(e, { ok: false, error: "execution error: boom (-1708)" });
  const n = await paneOpen({ hostSession: "H", command: "x", split: "tab" }, fake({ ok: true, stdout: "notfound" }).runner);
  assert.equal(n.ok, false);
  assert.match((n as any).error, /not found/);
});

test("missing hostSession / command / bad split rejected without running", async () => {
  const f = fake({ ok: true, stdout: "N\tt" });
  for (const p of [{ command: "x", split: "tab" }, { hostSession: "H", split: "tab" }, { hostSession: "H", command: "x", split: "diagonal" }]) {
    const r = await paneOpen(p, f.runner);
    assert.equal(r.ok, false);
  }
  assert.equal(f.calls.length, 0);
});
