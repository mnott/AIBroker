/**
 * Claude Code sessions hosted by the Claude background daemon.
 *
 * Such a session runs on a pty that is no iTerm/tmux session (`claude --bg-pty-host
 * …/pty/<sessionId>.sock`), yet inherits TERM_SESSION_ID/ITERM_SESSION_ID from
 * whichever pane started the daemon. Resolving "self" through that env arms the
 * wrong pane (live 2026-12-20: aibroker_set_goal from PAI armed "Jobs Matthias").
 * These sessions therefore get their own registry entry, keyed by the Claude
 * session id, kind "claude-daemon", transport "daemon" (mailbox delivery only).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAppDir } from "../core/persistence.js";

export interface DaemonSession {
  /** Claude session id (also the registry key). */
  sessionId: string;
  cwd?: string;
  name?: string;
  kind: "claude-daemon";
  transport: "daemon";
  ts: number;
}

function storePath(): string {
  return join(getAppDir(), "daemon-sessions.json");
}

export function readDaemonSessions(path: string = storePath()): Record<string, DaemonSession> {
  try {
    const m = JSON.parse(readFileSync(path, "utf8"));
    return m && typeof m === "object" ? m : {};
  } catch { return {}; }
}

function write(map: Record<string, DaemonSession>, path: string): boolean {
  try { writeFileSync(path, JSON.stringify(map)); return true; } catch { return false; }
}

/** Register (or refresh) a daemon-hosted session. */
export function recordDaemonSession(
  s: { claudeSessionId: string; cwd?: string; name?: string; now?: number },
  path: string = storePath(),
): DaemonSession {
  const map = readDaemonSessions(path);
  const prev = map[s.claudeSessionId];
  const entry: DaemonSession = {
    sessionId: s.claudeSessionId,
    cwd: s.cwd ?? prev?.cwd,
    name: s.name ?? prev?.name,
    kind: "claude-daemon",
    transport: "daemon",
    ts: s.now ?? Date.now(),
  };
  map[s.claudeSessionId] = entry;
  write(map, path);
  return entry;
}

/** Forget a daemon entry (the session now runs in a real pane). */
export function dropDaemonSession(claudeSessionId: string, path: string = storePath()): void {
  const map = readDaemonSessions(path);
  if (map[claudeSessionId]) { delete map[claudeSessionId]; write(map, path); }
}

export function findDaemonSession(id: string | undefined, path: string = storePath()): DaemonSession | undefined {
  return id ? readDaemonSessions(path)[id] : undefined;
}

export function listDaemonSessions(path: string = storePath()): DaemonSession[] {
  return Object.values(readDaemonSessions(path)).sort((a, b) => b.ts - a.ts);
}

/** The Claude session id a bg-pty-host socket path names (`…/pty/<id>.sock`). */
export function sessionIdFromPtySocket(arg: string | undefined): string | undefined {
  const m = /\/pty\/([0-9a-f-]{8,})\.sock$/i.exec(arg ?? "");
  return m?.[1];
}

/** Of several entries sharing a name, the one whose Claude session started last. */
export function newestByName<T extends { name?: string; ts?: number }>(entries: T[], name: string): T | undefined {
  const l = name.toLowerCase();
  return entries.filter((e) => e.name?.toLowerCase() === l).sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))[0];
}

export const DAEMON_NO_GOAL_CHANNEL =
  "this session is hosted by Claude Code's background daemon (no terminal pane); " +
  "its bg-pty-host socket protocol is not wired, so nothing is typed into it. " +
  "Arming goes through its mailbox instead (aibroker_set_goal / manage supervise with a goal); " +
  "other manage actions need a terminal pane (claude --resume).";

/** The mailbox text that asks a daemon-hosted session to set its own goal. */
export function daemonGoalRequest(goal: string, until?: string): string {
  return `[Goal request] Set your standing goal now by running: /goal ${goal.trim()}` + (until ? ` (until ${until})` : "");
}

/**
 * Arm a daemon-hosted session through its mailbox: no keystroke is typed, the
 * session's own hook shows the request and the session sets the goal itself.
 */
export function armDaemonViaMailbox(
  sessionId: string,
  goal: string,
  until: string | undefined,
  deposit: (id: string, from: string, text: string) => unknown,
): string {
  deposit(sessionId, "aibroker-manage", daemonGoalRequest(goal, until));
  return "goal request delivered to the session's mailbox (daemon-hosted: nothing typed, arming is not verified; the session sets /goal itself when it reads it)";
}

// ── Background jobs (CLAUDE_JOB_DIR, no terminal pane) ─────────────────────
// A job registers itself on its first IPC contact under its Claude Code name
// (state.json in its job dir) and its Claude session id; mailbox key = that id.

export interface JobSession {
  sessionId: string;
  name?: string;
  kind: "claude-job";
  transport: "job";
  /** First registration of this session id (stays put). */
  ts: number;
  /** Last IPC contact. */
  seen: number;
}

const JOB_STALE_MS = 24 * 3600_000;
const jobPath = (): string => join(getAppDir(), "job-sessions.json");

function readJobs(path: string): Record<string, JobSession> {
  try {
    const m = JSON.parse(readFileSync(path, "utf8"));
    return m && typeof m === "object" ? m : {};
  } catch { return {}; }
}

/** The label of a job without a resolvable name — addressable as a target. */
export const jobLabel = (sessionId: string): string => `job:${sessionId.slice(0, 8)}`;

/** Register or refresh a job. `first` is true only when this session id was not known. */
export function recordJobSession(
  s: { claudeSessionId: string; name?: string; now?: number },
  path: string = jobPath(),
): { entry: JobSession; first: boolean } {
  const now = s.now ?? Date.now();
  const map = readJobs(path);
  const prev = map[s.claudeSessionId];
  if (prev && (!s.name || prev.name === s.name) && now - prev.seen < 60_000) return { entry: prev, first: false };
  const entry: JobSession = {
    sessionId: s.claudeSessionId,
    name: s.name ?? prev?.name,
    kind: "claude-job",
    transport: "job",
    ts: prev?.ts ?? now,
    seen: now,
  };
  map[s.claudeSessionId] = entry;
  try { writeFileSync(path, JSON.stringify(map)); } catch { /* registry is best effort */ }
  return { entry, first: !prev };
}

export function listJobSessions(now: number = Date.now(), path: string = jobPath()): JobSession[] {
  return Object.values(readJobs(path)).filter((j) => now - j.seen < JOB_STALE_MS).sort((a, b) => b.ts - a.ts);
}

/** Jobs a target string addresses: its name (case-insensitive), its `job:<id8>` label, or its session id. */
export function findJobsByTarget(target: string, now: number = Date.now(), path: string = jobPath()): JobSession[] {
  const t = target.trim().toLowerCase();
  if (!t) return [];
  return listJobSessions(now, path).filter((j) =>
    j.sessionId.toLowerCase() === t || jobLabel(j.sessionId).toLowerCase() === t || j.name?.toLowerCase() === t);
}

/**
 * ONE rule for a name answered by both a terminal pane and a job: the side that
 * is live and subscribed (channel poll / mailbox waiter within `recentMs`) wins;
 * both or neither: the job when it registered after the pane started, else the pane.
 */
export function pickNameCollision(
  pane: { lastSubscribed: number; start: number },
  job: { lastSubscribed: number; ts: number },
  now: number = Date.now(),
  recentMs: number = 10 * 60_000,
): { pick: "pane" | "job"; why: string } {
  const paneLive = pane.lastSubscribed > 0 && now - pane.lastSubscribed <= recentMs;
  const jobLive = job.lastSubscribed > 0 && now - job.lastSubscribed <= recentMs;
  if (paneLive !== jobLive) return jobLive ? { pick: "job", why: "only the job is subscribed" } : { pick: "pane", why: "only the pane is subscribed" };
  const why = paneLive ? "both subscribed" : "neither subscribed";
  return job.ts > pane.start ? { pick: "job", why: `${why}; job registered more recently` } : { pick: "pane", why: `${why}; pane started more recently` };
}
