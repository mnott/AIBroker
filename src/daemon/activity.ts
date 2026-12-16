/**
 * daemon/activity.ts — append-only feed of every noticeable action a session took.
 *
 * Hooks report each phase of an action (next / done / failed) over IPC; each
 * report is appended here as one JSON object per line, the same trail shape
 * audit.ts uses. The file is the source of truth for `aibroker activity`;
 * the PAILot "Activity" chat is a live view of the same events.
 *
 * Design notes (shared with audit.ts):
 *
 * - JSONL, not a database: greppable, appendable by anything, a truncated
 *   final line costs one record rather than the file.
 * - Overridable via AIBROKER_ACTIVITY_FILE so tests never pollute the real
 *   feed (same mechanism as AIBROKER_AUDIT_FILE in audit.ts).
 * - Rotates at 2 MB to activity.jsonl.1 (overwrite) so the live file stays
 *   greppable.
 * - appendActivity never throws: recording activity must not break the
 *   operation it records.
 */

import { appendFileSync, mkdirSync, existsSync, statSync, renameSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { log } from "../core/log.js";
import { appendPrivate } from "../core/private-file.js";

/**
 * Overridable so tests never append to the real feed. An activity log polluted
 * with fixtures is one you stop trusting.
 */
const ACTIVITY_FILE = process.env.AIBROKER_ACTIVITY_FILE
  ?? join(homedir(), ".aibroker", "activity.jsonl");
const ACTIVITY_DIR = dirname(ACTIVITY_FILE);
/** Rotate past this so the live file stays greppable. */
const MAX_BYTES = 2 * 1024 * 1024;

export type ActivityPhase = "next" | "done" | "failed";

export interface ActivityEvent {
  kind: "activity";
  phase: ActivityPhase;
  /** Human session label. */
  session: string;
  /** Backend session id, when the caller has one. */
  sessionId?: string;
  /** What tool/action produced this (clickr, osascript, vmac, ...). */
  tool: string;
  /** What it is doing. */
  text: string;
  /** Epoch ms from the reporter. */
  ts: number;
  /** Outcome text, present on done/failed. */
  result?: string;
}

function rotateIfNeeded(): void {
  try {
    if (existsSync(ACTIVITY_FILE) && statSync(ACTIVITY_FILE).size > MAX_BYTES) {
      renameSync(ACTIVITY_FILE, `${ACTIVITY_FILE}.1`);
    }
  } catch { /* rotation is best effort; never block the write */ }
}

/** Append one activity event. Never throws. */
export function appendActivity(ev: ActivityEvent): void {
  try {
    mkdirSync(ACTIVITY_DIR, { recursive: true });
    rotateIfNeeded();
    appendPrivate(ACTIVITY_FILE, JSON.stringify({ ...ev, kind: "activity" }) + "\n");
  } catch (err) {
    log(`activity: failed to record ${ev.phase} ${ev.tool} (${err instanceof Error ? err.message : String(err)})`);
  }
}

export interface ActivityQuery {
  /** Substring match on the session label. */
  session?: string;
  /** Only the last N events. */
  last?: number;
}

export function readActivity(q: ActivityQuery = {}): ActivityEvent[] {
  if (!existsSync(ACTIVITY_FILE)) return [];

  let events: ActivityEvent[];
  try {
    events = readFileSync(ACTIVITY_FILE, "utf-8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => { try { return JSON.parse(l) as ActivityEvent; } catch { return null; } })
      .filter((e): e is ActivityEvent => e !== null);
  } catch (e) {
    // An unreadable file is not an empty feed — say so (see audit.ts).
    throw new Error(
      `Activity log exists but could not be read: ${ACTIVITY_FILE}\n` +
        `  ${e instanceof Error ? e.message : String(e)}`
    );
  }

  if (q.session) {
    const needle = q.session.toLowerCase();
    events = events.filter((e) => (e.session ?? "").toLowerCase().includes(needle));
  }
  return q.last && q.last > 0 ? events.slice(-q.last) : events;
}

export function activityPath(): string { return ACTIVITY_FILE; }

/** `HH:MM:SS [session] phase tool: text` in local time. */
export function renderActivity(e: ActivityEvent): string {
  const at = new Date(e.ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = Number.isNaN(at.getTime())
    ? "--:--:--"
    : `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  return `${time} [${e.session}] ${e.phase} ${e.tool}: ${e.text}`;
}