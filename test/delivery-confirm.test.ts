/** delivery-confirm — delivered only on transcript growth / mailbox drain; dialog blocks. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmTypedDelivery, paneHasDialog, transcriptSize, type ConfirmDeps } from "../src/daemon/delivery-confirm.js";

const POINTER = "[Session:PAI] new message — drain your mailbox";
const userLine = (t: string) => JSON.stringify({ type: "user", message: { role: "user", content: t } }) + "\n";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "dc-"));
  const file = join(dir, "s.jsonl");
  writeFileSync(file, userLine(POINTER)); // an OLD identical pointer: must not count
  let t = 0;
  let enters = 0;
  const mk = (onEnter: () => void = () => {}): ConfirmDeps => ({
    transcript: file, offset: transcriptSize(file), mailboxSize: () => 1, hadMailbox: true,
    enter: async () => { enters++; onEnter(); },
    sleep: async (ms) => { t += ms; }, now: () => t, waitMs: 2000, pollMs: 500,
  });
  return { file, mk, enters: () => enters };
}

test("transcript grew with pointer -> delivered, no retry", async () => {
  const s = setup();
  const d = s.mk();
  appendFileSync(s.file, userLine(POINTER));
  assert.deepEqual(await confirmTypedDelivery(POINTER, d), { delivered: true, retried: false });
  assert.equal(s.enters(), 0);
});

test("transcript unchanged (old identical pointer only) -> queued after exactly one Enter retry", async () => {
  const s = setup();
  const r = await confirmTypedDelivery(POINTER, s.mk());
  assert.deepEqual(r, { delivered: false, retried: true });
  assert.equal(s.enters(), 1);
});

test("retry Enter makes the transcript grow -> delivered, retried", async () => {
  const s = setup();
  const r = await confirmTypedDelivery(POINTER, s.mk(() => appendFileSync(s.file, userLine(POINTER))));
  assert.deepEqual(r, { delivered: true, retried: true });
  assert.equal(s.enters(), 1);
});

test("mailbox drained -> delivered", async () => {
  const s = setup();
  const d = { ...s.mk(), mailboxSize: () => 0 };
  assert.equal((await confirmTypedDelivery(POINTER, d)).delivered, true);
});

test("permission dialog is not a prompt; idle prompt is", () => {
  const dlg = "Bash command\n  rm x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel";
  assert.equal(paneHasDialog(dlg), true);
  assert.equal(paneHasDialog(`output\n${"─".repeat(30)}\n❯ \n${"─".repeat(30)}\n`), false);
});

test("channel: transcript gains a channel turn -> confirmed", async () => {
  const { confirmChannelDelivery } = await import("../src/daemon/delivery-confirm.js");
  const s = setup();
  const d = { ...s.mk(), mailboxSize: () => 1 };
  appendFileSync(s.file, userLine('<channel source="aibroker">other text</channel>'));
  assert.equal(await confirmChannelDelivery(POINTER, d), true);
  assert.equal(s.enters(), 0);
});

test("channel: nothing in transcript, mailbox undrained -> unconfirmed (caller falls back to typing)", async () => {
  const { confirmChannelDelivery } = await import("../src/daemon/delivery-confirm.js");
  const s = setup();
  assert.equal(await confirmChannelDelivery(POINTER, s.mk()), false);
  assert.equal(s.enters(), 0);
});

test("deliverWake skipChannel types instead of channel", async () => {
  const { deliverWake } = await import("../src/daemon/deliver.js");
  const typer = (async () => ({ typed: true, ack: "ok" })) as any;
  const r = await deliverWake("x", "p", { skipChannel: true, typer });
  assert.equal(r.via, "typed");
});

// ── wakeAndConfirm: the shared path (mail-ingress, inbound, todoist, send) ──

const channelLine = (t: string) => JSON.stringify({ type: "user", message: { role: "user", content: `<channel source="aibroker">${t}</channel>` } }) + "\n";

function wakeSetup() {
  const dir = mkdtempSync(join(tmpdir(), "wc-"));
  const file = join(dir, "s.jsonl");
  writeFileSync(file, "");
  let t = 0;
  return {
    file,
    deps: {
      transcript: file,
      sleep: async (ms: number) => { t += ms; },
      now: () => t,
      waitMs: 2000, pollMs: 500,
    },
  };
}

test("wakeAndConfirm: proven channel + confirmed -> delivered via channel", async () => {
  const { wakeAndConfirm } = await import("../src/daemon/deliver.js");
  const { registerChannelSubscriber, markChannelProven, rememberIdSession, isChannelProven } = await import("../src/core/state.js");
  rememberIdSession("wc-1", "claude-wc-1");
  registerChannelSubscriber("wc-1");
  markChannelProven("claude-wc-1");
  const s = wakeSetup();
  let appended = false;
  const r = await wakeAndConfirm("wc-1", POINTER, {
    ...s.deps,
    sleep: async (ms) => {
      if (!appended) { appendFileSync(s.file, channelLine("hi")); appended = true; }
      await s.deps.sleep(ms);
    },
  });
  assert.deepEqual(r, { delivered: true, via: "channel" });
  assert.equal(isChannelProven("claude-wc-1"), true);
});

test("wakeAndConfirm: proven channel unconfirmed -> typed fallback, proof cleared", async () => {
  const { wakeAndConfirm } = await import("../src/daemon/deliver.js");
  const { registerChannelSubscriber, markChannelProven, rememberIdSession, isChannelProven } = await import("../src/core/state.js");
  rememberIdSession("wc-2", "claude-wc-2");
  registerChannelSubscriber("wc-2");
  markChannelProven("claude-wc-2");
  const s = wakeSetup();
  const typed: string[] = [];
  const typer = (async (_id: string, text: string) => {
    typed.push(text);
    appendFileSync(s.file, userLine(text)); // the typed pointer lands
    return { typed: true, ack: "ok" };
  }) as any;
  const r = await wakeAndConfirm("wc-2", POINTER, { ...s.deps, typer, readPane: async () => null });
  assert.deepEqual(r, { delivered: true, via: "typed", channelFallback: true });
  assert.deepEqual(typed, [POINTER]);
  assert.equal(isChannelProven("claude-wc-2"), false);
});

test("wakeAndConfirm: unproven channel (live poll only) -> typed, channel never used", async () => {
  const { wakeAndConfirm } = await import("../src/daemon/deliver.js");
  const { registerChannelSubscriber, rememberIdSession } = await import("../src/core/state.js");
  rememberIdSession("wc-3", "claude-wc-3");
  registerChannelSubscriber("wc-3");
  const s = wakeSetup();
  const typed: string[] = [];
  const typer = (async (_id: string, text: string) => {
    typed.push(text);
    appendFileSync(s.file, userLine(text));
    return { typed: true, ack: "ok" };
  }) as any;
  const r = await wakeAndConfirm("wc-3", POINTER, { ...s.deps, typer, readPane: async () => null });
  assert.deepEqual(r, { delivered: true, via: "typed" });
  assert.deepEqual(typed, [POINTER]);
});

test("wakeAndConfirm: dialog blocks, nothing typed", async () => {
  const { wakeAndConfirm } = await import("../src/daemon/deliver.js");
  const s = wakeSetup();
  let typed = false;
  const typer = (async () => { typed = true; return { typed: true, ack: "ok" }; }) as any;
  const r = await wakeAndConfirm("wc-4", POINTER, {
    ...s.deps, typer, deposit: true,
    readPane: async () => "output\nDo you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel",
  });
  assert.equal(r.delivered, false);
  assert.equal(r.blocked, true);
  assert.equal(typed, false);
});

test("mailbox-watch: re-types a stale message once, never a beat", async () => {
  const { depositToSessionMailbox, listSessionMailboxes } = await import("../src/core/state.js");
  const { sweepStaleMailboxes, retypeStalePointers, STALE_AFTER_MS } = await import("../src/daemon/mailbox-watch.js");
  depositToSessionMailbox("mw-1", "alice", "hello there");
  depositToSessionMailbox("mw-1", "beat", "keepalive", "beat");
  const now = Date.now() + STALE_AFTER_MS + 1000;
  const stale = sweepStaleMailboxes(now);
  assert.equal(stale.length, 2);
  const typed: string[] = [];
  const type = (async (_id: string, text: string) => { typed.push(text); return { typed: true, ack: "ok" }; }) as any;
  const n = await retypeStalePointers(stale, { type });
  assert.equal(n, 1); // the beat is never typed
  assert.equal(typed.length, 1);
  assert.match(typed[0], /^\[Session:alice\] hello there/);
  // Second sweep of the same entries: retyped flag stops a second pointer.
  const again = await retypeStalePointers(stale, { type });
  assert.equal(again, 0);
  assert.equal(typed.length, 1);
  // Cleanup: drain so other tests see an empty mailbox.
  const { drainSessionMailbox } = await import("../src/core/state.js");
  drainSessionMailbox("mw-1");
  void listSessionMailboxes;
});

test("wakeAndConfirm: trust dialog / shell prompt target -> nothing typed, no Enter, queued", async () => {
  const { wakeAndConfirm } = await import("../src/daemon/deliver.js");
  const panes = [
    "Accessing workspace:\n /x/SpritzPub\n Is this a project you created or one you trust?\n ❯ 1. No, exit\n   2. Yes, I trust this folder",
    "Claude Code didn't start because this folder isn't trusted.\nuser@host SpritzPub %",
  ];
  for (const [i, pane] of panes.entries()) {
    const s = wakeSetup();
    let typed = 0, enters = 0;
    const typer = (async () => { typed++; return { typed: true, ack: "ok" }; }) as any;
    const r = await wakeAndConfirm(`nr-${i}`, POINTER, { ...s.deps, deposit: true, typer, enter: async () => { enters++; }, readPane: async () => pane });
    assert.equal(r.delivered, false);
    assert.equal((r as any).queued, true);
    assert.equal((r as any).reason, "target not ready");
    assert.equal(typed, 0); assert.equal(enters, 0);
  }
});

test("paneNotReady: a live Claude prompt is ready", async () => {
  const { paneNotReady } = await import("../src/daemon/delivery-confirm.js");
  assert.equal(paneNotReady("some output\n╭──────╮\n│ > │\n╰──────╯\n  ? for shortcuts"), false);
});
