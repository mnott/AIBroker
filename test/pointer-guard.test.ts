/**
 * pointer-guard — a pointer is never typed into an input line holding unsent
 * text; it is retried once the line clears, and dropped once drained.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  typeWhenInputEmpty, resetPointerGuard, GIVEUP_MS, RETRY_MS, heldReason, UNREADABLE_REASON, type GuardDeps, type PointerGuardMode,
} from "../src/daemon/pointer-guard.js";

const BOX = (typed: string) => `output\n${"─".repeat(40)}\n❯ ${typed}\n${"─".repeat(40)}\n`;

function fake(pane: () => string | null, mailbox: () => number, mode: PointerGuardMode = "hold") {
  let t = 0;
  const timers: Array<{ fn: () => void; at: number; live: boolean }> = [];
  const typed: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const deps: GuardDeps = {
    read: async () => pane(),
    type: async (_id, text) => { typed.push(text); return "ok"; },
    clear: async () => { typed.push("<clear>"); },
    mode: () => mode,
    mailboxSize: mailbox,
    now: () => t,
    sleep: async () => {},
    setTimer: (fn, ms) => { const e = { fn, at: t + ms, live: true }; timers.push(e); return e; },
    clearTimer: (h) => { (h as { live: boolean }).live = false; },
    audit: (e) => { audits.push(e as Record<string, unknown>); },
  };
  /** Advance the clock one retry interval and run due timers, letting async work settle. */
  const tick = async () => {
    t += RETRY_MS;
    for (const e of timers.filter((x) => x.live && x.at <= t)) { e.live = false; e.fn(); }
    await new Promise((r) => setImmediate(r));
  };
  return { deps, typed, audits, tick, advance: (ms: number) => { t += ms; } };
}

beforeEach(() => resetPointerGuard());

test("line holds text: not typed, held reason", async () => {
  const f = fake(() => BOX("for local workess"), () => 1);
  const r = await typeWhenInputEmpty("S1", "[Session:A] hi", {}, f.deps);
  assert.deepEqual(r, { typed: false, reason: heldReason("for local workess") });
  assert.deepEqual(f.typed, []);
});

test("empty line: typed once", async () => {
  const f = fake(() => BOX(""), () => 1);
  const r = await typeWhenInputEmpty("S2", "[Session:A] hi", {}, f.deps);
  assert.equal(r.typed, true);
  assert.deepEqual(f.typed, ["[Session:A] hi"]);
});

test("unreadable pane: not typed (fail safe)", async () => {
  const f = fake(() => null, () => 1);
  const r = await typeWhenInputEmpty("S3", "[Session:A] hi", {}, f.deps);
  assert.deepEqual(r, { typed: false, reason: UNREADABLE_REASON });
  assert.deepEqual(f.typed, []);
});

test("retry types once after the line clears; several messages collapse to one pointer", async () => {
  let pane = BOX("half a sentence");
  let n = 1;
  const f = fake(() => pane, () => n);
  const multi = (c: number) => `${c} messages`;
  await typeWhenInputEmpty("S4", "one", { multi }, f.deps);
  n = 2;
  await typeWhenInputEmpty("S4", "two", { multi }, f.deps);
  await f.tick();
  assert.deepEqual(f.typed, [], "still held");
  pane = BOX("");
  await f.tick();
  assert.deepEqual(f.typed, ["2 messages"]);
  await f.tick();
  assert.equal(f.typed.length, 1, "no second pointer");
});

test("drained meanwhile: no retry", async () => {
  let n = 1;
  const f = fake(() => BOX(""), () => n);
  const held = fake(() => BOX("typing"), () => n);
  await typeWhenInputEmpty("S5", "x", {}, held.deps);
  n = 0;
  // line now empty, but the mailbox was drained
  const again = held.deps;
  (again as { read: GuardDeps["read"] }).read = async () => BOX("");
  await held.tick();
  assert.deepEqual(held.typed, []);
  void f;
});

test("gives up after the deadline", async () => {
  const f = fake(() => BOX("typing"), () => 1);
  await typeWhenInputEmpty("S6", "x", {}, f.deps);
  f.advance(GIVEUP_MS);
  await f.tick();
  (f.deps as { read: GuardDeps["read"] }).read = async () => BOX("");
  await f.tick();
  assert.deepEqual(f.typed, []);
});

test("held reason carries the detected text; held then empty audits delivered-late", async () => {
  let pane = BOX("half a sentence");
  const f = fake(() => pane, () => 1);
  const r = await typeWhenInputEmpty("S7", "x", {}, f.deps);
  assert.equal(r.typed, false);
  assert.ok(!r.typed && r.reason.includes('"half a sentence"'));
  pane = BOX("");
  await f.tick();
  assert.deepEqual(f.typed, ["x"]);
  assert.equal(f.audits.length, 1);
  assert.equal(f.audits[0].outcome, "delivered-late");
  assert.equal(f.audits[0].action, "send");
  assert.equal(f.audits[0].target, "S7");
});

test("send mode: stale pointer is cleared, new pointer typed", async () => {
  const f = fake(() => BOX("[Session:pai-cli] worker 1 888 C: old"), () => 1, "send");
  const r = await typeWhenInputEmpty("S8", "[Session:A] hi", {}, f.deps);
  assert.deepEqual(r, { typed: true, ack: "ok", how: "cleared stale pointer, typed" });
  assert.deepEqual(f.typed, ["<clear>", "[Session:A] hi"]);
});

test("send mode: other held text is typed over", async () => {
  const f = fake(() => BOX("half a sentence"), () => 1, "send");
  const r = await typeWhenInputEmpty("S9", "[Session:A] hi", {}, f.deps);
  assert.deepEqual(r, { typed: true, ack: "ok", how: "typed over unsent text" });
  assert.deepEqual(f.typed, ["[Session:A] hi"]);
});

test("hold mode: stale pointer and other text are not typed", async () => {
  for (const t of ["[Keepalive] x", "half"]) {
    const f = fake(() => BOX(t), () => 1, "hold");
    const r = await typeWhenInputEmpty(`H-${t}`, "p", {}, f.deps);
    assert.equal(r.typed, false);
    assert.deepEqual(f.typed, []);
  }
});

test("send mode: unreadable pane is not typed", async () => {
  const f = fake(() => null, () => 1, "send");
  const r = await typeWhenInputEmpty("S10", "p", {}, f.deps);
  assert.deepEqual(r, { typed: false, reason: UNREADABLE_REASON });
  assert.deepEqual(f.typed, []);
});

// ── deliverWake: the single decision point (channel vs typed pointer) ──────
import { deliverWake } from "../src/daemon/deliver.js";
import { registerChannelSubscriber, dropChannelSubscriber, CHANNEL_TTL_MS, markChannelProven, clearChannelProven, rememberIdSession } from "../src/core/state.js";

test("deliverWake: proven live channel types nothing; no channel types the pointer; TTL expiry falls back", async () => {
  const calls: string[] = [];
  const typer = (async (_id: string, text: string) => { calls.push(text); return { typed: true, ack: "ok" }; }) as never;
  const t0 = 1_000_000;
  rememberIdSession("wake-1", "claude-wake-1");
  registerChannelSubscriber("wake-1", t0);
  markChannelProven("claude-wake-1");
  const live = await deliverWake("wake-1", "ptr", { typer, now: t0 + 10 });
  assert.deepEqual(live, { typed: false, via: "channel" });
  assert.equal(calls.length, 0);
  const expired = await deliverWake("wake-1", "ptr", { typer, now: t0 + CHANNEL_TTL_MS + 1 });
  assert.equal(expired.via, "typed");
  assert.deepEqual(calls, ["ptr"]);
  dropChannelSubscriber("wake-1");
  const none = await deliverWake("wake-1", "ptr2", { typer, now: t0 + 20 });
  assert.equal(none.via, "typed");
  assert.deepEqual(calls, ["ptr", "ptr2"]);
});

test("deliverWake: unproven channel (live poll, never confirmed) types the pointer", async () => {
  rememberIdSession("wake-2", "claude-wake-2");
  const calls: string[] = [];
  const typer = (async (_id: string, text: string) => { calls.push(text); return { typed: true, ack: "ok" }; }) as never;
  const t0 = 2_000_000;
  registerChannelSubscriber("wake-2", t0);
  const r = await deliverWake("wake-2", "ptr", { typer, now: t0 + 10 });
  assert.equal(r.via, "typed");
  assert.deepEqual(calls, ["ptr"]);
  // Proven (a confirmed channel event was seen in the transcript): channel again.
  markChannelProven("claude-wake-2");
  const proven = await deliverWake("wake-2", "ptr2", { typer, now: t0 + 20 });
  assert.deepEqual(proven, { typed: false, via: "channel" });
  assert.deepEqual(calls, ["ptr"]);
  // Unconfirmed later: proof cleared, typed again.
  clearChannelProven("claude-wake-2");
  const cleared = await deliverWake("wake-2", "ptr3", { typer, now: t0 + 30 });
  assert.equal(cleared.via, "typed");
  assert.deepEqual(calls, ["ptr", "ptr3"]);
  dropChannelSubscriber("wake-2");
});
