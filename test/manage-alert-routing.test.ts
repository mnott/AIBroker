import "./home-guard.js";
/**
 * test/manage-alert-routing.test.ts — manager messages are classified, and the
 * ones that reach the operator go to the managed session's OWN chat, never ""
 * (live 2026-11-29: a Capgemini stall-recovery note buzzed the phone into PAI).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const SID = "99999999-2222-3333-4444-555555555555";
const NOW = new Date(2026, 10, 28, 20, 30, 0).getTime();

// A pane that reads as a live Claude session, so the tick reaches the stall
// backstop instead of dropping the record as "gone".
const PANE = "▄▄▄ ▄▄▄\n\n ● Working…\n";

mock.module("../src/core/session-discovery.js", {
  namedExports: { ...(await import("../src/core/session-discovery.js")), discoverLiveSessions: () => [{ id: SID, aibrokerId: SID, name: "Capgemini", paiName: "Capgemini" }] },
});

const routed: [string, string, string][] = [];
mock.module("../src/core/state.js", {
  namedExports: {
    ...(await import("../src/core/state.js")),
    getAibpBridge: () => ({ routeToMobile: (id: string, text: string, kind: string) => routed.push([id, text, kind]) }),
  },
});

const M = await import("../src/daemon/manage.js");

// The stall backstop (manage.ts ~4645) is routine self-recovery: the manager
// arms and moves on. It must never push — not into the session's chat, not
// into "" — so a tick that reaches it must route nothing.
test("the stall re-arm routes nothing: routine self-recovery is log-only", async () => {
  routed.length = 0;
  await M.runTickForTest(NOW, {
    sessionId: SID, name: "Capgemini", objective: "x", pending: [], history: [],
    lastRearmAt: NOW, lastChangeAt: NOW - 3 * 60 * 60_000, lastHash: "", paused: false, startedAt: NOW,
  } as any);
  assert.equal(routed.length, 0, `routine recovery must never push: got ${JSON.stringify(routed)}`);
});

const entry = () => ({
  sessionId: SID, name: "Capgemini", objective: "x", pending: [], history: [],
  lastRearmAt: NOW, lastChangeAt: NOW - 3 * 60 * 60_000, lastHash: "", paused: false, startedAt: NOW,
} as any);

// The operator-facing path: a handover episode past its rules. It goes to the
// managed session's own chat id and names the session in the push title.
test("an operator alert routes to the managed session's own chat id", () => {
  routed.length = 0;
  M.handoverMissed(entry(), "asked for a handover and did not get one — NOT clearing, the session keeps its context", NOW);
  assert.equal(routed.length, 1);
  assert.equal(routed[0][0], SID, "must be the managed session's id, never ''");
  assert.equal(routed[0][2], "TEXT");
  assert.match(routed[0][1], /^Capgemini — asked for a handover/);
});

// ALERT_DEDUP is kept: the same text inside the window goes out once.
test("ALERT_DEDUP still suppresses a repeat within the window", () => {
  routed.length = 0;
  M.handoverMissed(entry(), "asked for a handover and did not get one — NOT clearing, the session keeps its context", NOW + 1000);
  assert.equal(routed.length, 0, "same text inside ALERT_DEDUP_MS must not re-push");
});
