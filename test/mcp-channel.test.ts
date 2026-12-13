import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { channelEnabled, formatChannelText, startChannelLoop } from "../src/mcp/channel.js";

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("channelEnabled", () => {
  it("accepts the flag forms", () => {
    assert.equal(channelEnabled("claude --dangerously-load-development-channels server:aibroker", {}), true);
    assert.equal(channelEnabled("claude --channels aibroker --foo", {}), true);
    assert.equal(channelEnabled("claude --channels server:other server:aibroker", {}), true);
  });
  it("rejects other forms", () => {
    assert.equal(channelEnabled("claude", {}), false);
    assert.equal(channelEnabled("claude --channels server:other --x server:aibroker", {}), false);
    assert.equal(channelEnabled("claude server:aibroker", {}), false);
  });
  it("env overrides", () => {
    assert.equal(channelEnabled("claude", { AIBROKER_CHANNEL: "1" }), true);
    assert.equal(channelEnabled("claude --channels aibroker", { AIBROKER_CHANNEL: "0" }), false);
  });
});

describe("formatChannelText", () => {
  const t0 = new Date(2026, 0, 1, 10, 20, 30).getTime();
  const when = new Date(t0).toLocaleTimeString("en-GB", { hour12: false });
  it("normal message", () => {
    assert.equal(formatChannelText({ from: "A", content: "hi", timestamp: t0 }, t0 + 1000), `[Session:A] ${when}\nhi`);
  });
  it("beat", () => {
    assert.equal(formatChannelText({ kind: "beat", content: "x", timestamp: t0 }, t0), `[Keepalive] ${when}\nx`);
  });
  it("aged", () => {
    assert.equal(formatChannelText({ from: "A", content: "hi", timestamp: t0 }, t0 + 5 * 60000), `[Session:A] ${when} (waited 5 min)\nhi`);
  });
});

describe("startChannelLoop", () => {
  const msgs = [{ from: "A", content: "1", timestamp: 1 }, { kind: "beat", from: "B", content: "2", timestamp: 1 }];
  it("notifies in order then acks once", async () => {
    const calls: [string, any][] = [];
    const notified: any[] = [];
    let polled = false;
    const call = async (m: string, p: any) => {
      calls.push([m, p]);
      if (m === "channel_poll" && !polled) { polled = true; return { ok: true, result: { messages: msgs } }; }
      return { ok: true, result: { messages: [] } };
    };
    const stop = startChannelLoop({ call, notify: async (p) => { notified.push(p); }, enabled: true, intervalMs: 5, sessionId: "s", now: () => 1 } as any);
    await waitFor(() => calls.some(([m]) => m === "session_mailbox_ack"));
    await stop();
    assert.deepEqual(notified.map((n) => n.meta.kind), ["message", "beat"]);
    assert.deepEqual(calls.filter(([m]) => m === "session_mailbox_ack"), [["session_mailbox_ack", { sessionId: "s", count: 2 }]]);
    assert.equal(calls.at(-1)![0], "channel_unsubscribe");
  });
  it("failing notify -> no ack", async () => {
    const methods: string[] = [];
    let notifyCalls = 0;
    const call = async (m: string) => { methods.push(m); return m === "channel_poll" ? { ok: true, result: { messages: msgs } } : {}; };
    const notify = async () => { notifyCalls++; throw new Error("x"); };
    const stop = startChannelLoop({ call, notify, enabled: true, intervalMs: 5, sessionId: "s" } as any);
    await waitFor(() => notifyCalls > 0);
    await stop();
    assert.equal(methods.includes("session_mailbox_ack"), false);
  });
  it("disabled -> no daemon calls", async () => {
    let n = 0;
    const call = async () => { n++; return {}; };
    const stop = startChannelLoop({ call, notify: async () => {}, enabled: false, sessionId: "s" } as any);
    await new Promise((r) => setTimeout(r, 20));
    await stop();
    assert.equal(n, 0);
  });
});
