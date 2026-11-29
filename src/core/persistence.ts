/**
 * persistence.ts — Disk I/O for session registry and voice configuration.
 *
 * Parameterized by appDir (e.g. "~/.whazaa" or "~/.telex") so each
 * consumer uses its own data directory. Transport-specific store caches
 * (Baileys stores, Telegram chats) remain in per-project code.
 *
 * Both stores here load into module state at startup and save that state back,
 * which is the read -> substitute-empty -> make-it-permanent shape described at
 * the top of core/json-store.ts. They go through it: an unparseable file blocks
 * writes instead of being replaced, and every write is atomic with a `.bak`.
 */

import { join } from "node:path";
import { homedir } from "node:os";
import { readdirSync, statSync } from "node:fs";

import { log } from "./log.js";
import { GuardedStore, loadJson, saveJson } from "./json-store.js";
import {
  sessionRegistry,
  clientQueues,
  activeItermSessionId,
  setActiveItermSessionId,
  voiceConfig,
  setVoiceConfig,
} from "./state.js";
import type { VoiceConfig, SessionRegistryData } from "../types/index.js";

// ── Configuration ──

let _appDir = join(homedir(), ".aibroker");

/**
 * Set the application data directory.
 * Must be called before any load/save operations.
 */
export function setAppDir(dir: string): void {
  _appDir = dir;
  // The name stores bind their path at construction, so a later dir change must
  // invalidate them or they would keep reading (and writing) the previous location.
  resetSessionNamesCache();
  // Blocks are about the files under the previous directory; the new ones have
  // not been read yet and start unblocked.
  blockedFiles.clear();
}

export function getAppDir(): string {
  return _appDir;
}

/**
 * Files that exist but could not be parsed. Writing to one would replace bytes
 * we were never able to read with the empty value we substituted for them.
 *
 * Sticky on purpose, exactly as in `GuardedStore`: both stores below load once
 * at startup into module state and then save that state back, so a single
 * unreadable read would otherwise keep truncating the file for the rest of the
 * daemon's life. A later successful read clears the block.
 */
const blockedFiles = new Set<string>();

/**
 * Read a store under the app dir. `null` for both "absent" and "unreadable" —
 * the difference is recorded in `blockedFiles`, so a caller substituting an
 * empty default cannot make that default permanent.
 */
function safeReadJson<T>(filename: string): T | null {
  const res = loadJson<T>(join(_appDir, filename));
  if (res.status === "unreadable") {
    blockedFiles.add(filename);
    return null;
  }
  blockedFiles.delete(filename);
  return res.status === "ok" ? res.data : null;
}

/** Write a store atomically, keeping a `.bak`. A no-op — loudly — when blocked. */
function safeWriteJson(filename: string, data: unknown): void {
  if (blockedFiles.has(filename)) {
    log(`persistence: NOT saving ${filename} — it was unreadable at load. ` +
        `The file is untouched; fix or remove it and restart to resume persistence.`);
    return;
  }
  try {
    saveJson(join(_appDir, filename), data);
  } catch (err) {
    log(`persistence: failed to save ${filename}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ── Voice Config ──

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  defaultVoice: "bm_fable",
  voiceMode: false,
  localMode: false,
  personas: {
    Nicole: "af_nicole",
    George: "bm_george",
    Daniel: "bm_daniel",
    Fable: "bm_fable",
  },
};

export function loadVoiceConfig(): VoiceConfig {
  const data = safeReadJson<VoiceConfig>("voice-config.json");
  const merged: VoiceConfig = {
    ...DEFAULT_VOICE_CONFIG,
    ...data,
    personas: { ...DEFAULT_VOICE_CONFIG.personas, ...(data?.personas ?? {}) },
  };
  setVoiceConfig(merged);
  return merged;
}

export function saveVoiceConfig(config?: VoiceConfig): void {
  safeWriteJson("voice-config.json", config ?? voiceConfig);
}

// ── Session Registry ──

export function loadSessionRegistry(): void {
  const parsed = safeReadJson<SessionRegistryData | Array<{ sessionId: string; name: string; itermSessionId?: string }>>(
    "sessions.json",
  );
  if (!parsed) return;

  // Support both old format (plain array) and new format (object with sessions + activeItermSessionId)
  const raw: Array<{ sessionId: string; name: string; itermSessionId?: string }> =
    Array.isArray(parsed) ? parsed : (parsed.sessions ?? []);

  for (const entry of raw) {
    if (!entry.sessionId) continue;
    sessionRegistry.set(entry.sessionId, {
      sessionId: entry.sessionId,
      name: entry.name ?? "Unknown",
      itermSessionId: entry.itermSessionId,
      registeredAt: Date.now(),
    });
    if (!clientQueues.has(entry.sessionId)) {
      clientQueues.set(entry.sessionId, []);
    }
  }

  // Restore active session marker
  if (!Array.isArray(parsed) && parsed.activeItermSessionId) {
    setActiveItermSessionId(String(parsed.activeItermSessionId));
    log(`Restored active iTerm session: ${parsed.activeItermSessionId}`);
  }

  if (raw.length > 0) {
    log(`Restored ${raw.length} session(s) from disk`);
  }
}

export function saveSessionRegistry(): void {
  const data: SessionRegistryData = {
    activeItermSessionId: activeItermSessionId || "",
    sessions: Array.from(sessionRegistry.values()).map((s) => ({
      sessionId: s.sessionId,
      name: s.name,
      itermSessionId: s.itermSessionId,
    })),
  };
  safeWriteJson("sessions.json", data);
}

// ── Persistent Session Names ──
// Maps iTerm2 session UUID → user-chosen name (set via /Name command).
// Survives daemon restarts. Used to re-assert tab titles after Claude Code
// overwrites them with its auto-generated ai-title.

const SESSION_NAMES_FILE = "session-names.json";

type SessionNamesStore = Record<string, string>;

/**
 * The persistent name store.
 *
 * Guarded rather than a plain `?? {}`: this file maps every session id to its
 * PAI name, and those names are what dispatch and name-targeted sends resolve
 * against. Reading it as empty and then saving one rename over the top would
 * discard the lot, silently, on an operation that reports success — and the
 * result is cached, so a single unreadable read at startup would keep
 * truncating the file for the rest of the daemon's life.
 */
let _sessionNames: GuardedStore<SessionNamesStore> | null = null;

function sessionNames(): GuardedStore<SessionNamesStore> {
  // Built lazily: _appDir is configurable and may be set after module load.
  if (_sessionNames === null) {
    _sessionNames = new GuardedStore<SessionNamesStore>(
      join(_appDir, SESSION_NAMES_FILE),
      () => ({}),
      "session-names",
    );
  }
  return _sessionNames;
}

function loadSessionNames(): SessionNamesStore {
  return sessionNames().load();
}

function saveSessionNames(): void {
  sessionNames().save();
}

/** Drop the cached name stores (used when the app dir changes, and by tests). */
export function resetSessionNamesCache(): void {
  _sessionNames = null;
  _dirNames = null;
}

// ── Durable per-directory names ─────────────────────────────────────────────
// Directory path → the last name a HUMAN gave a session in it (via rename).
//
// `session-names.json` keys by session id and is pruned when sessions die, so
// a directory's human name died with its last session: on 2026-11-29 the folder
// "09 - Job Search" launched as that folder basename after every "Jobs
// Matthias" session had ended, because the id-keyed store no longer remembered
// it. This file is keyed by cwd instead of by id and is never pruned — a name
// a person chose outlives the terminal that carried it.

const DIR_NAMES_FILE = "session-dir-names.json";

type DirNamesStore = Record<string, string>;

/** Guarded for the same reason as `session-names.json`: never substitute-empty. */
let _dirNames: GuardedStore<DirNamesStore> | null = null;

function dirNames(): GuardedStore<DirNamesStore> {
  if (_dirNames === null) {
    _dirNames = new GuardedStore<DirNamesStore>(
      join(_appDir, DIR_NAMES_FILE),
      () => ({}),
      "session-dir-names",
    );
  }
  return _dirNames;
}

/** The last human-given name for this directory, or undefined. */
export function getPersistentNameForDir(dir: string): string | undefined {
  return dirNames().load()[dir];
}

/**
 * Record a HUMAN rename for the directory it happened in. Only renames call
 * this — a launch that fell back to a folder basename must never overwrite a
 * name a person chose, which is why this takes no part on the launch path.
 */
export function setPersistentNameForDir(dir: string | null | undefined, name: string): void {
  if (!dir || !name) return;
  const store = dirNames().load();
  if (store[dir] === name) return;
  store[dir] = name;
  dirNames().save();
}

/**
 * Seed the per-directory store once from the id-keyed stores and backups.
 *
 * Idempotent by file, not by process: a daemon restart must not resurrect an
 * old legacy pairing over a rename made after the seed. Once the store has any
 * entry at all it is considered seeded and this does nothing — so it runs from
 * the daemon startup, NOT from `setAppDir` (tests switch dirs freely).
 */
export function seedDirNamesFromLegacy(): void {
  const dirStore = dirNames();
  if (Object.keys(dirStore.load()).length > 0) return; // already seeded — never re-seed
  const merged: DirNamesStore = {};
  const add = (dir: string | undefined, name: string | undefined) => {
    if (dir && name) merged[dir] = name;
  };

  // Current id-keyed stores: the live pairing of name and rename cwd.
  const names = loadSessionNames();
  const projects = getSessionProjects();
  for (const [id, name] of Object.entries(names)) add(projects[id], name);

  // Backups hold names of sessions that are already gone — the only surviving
  // evidence of what humans called a directory. Newest first so an older backup
  // cannot overwrite a newer one; `add` fills only gaps left above.
  const backups: Array<{ path: string; mtime: number }> = [];
  try {
    for (const entry of readdirSync(_appDir)) {
      if (entry === SESSION_NAMES_FILE) continue;
      if (!entry.startsWith(`${SESSION_NAMES_FILE}.bak`)) continue;
      try {
        backups.push({ path: join(_appDir, entry), mtime: statSync(join(_appDir, entry)).mtimeMs });
      } catch { /* a vanished file is not evidence */ }
    }
  } catch { /* unreadable dir: the live stores above are enough */ }
  backups.sort((a, b) => b.mtime - a.mtime);

  for (const { path } of backups) {
    const r = loadJson<SessionNamesStore>(path);
    if (r.status !== "ok") continue;
    // A backup's cwd pairing is only known while the id still exists in the
    // live projects map; a dead id with no recorded cwd cannot be attributed.
    for (const [id, name] of Object.entries(r.data)) add(projects[id], name);
  }

  if (Object.keys(merged).length > 0) {
    // Merge into the loaded cache and save through the guarded store — never a
    // raw write, so a corrupt file on disk is not silently replaced.
    const fresh = dirStore.load();
    Object.assign(fresh, merged);
    dirStore.save();
    log(`session-dir-names: seeded ${Object.keys(merged).length} directory name(s) from legacy stores`);
  }
}

/**
 * Drop names whose session no longer exists.

/**
 * What a claim on an already-held name found, so the caller can report it.
 *
 * `heldBy` is the live session id that owns the name — reported, not repaired
 * here: only the caller knows whether its failure is worth a toast, an IPC
 * error, or just a log line.
 */
export interface NameClaimResult {
  ok: boolean;
  heldBy?: string;
}

/**
 * Is a store key a live session right now? Wired by the daemon at startup;
 * "unknown" when unwired (CLI, tests) or when the enumeration has nothing to
 * say — an empty or failed enumeration must not read as "every holder is gone".
 *
 *   "live"   — the id (or its aibrokerId) is in the current snapshot
 *   "gone"   — the snapshot answered and does not contain it
 *   "unknown" — no probe, or the enumeration came back empty/failed
 */
export type HolderLiveness = (key: string) => "live" | "gone" | "unknown" | Promise<"live" | "gone" | "unknown">;
let _holderLiveness: HolderLiveness | null = null;

/** Wire/unwire the liveness oracle the theft guard asks. Tests use this too. */
export function setHolderLivenessProbe(fn: HolderLiveness | null): void {
  _holderLiveness = fn;
}

/**
 * Persist a user-chosen name for an iTerm2 session.
 * @param itermSessionId - the raw iTerm2 session UUID (e.g. "942A4044-...")
 * @param name - the user-set name
 *
 * ONE NAME, ONE LIVE HOLDER. On 2026-09-26 21:07 a second iTerm tab registered
 * over MCP under a name a live session had held since 2026-09-24; the store
 * then mapped the name to both ids, a daemon restart bound it to the newcomer,
 * and when that tab dropped to a shell the dispatcher probed the corpse,
 * declared the name unreachable, and parked both daily sweeps — the real
 * session was never tried. So a claim is refused while another LIVE session
 * holds the name; succession requires the old holder to be verifiably gone,
 * and a gone holder's binding is dropped rather than left to shadow the name.
 * Unknown liveness keeps the old binding (it may still be live) and allows the
 * write — resolution prefers the live holder either way.
 */
export async function setPersistentSessionName(itermSessionId: string, name: string): Promise<NameClaimResult> {
  const store = loadSessionNames();
  const others = Object.entries(store).filter(([id, n]) => n === name && id !== itermSessionId);
  if (_holderLiveness && others.length > 0) {
    let liveHolder: [string, string] | undefined;
    for (const o of others) {
      if ((await _holderLiveness(o[0])) === "live") { liveHolder = o; break; }
    }
    if (liveHolder) {
      log(`Persisted names: refused to give "${name}" to ${itermSessionId.slice(0, 8)} — held by live session ${liveHolder[0].slice(0, 8)}`);
      return { ok: false, heldBy: liveHolder[0] };
    }
    for (const [id] of others) {
      if ((await _holderLiveness(id)) === "gone") delete store[id];
    }
  }
  store[itermSessionId] = name;
  saveSessionNames();
  return { ok: true };
}

/**
 * Project directory each named session was renamed in, beside the store rather
 * than inside it: the store maps id to a plain name string and other readers
 * iterate it, so object values would break them.
 */
function projectsPath(): string {
  return join(_appDir, SESSION_NAMES_FILE.replace(/\.json$/, "-projects.json"));
}

export function getSessionProjects(): Record<string, string> {
  const r = loadJson<Record<string, string>>(projectsPath());
  return r.status === "ok" ? r.data : {};
}

/** Record the cwd a session was named in; a null cwd leaves the record alone. */
export function setSessionProject(id: string, cwd: string | null | undefined): void {
  if (!cwd) return;
  try {
    const all = getSessionProjects();
    if (all[id] === cwd) return;
    all[id] = cwd;
    saveJson(projectsPath(), all, { backup: false });
  } catch {
    /* annotation only: failing to record it must not fail a rename */
  }
}

/**
 * Drop names whose session no longer exists.
 *
 * This map is keyed by session id and has never been garbage-collected: on
 * 2026-08-04 it held 96 entries, most of them ids belonging to terminals closed
 * days earlier, including four separate dead ids all answering to "PAI". That
 * is not merely untidy. `lookupPersistentName` resolves by durable id as well
 * as primary id, so a stale entry is a live session's opportunity to answer to
 * the wrong name — and answering to the wrong name is how `pai <Project>`
 * reached the wrong terminal.
 *
 * `liveIds` must be the CURRENT set. The guard below is the whole safety of
 * this function: called with an empty set — iTerm not running, an enumeration
 * that failed, a daemon starting before the terminal — "no session is live"
 * reads identically to "every session ended", and pruning would erase every
 * name the user has ever assigned. So an empty set prunes nothing.
 *
 * `opts.prunable` scopes WHICH keys may ever be dropped. The daemon's
 * enumeration tick passes an iTerm-UUID test: durable-id keys (tmux
 * @aibroker_id) survive a tmux server being down, so absence from one
 * enumeration is not evidence about them. Keys the filter rejects are skipped
 * entirely — no miss recorded, nothing removed.
 *
 * Returns the number of entries removed, for the caller to log.
 */
export function pruneSessionNames(
  liveIds: Iterable<string>,
  opts: { prunable?: (key: string) => boolean } = {},
): number {
  const live = new Set(liveIds);
  if (live.size === 0) return 0;

  /*
   * One sighting is not enough to declare a name dead.
   *
   * The empty-set guard above catches the total failure and misses the partial
   * one, which is the case that actually happened: an enumeration returned most
   * sessions but not all, every id it did not mention was deleted, and two
   * sessions that were running the whole time lost their names permanently.
   * From the outside that looks like dispatch spawning duplicates for no
   * reason, days later, with nothing to connect it to a momentary hiccup.
   *
   * Absence has to persist to count. A miss is recorded rather than acted on,
   * and only an id missing from several consecutive enumerations is removed —
   * so a slow terminal costs a delay, never a name. Being seen clears the
   * record, because the point is CONSECUTIVE absence.
   */
  const store = loadSessionNames();
  const misses = loadPruneMisses();
  let removed = 0;

  for (const id of Object.keys(store)) {
    if (opts.prunable && !opts.prunable(id)) continue;
    if (live.has(id)) {
      delete misses[id];
      continue;
    }
    misses[id] = (misses[id] ?? 0) + 1;
    if (misses[id] >= PRUNE_AFTER_CONSECUTIVE_MISSES) {
      delete store[id];
      delete misses[id];
      removed += 1;
    }
  }

  savePruneMisses(misses);
  if (removed > 0) saveSessionNames();
  return removed;
}

/**
 * How many enumerations in a row may omit an id before its name is forgotten.
 *
 * Three rather than two: two consecutive hiccups are rarer than one but not
 * rare, and the cost of waiting is a stale entry for a few minutes while the
 * cost of being wrong is a name the user chose, gone, with no way to tell that
 * is what happened.
 */
const PRUNE_AFTER_CONSECUTIVE_MISSES = 3;

/**
 * A store key in iTerm's session-UUID shape. The daemon's enumeration tick
 * prunes only keys that pass this: a tmux durable id (@aibroker_id) keys a
 * name that is MEANT to outlive pane churn and server restarts, so absence
 * from one enumeration says nothing about it.
 */
export const ITERM_UUID_KEY = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/**
 * Consecutive-miss counters, beside the store rather than inside it.
 *
 * The store maps id to name and is read by other things; adding bookkeeping to
 * its values would change a published shape for the sake of a detail that only
 * this function cares about. Losing this file costs one extra grace period.
 */
function pruneMissesPath(): string {
  return join(_appDir, SESSION_NAMES_FILE.replace(/\.json$/, "-misses.json"));
}

function loadPruneMisses(): Record<string, number> {
  const r = loadJson<Record<string, number>>(pruneMissesPath());
  return r.status === "ok" ? r.data : {};
}

function savePruneMisses(misses: Record<string, number>): void {
  try {
    saveJson(pruneMissesPath(), misses, { backup: false });
  } catch {
    /* bookkeeping only: failing to record a miss costs a grace period, not a name */
  }
}

/**
 * Get the user-chosen persistent name for an iTerm2 session, or undefined.
 */
export function getPersistentSessionName(itermSessionId: string): string | undefined {
  return loadSessionNames()[itermSessionId];
}

/**
 * Get all persistent session names (for re-assert on rescan).
 */
export function getAllPersistentSessionNames(): SessionNamesStore {
  return { ...loadSessionNames() };
}

/**
 * Resolve the persistent name for a session, preferring the durable id over the
 * primary id. tmux pane ids (%N) reset on server restart, so tmux names are keyed
 * on the pane's @aibroker_id (passed as `durableId`); iTerm GUIDs are already
 * stable and pass `durableId` undefined.
 */
export function lookupPersistentName(
  names: SessionNamesStore,
  id: string,
  durableId?: string | null,
): string | null {
  if (durableId && names[durableId]) return names[durableId];
  return names[id] ?? null;
}

/**
 * Remove a persistent name when a session ends.
 */
export function removePersistentSessionName(itermSessionId: string): void {
  const store = loadSessionNames();
  delete store[itermSessionId];
  saveSessionNames();
}
