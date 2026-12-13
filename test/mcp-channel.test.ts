import { describe, it, expect, vi } from "vitest";
import { channelEnabled, formatChannelText, startChannelLoop } from "../src/mcp/channel.js";

describe("channelEnabled", () => {
  it("accepts the flag forms", () => {
    expect(channelEnabled("claude --dangerously-load-development-channels server:aibroker", {})).toBe(true);
    expect(channelEnabled("claude --channels aibroker --foo", {})).toBe(true);
    expect(channelEnabled("claude --channels server:other server:aibroker", {})).toBe(true);
  });
  it("rejects other forms", () => {
    expect(channelEnabled("claude", {})).toBe(false);
    expect(channelEnabled("claude --channels server:other --x server:aibroker", {})).toBe(false);
    expect(channelEnabled("claude server:aibroker", {})).toBe(false);
  });
  it("env overrides", () => {
    expect(channelEnabled("claude", { AIBROKER_CHANNEL: "1" })).toBe(true);
    expect(channelEnabled("claude --channels aibroker", { AIBROKER_CHANNEL: "0" })).toBe(false);
  });
});

describe("formatChannelText", () => {
  const t0 = new Date(2026, 0, 1, 10, 20, 30).getTime();
  const when = new Date(t0).toLocaleTimeString("en-GB", { hour12: false });
  it("normal message", () => {
    expect(formatChannelText({ from: "A", content: "hi", timestamp: t0 }, t0 + 1000)).toBe(`[Session:A] ${when}\nhi`);
  });
  it("beat", () => {
    expect(formatChannelText({ kind: "beat", content: "x", timestamp: t0 }, t0)).toBe(`[Keepalive] ${when}\nx`);
  });
  it("aged", () => {
    expect(formatChannelText({ from: "A", content: "hi", timestamp: t0 }, t0 + 5 * 60000)).toBe(`[Session:A] ${when} (waited 5 min)\nhi`);
  });
});

describe("startChannelLoop", () => {
  const msgs = [{ from: "A", content: "1", timestamp: 1 }, { kind: "beat", from: "B", content: "2", timestamp: 1 }];
  it("notifies in order then acks once", async () => {
    const calls: [string, any][] = [];
    const notified: any[] = [];
    let polled = false;
    const call = vi.fn(async (m: string, p: any) => {
      calls.push([m, p]);
      if (m === "channel_poll" && !polled) { polled = true; return { ok: true, result: { messages: msgs } }; }
      return { ok: true, result: { messages: [] } };
    });
    const stop = startChannelLoop({ call, notify: async (p) => { notified.push(p); }, enabled: true, intervalMs: 5, sessionId: "s", now: () => 1 });
    await vi.waitFor(() => expect(calls.some(([m]) => m === "session_mailbox_ack")).toBe(true));
    await stop();
    expect(notified.map((n) => n.meta.kind)).toEqual(["message", "beat"]);
    expect(calls.filter(([m]) => m === "session_mailbox_ack")).toEqual([["session_mailbox_ack", { sessionId: "s", count: 2 }]]);
    expect(calls.at(-1)![0]).toBe("channel_unsubscribe");
  });
  it("failing notify -> no ack", async () => {
    const call = vi.fn(async (m: string) => (m === "channel_poll" ? { ok: true, result: { messages: msgs } } : {}));
    const notify = vi.fn(async () => { throw new Error("x"); });
    const stop = startChannelLoop({ call, notify, enabled: true, intervalMs: 5, sessionId: "s" });
    await vi.waitFor(() => expect(notify).toHaveBeenCalled());
    await stop();
    expect(call.mock.calls.some((c) => c[0] === "session_mailbox_ack")).toBe(false);
  });
  it("disabled -> no daemon calls", async () => {
    const call = vi.fn(async () => ({}));
    const stop = startChannelLoop({ call, notify: async () => {}, enabled: false, sessionId: "s" });
    await new Promise((r) => setTimeout(r, 20));
    await stop();
    expect(call).not.toHaveBeenCalled();
  });
});
