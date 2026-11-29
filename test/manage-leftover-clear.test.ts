import "./home-guard.js";
/**
 * Leftover input-line text that Ctrl-U cannot clear (Capgemini, 2026-11-27:
 * 425 identical alerts, never armed): fallback clears or resolves it, and
 * alerts are de-duplicated.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  clearInputResolving, looksMachineTyped, leftoverMayRetry, leftoverFailed, resetLeftoverState, CLEAR_VERIFY_ATTEMPTS, type ClearResolveDeps,
} from "../src/daemon/manage.js";

beforeEach(() => resetLeftoverState());

/** Fake terminal: Ctrl-U is inert; behaviour of the other keys is configurable. */
function term(text: string, o: { strong?: boolean; enter?: boolean; bs?: boolean; stuck?: boolean }) {
  const st = { text, saved: [] as string[], keys: [] as string[] };
  // A real terminal reacts to EVERY edit key (Ctrl-U too); a Claude Code
  // prompt suggestion reacts to none. The fake models that: an inert run
  // means "keys do nothing", which is what a ghost suggestion looks like.
  // `stuck` means "nothing works": every key is inert, which is exactly how a
  // ghost suggestion behaves. A real draft reacts to at least one key.
  const stuck = o.stuck === true;
  const deps: ClearResolveDeps = {
    read: async () => st.text,
    sleep: async () => {},
    // Ctrl-U is inert in this fake (that is what the old tests modelled); a
    // real terminal reacts to it, which is why arm()'s own clear works.
    ctrlU: () => { st.keys.push("ctrl-u"); },
    strongClear: () => { st.keys.push("strong"); if (o.strong) st.text = ""; },
    backspaces: () => { st.keys.push("bs"); if (o.bs) st.text = ""; },
    enter: () => { st.keys.push("enter"); if (o.enter) st.text = ""; },
    save: (t, how) => { st.saved.push(`${how}:${t}`); },
  };
  return { st, deps };
}

test("strong clear (End+Ctrl-U / Esc Esc) clears what Ctrl-U cannot", async () => {
  const t = term("yes create the Rolodex developer app", { strong: true });
  const r = await clearInputResolving(t.deps);
  assert.deepEqual(r, { empty: true, how: "strong" });
  assert.deepEqual(t.st.saved, []);
});

test("human draft that survives everything is saved then submitted", async () => {
  // Real typing reacts to edit keys — but a flaky CLI can drop the FIRST send.
  // That is exactly what the leftover resolution exists for, so the draft
  // survives every Ctrl-U and lands in the resolve step (Enter clears it).
  const t = term("yes create the Rolodex developer app", { enter: true });
  const r = await clearInputResolving(t.deps);
  assert.equal(r.empty && r.how, "submitted");
  assert.deepEqual(t.st.saved, ["submitted:yes create the Rolodex developer app"]);
  assert.ok(!t.st.keys.includes("bs"));
});

test("machine text is saved then deleted, never submitted", async () => {
  // Survives every Ctrl-U (flaky first send), lands in the resolve step:
  // machine text is saved and deleted with backspaces, never submitted.
  const t = term("/goal do things", { bs: true, enter: true });
  const r = await clearInputResolving(t.deps);
  assert.equal(r.empty && r.how, "deleted");
  assert.deepEqual(t.st.saved, ["deleted:/goal do things"]);
  assert.ok(!t.st.keys.includes("enter"));
  assert.ok(looksMachineTyped("[Session:A] hi"));
  assert.ok(!looksMachineTyped("yes create it"));
});

test("nothing works: reported not-empty", async () => {
  const r = await clearInputResolving(term("stuck", {}).deps);
  assert.deepEqual(r, { empty: false, remaining: "stuck" });
});

/**
 * Claude Code's grey prompt suggestion sits on an EMPTY prompt and no key
 * clears it (CaseLeaf, 2026-11-29 03:00: "push develop" survived Ctrl-U,
 * End+Ctrl-U, Esc Esc and backspaces). Real operator typing reacts to edit
 * keys; a suggestion does not. Text unchanged after a strong clear is
 * classified as suggestion-only: the line counts as empty so arm proceeds and
 * types (typing replaces the suggestion), nothing is saved or submitted.
 */
test("prompt suggestion that survives every key is treated as an empty line", async () => {
  const t = term("push develop", { stuck: true }); // inert keys: text never changes
  const r = await clearInputResolving(t.deps);
  assert.deepEqual(r, { empty: true, how: "suggestion", leftover: "push develop" });
  assert.deepEqual(t.st.saved, []);
  assert.ok(!t.st.keys.includes("enter")); // never submit a ghost suggestion as a prompt
});

test("real draft that reacts to Ctrl-U is cleared and typed over as today", async () => {
  const t = term("yes create it", {});
  let ctrlUs = 0;
  t.deps.ctrlU = () => { t.st.keys.push("ctrl-u"); if (++ctrlUs === 3) t.st.text = ""; };
  const r = await clearInputResolving(t.deps);
  assert.deepEqual(r, { empty: true, how: "ctrl-u" });
  assert.deepEqual(t.st.saved, []);
});

test("draft that reacts to the strong clear is resolved normally, not a suggestion", async () => {
  const t = term("yes create it", { strong: true });
  const r = await clearInputResolving(t.deps);
  assert.deepEqual(r, { empty: true, how: "strong" });
});

test("unchanged-after-Ctrl-U but changed by the strong clear is still resolved", async () => {
  // Ghost-like at first glance (Ctrl-U inert), but End+Ctrl-U moved it — real text.
  const t = term("push develop", { strong: true });
  const r = await clearInputResolving(t.deps);
  assert.deepEqual(r, { empty: true, how: "strong" });
});

test("N retries of the same leftover alert exactly once, with back-off", () => {
  let alerts = 0;
  let now = 1_000;
  for (let i = 0; i < 25; i++) {
    if (leftoverMayRetry("S", now)) { if (leftoverFailed("S", "same text", now)) alerts++; }
    now += 20_000;
  }
  assert.equal(alerts, 1);
  assert.equal(leftoverFailed("S", "other text", now), true);
});
