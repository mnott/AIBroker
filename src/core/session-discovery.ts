/**
 * core/session-discovery.ts — one answer to "which sessions are there".
 *
 * There were two, and they disagreed. The MCP tool enumerated live iTerm tabs
 * directly; the channel commands read `HybridSessionManager`, an in-memory
 * registry that only the PAILot gateway ever populated. So `aibroker_sessions`
 * reported eight sessions while `/s` over WhatsApp answered "No sessions" —
 * and the daemon's own handler carried the comment
 *
 *     manager.listSessions() is always empty (nothing populates the registry)
 *
 * which is the defect written down and worked around rather than fixed.
 *
 * WHY THIS IS WORSE THAN A WRONG NUMBER. "No sessions" is what an empty machine
 * says, so an unpopulated registry is indistinguishable from a true answer. The
 * same shape has bitten this codebase before and been closed deliberately each
 * time: an unreadable audit log that read as an empty one, a Funnel reporting
 * itself on while refusing every connection. A reader cannot tell "none" from
 * "did not look" unless the code refuses to say "none" without looking.
 *
 * So discovery lives here, both readers call it, and nobody has to remember to
 * populate anything first. HybridManager grew its own "keep the known list on
 * a bad enumeration" guard directly; every OTHER caller of this function was
 * still getting the raw `[]` an unreadable iTerm produces. The guard belongs
 * here instead, once, so every reader inherits it.
 */

import { snapshotAllSessions, snapshotAllSessionsAsync, wasLastEnumerationReliable as wasLastSnapshotReliable } from "../transport/sync-facade.js";
import { getAllPersistentSessionNames, lookupPersistentName, getSessionProjects } from "./persistence.js";
import { expandTilde } from "./launch-dir.js";

export type LiveSession = Awaited<ReturnType<typeof snapshotAllSessions>>[0];

let lastGoodSnapshots: LiveSession[] = [];

/**
 * Live sessions, with their PAI names filled in.
 *
 * `snapshotAllSessions()` has returned `paiName: null` since 0.7.10 — the
 * authoritative source is the persistent store — so a caller that skips this
 * step gets tab titles where it expects names.
 *
 * A failed enumeration (`wasLastSnapshotReliable()` false) replays the last
 * good list instead of the `[]` iTerm hands back on an osascript fault — an
 * unreadable machine must not read as an empty one (see file header).
 */
/** Async: the enumeration's children are awaited, never spawnSync'd. */
export async function discoverLiveSessions(opts: { fresh?: boolean } = {}): Promise<LiveSession[]> {
  // `fresh` bypasses every layer's memo down to the enumeration itself; the
  // last-good replay below must not resurrect a PREVIOUS stub's rows for a
  // caller that explicitly asked for a fresh look.
  if (opts.fresh) lastGoodSnapshots = [];
  return withPersistentNames(await snapshotAllSessions(opts));
}

/** Alias — every path is async now. */
export const discoverLiveSessionsAsync = discoverLiveSessions;

function withPersistentNames(snaps: LiveSession[]): LiveSession[] {
  const persistentNames = getAllPersistentSessionNames();

  if (wasLastSnapshotReliable()) {
    for (const snap of snaps) {
      snap.paiName = lookupPersistentName(persistentNames, snap.id, snap.aibrokerId);
    }
    // A fresh enumeration that came back EMPTY while the previous one held
    // rows is not a real "no sessions": iTerm can answer a valid empty result
    // while it is busy (a window closing, a slow poll), and an empty machine
    // is rare on a desktop. Replaying the last good list is what keeps a
    // session aibroker_sessions had just shown from reading as "not found" on
    // the next send (live 2026-10-26). A truly empty machine keeps reading
    // empty: with no previous rows there is nothing to replay.
    if (snaps.length === 0 && lastGoodSnapshots.length > 0) {
      return lastGoodSnapshots.map((snap) => ({
        ...snap,
        paiName: lookupPersistentName(persistentNames, snap.id, snap.aibrokerId),
      }));
    }
    lastGoodSnapshots = snaps;
    return snaps;
  }

  return lastGoodSnapshots.map((snap) => ({
    ...snap,
    paiName: lookupPersistentName(persistentNames, snap.id, snap.aibrokerId),
  }));
}

/**
 * Is this tab something a person would call a session?
 *
 * Deliberately generous: a named tab, anything that says Claude, or anything
 * not sitting at a shell prompt. Being wrong in the inclusive direction shows
 * a row too many, which a human corrects at a glance; being wrong the other way
 * hides a session that exists, which reads as it not existing at all.
 */
/**
 * Does this tab run a Claude Code session? Measured (`isClaude`, from the
 * process table) first; guessed from name / prompt state only when unmeasured.
 * Same predicate aibroker_sessions uses for kind "claude" / sessionKind "claude-code".
 */
export function snapIsClaude(s: Pick<LiveSession, "isClaude" | "paiName" | "atPrompt">): boolean {
  return s.isClaude ?? (Boolean(s.paiName) || !s.atPrompt);
}

/** Sessions an app pane may address: Claude Code sessions only, never worker panes or plain shells. */
export function appChannelSessions(snaps: LiveSession[]): Array<{ id: string; name: string }> {
  return snaps
    .filter((x) => !x.workerPane && snapIsClaude(x))
    .map((x) => ({ id: x.id, name: x.paiName || x.tabTitle || x.id }));
}

export function isClaudeRelated(snap: LiveSession): boolean {
  if (snap.workerPane) return false;
  if (snap.paiName) return true;
  const name = (snap.tabTitle ?? snap.name).toLowerCase();
  if (name.includes("claude")) return true;
  if (!snap.atPrompt) return true;
  return false;
}

/**
 * Sessions that can be resumed in `dir` — the ones a folder search must offer.
 *
 * A search for a directory used to offer only the directory itself, never the
 * earlier session that already worked there: the operator searched "~", got a
 * fresh "Home" launch, and their existing Home session stayed hidden. The
 * persistent name store is the durable record of every session ever named, and
 * its sibling projects file records where each was named, so a search can list
 * resumable earlier sessions for ANY directory — including the home directory,
 * which is deliberately not treated as a PAI project but must not hide the
 * sessions that live in it.
 *
 * `dir` arrives from PAILot as a literal "~" (see core/launch-dir): it is
 * expanded before matching, so a home search matches the recorded home cwd.
 * Matching is exact after expansion — a parent directory is not a match, and
 * guessing would resume the wrong session.
 */
export function resumableSessionsForDir(dir: string, liveIds: Set<string>): Array<{ id: string; name: string }> {
  const target = expandTilde(dir);
  const names = getAllPersistentSessionNames();
  const projects = getSessionProjects();
  const out: Array<{ id: string; name: string }> = [];
  for (const [id, name] of Object.entries(names)) {
    if (projects[id] !== target) continue;
    if (liveIds.has(id)) continue; // already on the tray as a live row
    out.push({ id, name });
  }
  return out;
}

/**
 * Ids a visual registry row may keep: every live tab that is not a worker pane.
 * A pane registered before its marker appeared is dropped by pruning with this
 * set, the same way a closed tab is.
 */
export function listedLiveIds(snaps: Array<{ id: string; workerPane?: boolean }>): Set<string> {
  return new Set(snaps.filter((s) => !s.workerPane).map((s) => s.id));
}
