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
