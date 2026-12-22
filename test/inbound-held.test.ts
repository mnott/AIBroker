import "./home-guard.js";
/**
 * test/inbound-held.test.ts — events held for coalescing survive a restart.
 * Live case 2026-11-08: a forge comment held 25s, daemon restarted, never delivered.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const created: string[] = [];
const realReply = await import("../src/daemon/todoist-reply.js");
mock.module("../src/daemon/todoist-reply.js", {
  namedExports: { ...realReply, createTask: async (_t: string, o: any) => { created.push(o.description); return { taskId: `t${created.length}` }; } },
});
const I = await import("../src/daemon/inbound.js");

const file = () => join(homedir(), ".aibroker", "inbound-held.json");
const groups = () => (existsSync(file()) ? JSON.parse(readFileSync(file(), "utf-8")).groups : []);
const ev = (n: number, body: string) => ({ action: "created", issue: { number: n }, comment: { body } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

I.addRoute("held-route", { owner: "some-session", mode: "task", coalesce: { ms: 400, key: "issue.number" } });
const route = () => I.findRoute("held-route")!;

test("a held group is persisted, and updated when it grows", async () => {
  created.length = 0;
  const r = await I.deliverInbound(route(), ev(7, "first"));
  assert.match(r.detail, /held for grouping/);
  assert.equal(groups().length, 1);
  assert.equal(groups()[0].events.length, 1);
  await I.deliverInbound(route(), ev(7, "second"));
  assert.equal(groups()[0].events.length, 2);
  assert.equal(created.length, 0);
});

test("restart: reload delivers the group once and removes it from disk", async () => {
  I.__dropHeldMemory(); // process gone, file stays
  assert.equal(groups().length, 1);
  assert.equal(I.recoverHeldGroups(), 1);
  await wait(900);
  assert.equal(created.length, 1);
  assert.match(created[0], /first/);
  assert.match(created[0], /second/);
  assert.equal(groups().length, 0);
});

test("an overdue group is delivered at once on start", async () => {
  created.length = 0;
  await I.deliverInbound(route(), ev(8, "late"));
  I.__dropHeldMemory();
  await wait(500);
  assert.equal(I.recoverHeldGroups(), 1);
  await wait(100);
  assert.equal(created.length, 1);
  assert.equal(groups().length, 0);
});

test("flush then reload does not deliver twice", async () => {
  created.length = 0;
  await I.deliverInbound(route(), ev(9, "flushme"));
  await I.flushHeldGroups();
  assert.equal(created.length, 1);
  assert.equal(groups().length, 0);
  I.__dropHeldMemory();
  assert.equal(I.recoverHeldGroups(), 0);
  await wait(600);
  assert.equal(created.length, 1);
});

// Shared by the ingress tests below: node allows mocking a module once per file.
let mockSessions: any[] = [];
const wokenIds: string[] = [];
let mocksInstalled = false;
async function installIngressMocks() {
  if (mocksInstalled) return;
  mocksInstalled = true;
  const facade = await import("../src/transport/sync-facade.js");
  mock.module("../src/transport/sync-facade.js", {
    namedExports: { ...facade, snapshotAllSessions: async () => mockSessions, isClaudeSession: async () => true },
  });
  const realDeliver = await import("../src/daemon/deliver.js");
  mock.module("../src/daemon/deliver.js", {
    namedExports: { ...realDeliver, wakeAndConfirm: async (id: string) => { wokenIds.push(id); return { delivered: true, via: "pty" }; } },
  });
}

// ── ingress: wake and deposit share one deterministic target ──────────────
test("two sessions named like the owner: one target for deposit and wake, same in both enumeration orders", async () => {
  const facade = await import("../src/transport/sync-facade.js");
  const state = await import("../src/core/state.js");
  const { setPersistentSessionName } = await import("../src/core/persistence.js");
  const mk = (id: string) => ({ id, name: "X", profileName: "d", tabTitle: null, tty: "/dev/null", atPrompt: false, paiName: "X" });
  setPersistentSessionName("sess-b", "X");
  setPersistentSessionName("sess-a", "X");
  await installIngressMocks();
  const woken = wokenIds;
  woken.length = 0;
  let order: any[] = [];
  const logs: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((c: any) => { logs.push(String(c)); return true; }) as any;
  try {
    for (const o of [[mk("sess-b"), mk("sess-a")], [mk("sess-a"), mk("sess-b")]]) {
      order = o; mockSessions = o;
      state.drainSessionMailbox(["sess-a", "sess-b"]);
      const r = await I.deliverMachineMessage("mail", "X", "payload-1");
      assert.equal(r.ok, true, r.detail);
      assert.equal(woken.at(-1), "sess-a");
      assert.deepEqual(state.drainSessionMailbox(["sess-b"]).length, 0);
      assert.deepEqual(state.drainSessionMailbox(["sess-a"]).map((m) => m.content), ["payload-1"]);
    }
  } finally { process.stderr.write = orig as any; }
  assert.deepEqual(woken, ["sess-a", "sess-a"]);
  assert.ok(logs.some((l) => /owner "X" → session sess-a.*2 candidate/.test(l)), `log line missing: ${logs.join("|")}`);
});

// ── ingress: a same-named pane and a background job — one pick for payload and wake ──
test("same-name pane + subscribed job: ingress payload lands in the job's mailbox, no pane wake; pane wins when only it is subscribed", async () => {
  const state = await import("../src/core/state.js");
  const { setPersistentSessionName } = await import("../src/core/persistence.js");
  const { recordJobSession } = await import("../src/daemon/daemon-sessions.js");
  setPersistentSessionName("pane-w", "Wk");
  const JOB = "5e5e5e5e-1111-4222-8333-944455556666";
  recordJobSession({ claudeSessionId: JOB, name: "Wk" });
  await installIngressMocks();
  const woken = wokenIds;
  woken.length = 0;
  mockSessions = [{ id: "pane-w", name: "Wk", profileName: "d", tabTitle: null, tty: "/dev/null", atPrompt: false, paiName: "Wk" }];
  state.registerChannelSubscriber([JOB]); // the job is live and subscribed, the pane is not
  const r = await I.deliverMachineMessage("mail", "Wk", "job-payload");
  assert.equal(r.ok, true, r.detail);
  assert.deepEqual(state.drainSessionMailbox([JOB]).map((m) => m.content), ["job-payload"]);
  assert.equal(state.drainSessionMailbox(["pane-w"]).length, 0);
  assert.deepEqual(woken, []);
  // Now only the pane subscribes (job heartbeat is older than the window): the pane gets payload + wake.
  state.registerChannelSubscriber(["pane-w"]);
  state.registerChannelSubscriber([JOB], Date.now() - 3_600_000);
  const r2 = await I.deliverMachineMessage("mail", "Wk", "pane-payload");
  assert.equal(r2.ok, true, r2.detail);
  assert.deepEqual(state.drainSessionMailbox(["pane-w"]).map((m) => m.content), ["pane-payload"]);
  assert.equal(state.drainSessionMailbox([JOB]).length, 0);
});
