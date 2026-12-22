/**
 * Background jobs as addressable sessions.
 *
 * A Claude Code background job (CLAUDE_JOB_DIR, no terminal pane) registers
 * under its session NAME on first IPC contact; mail-ingress, worker alerts and
 * send_to_session addressed to that name reach its own mailbox (keyed by its
 * Claude session id). When an iTerm tab answers to the same name, ONE rule
 * (pickNameCollision) decides, and wake line and payload follow the same pick.
 */
import type { IpcRequest } from "../types/ipc.js";
import { log } from "../core/log.js";
import { getAllPersistentSessionNames } from "../core/persistence.js";
import { lastSubscribedAt, mailboxKeys, claudeSessionOfId, moveUnshownMailbox, SUBSCRIBER_RECENT_MS } from "../core/state.js";
import { recordJobSession, findJobsByTarget, pickNameCollision, type JobSession } from "./daemon-sessions.js";
import { readPaiSessionMap, paneSuffix } from "./pai-session-map.js";

/** Register/refresh the calling job; on its first registration take over mail left for its name. */
export function noteJobCaller(req: IpcRequest): void {
  if (!req.claudeSessionId || !req.daemonHosted || !req.isJob) return;
  try {
    const { entry, first } = recordJobSession({ claudeSessionId: req.claudeSessionId, name: req.jobName });
    if (first && entry.name) {
      const panes = Object.entries(getAllPersistentSessionNames())
        .filter(([, n]) => n.toLowerCase() === entry.name!.toLowerCase())
        .map(([id]) => id)
        .filter((id) => !recentlySubscribed(paneKeys(id)));
      const moved = moveUnshownMailbox(panes, entry.sessionId);
      if (moved) log(`job "${entry.name}" (${entry.sessionId.slice(0, 8)}) registered: moved ${moved} undelivered message(s) from pane mailbox(es) ${panes.map((p) => p.slice(0, 8)).join(",")} into its own mailbox`);
      else log(`job "${entry.name}" (${entry.sessionId.slice(0, 8)}) registered`);
    }
  } catch (err) {
    log(`job registration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const paneKeys = (paneId: string): string[] => mailboxKeys(paneId, claudeSessionOfId(paneId));
const recentlySubscribed = (keys: string[], now = Date.now()): boolean => {
  const at = lastSubscribedAt(keys);
  return at > 0 && now - at <= SUBSCRIBER_RECENT_MS;
};

function paneStart(paneId: string): number {
  const uid = paneSuffix(paneId).toLowerCase();
  return Math.max(0, ...Object.values(readPaiSessionMap() ?? {})
    .filter((e) => paneSuffix(typeof e?.uid === "string" ? e.uid : undefined).toLowerCase() === uid)
    .map((e) => (typeof e.ts === "number" ? e.ts : 0)));
}

export type NamePick = { kind: "pane"; paneId: string } | { kind: "job"; job: JobSession } | { kind: "none" };

/**
 * The single target for `name`: the pane the caller already resolved (or null)
 * against every job answering to the name. Logged; used for deposit AND wake.
 */
export function pickPaneOrJob(name: string, paneId: string | null, now: number = Date.now()): NamePick {
  const jobs = findJobsByTarget(name, now);
  if (jobs.length === 0) return paneId ? { kind: "pane", paneId } : { kind: "none" };
  // Several jobs with one name: the most recently registered one.
  const job = jobs[0];
  if (!paneId) {
    log(`target "${name}": no pane, job ${job.sessionId.slice(0, 8)} picked`);
    return { kind: "job", job };
  }
  const r = pickNameCollision(
    { lastSubscribed: lastSubscribedAt(paneKeys(paneId)), start: paneStart(paneId) },
    { lastSubscribed: lastSubscribedAt([job.sessionId]), ts: job.ts },
    now, SUBSCRIBER_RECENT_MS);
  log(`target "${name}": pane ${paneId.slice(0, 8)} vs job ${job.sessionId.slice(0, 8)} → ${r.pick} (${r.why})`);
  return r.pick === "job" ? { kind: "job", job } : { kind: "pane", paneId };
}
