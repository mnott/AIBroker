import "./home-guard.js";
import { describe, it, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import { parseClientFrame, formatChannelPrefix, formatInbound, type HubFrame } from "../src/adapters/appchannel/protocol.js";
import { AppChannel } from "../src/adapters/appchannel/channel.js";
import { paneReplyText } from "../src/adapters/appchannel/pane-reply.js";
import { attachAppChannel, parseTokens } from "../src/adapters/appchannel/server.js";
import { AppChannelClient } from "../src/adapters/appchannel/client.js";
import { appChannelSessions } from "../src/core/session-discovery.js";
import { deliveryFor } from "../src/daemon/ingress.js";

// toMatchObject equivalent: every key in `exp` must match recursively in `act`.
function subset(act: any, exp: any): boolean {
  if (exp === null || typeof exp !== "object") return Object.is(act, exp);
  if (act === null || typeof act !== "object") return false;
  return Object.keys(exp).every((k) => subset(act[k], exp[k]));
}
function match(act: unknown, exp: object) { assert.ok(subset(act, exp), `expected ${JSON.stringify(act)} to match ${JSON.stringify(exp)}`); }
async function waitFor(fn: () => void, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) { try { fn(); return; } catch (e) { if (Date.now() > end) throw e; await new Promise((r) => setTimeout(r, 10)); } }
}

const hello = { v: 1 as const, type: "hello" as const, app: "CaseLeaf", paneId: "p1", token: "secret" };
function conn() { const sent: HubFrame[] = []; return { sent, send: (f: HubFrame) => { sent.push(f); } }; }
function mk(opts: { sessions?: string[]; now?: () => number; actionTtlMs?: number; rateLimit?: number } = {}) {
  const deliver = mock.fn();
  const ch = new AppChannel(
    { deliver, sessionExists: (id) => (opts.sessions ?? ["s1", "s2"]).includes(id), now: opts.now },
    { tokens: { CaseLeaf: ["secret"] }, actionTtlMs: opts.actionTtlMs, rateLimit: opts.rateLimit },
  );
  return { ch, deliver };
}
const msg = (session = "s1", text = "hi", context?: any) => ({ v: 1 as const, type: "message" as const, id: "m1", session, text, context });
const pane = (ch: AppChannel, c = conn(), h = hello) => ({ c, p: ch.registerPane(c, h)! });

describe("protocol", () => {
  it("accepts valid frames", () => {
    assert.equal(parseClientFrame(JSON.stringify(hello)).ok, true);
    assert.equal(parseClientFrame(JSON.stringify({ v: 1, type: "ping" })).ok, true);
    assert.equal(parseClientFrame(JSON.stringify({ v: 1, type: "confirm", actionId: "a", approve: false })).ok, true);
    assert.equal(parseClientFrame(JSON.stringify(msg("s", "t", { doc: { fileId: "f", page: 3, marks: ["a"] } }))).ok, true);
  });
  it("rejects bad input", () => {
    const bad = (x: unknown) => assert.equal(parseClientFrame(typeof x === "string" ? x : JSON.stringify(x)).ok, false);
    bad("not json");
    bad("[]");
    bad({ v: 2, type: "ping" });
    bad({ v: 1, type: "nope" });
    bad({ v: 1, type: "hello", app: "x" });
    bad({ v: 1, type: "message", id: 1, session: "s", text: "t" });
    bad({ v: 1, type: "confirm", actionId: "a", approve: "yes" });
    bad(msg("s", "x".repeat(70_000)));
    bad(msg("s", "t", { doc: { fileId: "f", selection: "x".repeat(8193) } }));
    bad(msg("s", "t", { doc: { fileId: "f", marks: Array(201).fill("m") } }));
    bad(msg("s", "t", { doc: { fileId: "f", page: -1 } }));
    bad(msg("s", "t", { doc: {} }));
  });
});

describe("prefix", () => {
  it("formats doc context", () => {
    assert.equal(formatChannelPrefix("CaseLeaf", { doc: { fileId: "f1", page: 3, marks: ["a", "b"], selection: "some text" } }),
      '[CaseLeaf:doc file="f1" page=3 marks=a,b] "some text" ');
  });
  it("collapses newlines and strips brackets/control chars", () => {
    const out = formatInbound("Case Leaf!]\n", "line1\nline2", {
      doc: { fileId: "f]\n[evil", selection: "a\nb\r\nc\u0007\"] injected" , marks: ["x]y"] },
    });
    assert.doesNotMatch(out, /[\n\r\u0007]/);
    assert.equal(out.startsWith('[CaseLeaf:doc file="f[evil'), true);
    assert.equal(out.match(/\]/g)!.length, 2); // prefix close + the quoted selection's own "]" only
    assert.equal(out.endsWith("line1 line2"), true);
    assert.ok(out.includes("marks=xy"));
  });
});

describe("prefix file quoting", () => {
  it("keeps spaces in the evidence path", () => {
    const id = "99 - My Capgemini/00 - Pre-Hiring/Offer/2026-12-10 Capgemini Invent CH Senior Manager pay framework.md";
    assert.equal(formatChannelPrefix("Obsidian-Rolodex", { doc: { fileId: id } }), `[Obsidian-Rolodex:doc file="${id}"] `);
  });
  it("cannot break out via quote, bracket, newline", () => {
    const out = formatChannelPrefix("A", { doc: { fileId: 'a"] x\n[b\u0007 c' } });
    assert.equal(out, '[A:doc file="a x[b c"] ');
  });
});

describe("channel", () => {
  it("rejects bad token, unknown app", () => {
    const { ch } = mk();
    const a = conn(); assert.equal(ch.registerPane(a, { ...hello, token: "nope" }), null);
    match(a.sent[0], { type: "error", code: "auth" });
    const b = conn(); assert.equal(ch.registerPane(b, { ...hello, app: "Other" }), null);
    match(b.sent[0], { code: "auth" });
    assert.equal(ch.reply("s1", "x"), 0);
  });
  it("delivers prefixed text and acks", async () => {
    const { ch, deliver } = mk();
    const { c, p } = pane(ch);
    match(c.sent[0], { type: "ready" });
    await ch.handleMessage(p, msg("s1", "check this", { doc: { fileId: "f9", page: 2 } }));
    assert.deepEqual(deliver.mock.calls.map((c) => c.arguments), [["s1", '[CaseLeaf:doc file="f9" page=2] check this']]);
    assert.deepEqual(c.sent.at(-1), { v: 1, type: "ack", id: "m1" });
  });
  it("subscribe: pane receives replies without sending, once; unsubscribed pane does not", async () => {
    const { ch } = mk();
    const a = pane(ch, conn(), { ...hello, paneId: "a" });
    const b = pane(ch, conn(), { ...hello, paneId: "b" });
    assert.equal(ch.reply("s1", "x"), 0);
    ch.handleSubscribe(a.p, { sessions: ["s1"] });
    assert.equal(ch.reply("s1", "x"), 1);
    assert.equal(a.c.sent.filter((f) => f.type === "reply").length, 1);
    assert.equal(b.c.sent.filter((f) => f.type === "reply").length, 0);
    await ch.handleMessage(a.p, msg("s1", "hi"));
    assert.equal(ch.reply("s1", "y"), 1);
    assert.equal(a.c.sent.filter((f) => f.type === "reply").length, 2);
    ch.handleSubscribe(a.p, { sessions: ["s2"] });
    assert.equal(ch.reply("s1", "z"), 1); // still via last-sent
    ch.unregister(a.p);
    assert.equal(ch.reply("s2", "z"), 0);
  });
  it("subscribe frame parses", () => {
    match(parseClientFrame(JSON.stringify({ v: 1, type: "subscribe", sessions: ["a"], active: "a" })), { ok: true, frame: { type: "subscribe", sessions: ["a"], active: "a" } });
    match(parseClientFrame(JSON.stringify({ v: 1, type: "subscribe", sessions: [1] })), { ok: false });
  });
  describe("screen", () => {
    const mkS = (screen: any) => new AppChannel({ deliver: mock.fn(), sessionExists: (id) => id === "s1", screen }, { tokens: { CaseLeaf: ["secret"] } });
    it("frame parses", () => {
      match(parseClientFrame(JSON.stringify({ v: 1, type: "screen", session: "s1" })), { ok: true, frame: { type: "screen", session: "s1" } });
      match(parseClientFrame(JSON.stringify({ v: 1, type: "screen" })), { ok: false });
    });
    it("replies text and image", async () => {
      const ch = mkS(async () => ({ text: "hello", image: "QUJD" }));
      const { c, p } = pane(ch);
      await ch.handleScreen(p, { session: "s1" });
      assert.deepEqual(c.sent.at(-1), { v: 1, type: "screen", session: "s1", text: "hello", image: "QUJD" });
    });
    it("caps text (tail) and drops oversized image", async () => {
      const ch = mkS(() => ({ text: "a".repeat(30_000) + "END", image: "x".repeat(2_000_001) }));
      const { c, p } = pane(ch);
      await ch.handleScreen(p, { session: "s1" });
      const f = c.sent.at(-1) as any;
      assert.equal(f.text.length, 20_000);
      assert.ok(f.text.endsWith("END"));
      assert.equal("image" in f, false);
    });
    it("unknown session / read failure error frames", async () => {
      const ch = mkS(async () => null);
      const { c, p } = pane(ch);
      await ch.handleScreen(p, { session: "zzz" });
      match(c.sent.at(-1), { type: "error", code: "session_not_found" });
      await ch.handleScreen(p, { session: "s1" });
      match(c.sent.at(-1), { type: "error", code: "screen_failed" });
      const ch2 = mkS(() => { throw new Error("boom"); });
      const b = pane(ch2);
      await ch2.handleScreen(b.p, { session: "s1" });
      match(b.c.sent.at(-1), { code: "screen_failed" });
    });
  });
  it("unknown session errors", async () => {
    const { ch, deliver } = mk();
    const { c, p } = pane(ch);
    await ch.handleMessage(p, msg("zzz"));
    assert.equal(deliver.mock.calls.length, 0);
    match(c.sent.at(-1), { code: "session_not_found" });
  });
  describe("name addressing", () => {
    const ID = "0019FEFA-8440-4D19-BEC0-13F3983DA49A";
    function mkN(aliases: Array<{ id: string; names: string[] }>) {
      const deliver = mock.fn();
      const ch = new AppChannel(
        { deliver, sessionExists: (id) => aliases.some((a) => a.id === id), sessionAliases: () => aliases },
        { tokens: { CaseLeaf: ["secret"] } },
      );
      return { ch, deliver };
    }
    it("name resolves, delivers to id, reply reaches pane with the name", async () => {
      const { ch, deliver } = mkN([{ id: ID, names: ["Capgemini", "Capgemini"] }]);
      const { c, p } = pane(ch);
      await ch.handleMessage(p, msg("capgemini"));
      assert.equal(deliver.mock.calls[0].arguments[0], ID);
      match(c.sent.at(-1), { type: "ack" });
      assert.equal(ch.reply(ID, "yo"), 1);
      match(c.sent.at(-1), { type: "reply", session: "capgemini", text: "yo" });
    });
    it("known to live enumeration but not to the manager cache (async deps)", async () => {
      const live = [{ id: ID, names: ["Capgemini", "Capgemini"] }];
      const deliver = mock.fn();
      const ch = new AppChannel(
        { deliver, sessionExists: async (id) => live.some((a) => a.id === id), sessionAliases: async () => live },
        { tokens: { CaseLeaf: ["secret"] } },
      );
      const { c, p } = pane(ch);
      await ch.handleMessage(p, msg(ID));
      await ch.handleMessage(p, msg("Capgemini"));
      assert.equal(deliver.mock.calls.length, 2);
      assert.equal(deliver.mock.calls[1].arguments[0], ID);
      match(c.sent.at(-1), { type: "ack" });
    });
    it("id still works", async () => {
      const { ch, deliver } = mkN([{ id: ID, names: ["Capgemini"] }]);
      const { c, p } = pane(ch);
      await ch.handleMessage(p, msg(ID));
      assert.equal(deliver.mock.calls[0].arguments[0], ID);
      assert.equal(ch.reply(ID, "yo"), 1);
      match(c.sent.at(-1), { session: ID });
    });
    it("ambiguous and unknown", async () => {
      const { ch, deliver } = mkN([{ id: "a", names: ["X"] }, { id: "b", names: ["x"] }]);
      const { c, p } = pane(ch);
      await ch.handleMessage(p, msg("X"));
      match(c.sent.at(-1), { code: "session_ambiguous" });
      await ch.handleMessage(p, msg("nope"));
      match(c.sent.at(-1), { code: "session_not_found" });
      assert.equal(deliver.mock.calls.length, 0);
    });
  });
  it("routes replies only to the pane that spoke; drops otherwise; expires", async () => {
    let t = 1000;
    const { ch } = mk({ now: () => t });
    const A = pane(ch), B = pane(ch, conn(), { ...hello, paneId: "p2" });
    assert.equal(ch.reply("s1", "nobody"), 0);
    await ch.handleMessage(A.p, msg("s1"));
    assert.equal(ch.reply("s1", "yo"), 1);
    match(A.c.sent.at(-1), { type: "reply", session: "s1", text: "yo" });
    assert.equal(B.c.sent.filter((f) => f.type === "reply").length, 0);
    assert.equal(ch.reply("s2", "other"), 0);
    t += 31 * 60_000;
    assert.equal(ch.reply("s1", "late"), 0);
    await ch.handleMessage(A.p, msg("s1")); ch.unregister(A.p);
    assert.equal(ch.reply("s1", "gone"), 0);
  });
  it("action confirm / deny / timeout / wrong pane", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const { ch } = mk({ actionTtlMs: 1000 });
      const A = pane(ch), B = pane(ch, conn(), { ...hello, paneId: "p2" });
      await ch.handleMessage(A.p, msg("s1"));
      const act = (c: ReturnType<typeof conn>) => c.sent.filter((f) => f.type === "action").at(-1) as any;
      const r1 = ch.requestAction("s1", { kind: "mark", args: { page: 1 } });
      const a1 = act(A.c);
      match(a1, { needsConfirm: true, action: { kind: "mark" } });
      assert.equal(act(B.c), undefined);
      assert.equal(ch.handleConfirm(B.p, { actionId: a1.actionId, approve: true }), false);
      match(B.c.sent.at(-1), { code: "unknown_action" });
      assert.equal(ch.handleConfirm(A.p, { actionId: a1.actionId, approve: true }), true);
      assert.deepEqual(await r1, { approved: true });
      const r2 = ch.requestAction("s1", { kind: "revise", args: {} });
      ch.handleConfirm(A.p, { actionId: act(A.c).actionId, approve: false });
      assert.deepEqual(await r2, { approved: false });
      const r3 = ch.requestAction("s1", { kind: "reply", args: {} });
      mock.timers.tick(1500);
      assert.deepEqual(await r3, { timeout: true });
    } finally { mock.timers.reset(); }
  });
  it("rate limits", async () => {
    const { ch, deliver } = mk({ rateLimit: 2 });
    const { c, p } = pane(ch);
    await ch.handleMessage(p, msg()); await ch.handleMessage(p, msg()); await ch.handleMessage(p, msg());
    assert.equal(deliver.mock.calls.length, 2);
    match(c.sent.at(-1), { code: "rate_limited" });
  });
});

describe("server + client", () => {
  let wss: WebSocketServer | undefined;
  let client: AppChannelClient | undefined;
  afterEach(() => { client?.close(); wss?.close(); });

  async function up(helloMs = 5000) {
    const { ch, deliver } = mk();
    wss = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/appchannel", maxPayload: 64 * 1024 });
    attachAppChannel(wss, ch, helloMs);
    await new Promise<void>((r) => wss!.on("listening", () => r()));
    return { ch, deliver, url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/appchannel` };
  }

  it("round trip: message, reply, action+confirm", async () => {
    const { ch, deliver, url } = await up();
    client = new AppChannelClient();
    await client.connect({ url, app: "CaseLeaf", paneId: "p1", token: "secret" });
    const reply = new Promise<any>((r) => client!.onReply(r));
    const action = new Promise<any>((r) => client!.onAction(r));
    client.send("s1", "hello", { doc: { fileId: "f1", page: 1, selection: "sel" } });
    await waitFor(() => assert.deepEqual(deliver.mock.calls.map((c) => c.arguments), [["s1", '[CaseLeaf:doc file="f1" page=1] "sel" hello']]));
    assert.equal(ch.reply("s1", "answer"), 1);
    match(await reply, { session: "s1", text: "answer" });
    const res = ch.requestAction("s1", { kind: "mark", args: { page: 1 } });
    const a = await action;
    client.confirm(a.actionId, true);
    assert.deepEqual(await res, { approved: true });
  });

  it("rejects bad token", async () => {
    const { url } = await up();
    client = new AppChannelClient();
    await assert.rejects(client.connect({ url, app: "CaseLeaf", paneId: "p", token: "bad" }), /auth/);
  });

  it("closes when no hello arrives", async () => {
    const { url } = await up(100);
    const { default: WS } = await import("ws");
    const ws = new WS(url);
    const closed = new Promise<void>((r) => ws.on("close", () => r()));
    await closed;
  });

  it("first frame must be hello", async () => {
    const { url } = await up();
    const { default: WS } = await import("ws");
    const ws = new WS(url);
    const got = new Promise<any>((r) => ws.on("message", (d) => r(JSON.parse(d.toString()))));
    ws.on("open", () => ws.send(JSON.stringify({ v: 1, type: "ping" })));
    match(await got, { code: "hello_required" });
  });
});

describe("misc", () => {
  it("parses tokens env", () => { assert.deepEqual(parseTokens("a=1, b=2,bad,=x"), { a: ["1"], b: ["2"] }); });
  it("ingress types appchannel", () => { assert.equal(deliveryFor("appchannel"), "type"); });
});

describe("appchannel bind default", () => {
  afterEach(async () => { (await import("../src/adapters/appchannel/server.js")).stopAppChannelServer(); });
  it("binds 127.0.0.1 unless APPCHANNEL_BIND is set; refuses without tokens", async () => {
    const m = await import("../src/adapters/appchannel/server.js");
    assert.equal(m.startAppChannelServer({ deliver: () => undefined }, { APPCHANNEL_PORT: "0", APPCHANNEL_TOKENS: "CaseLeaf=secret" }), false);
    assert.equal(m.startAppChannelServer({ deliver: () => undefined }, { APPCHANNEL_PORT: "47999", APPCHANNEL_BIND: "0.0.0.0" }), false);
    assert.equal(m.startAppChannelServer({ deliver: () => undefined }, { APPCHANNEL_PORT: "47999", APPCHANNEL_TOKENS: "CaseLeaf=secret" }), true);
    assert.equal(m.getAppChannelBind(), "127.0.0.1");
  });
});

describe("own ingress route", () => {
  const mk2 = () => {
    const deliver = mock.fn();
    const ch = new AppChannel({ deliver }, { tokens: { Acme: ["t1"], Other: ["t2"] } });
    return { ch, deliver };
  };
  const hi = (app: string, token: string) => ({ v: 1 as const, type: "hello" as const, app, paneId: "p", token });
  it("inbound text carries only the app tag, never [PAILot]", async () => {
    const { ch, deliver } = mk2();
    const { p } = pane(ch, conn(), hi("Acme", "t1"));
    await ch.handleMessage(p, msg("s1", "hello"));
    await ch.handleMessage(p, msg("s1", "see", { doc: { path: "a.md" } } as any));
    const texts = deliver.mock.calls.map((c) => c.arguments[1] as string);
    console.log("inbound:", texts);
    assert.ok(texts.every((t) => !t.includes("[PAILot]")));
    assert.equal(texts[0], "[Acme] hello");
  });
  it("reply with app filter reaches only that app's panes and counts them", async () => {
    const { ch } = mk2();
    const a = pane(ch, conn(), hi("Acme", "t1")), o = pane(ch, conn(), hi("Other", "t2"));
    await ch.handleMessage(a.p, msg("s1", "x"));
    await ch.handleMessage(o.p, msg("s1", "y"));
    const n = ch.reply("s1", "answer", undefined, "Acme");
    console.log("app_send reached:", n);
    assert.equal(n, 1);
    assert.equal(a.c.sent.filter((f) => f.type === "reply").length, 1);
    assert.equal(o.c.sent.filter((f) => f.type === "reply").length, 0);
    assert.equal(ch.reply("s1", "z", undefined, "Nobody"), 0);
  });
  it("pailot_send / AIBP text path no longer echo to panes", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["src/daemon/core-handlers.ts", "src/daemon/index.ts"]) {
      const src = readFileSync(f, "utf8");
      assert.ok(!/getAppChannel\(\)\.reply\(sessionId, (text!|p\.content)\)/.test(src), f);
    }
  });
});

describe("sessions frame", () => {
  it("parse accepts sessions", () => {
    assert.deepEqual(parseClientFrame(JSON.stringify({ v: 1, type: "sessions" })), { ok: true, frame: { v: 1, type: "sessions" } });
    assert.equal(parseClientFrame(JSON.stringify({ v: 2, type: "sessions" })).ok, false);
  });
  it("handleSessions lists, empty without dep, error on failure", async () => {
    const list = [{ id: "a", name: "Alpha", kind: "claude-code" }, { id: "b", name: "b" }];
    const mkc = (listSessions?: any) => new AppChannel({ deliver: () => undefined, listSessions }, { tokens: { CaseLeaf: ["secret"] } });
    let c = conn(); let ch = mkc(async () => list);
    await ch.handleSessions(ch.registerPane(c, hello)!);
    assert.deepEqual(c.sent.at(-1), { v: 1, type: "sessions", sessions: list });
    c = conn(); ch = mkc();
    await ch.handleSessions(ch.registerPane(c, hello)!);
    assert.deepEqual(c.sent.at(-1), { v: 1, type: "sessions", sessions: [] });
    c = conn(); ch = mkc(() => { throw new Error("boom"); });
    await ch.handleSessions(ch.registerPane(c, hello)!);
    match(c.sent.at(-1), { type: "error", code: "sessions_failed" });
  });
  it("frame lists only Claude sessions, not plain shells or worker panes", async () => {
    const snap = (id: string, o: any) => ({ id, name: id, tabTitle: id, paiName: null, atPrompt: true, workerPane: false, ...o });
    const snaps: any[] = [
      snap("c1", { paiName: "Capgemini", isClaude: true }),
      snap("sh", { tabTitle: "top (htop)", atPrompt: false, isClaude: false }),
      snap("w1", { isClaude: true, workerPane: true }),
    ];
    const ch = new AppChannel({ deliver: () => undefined, listSessions: () => appChannelSessions(snaps) }, { tokens: { CaseLeaf: ["secret"] } });
    const c = conn();
    await ch.handleSessions(ch.registerPane(c, hello)!);
    assert.deepEqual(c.sent.at(-1), { v: 1, type: "sessions", sessions: [{ id: "c1", name: "Capgemini" }] });
  });
  it("over the wire: sessions request -> response", async () => {
    const ch = new AppChannel({ deliver: () => undefined, listSessions: () => [{ id: "a", name: "Alpha" }] }, { tokens: { CaseLeaf: ["secret"] } });
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/appchannel" });
    attachAppChannel(wss, ch);
    await new Promise<void>((r) => wss.on("listening", () => r()));
    const { default: WS } = await import("ws");
    const ws = new WS(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}/appchannel`);
    const got = new Promise<any>((r) => ws.on("message", (d) => { const f = JSON.parse(d.toString()); if (f.type === "sessions") r(f); }));
    ws.on("open", () => { ws.send(JSON.stringify(hello)); ws.send(JSON.stringify({ v: 1, type: "sessions" })); });
    try { assert.deepEqual(await got, { v: 1, type: "sessions", sessions: [{ id: "a", name: "Alpha" }] }); }
    finally { ws.close(); wss.close(); }
  });
});

describe("pane reply", () => {
  it("helper text, progress form, empty rejection", () => {
    assert.equal(paneReplyText("My Chat", "done"), "[Chat: My Chat] done");
    assert.equal(paneReplyText("c", "x", { n: 2, m: 5 }), "[Chat: c] ⏳ [2/5] x");
    assert.throws(() => paneReplyText("", "x"));
    assert.throws(() => paneReplyText("c", "  "));
  });
  it("loadPaneImages validates and loads", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { loadPaneImages, MAX_PANE_IMAGE_BYTES } = await import("../src/adapters/appchannel/pane-reply.js");
    const d = mkdtempSync(join(tmpdir(), "pimg-"));
    const png = join(d, "a.png");
    writeFileSync(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]));
    const r = await loadPaneImages([png]);
    assert.equal(r[0].name, "a.png"); assert.equal(r[0].mime, "image/png");
    const txt = join(d, "a.txt"); writeFileSync(txt, "hi");
    await assert.rejects(loadPaneImages([txt]), /not an image/);
    const big = join(d, "big.png");
    writeFileSync(big, Buffer.alloc(MAX_PANE_IMAGE_BYTES + 1, 1));
    await assert.rejects(loadPaneImages([big]), /too large/);
    await assert.rejects(loadPaneImages(["rel.png"]), /absolute/);
    await assert.rejects(loadPaneImages([join(d, "none.png")]), /not found/);
  });
  it("channel.reply includes images only when given", async () => {
    const { ch } = mk();
    const A = pane(ch);
    await ch.handleMessage(A.p, msg("s1"));
    const imgs = [{ name: "a.png", mime: "image/png", data: "AAAA" }];
    assert.equal(ch.reply("s1", "x", undefined, undefined, imgs), 1);
    match(A.c.sent.at(-1), { type: "reply", images: imgs });
    ch.reply("s1", "y");
    assert.equal((A.c.sent.at(-1) as any).images, undefined);
  });
  it("channel.reply routes by app", async () => {
    const { ch } = mk();
    const A = pane(ch), B = pane(ch, conn(), { ...hello, app: "Other", paneId: "p2" });
    (ch as any).tokens.set("Other", ["secret"]);
    const B2 = pane(ch, conn(), { ...hello, app: "Other", paneId: "p3" });
    await ch.handleMessage(A.p, msg("s1")); await ch.handleMessage(B2.p, msg("s1"));
    assert.equal(ch.reply("s1", paneReplyText("c", "hi"), undefined, "CaseLeaf"), 1);
    match(A.c.sent.at(-1), { type: "reply", text: "[Chat: c] hi" });
    assert.equal(ch.reply("s1", "all"), 2);
    void B;
  });
});

describe("pane switched to another session", () => {
  it("reply from the switched-to session reaches the pane; also via chat title when ids differ", async () => {
    const { ch } = mk({ sessions: ["default", "S"] });
    const A = pane(ch), B = pane(ch, conn(), { ...hello, paneId: "p2" });
    await ch.handleMessage(A.p, msg("S", "[Chat: PAI and Obsidian] hi"));
    assert.equal(ch.reply("S", "[Chat: PAI and Obsidian] ok", undefined, "CaseLeaf"), 1);
    assert.equal(A.c.sent.filter((f) => f.type === "reply").length, 1);
    assert.equal(B.c.sent.filter((f) => f.type === "reply").length, 0);
    // caller id differs from the id the pane addressed (e.g. tmux-stable id vs picker id)
    assert.equal(ch.reply("other-id", "[Chat: PAI and Obsidian] ok2", undefined, "CaseLeaf"), 1);
    assert.equal(ch.reply("other-id", "[Chat: Unknown] x", undefined, "CaseLeaf"), 0);
  });
});

describe("hello name prefix", () => {
  it("parses name; prefix with and without doc", async () => {
    const f = parseClientFrame(JSON.stringify({ v: 1, type: "hello", app: "Obsidian-Rolodex", paneId: "p", token: "t", name: "Capgemini [x]" }));
    assert.ok(f.ok && f.frame.type === "hello" && f.frame.name === "Capgemini x");
    assert.equal(formatInbound("Obsidian-Rolodex", "(private) [Chat: T] hi", undefined, "Capgemini"), "[PAI Capgemini] (private) [Chat: T] hi");
    assert.equal(formatInbound("Obsidian-Rolodex", "(private) hi", { doc: { fileId: "Chat/a b.md" } }, "Capgemini"), '[PAI Capgemini file="Chat/a b.md"] (private) hi');
    assert.equal(formatInbound("Obsidian-Rolodex", "hi"), "[Obsidian-Rolodex] hi");
    const { ch, deliver } = mk();
    const { p } = pane(ch, conn(), { ...hello, name: "Vault" } as any);
    await ch.handleMessage(p, msg("s1", "yo"));
    assert.equal(deliver.mock.calls[0].arguments[1], "[PAI Vault] yo");
  });
});

describe("reconnect with the same paneId", () => {
  it("old socket closing after the new hello does not drop the new registration", () => {
    const { ch } = mk();
    const A = pane(ch);
    ch.handleSubscribe(A.p, { sessions: ["s1"] });
    const B = pane(ch); // same paneId, new socket; hello arrives before old close
    ch.handleSubscribe(B.p, { sessions: ["s1"] });
    ch.unregister(A.p); // late close of old socket
    assert.equal(ch.reply("s1", "hi", undefined, "CaseLeaf"), 1);
    assert.equal(B.c.sent.filter((f) => f.type === "reply").length, 1);
    assert.equal(A.c.sent.filter((f) => f.type === "reply").length, 0);
  });
  it("new socket inherits subscriptions when it does not resubscribe", () => {
    const { ch } = mk();
    const A = pane(ch);
    ch.handleSubscribe(A.p, { sessions: ["s1"] });
    const B = pane(ch);
    ch.unregister(A.p);
    assert.equal(ch.reply("s1", "hi", undefined, "CaseLeaf"), 1);
    assert.equal(B.c.sent.filter((f) => f.type === "reply").length, 1);
  });
  it("plain disconnect reaches no pane", () => {
    const { ch } = mk();
    const A = pane(ch);
    ch.handleSubscribe(A.p, { sessions: ["s1"] });
    ch.unregister(A.p);
    assert.equal(ch.reply("s1", "hi", undefined, "CaseLeaf"), 0);
  });
});

describe("pane reply without a session", () => {
  it("replyByChat reaches the one pane that has the chat title; unknown title reaches 0", async () => {
    const { ch } = mk();
    const A = pane(ch);
    await ch.handleMessage(A.p, msg("s1", "[Chat: Cap Net] hi"));
    assert.equal(ch.replyByChat(paneReplyText("Cap Net", "ok")), 1);
    match(A.c.sent.at(-1), { type: "reply", session: "s1", text: "[Chat: Cap Net] ok" });
    assert.equal(ch.replyByChat(paneReplyText("Other", "ok")), 0);
    assert.equal(ch.replyByChat(paneReplyText("Cap Net", "ok"), "NoSuchApp"), 0);
  });
  it("replyByChat delivers to all panes with the title", async () => {
    const { ch } = mk();
    const A = pane(ch), B = pane(ch, conn(), { ...hello, paneId: "p2" });
    await ch.handleMessage(A.p, msg("s1", "[Chat: T] a")); await ch.handleMessage(B.p, msg("s2", "[Chat: T] b"));
    assert.equal(ch.replyByChat(paneReplyText("T", "x")), 2);
  });
  it("sessionByCwd matches a unique exact cwd only", async () => {
    const { sessionByCwd } = await import("../src/core/session-match.js");
    const live = [{ id: "a", cwd: "/x/Rolodex" }, { id: "b", cwd: "/x/Other" }, { id: "c", cwd: "/x/Dup" }, { id: "d", cwd: "/x/Dup" }];
    assert.equal(sessionByCwd("/x/Rolodex/", live), "a");
    assert.equal(sessionByCwd("/x/Dup", live), undefined);
    assert.equal(sessionByCwd("/x/None", live), undefined);
    assert.equal(sessionByCwd(undefined, live), undefined);
  });
});
