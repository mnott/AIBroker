import "./home-guard.js";
/**
 * test/persistence.test.ts — the session registry and voice config must not
 * delete themselves either.
 *
 * `core/json-store.ts` fixed the shape for the stores that use `GuardedStore`,
 * but `core/persistence.ts` kept its own `safeReadJson`/`safeWriteJson` pair,
 * and those two still turned an unparseable file into `null`, substituted an
 * empty value, and made it permanent on the next ordinary save — losing every
 * session name on a rename, or every custom voice persona on a mode toggle.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  setAppDir,
  loadVoiceConfig,
  saveVoiceConfig,
  DEFAULT_VOICE_CONFIG,
  loadSessionRegistry,
  saveSessionRegistry,
  setPersistentSessionName,
  getAllPersistentSessionNames,
  pruneSessionNames,
  getPersistentNameForDir,
  seedDirNamesFromLegacy,
  setHolderLivenessProbe,
} from "../src/core/persistence.js";
import { claimItermSessionName } from "../src/daemon/session-naming.js";
import { sessionLabel, type PaiProject } from "../src/daemon/pai-projects.js";
import { sessionRegistry, setVoiceConfig } from "../src/core/state.js";

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "aibroker-persist-"));
  setAppDir(dir);
  return dir;
}

/** Module state is global; each test starts from a known-empty registry. */
function reset(): void {
  sessionRegistry.clear();
  setVoiceConfig({ ...DEFAULT_VOICE_CONFIG });
}

// ── sessions.json ───────────────────────────────────────────────────────────

test("a corrupt session registry is not overwritten by the next save", () => {
  const dir = tmp();
  reset();
  const p = join(dir, "sessions.json");
  const original = '{"sessions":[{"sessionId":"a","name":"clickr"} CORRUPTED';
  writeFileSync(p, original);

  loadSessionRegistry();
  assert.equal(sessionRegistry.size, 0, "load still yields a usable empty registry");

  // The ordinary update that used to make the emptiness permanent.
  sessionRegistry.set("b", { sessionId: "b", name: "new", registeredAt: Date.now() });
  saveSessionRegistry();

  assert.equal(readFileSync(p, "utf-8"), original, "the file on disk must be untouched");
  rmSync(dir, { recursive: true, force: true });
});

test("a readable session registry round-trips and keeps a .bak", () => {
  const dir = tmp();
  reset();
  const p = join(dir, "sessions.json");
  writeFileSync(p, JSON.stringify({ activeItermSessionId: "", sessions: [{ sessionId: "a", name: "clickr" }] }));

  loadSessionRegistry();
  assert.equal(sessionRegistry.get("a")?.name, "clickr");

  sessionRegistry.set("b", { sessionId: "b", name: "aibroker", registeredAt: Date.now() });
  saveSessionRegistry();

  const written = JSON.parse(readFileSync(p, "utf-8")) as { sessions: Array<{ sessionId: string }> };
  assert.deepEqual(written.sessions.map((s) => s.sessionId).sort(), ["a", "b"]);
  assert.equal(existsSync(`${p}.bak`), true, "the previous contents must be recoverable");
  rmSync(dir, { recursive: true, force: true });
});

test("a missing session registry saves normally — absence is legitimate", () => {
  const dir = tmp();
  reset();
  loadSessionRegistry();
  sessionRegistry.set("a", { sessionId: "a", name: "clickr", registeredAt: Date.now() });
  saveSessionRegistry();
  const written = JSON.parse(readFileSync(join(dir, "sessions.json"), "utf-8")) as {
    sessions: Array<{ name: string }>;
  };
  assert.deepEqual(written.sessions.map((s) => s.name), ["clickr"]);
  rmSync(dir, { recursive: true, force: true });
});

// ── voice-config.json ───────────────────────────────────────────────────────

test("a corrupt voice config is not replaced by the defaults", () => {
  // The loss here is quiet: the merge with DEFAULT_VOICE_CONFIG produces a
  // working config, so nothing looks wrong until the custom personas are gone.
  const dir = tmp();
  reset();
  const p = join(dir, "voice-config.json");
  const original = '{"defaultVoice":"af_nicole","personas":{"Narrator":"bm_daniel"} TRUNCATED';
  writeFileSync(p, original);

  const merged = loadVoiceConfig();
  assert.equal(merged.defaultVoice, DEFAULT_VOICE_CONFIG.defaultVoice, "falls back to a usable config");

  saveVoiceConfig({ ...merged, voiceMode: true });
  assert.equal(readFileSync(p, "utf-8"), original, "the file on disk must be untouched");
  rmSync(dir, { recursive: true, force: true });
});

test("a readable voice config round-trips", () => {
  const dir = tmp();
  reset();
  const p = join(dir, "voice-config.json");
  writeFileSync(p, JSON.stringify({ defaultVoice: "af_nicole", personas: { Narrator: "bm_daniel" } }));

  const merged = loadVoiceConfig();
  assert.equal(merged.defaultVoice, "af_nicole");
  assert.equal(merged.personas.Narrator, "bm_daniel", "custom personas survive the merge");
  assert.equal(merged.personas.Fable, DEFAULT_VOICE_CONFIG.personas.Fable, "defaults still fill in");

  saveVoiceConfig({ ...merged, voiceMode: true });
  const written = JSON.parse(readFileSync(p, "utf-8")) as { voiceMode: boolean; personas: Record<string, string> };
  assert.equal(written.voiceMode, true);
  assert.equal(written.personas.Narrator, "bm_daniel");
  rmSync(dir, { recursive: true, force: true });
});

// ── the block is per-file and clears on a good read ─────────────────────────

test("one unreadable file does not block the other store", () => {
  const dir = tmp();
  reset();
  writeFileSync(join(dir, "voice-config.json"), "NOT JSON");
  loadVoiceConfig();

  loadSessionRegistry();
  sessionRegistry.set("a", { sessionId: "a", name: "clickr", registeredAt: Date.now() });
  saveSessionRegistry();

  assert.equal(existsSync(join(dir, "sessions.json")), true, "sessions.json is a different file");
  assert.equal(readFileSync(join(dir, "voice-config.json"), "utf-8"), "NOT JSON");
  rmSync(dir, { recursive: true, force: true });
});

test("fixing the file and re-reading it unblocks saving", () => {
  const dir = tmp();
  reset();
  const p = join(dir, "voice-config.json");
  writeFileSync(p, "NOT JSON");
  loadVoiceConfig();

  // Operator repairs it; the next load re-reads and clears the block.
  writeFileSync(p, JSON.stringify({ defaultVoice: "bm_george" }));
  const merged = loadVoiceConfig();
  assert.equal(merged.defaultVoice, "bm_george");

  saveVoiceConfig({ ...merged, voiceMode: true });
  const written = JSON.parse(readFileSync(p, "utf-8")) as { voiceMode: boolean };
  assert.equal(written.voiceMode, true, "saving must work again");
  rmSync(dir, { recursive: true, force: true });
});

// ── session-names.json garbage collection ───────────────────────────────────
//
// The map is keyed by session id and was never collected: on 2026-08-04 it held
// 96 entries, mostly ids of terminals closed days earlier, including four dead
// ids all answering to "PAI". `lookupPersistentName` resolves by durable id as
// well as primary id, so a stale entry is a live session's chance to answer to
// somebody else's name.

test("pruning drops names whose session is gone and keeps the live ones", () => {
  tmp();
  setPersistentSessionName("LIVE-1", "AIBroker");
  setPersistentSessionName("DEAD-1", "PAI");
  setPersistentSessionName("DEAD-2", "PAI");
  setPersistentSessionName("LIVE-2", "Home");

  // Absence has to persist: the first two sightings only record the miss.
  assert.equal(pruneSessionNames(["LIVE-1", "LIVE-2"]), 0);
  assert.equal(pruneSessionNames(["LIVE-1", "LIVE-2"]), 0);
  const removed = pruneSessionNames(["LIVE-1", "LIVE-2"]);

  assert.equal(removed, 2);
  const names = getAllPersistentSessionNames();
  assert.deepEqual(Object.keys(names).sort(), ["LIVE-1", "LIVE-2"]);
  assert.equal(names["LIVE-1"], "AIBroker");
});

test("one enumeration that misses a LIVE session does not forget its name", () => {
  // The failure this exists to stop. The empty-set guard catches a total
  // enumeration failure and says nothing about a partial one, so a terminal
  // that answered late had two running sessions deleted from the name store —
  // and the visible symptom, days later, was work being dispatched into fresh
  // duplicate tabs with none of the context.
  tmp();
  setPersistentSessionName("A", "AIBroker");
  setPersistentSessionName("B", "Home");

  assert.equal(pruneSessionNames(["A"]), 0, "a single miss must not delete");
  assert.deepEqual(Object.keys(getAllPersistentSessionNames()).sort(), ["A", "B"]);

  // Seen again, so the count starts over rather than accumulating across
  // unrelated hiccups.
  pruneSessionNames(["A", "B"]);
  assert.equal(pruneSessionNames(["A"]), 0);
  assert.equal(pruneSessionNames(["A"]), 0);
  assert.deepEqual(Object.keys(getAllPersistentSessionNames()).sort(), ["A", "B"]);
});

test("an empty live set prunes NOTHING", () => {
  // The guard that makes this safe to call from a periodic job. iTerm not
  // running, a failed enumeration and a daemon starting before the terminal all
  // report zero live sessions, and they read identically to "every session
  // ended" — so acting on it would erase every name the user ever assigned.
  tmp();
  setPersistentSessionName("A", "AIBroker");
  setPersistentSessionName("B", "Home");

  assert.equal(pruneSessionNames([]), 0);
  assert.deepEqual(Object.keys(getAllPersistentSessionNames()).sort(), ["A", "B"]);
});

test("pruning nothing does not rewrite the file", () => {
  const dir = tmp();
  setPersistentSessionName("LIVE", "AIBroker");
  const p = join(dir, "session-names.json");
  const before = readFileSync(p, "utf-8");

  assert.equal(pruneSessionNames(["LIVE"]), 0);
  assert.equal(readFileSync(p, "utf-8"), before);
});

// ── durable per-directory names ─────────────────────────────────────────────
//
// The id-keyed name store is pruned when sessions die, so a directory's human
// name died with its last session: on 2026-11-29 the folder "09 - Job Search"
// launched as that basename after every "Jobs Matthias" session had ended.
// `session-dir-names.json` keys by cwd and is never pruned.

const JOBS_DIR = "/Users/x/Jobs/09 - Job Search";

test("a rename's name survives pruning of the session that carried it", async () => {
  tmp();
  await claimItermSessionName("sess-1", "Jobs Matthias", JOBS_DIR, true);

  // The last session in the directory ends; three enumeration ticks prune it.
  assert.equal(pruneSessionNames(["other-live"]), 0);
  assert.equal(pruneSessionNames(["other-live"]), 0);
  assert.equal(pruneSessionNames(["other-live"]), 1, "the session id is gone from the live store");

  // The directory still answers to the human name — that is what a launch reads.
  assert.equal(getPersistentNameForDir(JOBS_DIR), "Jobs Matthias");
});

test("a rename updates the directory's durable name", async () => {
  tmp();
  await claimItermSessionName("sess-1", "Jobs Matthias", JOBS_DIR, true);
  await claimItermSessionName("sess-2", "Jobs Grazyna", JOBS_DIR, true);
  assert.equal(getPersistentNameForDir(JOBS_DIR), "Jobs Grazyna", "the last rename wins");
});

test("a refused rename does not touch the directory's durable name", async () => {
  tmp();
  await claimItermSessionName("sess-1", "Jobs Matthias", JOBS_DIR, true);
  // A LIVE holder of the target name blocks the claim (the one-live-holder rule);
  // a refused claim must not write the directory store at all.
  setHolderLivenessProbe((id) => (id === "sess-1" ? "live" : "gone"));
  const claim = await claimItermSessionName("sess-2", "Jobs Matthias", "/Users/x/Other", true);
  assert.equal(claim.ok, false);
  setHolderLivenessProbe(null);
  assert.equal(getPersistentNameForDir(JOBS_DIR), "Jobs Matthias");
  assert.equal(getPersistentNameForDir("/Users/x/Other"), undefined, "a refused claim writes nothing anywhere");
});

test("a fallback launch label does not overwrite a human-given name", async () => {
  tmp();
  await claimItermSessionName("sess-1", "Jobs Matthias", JOBS_DIR, true);
  // A launch that fell back to the folder basename goes through the same claim
  // (nameSpawnedSession) without the rename flag — it must not touch the dir store.
  await claimItermSessionName("sess-9", "09 - Job Search", JOBS_DIR);
  assert.equal(getPersistentNameForDir(JOBS_DIR), "Jobs Matthias");
});

test("sessionLabel (the one launch-naming function) reads the durable name after pruning", async () => {
  tmp();
  await claimItermSessionName("sess-1", "Jobs Matthias", JOBS_DIR, true);
  pruneSessionNames(["other-live"]); pruneSessionNames(["other-live"]); pruneSessionNames(["other-live"]);
  const project = { slug: "09-job-search", name: "09 - Job Search", displayName: "09 - Job Search", names: ["09 - Job Search"], rootPath: JOBS_DIR } as unknown as PaiProject;
  assert.equal(sessionLabel(project), "Jobs Matthias");
});

test("the per-directory store is seeded once from the legacy id-keyed stores", () => {
  // A fresh app dir holding only the legacy files must map the folder to its
  // human name without any manual step — the exact live bug.
  const dir = mkdtempSync(join(tmpdir(), "aib-seed-"));
  try {
    writeFileSync(join(dir, "session-names.json"), JSON.stringify({ "dead-id-1": "Jobs Matthias" }));
    writeFileSync(join(dir, "session-names-projects.json"), JSON.stringify({ "dead-id-1": JOBS_DIR }));
    setAppDir(dir); seedDirNamesFromLegacy();
    assert.equal(getPersistentNameForDir(JOBS_DIR), "Jobs Matthias");

    // Seeding is one-shot: a later rename must not be reverted by a re-seed.
    writeFileSync(join(dir, "session-names.json"), JSON.stringify({ "dead-id-1": "Stale Name" }));
    setAppDir(dir); seedDirNamesFromLegacy();
    assert.equal(getPersistentNameForDir(JOBS_DIR), "Jobs Matthias");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the seed also recovers names from backup files", () => {
  const dir = mkdtempSync(join(tmpdir(), "aib-seed-bak-"));
  try {
    writeFileSync(join(dir, "session-names.json"), JSON.stringify({}));
    writeFileSync(join(dir, "session-names-projects.json"), JSON.stringify({ "dead-old": JOBS_DIR }));
    // An August backup holds the name for a session id whose cwd pairing is gone.
    writeFileSync(join(dir, "session-names.json.bak-2026-08-04"), JSON.stringify({ "dead-old": "Jobs Matthias" }));
    setAppDir(dir); seedDirNamesFromLegacy();
    assert.equal(getPersistentNameForDir(JOBS_DIR), "Jobs Matthias");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a corrupt per-directory store is never overwritten with an empty one", () => {
  const dir = tmp();
  writeFileSync(join(dir, "session-dir-names.json"), "{ CORRUPT");
  assert.equal(getPersistentNameForDir(JOBS_DIR), undefined);
  setPersistentSessionName("LIVE", "AIBroker"); // unrelated store still works
  assert.equal(readFileSync(join(dir, "session-dir-names.json"), "utf-8"), "{ CORRUPT");
});
