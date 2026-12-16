/**
 * daemon/activity-cli.ts — `aibroker activity` — read the activity feed.
 *
 * Reads the file directly rather than going through the daemon (same as
 * audit-cli.ts): the feed must be inspectable when the daemon is down.
 */
import { readActivity, activityPath, renderActivity, type ActivityEvent } from "./activity.js";

function usage(): void {
  console.log(`aibroker activity — every noticeable action, one line each

  aibroker activity [--session NAME] [--last N] [--json]

  --session NAME   only events whose session contains NAME (substring)
  --last N         last N events (default 40)
  --json           raw JSONL, for piping

Log: ${activityPath()}

The same events are published live on pailot/<session>/activity (not shown as chat).`);
}

export async function runActivity(args: string[]): Promise<void> {
  const has = (f: string) => args.includes(f);
  const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

  if (has("--help") || has("-h")) { usage(); return; }

  const rawLast = val("--last");
  const last = rawLast !== undefined ? Number(rawLast) : 40;
  if (!Number.isFinite(last) || last < 0) {
    console.error(`--last expects a non-negative number, got "${rawLast}"`);
    process.exitCode = 2;
    return;
  }

  const events = readActivity({ session: val("--session"), last });

  if (has("--json")) {
    for (const e of events) console.log(JSON.stringify(e));
    return;
  }

  if (events.length === 0) {
    console.log(`No matching activity in ${activityPath()}`);
    return;
  }

  for (const e of events) console.log(renderActivity(e));
  console.log(`\n${events.length} event(s). Filter with --session NAME, more with --last N.`);
}