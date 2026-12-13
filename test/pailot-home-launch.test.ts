import "./home-guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expandTilde, resolveLaunchDir } from "../src/core/launch-dir.js";
import { itermLaunchLine } from "../src/transport/iterm.js";
import { claudeArgs } from "../src/transport/session-transport.js";
import { buildClaudeInvocation } from "../src/daemon/pai-projects.js";
import { CHANNEL_ARGS, withChannelArgs, withChannelFlag, acceptDevChannelsDialog } from "../src/core/claude-launch.js";
import { setAppDir, setPersistentSessionName, setSessionProject } from "../src/core/persistence.js";
import { resumableSessionsForDir } from "../src/core/session-discovery.js";

test("tilde expands to the home directory, other paths untouched", () => {
  assert.equal(expandTilde("~"), homedir());
  assert.equal(expandTilde("~/x"), join(homedir(), "x"));
  assert.equal(expandTilde("/a/~b"), "/a/~b");
});

test("iterm launch builder expands ~ before quoting", () => {
  const line = itermLaunchLine({ dir: "~", name: "Home", resume: true } as never);
  assert.ok(line.startsWith(`cd '${homedir()}' && claude --name 'Home'`), line);
  assert.ok(!line.includes("'~'"));
  assert.equal(itermLaunchLine({ dir: "~" } as never), `cd '${homedir()}' && claude ${CHANNEL_ARGS.join(" ")}`);
});

test("nonexistent directory is refused with a clear error", () => {
  assert.throws(() => resolveLaunchDir("/nonexistent/dir-xyz"), /does not exist/);
  assert.throws(() => itermLaunchLine({ dir: "~/no-such-dir-xyz" } as never), /does not exist/);
});

test("folder search offers earlier sessions recorded for that folder (home included)", () => {
  const app = mkdtempSync(join(tmpdir(), "aib-home-"));
  try {
    setAppDir(app);
    setPersistentSessionName("old-home", "Home");
    setSessionProject("old-home", homedir());
    setPersistentSessionName("live-home", "Home2");
    setSessionProject("live-home", homedir());
    setPersistentSessionName("other", "Other");
    setSessionProject("other", "/somewhere/else");
    const r = resumableSessionsForDir("~", new Set(["live-home"]));
    assert.deepEqual(r, [{ id: "old-home", name: "Home" }]);
  } finally { rmSync(app, { recursive: true, force: true }); }
});

// ── channel flag on every interactive claude launch line ──

const FLAG = CHANNEL_ARGS.join(" ");

test("every launch path ends with the channel flag, after the positional prompt", () => {
  const lines = [
    itermLaunchLine({ dir: "~", name: "Home", resume: true } as never),
    itermLaunchLine({ dir: "~" } as never),
    buildClaudeInvocation({ name: "p", displayName: "p", slug: "p" } as never, { env: { PAI_SESSION_NAME: "p" } }),
    buildClaudeInvocation({ name: "p", displayName: "p", slug: "p" } as never, { env: { PAI_SESSION_NAME: "p" } }, "do it"),
    withChannelFlag("cd '/x' && claude --dangerously-skip-permissions"),
  ];
  for (const l of lines) assert.ok(l.endsWith(` ${FLAG}`), l);
  assert.ok(lines[0]!.indexOf("$'/Name") < lines[0]!.indexOf("--dangerously-load"));
  assert.deepEqual(claudeArgs({ dir: "/x", name: "n", resume: true }).slice(-2), CHANNEL_ARGS);
  assert.deepEqual(claudeArgs({ dir: "/x", name: "n" }), CHANNEL_ARGS);
});

test("headless claude runs never get the channel flag; flagged lines are not doubled", () => {
  assert.equal(withChannelFlag("claude -p 'hi'"), "claude -p 'hi'");
  assert.equal(withChannelFlag("cd /x && claude --print hi"), "cd /x && claude --print hi");
  assert.deepEqual(withChannelArgs(["-p", "x"]), ["-p", "x"]);
  const once = withChannelFlag("claude --name a");
  assert.equal(withChannelFlag(once), once);
  assert.equal(withChannelArgs(withChannelArgs(["a"])).filter((a) => a === CHANNEL_ARGS[0]).length, 1);
  assert.equal(withChannelFlag("claude attach abc"), "claude attach abc");
  assert.equal(withChannelFlag("ls -la"), "ls -la");
});

test("dev-channels dialog is answered with Enter exactly once, and never when absent", async () => {
  let enters = 0;
  const frames = ["loading", "WARNING: Loading development channels\n 1. I am using this for local development\n 2. Exit"];
  let i = 0;
  const ok = await acceptDevChannelsDialog({ read: async () => frames[Math.min(i++, 1)]!, enter: async () => { enters++; }, sleep: async () => {} });
  assert.equal(ok, true);
  assert.equal(enters, 1);
  const none = await acceptDevChannelsDialog({ read: async () => "> ready", enter: async () => { enters++; }, sleep: async () => {} }, { timeoutMs: 2000 });
  assert.equal(none, false);
  assert.equal(enters, 1);
});
