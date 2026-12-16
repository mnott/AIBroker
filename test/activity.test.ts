import "./home-guard.js";
/**
 * test/activity.test.ts — the activity feed: append/rotate/filter, the IPC
 * route, and the no-push guarantee for the silent PAILot "Activity" chat.
 *
 * Pins three contracts:
 *  (a) appendActivity writes JSONL and rotates past 2 MB; readActivity
 *      filters by session substring and --last.
 *  (b) the `activity` IPC handler appends the event and forwards to PAILot
 *      with sessionId "activity", direct=true, silent=true; a bad phase is
 *      rejected; a forwarding failure still reports ok:true.
 *  (c) broadcastText with silent:true never calls apnsSendPush; without it
 *      the push goes out.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "aibroker-activity-"));
process.env.HOME = scratch;
mkdirSync(join(scratch, ".aibroker"), { recursive: true });
const ACTIVITY_FILE = join(scratch, "activity.jsonl");
process.env.AIBROKER_ACTIVITY_FILE = ACTIVITY_FILE;

// (c) needs the real gateway with a mocked APNs client; (b) needs core-handlers
// to see a MOCKED gateway. Order matters: mock apns first, load the real
// gateway, then replace gateway.js for the later core-handlers import.
let pushCalls: Array<{ title: string }> = [];
mock.module("../src/apns/client.js", {
  namedExports: {
    sendPush: async (title: string) => { pushCalls.push({ title }); },
    registerToken: async () => {},
    getTokens: async () => [],
  },
});

const realGateway = await import("../src/adapters/pailot/gateway.js");

const broadcasts: Array<{ text: string; sessionId?: string; direct?: boolean; flags?: Record<string, unknown> }> = [];
let failBroadcast = false;
mock.module("../src/adapters/pailot/gateway.js", {
  namedExports: {
    broadcastText: async (text: string, sessionId?: string, direct?: boolean, flags?: Record<string, unknown>) => {
      broadcasts.push({ text, sessionId, direct, flags });
      if (failBroadcast) throw new Error("gateway down");
    },
    broadcastVoice: async () => {},
    broadcastImage: async () => {},
    broadcastStatus: () => {},
    handleMqttCommand: async () => {},
    hasPailotClients: () => false,
  },
});

const { registerCoreHandlers } = await import("../src/daemon/core-handlers.js");
const { appendActivity, readActivity, renderActivity, activityPath } = await import("../src/daemon/activity.js");
const { setAppDir } = await import("../src/core/persistence.js");
import type { IpcHandler } from "../src/ipc/server.js";

setAppDir(scratch);

function registerAndCapture(): Map<string, IpcHandler> {
  const handlers = new Map<string, IpcHandler>();
  const fakeServer = { on: (method: string, handler: IpcHandler) => handlers.set(method, handler) };
  registerCoreHandlers(fakeServer as any, {} as any, {} as any, {} as any);
  return handlers;
}

const req = (method: string, params: Record<string, unknown>) =>
  ({ id: "r", sessionId: "x", method, params }) as any;

const lines = () => readFileSync(ACTIVITY_FILE, "utf-8").split("\n").filter((l) => l.trim().length > 0);

// ── (a) file: append, rotate, filter ────────────────────────────────────────

test("appendActivity writes one JSON line per event", () => {
  assert.equal(activityPath(), ACTIVITY_FILE);
  appendActivity({ kind: "activity", phase: "next", session: "Alpha", tool: "clickr", text: "clicked OK", ts: 1000 });
  appendActivity({ kind: "activity", phase: "done", session: "Beta", tool: "vmac", text: "ran ls", ts: 2000, result: "ok" });
  const ls = lines();
  assert.equal(ls.length, 2);
  const e = JSON.parse(ls[0]);
  assert.equal(e.kind, "activity");
  assert.equal(e.session, "Alpha");
  assert.equal(e.result, undefined);
});

test("readActivity filters by session substring and last N", () => {
  appendActivity({ kind: "activity", phase: "next", session: "AlphaTwo", tool: "osascript", text: "typed", ts: 3000 });
  const all = readActivity();
  assert.equal(all.length, 3);
  const alp = readActivity({ session: "alp" });
  assert.deepEqual(alp.map((e) => e.session), ["Alpha", "AlphaTwo"], "substring, case-insensitive");
  const last = readActivity({ last: 2 });
  assert.deepEqual(last.map((e) => e.ts), [2000, 3000]);
});

test("renderActivity is one local-time line", () => {
  const at = new Date(2026, 11, 16, 9, 5, 3).getTime();
  const line = renderActivity({ kind: "activity", phase: "failed", session: "S", tool: "clickr", text: "no button", ts: at });
  assert.match(line, /^\d{2}:\d{2}:\d{2} \[S\] failed clickr: no button$/);
  assert.ok(line.startsWith(new Date(at).toTimeString().slice(0, 8)));
});

test("appendActivity rotates to .1 past the 2 MB cap", () => {
  writeFileSync(ACTIVITY_FILE, "x".repeat(2 * 1024 * 1024 + 10));
  appendActivity({ kind: "activity", phase: "next", session: "Rot", tool: "t", text: "after rotate", ts: 4000 });
  assert.ok(existsSync(`${ACTIVITY_FILE}.1`), "old file rotated to .1");
  const ls = lines();
  assert.equal(ls.length, 1, "live file holds only the new event");
  assert.equal(JSON.parse(ls[0]).session, "Rot");
});

// ── (b) IPC route ───────────────────────────────────────────────────────────

test("activity handler appends and forwards silent+direct to the Activity chat", async () => {
  broadcasts.length = 0;
  const handlers = registerAndCapture();
  const r = await handlers.get("activity")!(req("activity", {
    kind: "activity", phase: "done", session: "MySession", sessionId: "sid-1",
    tool: "clickr", text: "clicked Save", ts: 5000, result: "saved",
  }));
  assert.equal(r.ok, true);
  assert.deepEqual((r as any).result, { recorded: true, forwarded: true });

  const appended = readActivity({ session: "MySession" });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].phase, "done");
  assert.equal(appended[0].result, "saved");

  assert.equal(broadcasts.length, 1);
  const b = broadcasts[0];
  assert.equal(b.sessionId, "activity", "dedicated Activity chat");
  assert.equal(b.direct, true);
  assert.deepEqual(b.flags, { silent: true });
  assert.match(b.text, /^✓ \[MySession\] clicked Save — saved$/);
});

test("activity handler rejects a bad phase and missing text", async () => {
  const handlers = registerAndCapture();
  const bad = await handlers.get("activity")!(req("activity", { phase: "maybe", session: "S", tool: "t", text: "x", ts: 1 }));
  assert.equal(bad.ok, false);
  assert.match((bad as any).error, /phase/);
  const noText = await handlers.get("activity")!(req("activity", { phase: "next", session: "S", tool: "t", ts: 1 }));
  assert.equal(noText.ok, false);
});

test("activity handler still ok:true when forwarding fails", async () => {
  broadcasts.length = 0;
  failBroadcast = true;
  try {
    const handlers = registerAndCapture();
    const r = await handlers.get("activity")!(req("activity", { phase: "next", session: "S", tool: "t", text: "boom", ts: 1 }));
    assert.equal(r.ok, true);
    assert.deepEqual((r as any).result, { recorded: true, forwarded: false });
  } finally {
    failBroadcast = false;
  }
});

// ── (c) silent broadcastText never pushes ───────────────────────────────────

test("broadcastText silent:true skips APNs; without it the push goes out", async () => {
  pushCalls = [];
  await realGateway.broadcastText("quiet", "act-sess", true, { silent: true });
  assert.equal(pushCalls.length, 0, "silent text must not push");
  await realGateway.broadcastText("loud", "act-sess", true, undefined);
  assert.equal(pushCalls.length, 1, "normal text still pushes");
});