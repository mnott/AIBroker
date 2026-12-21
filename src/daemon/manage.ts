/**
 * daemon/manage.ts — keep a session working on a standing objective.
 *
 * THE PROBLEM THIS SOLVES. A session driven by a goal decides at the end of a
 * cycle whether the goal was met, and then stops. Left alone it stops for the
 * night; re-armed, it works for as long as you let it. Two nights of running
 * that by hand produced sixteen hours of unattended work and a list of ways the
 * arrangement breaks, all of which are answered here.
 *
 * WHY IT LIVES IN THE DAEMON RATHER THAN IN A SESSION. The first version was a
 * script driven from another Claude session, which worked and cost that session
 * its whole context — and worse, talking to the manager meant interrupting the
 * manager, because observing occupied the same turn the instruction would have
 * arrived on. An instrument that consumes the channel it is watched through
 * cannot be redirected without being stopped. So: a process with a mailbox.
 * Writing to a mailbox never requires the reader to be idle.
 *
 * WHAT IT DOES NOT DO. It does not judge the work. It re-arms an objective, it
 * carries one-shot instructions from the operator into the next arming, and it
 * says what it did. Everything requiring judgement stays with the person.
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, unlinkSync, renameSync, chmodSync, openSync, readSync, closeSync, fstatSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { log } from "../core/log.js";
import { getPersistentSessionName } from "../core/persistence.js";
import { setLagPhase } from "../core/event-loop-lag.js";
import { timeCall } from "../core/call-timing.js";
import { readSessionContent, readSessionContentAsync } from "./session-content.js";
import { typeIntoSession, pasteTextIntoSession, sendControlU, sendStrongClear, sendEnterKey, escapeInputMode, wasLastEnumerationReliable, captureSessionStyled } from "../transport/sync-facade.js";
import { findItermBundleIdImpostors, findItermBundleIdImpostorsAsync, runCaptureAsync } from "../adapters/iterm/core.js";
import { processCwd, primeProcessCwd } from "../core/bins.js";
import { parseAttachUuid, parseSessionIdArg } from "../core/claude-attach.js";
import { discoverLiveSessions, discoverLiveSessionsAsync } from "../core/session-discovery.js";
import { hasPailotClients } from "../adapters/pailot/gateway.js";
import { getAibpBridge, depositToSessionMailbox } from "../core/state.js";
import { captureSessionPng } from "./screenshot.js";
import { listDialogs, answerDialog, listDialogsAsync, answerDialogAsync } from "./dialogs.js";
import {
  readControls,
  grantUntil,
  returnToOperator,
  verdict as screenVerdict,
  describeControls,
  screenGrantedClause,
} from "./pointer-controls.js";
import { AG2_SPEC } from "./agentish.js";

const STATE_FILE = join(homedir(), ".aibroker", "managers.json");

/**
 * A managed session quiet (no pane change) and not running for longer than
 * this is dropped from management rather than reported forever.
 *
 * Default 24 hours, overridable via `AIBROKER_MANAGE_MAX_QUIET_HOURS` — a
 * machine left alone for a weekend should not come back to a manager still
 * buzzing about sessions that lapsed days ago.
 */
const MAX_QUIET_MS_DEFAULT = 24 * 3_600_000;
function maxQuietMs(): number {
  const h = Number(process.env.AIBROKER_MANAGE_MAX_QUIET_HOURS);
  return Number.isFinite(h) && h > 0 ? h * 3_600_000 : MAX_QUIET_MS_DEFAULT;
}

/**
 * How long a managed session may go UNREADABLE before it is dropped rather
 * than skipped. A pane that cannot be read is not necessarily gone (a transient
 * osascript fault reads the same), so it gets a grace period; past it, the
 * terminal is gone and keeping the record only feeds a stale report.
 */
const DROP_UNREADABLE_MS = 30 * 60_000;

/** How often every manager is looked at. Cheap: one content read per managed session. */
const TICK_MS = 20_000;

/**
 * A session with no goal is not working on one, whatever else it is doing.
 *
 * The first version also required a long silence, and that never fired: a
 * session answering messages moves its transcript and resets any quiet timer,
 * so the loop waited for a silence that conversation kept postponing. The grace
 * below exists only to avoid arming in the middle of the turn that just ended
 * the last goal.
 */
const NO_GOAL_GRACE_MS = 30_000;

/** Never re-arm twice inside this window, whatever the signals say. */
const REARM_COOLDOWN_MS = 90_000;

/**
 * How many times a goal may be typed without confirmation before giving up.
 *
 * Small on purpose. Each attempt is a whole objective pasted into the session's
 * input; against a busy session those queue rather than run, and a queue of
 * goals fires in sequence later against whatever state exists by then. Three is
 * enough to ride out a slow screen read and few enough that the queue stays
 * harmless if none of them landed.
 */
const ARM_ATTEMPTS = 3;

/**
 * How long an armed goal is believed before the manager stops waiting for it.
 *
 * Not a timeout on the work. A ceiling on the manager's willingness to sit on a
 * signal that may never arrive — an item can legitimately end without the
 * marker clearing, and a loop with no ceiling waits forever while every
 * heartbeat reads healthy.
 */
const GOAL_MAX_AGE_MS = 45 * 60_000;

/**
 * The status-line marker shown while a goal is armed.
 *
 * IT IS A PROXY AND IT LIES. Read off the terminal, it does not clear when the
 * goal is met — it once read "active" for ninety minutes after the session had
 * finished, committed six times and gone idle. It is used here only in
 * conjunction with the age ceiling above, never on its own.
 */
const GOAL_ACTIVE = /\/goal\s+active/i;

/**
 * Where a session is asked to hand over — NOT a fixed share of context, a
 * margin BELOW the point it actually compacts at.
 *
 * A fixed fraction of a fixed window was tried and measurement moved the
 * ground under it twice in one investigation: 63 compactions averaged
 * ~1,000k (the full window) before 2026-09-12, then the same configured
 * override (80) started producing compactions at ~784k after. Reading
 * "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=80" off the session's own environment
 * predicted NEITHER regime — the configured value did not move, the observed
 * trigger did. So the trigger is now read where possible (measured off the
 * session's own compact_boundary history — see measuredCompactK) rather than
 * assumed, and everything downstream is a MARGIN below whatever that trigger
 * turns out to be, not a fraction of a window that may not be the one in
 * force.
 *
 * NOT where it dies — where it should stop and write down what it knows
 * while it still can. A session at the wall cannot compose a handover,
 * because composing one is exactly the sort of work it no longer has room
 * for. The margin has to be big enough to write in.
 */
const HANDOVER_MARGIN_K_DEFAULT = 50; // warm-up band: ask this far below the trigger, given time or work done
const REFRESH_MARGIN_K = 30; // refresh band: ask again if it has grown 40k+ since the last one
const REFRESH_GROWN_K = 40;
const IMMEDIATE_MARGIN_K = 15; // immediate band: ask NOW, no gating — this close, waiting is the wrong trade

/**
 * How long a session must have been idle before ANY band's ask actually
 * fires — un-gating the ask from `handoverFile` widened the blast radius
 * from one opted-in session to every managed one, each ask a typed
 * interruption. A band being satisfied says the trigger is close; it says
 * nothing about whether NOW is a good moment to type into that session, and
 * "idle" is the same question `arm()` already answers for the standing
 * objective. Not zero even for IMMEDIATE — this close to compaction the
 * urgency is real, but typing into a session mid-keystroke is still the one
 * thing that must never happen, so it gets a shorter floor, not none.
 */
const HANDOVER_IDLE_FLOOR_MS = 60_000;
const HANDOVER_IDLE_FLOOR_IMMEDIATE_MS = 20_000;

/**
 * The percentage assumed when NEITHER a measured trigger nor a configured
 * override is available.
 *
 * 80, not 100 (the full window). Two regimes were observed with the SAME
 * configured override (80) in force: compactions averaging ~1,000k before
 * 2026-09-12 and ~784k after — so the configured value does not predict the
 * trigger either way, and there is no reading available that has earned the
 * assumption of a full window. What is known is that the two ways to be
 * wrong here cost differently: assuming too LOW wastes one summary; assuming
 * too HIGH is a session that compacts before its handover lands, which loses
 * work that cannot be recovered. 80 is the cheap-failure side of that
 * asymmetry, not a measurement — this was tried at 100 first and the data
 * argued it back down.
 */
const ASSUMED_OVERRIDE_PCT = 80;

/** Lowest and highest a session's own margin override may be set to, in K. */
const MARGIN_K_MIN = 20;
const MARGIN_K_MAX = 400;

/** The warm-up margin actually in force for a session — its own, or the default. */
function resolvedMarginK(m: ManagedSession): number {
  return m.handoverMarginK ?? HANDOVER_MARGIN_K_DEFAULT;
}

/**
 * How long the manager waits for the handover before giving up on it.
 *
 * A rollover that hangs is worse than no rollover: the session is paused, not
 * working, and nobody is told. If the handover does not arrive the manager says
 * so and leaves the session alone rather than clearing it — clearing a session
 * that failed to write its handover destroys precisely what the rollover
 * existed to preserve.
 */
const HANDOVER_GRACE_MS = 6 * 60_000;

/**
 * How long a managed session may show no change at all before it is armed.
 *
 * Chosen well above any turn that is merely slow — builds, long test runs and
 * an agent thinking hard all move the screen inside this — so that firing means
 * something is actually wrong rather than something is taking a while. The
 * penalty for firing early is one queued prompt; the penalty for firing late is
 * measured in hours of a session sitting at an empty prompt, so the number
 * leans towards firing.
 */
const STUCK_AFTER_MS = 12 * 60_000;

/**
 * How long a session may sit with arming failing before it is treated as
 * BLOCKED rather than merely slow to confirm.
 *
 * This is the content-agnostic path, for the case the fast prompt-text match
 * cannot see: a native macOS dialog (a permission or security escalation
 * that even bypass mode raises) steals keyboard focus without leaving any
 * trace in the pane it sits in front of. Nothing distinguishes that from an
 * ordinary slow turn except that arming keeps failing — so this fires only
 * once BOTH are true: ARM_ATTEMPTS have already failed, and the screen still
 * has not moved since. Three minutes, not twelve, because a session already
 * failing to arm is already a worse sign than a merely quiet one.
 */
const BLOCKED_STATIC_MS = 3 * 60_000;

/**
 * How long to wait before re-alerting the operator about a BLOCKED session.
 *
 * The overnight failure this exists for produced the same log line every
 * tick for four hours with nobody told. The opposite fault — a buzz every
 * 20 seconds for as long as the dialog sits there — is nearly as bad, since
 * an alert that repeats every tick teaches its reader to swipe it away
 * unread. Fifteen minutes says it once, then again if it is still true a
 * while later, which is the shape a "you need to look at this" message
 * should have.
 */
const BLOCKED_REALERT_MS = 15 * 60_000;

/**
 * A session whose transcript moved within this window is WORKING — text
 * typed at it queues invisibly rather than landing on screen, and a static
 * pane is exactly what a mid-turn session looks like from the outside. This
 * is the signal that was missing from both arming and the blocked check: a
 * session waiting on a sub-agent looks identical, from the pane alone, to
 * one stuck on a permission prompt, and only the transcript tells them apart.
 */
const WORKING_RECENT_MS = 2 * 60_000;

/**
 * Is this session mid-turn right now, per the transcript reading taken the
 * same tick? True if the transcript says so directly (`working: true`), or
 * if it moved within `withinMs` even without a definite working flag. Falls
 * back to false — not working — whenever the signal itself is missing
 * (`null`/`undefined` input, or both fields unknown), which is the safe
 * default: it leaves arming and the blocked check exactly as they behaved
 * before this existed rather than suppressing them on a reading that never
 * arrived.
 */
export function sessionIsWorking(
  t: { working: boolean | null; lastAt: number | null } | null | undefined,
  now: number,
  withinMs = WORKING_RECENT_MS,
): boolean {
  if (!t) return false;
  if (t.working === true) return true;
  if (typeof t.lastAt === "number" && now - t.lastAt < withinMs) return true;
  return false;
}

/**
 * The startup banner, which is the pane's only POSITIVE evidence of a clear.
 *
 * The first version of this test asked the opposite question — whether the
 * goal's words had left the screen — and that was wrong in a way worth
 * recording, because it looked obviously right. A pane scrolls. The words of a
 * goal set an hour ago are gone from it during any long turn, so their absence
 * is the normal condition of a working session, not the signature of a cleared
 * one. It declared every rollover complete the moment the clear was typed.
 *
 * A banner is drawn on exactly two occasions: the session starting, and the
 * session being cleared. Inside the window where a clear has just been typed,
 * only the second is possible.
 */
const CLEARED_BANNER = /Claude Code v\d/;

/**
 * How long a clear may stay unaccounted for before the guard lets go.
 *
 * The guard exists so a second clear is never typed while one is outstanding,
 * and that is right. But it was released by exactly one event — seeing a clear
 * land — and an event that may never happen is not a release, it is a lock: an
 * operator who deletes the queued clear, or a terminal that drops it, leaves
 * the session unable to roll over again for the rest of its life. That is a
 * worse failure than the one being prevented, and quieter.
 *
 * The interval is long because it is a backstop, not a retry. Nothing here
 * hurries: a rollover still has to earn its way back by writing a handover
 * first, which takes minutes and cannot be faked.
 */
const CLEAR_PENDING_MAX_MS = 30 * 60_000;

/**
 * How long before a session that has handed over is asked to do it again.
 *
 * Needed only because the handover no longer ends in a clear. The context that
 * triggered the request stays high afterwards — that is the point, the session
 * keeps its context and keeps working — so without a cooldown the threshold
 * re-qualifies it on the very next tick and it is interrupted every twenty
 * seconds to write the same file.
 *
 * A session that keeps its handover current as it works, which is the habit
 * this encourages, will usually have nothing to add when re-asked. The
 * interval is set for the case where it does.
 */
const HANDOVER_REASK_MS = 30 * 60_000;

/**
 * How much NEW work may accumulate before the handover is asked for again.
 *
 * A time cooldown alone left the gap this closes. The handover is written at
 * the threshold and the session then keeps working to the wall — on a 1M
 * window that is nearly 200k tokens of thinking that the file does not
 * describe, and it is exactly the stretch compaction throws away. The document
 * meant to survive compaction was reliably stale by the moment it was needed.
 *
 * Measured in context growth rather than minutes because that is what the risk
 * is actually made of: an idle hour costs nothing, and twenty minutes of hard
 * work costs everything not written down.
 */
const HANDOVER_REASK_K = 120;

/**
 * A floor under re-asking, so growth cannot trigger a stream of requests.
 *
 * Writing a handover itself consumes context, so without this a session near
 * the wall could be asked again almost immediately on the strength of the
 * growth its own last handover caused.
 */
const HANDOVER_MIN_GAP_MS = 8 * 60_000;

/**
 * Least new work (K tokens) since the last confirmed handover before another
 * is asked for in the warm-up band (refresh needs 40k, immediate is ungated). The log showed re-asks with 3k of new work: a
 * handover that age-by-clock alone justified, with nothing new to write down.
 */
const HANDOVER_MIN_NEW_K = 20;


/**
 * Input the terminal is holding rather than running.
 *
 * A `/clear` typed into a session that is mid-turn does not execute; it waits,
 * and the terminal says so. Seeing this means the clear has NOT landed however
 * fresh the rest of the screen looks, so it vetoes the banner test — a banner
 * still on screen from a session's own start would otherwise be read as proof
 * of a clear that is still sitting in the queue.
 */
const QUEUED_INPUT = /queued message/i;

/** Verdicts that mean the session has run out of goal and said so. */
const OUT_OF_GOAL = [
  /goal could not be achieved/i,
  /goal not achieved/i,
  /could not achieve the goal/i,
];

/**
 * Whether the pane is showing a Claude Code permission/approval prompt.
 *
 * Kept deliberately narrow. A busy pane and a stuck one both look the same
 * to a change-hash — nothing moves — so telling them apart has to come from
 * the actual words on screen, and the words checked here are ones a genuine
 * permission dialog produces and very little else does. A background-agent
 * status line ("Waiting for 1 background agent to finish") or a bare shell
 * prompt must both read as false here, or every long tool call starts
 * looking like a stuck session and the manager stops arming real work.
 */
export function pendingPrompt(content: string): boolean {
  return (
    /Do you want to proceed\?/i.test(content) ||
    /tell Claude what to do differently/i.test(content) ||
    /❯\s*\d+\.\s*(Yes|No)\b/.test(content) ||
    /Yes,\s*and don'?t ask again/i.test(content)
  );
}

export interface ManagedSession {
  sessionId: string;
  /** Human name at the time of starting, for logs only — sessions get renamed. */
  name: string;
  /** The standing objective, re-armed whenever it lapses. */
  objective: string;
  /** Operator instructions waiting to go out with the next arming. */
  pending: string[];
  /** Everything the manager has done, newest last, capped. */
  history: { at: string; what: string }[];
  lastRearmAt: number;
  lastChangeAt: number;
  lastHash: string;
  paused: boolean;
  /**
   * The file the session hands over in — a TEMPLATE, not a fixed path.
   *
   * `{date}`, `{yyyy}`, `{mm}` and `{dd}` are expanded when the file is used
   * rather than when it is set, because a session that runs for days outlives
   * the day it was started on. A literal date written into the path was right
   * for one evening and then quietly wrong: the request kept naming yesterday's
   * file, and the drift grows by a day every day.
   */
  handoverFile?: string;
  /**
   * This session's own warm-up margin, in K tokens below the trigger —
   * overrides HANDOVER_MARGIN_K_DEFAULT. Set with
   * `manage <session> handover-at <k>`. Per-session because no one margin is
   * right for every session's shape of work: one doing long single turns
   * wants more room below the trigger than one that idles between short
   * ones and can react quickly once asked.
   */
  handoverMarginK?: number;
  /**
   * This session's own context window, in K tokens — defaults to 1000.
   * Exists because the window is a property of the MODEL a session is
   * running, not a constant of this file, and a different window changes
   * what "the full window" means for effectiveCompactK's fallback case.
   */
  contextWindowK?: number;
  /**
   * A ring of recent context readings, so a rate of fill can be reported
   * rather than only a point-in-time number. Capped at 90 — 30 minutes at the
   * 20s tick — because older readings say nothing about how fast context is
   * filling NOW. Only ever appended to when a reading is actually available —
   * never carries a synthetic 0 for a tick where the transcript could not be
   * read.
   */
  contextSamples?: { at: number; k: number }[];
  /** The path actually asked for, so a date rolling over mid-episode cannot
   *  make the change check compare two different files. */
  handoverAskedPath?: string;
  /**
   * Clear the session after the handover, rather than leaving it to compact.
   * OFF unless asked for — see the rollover block for what changed this.
   */
  clearAfterHandover?: boolean;
  /** Consecutive armings typed but never seen to land. Bounded — see ARM_ATTEMPTS. */
  armFails?: number;
  /**
   * Consecutive arm-failure CAPS crossed, never reset by hitting the cap.
   *
   * `armFails` resets to 0 the instant it reaches ARM_ATTEMPTS, which is right
   * for the backoff mechanics but wrong for detecting a genuinely stuck
   * session: a content-agnostic "are we stuck" check keyed off `armFails`
   * never sees anything but 0..ARM_ATTEMPTS-1. This survives that reset, so
   * `blockedReason` has something durable to look at.
   */
  armFailStreak?: number;
  /**
   * When arming first crossed ARM_ATTEMPTS and the manager gave up typing at
   * this session. Distinct from `blockedSince` (when the operator was told):
   * this is set the moment the streak crosses the cap, `blockedSince` only
   * once the pane has also gone static long enough to confirm it.
   */
  stuckSince?: number;
  /**
   * When a run of API-error turns first began, for the operator alert.
   *
   * Set the moment a qualifying streak is seen, cleared by any successful
   * assistant entry — like `stuckSince`, this is the once-per-streak clock:
   * without it the same four-hour outage would buzz every tick (live
   * 2026-12-01: 14 server_error turns over 4h, manager silent throughout).
   */
  apiErrorStreakSince?: number;
  /** When arming last logged "busy, not arming" for this session — the dedup
   *  clock for that note, since the skip itself happens every tick while the
   *  session stays mid-turn. */
  busyNotedAt?: number;
  /** When arming last logged "arm deferred: input line holds …" — the dedup
   *  clock for that note, since the skip itself repeats on every attempt
   *  while the line stays occupied. A skip is not a failure and never reaches
   *  armFails (see arm()/applyArmResult), so without a clock of its own its
   *  note would either spam the history or be lost entirely. */
  armSkipNotedAt?: number;
  /**
   * When arming last said a clear did not take — the dedup clock (10 min) for
   * both the loud "clear did not take" note and the hands-off note that
   * follows it on later ticks.
   *
   * 2026-10-20 04:25, CaseLeaf: the session's CLI deferred keystrokes
   * mid-turn, so Ctrl-U silently cleared nothing — but arm() pasted anyway
   * after the unverified clear, inputLineDecision re-ordered clear-then-type
   * every ghost window, and ~7 concatenated /goal pastes piled up on the input
   * buffer over two minutes. A clear that is not verified is not a clear, so
   * the failure is now said once per window instead of being passed over in
   * silence on the way to the paste.
   */
  clearFailedNotedAt?: number;
  /**
   * Said ONCE per demanded arm: the operator's own unsent text is holding it.
   *
   * A demanded arm (`lastRearmAt === 0`) meeting an occupied input line is
   * nobody's fault but it must not be silent — the operator asked for action
   * and the thing standing in the way is their own half-typed line. Said once
   * because repeating it every tick is how a channel teaches its reader to
   * ignore it. Cleared when the arm finally lands or a non-forced skip shows
   * the demand episode is over.
   */
  forcedArmHoldNotedAt?: number;
  /** When a goal was last queued behind a running turn; at most one pending. */
  queuedArmAt?: number;
  /**
   * The transcript file the ceiling check reads for this session, resolved
   * each tick from the pane's process (the session id is not always a Claude
   * uuid — `claude attach` panes key differently). Absent means fall back to
   * looking it up by session id.
   */
  transcriptFile?: string;
  /**
   * When this session was first seen BLOCKED — waiting on a permission
   * prompt or similar, not merely idle. Kept across ticks so the operator
   * can be told how long it has actually been stuck, not just that it is.
   * Cleared the moment it stops looking blocked, so a later block re-alerts
   * fresh rather than inheriting a stale duration.
   */
  blockedSince?: number;
  /** When the operator was last alerted about this BLOCKED session — the
   *  dedup clock. See BLOCKED_REALERT_MS: without this, every 20-second tick
   *  the pane still shows the prompt would be its own alert. */
  blockedAlertedAt?: number;
  /** When a handover was last obtained, so it is not demanded every tick. */
  handoverDoneAt?: number;
  /** The context reading when it was obtained, so "how much work since" is
   *  answerable — a handover ages by work done, not by the clock. */
  handoverDoneK?: number;
  /** When a handover was asked for, so a silent session can be given up on. */
  handoverAskedAt?: number;
  /**
   * Missed handover asks in the CURRENT episode, and when the operator was
   * last told about one. Live 2026-11-28: Capgemini ran a goal continuously,
   * so every ~6-minute ask failed, and each failure buzzed the phone — 34
   * identical pushes in twenty minutes. The miss itself is logged every cycle;
   * the notification is once at the first miss of an episode, then at most
   * hourly while it persists, and once when the handover finally lands (see
   * handoverMissed()). Cleared on landing.
   */
  handoverMisses?: number;
  /** When the operator was last alerted about a missed handover for this session. */
  handoverMissedAt?: number;
  /**
   * The last handover the hook delivered for this session — its marker's
   * fingerprint and the time it landed. The hook path is un-gated by design
   * (a busy session is never idle), so without this clock a session that
   * writes its handover in response to one ask is asked again on the next
   * tick: live 2026-11-24, asked at 676k, written 20s later, asked again.
   * `handoverDoneAt` cannot serve — it is only ever set by a typed ask's
   * read-back, which a busy session never confirms.
   */
  hookAskedAt?: number;
  /** The target file a hook ask named, so its landing is watched like a typed ask's. */
  hookAskedPath?: string;
  /** What that file looked like when the hook asked, so "changed" is measured not claimed. */
  hookWas?: string;
  /**
   * When this session's pane last could not be read at all. Set by the tick's
   * drop rule; cleared the moment a read succeeds. A pane unreadable past
   * DROP_UNREADABLE_MS is a gone terminal, and management ends with it.
   */
  unreadableSince?: number;
  /** What that file looked like when asked, so "changed" is measured not claimed. */
  handoverWas?: string;
  /** When a clear was typed, so it is never typed twice WITHIN one rollover. */
  clearTypedAt?: number;
  /**
   * When a clear was typed that has never been seen to land — ACROSS rollovers.
   *
   * The per-rollover guard was not enough and the gap was ugly: a session whose
   * context stays high keeps qualifying for rollover, so each new attempt typed
   * its own clear, and a session in a turn long enough to execute none of them
   * accumulated a queue of them. They would then all fire in sequence, the
   * first against the session they were meant for and the rest against whatever
   * fresh session had started since — which is the exact "wipe the session that
   * just started" failure the single-clear rule existed to prevent, reached by
   * going around it rather than through it.
   *
   * So the invariant is stronger than "one clear per rollover": at most one
   * unconfirmed clear per session, ever, and no new rollover may begin while
   * one is outstanding.
   */
  clearPendingSince?: number;
  /** Context before the clear, so "it landed" is measured against something. */
  contextAtClear?: number;
  /** The pane, so the process and thence the checkout can be found again. */
  tty?: string;
  /** Screen work forbidden — the operator has the machine. Survives re-arming. */
  noScreen?: boolean;
  /** When the current screen decision reverts by itself. A grant that only ends
   *  when somebody remembers to end it outlives the reason it was given for. */
  handsUntil?: number;
  /** Which state the timer was set in, so reverting means the opposite of it. */
  handsWas?: boolean;
  /**
   * The checkout this session's state belongs to, decided once.
   *
   * It used to be resolved fresh on every write, from whatever the pane's
   * process happened to be reading. That is right for a session that moves and
   * catastrophic for several sessions at once: a mis-resolution then writes one
   * worker's state over another's, silently, in a checkout neither of them is
   * working in. It has already put a file in an unrelated repository once.
   *
   * So it is pinned when management starts. If the live answer later disagrees,
   * nothing is written and it is said out loud once — a mirror that follows the
   * pane to a new repository is not a mirror, it is a second author.
   */
  repoRoot?: string;
  /** Said once when the pane's checkout stopped matching the pinned one. */
  repoDriftReported?: boolean;
  /**
   * When the CURRENT screen grant was made.
   *
   * Needed to tell two identical-looking states apart: a pointer grant that
   * lapsed on its idle window, which is ours to renew, and the operator having
   * taken the screen back, which is not. The discriminator is whether their
   * hold started before or after the grant did.
   */
  screenSince?: number;
  /**
   * Said once when the operator takes the screen back while a grant is open.
   * Their machine, their call — but a session that silently stopped doing
   * visual work looks exactly like one that is still doing it.
   */
  screenStandOffReported?: boolean;
  /**
   * Said once while the manager withholds the screen and the pointer tool would
   * nonetheless allow a click — the two halves disagreeing.
   *
   * NOT resolved automatically, deliberately. The obvious move is for the
   * manager to adopt the grant it finds, and that would quietly remove the
   * protection the grant exists for: nothing in the file distinguishes a grant
   * the operator made from one a session wrote for itself. So the manager keeps
   * withholding and says so, which is the half of the problem it can fix —
   * every hour this went unreported was an hour of visual work not done.
   */
  screenDisagreementReported?: boolean;
  /**
   * A bounded stretch of autonomous work on the tracker's open issues.
   *
   * This exists because the operator was writing the same long paragraph every
   * night — which list, in what order, report where, commit how, screen or no
   * screen, for how long — and any clause forgotten in a hurry was a rule that
   * silently did not apply. A shift is that paragraph reduced to its three
   * variables: how long, with the screen or without, and how many workers.
   */
  shift?: {
    /** When it ends. Stopping claiming is not the same as being killed. */
    until: number;
    /** Upper bound on concurrent workers. See the fleet design note. */
    workers: number;
    /** Whether the screen was handed over for the duration. */
    visual: boolean;
    startedAt: number;
    /** Said once, so the end of a shift is announced and not merely obeyed. */
    endReported?: boolean;
    /** `/goal clear` was typed after the window ended, once. */
    goalCleared?: boolean;
    /** The "until passed" line has been logged; proactive typing stays off. */
    lapseNoted?: boolean;
    /** Set by `supervise`: a bounded stretch with no issue-work rules in the brief. */
    plain?: boolean;
  };
  /** Idle-nudge interval in minutes (`supervise every`); unset keeps the ~46-50 min re-arm only. */
  nudgeEveryMin?: number;
  /** When a "continue the goal" nudge was last typed. */
  lastNudgeAt?: number;
  /** When an API-retry continue was last typed — the one-per-minute clock for that nudge. */
  lastApiRetryAt?: number;
  /** When the API-retry banner was last NOTED. The note dedups; the nudge itself does not. */
  apiRetryNotedAt?: number;
  startedAt: number;
}

export type State = Record<string, ManagedSession>;

/**
 * Is this terminal still there, and still carrying the session?
 *
 * A managed session whose pane (iTerm/tmux id) no longer exists, or whose
 * Claude process is gone, is not a session to keep working on — it is a record
 * of one. Such entries used to survive forever and appear in every report
 * ("quiet for 15314 min"), which is the manager describing its own stale state
 * as if it were the machine's. This answers the question the operating system
 * answers exactly: is the pane enumerated, and is there a `claude` on its tty.
 *
 * `paneExists` is passed in rather than looked up here so the rule is testable
 * without iTerm; it must come from a RELIABLE enumeration — the caller guards
 * that, because a failed osascript enumeration returns an empty list that is
 * indistinguishable from a genuinely empty machine, and dropping live sessions
 * on that would be worse than reporting a stale one.
 */
export function sessionIsGone(
  m: ManagedSession,
  paneExists: boolean,
  proc: { isSession: boolean; pid: string | null } | null,
): boolean {
  if (!paneExists) return true;
  if (proc && !proc.isSession) return true;
  return false;
}

/**
 * Should this record stop being managed? Pure, so the drop rule is checkable
 * without a pane, a process table or a clock race.
 *
 * Three ways a record is gone:
 *   gone-pane    — the terminal or its Claude process no longer exists.
 *   unreadable   — the pane could not be read at all for DROP_UNREADABLE_MS.
 *   quiet-limit  — no pane change and not running for longer than maxQuietMs
 *                  (default 24h). A session quiet that long with nothing
 *                  running has lapsed; keeping it managed only produces
 *                  reports about a session nobody is working in.
 *
 * `working` is the tick's transcript reading; undefined (unknown) does NOT
 * suppress the quiet-limit drop — quiet is measured by the pane, and a session
 * that cannot even be read for a day is exactly the lapse this catches.
 */
export function shouldDrop(
  m: ManagedSession,
  input: {
    paneExists: boolean;
    proc: { isSession: boolean; pid: string | null } | null;
    now: number;
    maxQuietMs?: number;
    working?: boolean;
  },
): { drop: boolean; reason: string } {
  if (sessionIsGone(m, input.paneExists, input.proc)) return { drop: true, reason: "gone" };
  if (m.unreadableSince !== undefined && input.now - m.unreadableSince >= DROP_UNREADABLE_MS) {
    return { drop: true, reason: "unreadable" };
  }
  const limit = input.maxQuietMs ?? maxQuietMs();
  if (!m.paused && input.working !== true && input.now - m.lastChangeAt > limit) {
    return { drop: true, reason: "quiet-limit" };
  }
  return { drop: false, reason: "" };
}

/**
 * The identity a report row is keyed by — the STABLE session identity, not the
 * transcript file or the pane it happens to be read through.
 *
 * The defect this closes: one live session (a `claude attach` background
 * session) appeared as three rows in one report, because rows were effectively
 * per-transcript/per-pane and several panes view the same session. The id is
 * the attach uuid when the pane views a background session (that is the session
 * itself), else the pane's own id, else the durable tmux id.
 */
export function stableSessionKey(input: {
  attachUuid?: string | null;
  paneId?: string | null;
  aibrokerId?: string | null;
}): string {
  return input.attachUuid ?? input.paneId ?? input.aibrokerId ?? "";
}

/**
 * Collapse duplicate rows for the same live session to ONE row.
 *
 * Rows arrive in report order (first wins); duplicates keyed to the same stable
 * identity are dropped. Rows whose identity could not be determined are kept
 * as-is — a row we cannot key is not evidence of a duplicate.
 */
export function dedupeReportRows<T>(rows: { key: string; row: T }[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of rows) {
    if (seen.has(r.key)) continue;
    if (r.key) seen.add(r.key);
    out.push(r.row);
  }
  return out;
}

/**
 * A duration nobody can print nonsense from.
 *
 * The defect this closes: a sentinel `0` meaning "no timestamp" was subtracted
 * from the clock and formatted as an age, so a log line read "armed 29,779,818
 * min" — the age of the Unix epoch, internally correct and externally absurd.
 * One code path was fixed; this closes the class, because the next path to
 * format a duration from a suspect timestamp would have printed it again.
 *
 * Anything beyond a month is not a duration in this system, it is a bad
 * subtraction, and saying so is more useful than a number with eight digits.
 */
const IMPLAUSIBLE_MS = 31 * 24 * 60 * 60_000;
function minutesSince(then: number, now: number): string {
  const ms = now - then;
  if (!Number.isFinite(ms) || ms < 0 || ms > IMPLAUSIBLE_MS) return "an unknown time";
  return `${Math.round(ms / 60000)} min`;
}

/**
 * Repair history lines produced by that defect, once, on load.
 *
 * Normally a log is struck forward rather than rewritten — a record that edits
 * its own history is worth less than one that does not. This is the exception
 * and it is narrow: the line is not a claim anybody needs to audit, it is a
 * garbled rendering of an event that did happen, produced by a bug that no
 * longer exists. What it records is preserved; only the impossible number goes.
 */
function repairHistory(s: State): boolean {
  let changed = false;
  for (const m of Object.values(s)) {
    for (const h of m.history ?? []) {
      const bad = h.what.match(/armed (\d{7,}) min/);
      if (bad) {
        h.what = h.what.replace(bad[0], "armed for an unknown time (a defect in this manager's own arithmetic, fixed 2026-08-15)");
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Exported, with saveState below, for `aibroker arm-self` (cli.ts): a session
 * forcing its own arm reads and writes this file through the same pair the
 * daemon uses, because a second reader of managers.json is a second format
 * waiting to disagree.
 */
export function loadState(): State {
  try {
    if (existsSync(STATE_FILE)) {
      const s = JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
      if (repairHistory(s)) {
        saveState(s);
        log("[manage] repaired history lines left by the epoch-duration defect");
      }
      return s;
    }
  } catch (e) {
    log(`[manage] state unreadable, starting empty — ${(e as Error).message}`);
  }
  return {};
}

// ── dormant watchers: a goal outlives the terminal that carried it ───────────

const DORMANT_FILE = join(homedir(), ".aibroker", "managers-dormant.json");

/** A shelved watcher is forgotten after this long when its goal has no `until`. */
const DORMANT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * Does this record carry a goal worth keeping across a lost terminal? A goal is
 * the operator's; losing the pane (daemon restart, reboot — the pane id changes
 * with it) must not lose the goal. Only a goal still inside its `until` (or one
 * without an `until`, bounded by DORMANT_MAX_AGE_MS) is kept.
 */
export function carriesGoal(m: ManagedSession, now: number): boolean {
  if (!m.objective?.trim()) return false;
  if (m.shift && now >= m.shift.until) return false;
  return true;
}

/** Records waiting for their session to be seen again, keyed by the id they had. */
export function loadDormant(file = DORMANT_FILE): State {
  try {
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as State;
  } catch (e) {
    log(`[manage] dormant watchers unreadable, starting empty — ${(e as Error).message}`);
  }
  return {};
}

export function saveDormant(d: State, file = DORMANT_FILE): void {
  try {
    writeFileSync(file, JSON.stringify(d, null, 2));
  } catch (e) {
    log(`[manage] could not save dormant watchers — ${(e as Error).message}`);
  }
}

/**
 * Shelve a record that is being dropped because its pane is gone, if it carries
 * a goal. Returns whether it was shelved. The record is kept as it was — goal,
 * until, every, last handover — and never edited.
 */
export function shelveDormant(d: State, m: ManagedSession, now: number): boolean {
  if (!carriesGoal(m, now)) return false;
  for (const k of Object.keys(d)) if (d[k].name === m.name) delete d[k];
  d[m.sessionId] = { ...m };
  delete d[m.sessionId].unreadableSince;
  return true;
}

/**
 * Re-attach shelved watchers to live sessions: by the old terminal id when it is
 * back, else by session name (exact, case-insensitive). Moves the record into
 * `active` under the live id with the clocks restarted, so the first tick does
 * not read a reboot's downtime as the session having been quiet. Expired
 * records are discarded. Returns the names re-attached. The goal, until and
 * every are carried over untouched: this never extends or alters a goal.
 */
export function restoreDormant(
  active: State,
  dormant: State,
  live: { id: string; aibrokerId?: string | null; paiName?: string | null; name?: string | null }[],
  now: number,
): string[] {
  const restored: string[] = [];
  for (const [key, m] of Object.entries(dormant)) {
    if (!carriesGoal(m, now) || now - (m.lastChangeAt || m.startedAt || 0) > DORMANT_MAX_AGE_MS && !m.shift) {
      delete dormant[key];
      continue;
    }
    const want = m.name.toLowerCase();
    const hit =
      live.find((s) => s.id === m.sessionId || (s.aibrokerId && s.aibrokerId === m.sessionId)) ??
      live.find((s) => (s.paiName ?? "").toLowerCase() === want);
    if (!hit) continue;
    const taken = Object.values(active).some((a) => a.sessionId === hit.id || a.name.toLowerCase() === want);
    delete dormant[key];
    if (taken) continue;
    active[hit.id] = { ...m, sessionId: hit.id, lastChangeAt: now, lastHash: "" };
    delete active[hit.id].unreadableSince;
    delete active[hit.id].tty;
    restored.push(m.name);
  }
  return restored;
}

/** The saving half of the pair arm-self reuses; see loadState. */
export function saveState(s: State): void {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
  } catch (e) {
    log(`[manage] could not save state — ${(e as Error).message}`);
  }
  for (const m of Object.values(s)) void mirrorToRepo(m);
}

/**
 * Put what a session knows INTO THE PROJECT, not beside it.
 *
 * On one machine this is tidiness. Across machines it is the entire
 * synchronisation mechanism: git already moves work between developers, so
 * knowledge committed to the repository travels with the branch, merges with
 * the branch and arrives on every machine without anybody building a protocol
 * for it. Knowledge in a home directory reaches exactly one machine, and which
 * machine that is depends on where somebody happened to be sitting.
 *
 * The same argument in the other direction is why this file is not the record:
 * `~/.aibroker` is per-machine state — sockets, tokens, timers — and that is
 * correct for things that describe a machine. An objective describes the WORK,
 * so it belongs where the work is.
 *
 * Written as markdown rather than the state JSON because the reader is the next
 * agent to open the repository, possibly on another machine, possibly weeks
 * later. It should not need this program to make sense of what it finds.
 */
async function mirrorToRepo(m: ManagedSession): Promise<void> {
  try {
    // Resolve the pane NOW rather than trusting one recorded at creation.
    // A field captured once is a field that is absent on every record made
    // before it existed and wrong for any session that has since moved — and
    // both of those fail silently, which is how a mirror stops mirroring
    // without anybody noticing.
    const tty = m.tty ?? await snapshotTty(m.sessionId);
    const proc = tty ? processReading(tty) : { isSession: false, pid: null };
    if (!proc.pid) return;
    const live = repoRootFor(proc.pid, proc.uuid);
    if (!live) return;

    // Pin on the first successful resolution — including for sessions that
    // were being managed before this field existed, which is why it is set
    // here rather than only at creation.
    if (!m.repoRoot) m.repoRoot = live;

    if (m.repoRoot !== live) {
      // Positive evidence, not a guess: the pane is reading a different
      // checkout than the one this session's state belongs to. Refuse, and say
      // so once — repeating it every twenty seconds would bury the log.
      if (!m.repoDriftReported) {
        m.repoDriftReported = true;
        log(`[manage:${m.name}] pane is now in a different checkout than the one pinned at start — not mirroring state, to avoid writing it into somebody else's repository`);
      }
      return;
    }
    const cwd = m.repoRoot;

    const dir = join(cwd, ".aibroker");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    const recent = m.history.slice(-12).map((h) => `- ${h.at} — ${h.what}`).join("\n");
    const body =
      `# Session: ${m.name}\n\n` +
      `_Written by the manager. It travels with this branch, which is the point:\n` +
      `whichever machine picks this work up next reads it here rather than\n` +
      `rediscovering it._\n\n` +
      `## Standing objective\n\n${m.objective}\n\n` +
      (m.pending.length ? `## Waiting to be carried into the next cycle\n\n${m.pending.map((p) => `- ${p}`).join("\n")}\n\n` : "") +
      (m.noScreen ? `## Screen\n\nScreen work is currently withheld - the operator has the machine.\n\n` : "") +
      `## Recent\n\n${recent || "- nothing yet"}\n`;

    const file = join(dir, `session-${m.name.replace(/[^A-Za-z0-9._-]/g, "-")}.md`);
    // Only write on change. A file rewritten every twenty seconds turns a
    // repository into a stream of no-op commits and trains everyone to ignore it.
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (before !== body) writeFileSync(file, body);
  } catch (e) {
    log(`[manage] could not mirror into the repository — ${(e as Error).message}`);
  }
}

/**
 * A cheap fingerprint of a file, or "" if it is not there.
 *
 * Size and modification time rather than a hash: this runs every twenty seconds
 * against a file that may be hundreds of kilobytes, and the question is only
 * "did it change", which those two answer without reading anything. An absent
 * file fingerprints as empty so that CREATING one counts as a change — the
 * first handover a session ever writes is exactly the case a naive comparison
 * would miss.
 */
function fileFingerprint(path: string): string {
  try {
    const s = statSync(path);
    return `${s.size}:${Math.round(s.mtimeMs)}`;
  } catch {
    return "";
  }
}

/**
 * Real compaction points, read straight off a project's own transcripts —
 * ground truth, where a configured override or an assumed default are both
 * inferences about what OUGHT to happen. Shape, from a live transcript
 * (~/.claude/projects/<cwd-slug>/*.jsonl), confirmed against a real file
 * carrying one of these events:
 *
 *   { type: "system", subtype: "compact_boundary", timestamp: "2026-09-13T08:34:18.927Z",
 *     compactMetadata: { trigger: "auto", preTokens: 784066, postTokens: 31163, ... } }
 *
 * Takes the MINIMUM of the most recent three, not the average or the latest
 * alone, because the two ways to be wrong here cost differently: a trigger
 * estimated too LOW costs one wasted summary; estimated too HIGH is a
 * session that compacts before its handover lands, which is not recoverable.
 * The minimum of a small recent sample is the cheap-failure estimate, same
 * reasoning as ASSUMED_OVERRIDE_PCT below.
 */
export function measuredCompactK(
  lines: string[],
): { k: number; events: { at: string; preTokens: number }[] } | undefined {
  const events: { at: string; preTokens: number }[] = [];
  for (const line of lines) {
    if (!line.includes("compact_boundary")) continue;
    try {
      const j = JSON.parse(line);
      if (j.type === "system" && j.subtype === "compact_boundary" && j.compactMetadata?.trigger === "auto" && typeof j.compactMetadata?.preTokens === "number") {
        events.push({ at: j.timestamp ?? "", preTokens: j.compactMetadata.preTokens });
      }
    } catch { /* not JSON, or a truncated line from a tail — skip */ }
  }
  if (!events.length) return undefined;

  // Most recent first. String comparison is safe here: every event carries
  // an ISO-8601 timestamp, which sorts lexicographically in time order.
  events.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const recent = events.slice(0, 3);
  const k = Math.round(Math.min(...recent.map((e) => e.preTokens)) / 1000);
  return { k, events: recent };
}

/**
 * The compaction point to plan around, in K — MEASURED when a project has
 * its own compact_boundary history, otherwise a percentage of the window
 * (a configured override, or ASSUMED_OVERRIDE_PCT).
 */
export function effectiveCompactK(input: { windowK: number; overridePct: number | undefined; measuredK?: number }): number {
  const configuredK = (input.windowK * (input.overridePct ?? ASSUMED_OVERRIDE_PCT)) / 100;
  // A measurement is only trusted downwards. A project whose newest compaction
  // predates a regime change measures a stale HIGH value (seen: 998k against a
  // real boundary of ~784k), which would push every band above the real
  // trigger and never fire. Lower than configured is the finding we want;
  // higher than configured is history, not the present.
  if (input.measuredK !== undefined) return Math.min(input.measuredK, configuredK);
  return configuredK;
}

/** Which band a reading falls in, against the three margins below the trigger. */
export function bandOf(usedK: number, effectiveK: number, marginK: number): "below" | "warm-up" | "refresh" | "immediate" {
  if (usedK >= effectiveK - IMMEDIATE_MARGIN_K) return "immediate";
  if (usedK >= effectiveK - REFRESH_MARGIN_K) return "refresh";
  if (usedK >= effectiveK - marginK) return "warm-up";
  return "below";
}

/**
 * The per-session "handover due" marker the handover-due hook reads. A goal
 * session is never idle long enough for the typed ask, so a due band is
 * delivered as hook context instead: no typing, no idle gate.
 */
export function handoverMarkerDir(): string {
  return process.env.AIBROKER_HANDOVER_DIR ?? join(homedir(), ".aibroker", "handover-due");
}
export function handoverMarkerPath(sessionKey: string): string {
  return join(handoverMarkerDir(), `${sessionKey.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
}
export function writeHandoverMarker(
  sessionKey: string,
  marker: { contextK: number; triggerK: number; target: string; path: string | null; askedAt: number },
): void {
  mkdirSync(handoverMarkerDir(), { recursive: true });
  writeFileSync(handoverMarkerPath(sessionKey), JSON.stringify(marker));
}

/**
 * Whether a handover is due — the pure decision, extracted so it is testable
 * without a pane, a process table, or a transcript file.
 *
 * THREE BANDS below the trigger, checked most-urgent first, because a high
 * enough reading qualifies for more than one and the most urgent is the one
 * that should win:
 *
 *   IMMEDIATE (trigger − 15k) — no gating at all. This close, waiting for a
 *   time or work signal is the wrong trade; the cost of asking again for
 *   nothing is one redundant note, the cost of NOT asking is the session
 *   compacting before it writes anything down.
 *
 *   REFRESH (trigger − 30k) — due once REFRESH_GROWN_K of new work has
 *   landed since the last handover, regardless of the clock. A handover
 *   this close to the trigger that predates a lot of new work is stale
 *   exactly where staleness costs the most.
 *
 *   WARM-UP (trigger − marginK, default 50k) — the ordinary case, gated the
 *   same way as before this was split into bands: due by the CLOCK
 *   (`lastAskAt` old enough) or by WORK done since the last one.
 *
 * `contextK: undefined` — no reading available — returns due:false with a
 * named reason rather than being coerced through `0`, which would read as
 * "no context used" and could never cross any band. That silent failure
 * mode is exactly what a `number | null` reading treated as falsy would
 * produce; keeping it as its own case is the fix.
 *
 * `idleMs` gates every band separately from the band itself: a band being
 * satisfied says the trigger is close, not that this is a safe moment to
 * type. A band that is due but not idle enough reports due:false with a
 * reason naming which band it was and how idle the session actually was, so
 * the log reads as "was about to ask, held off" rather than "never
 * qualified" — a real distinction for anyone debugging why an ask was late.
 */
export function handoverDue(input: {
  contextK: number | undefined;
  effectiveK: number;
  marginK?: number;
  lastAskAt?: number;
  handoverDoneK?: number;
  idleMs: number;
  now: number;
}): { due: boolean; reason: string } {
  if (input.contextK === undefined) return { due: false, reason: "context unknown" };

  const used = input.contextK;
  const marginK = input.marginK ?? HANDOVER_MARGIN_K_DEFAULT;
  const immediateK = input.effectiveK - IMMEDIATE_MARGIN_K;
  const refreshK = input.effectiveK - REFRESH_MARGIN_K;
  const warmUpK = input.effectiveK - marginK;
  const idleSec = Math.round(input.idleMs / 1000);

  if (used >= immediateK) {
    // A handover that just landed holds the next ask off, hook or typed alike:
    // the gap floor and the new-work floor apply in every band.
    if (input.lastAskAt !== undefined && input.now - input.lastAskAt < HANDOVER_MIN_GAP_MS) {
      return { due: false, reason: `band immediate but a handover landed ${Math.round((input.now - input.lastAskAt) / 1000)}s ago (min gap ${Math.round(HANDOVER_MIN_GAP_MS / 60000)} min)` };
    }
    if (input.handoverDoneK !== undefined && used - input.handoverDoneK < HANDOVER_MIN_NEW_K) {
      return { due: false, reason: `band immediate but only ${used - input.handoverDoneK}k of new work since the last handover (min ${HANDOVER_MIN_NEW_K}k)` };
    }
    if (input.idleMs < HANDOVER_IDLE_FLOOR_IMMEDIATE_MS) {
      return { due: false, reason: `band immediate but busy (idle ${idleSec}s)` };
    }
    return { due: true, reason: "immediate" };
  }

  const grownBy = input.handoverDoneK !== undefined ? used - input.handoverDoneK : undefined;

  if (used >= refreshK && grownBy !== undefined && grownBy >= REFRESH_GROWN_K) {
    if (input.idleMs < HANDOVER_IDLE_FLOOR_MS) {
      return { due: false, reason: `band refresh but busy (idle ${idleSec}s)` };
    }
    return { due: true, reason: "refresh" };
  }

  const sinceLast = input.now - (input.lastAskAt ?? 0);
  // The immediate band stays ungated (this close to the wall, waiting is the
  // wrong trade); warm-up by clock needs real new work, not 3k.
  if (used >= warmUpK && grownBy !== undefined && grownBy < HANDOVER_MIN_NEW_K) {
    return { due: false, reason: `only ${grownBy}k of new work since the last handover (min ${HANDOVER_MIN_NEW_K}k)` };
  }
  const dueByTime = sinceLast > HANDOVER_REASK_MS;
  const dueByWork = grownBy !== undefined && grownBy >= HANDOVER_REASK_K && sinceLast > HANDOVER_MIN_GAP_MS;

  if (used >= warmUpK && (dueByTime || dueByWork)) {
    if (input.idleMs < HANDOVER_IDLE_FLOOR_MS) {
      return { due: false, reason: `band warm-up but busy (idle ${idleSec}s)` };
    }
    return {
      due: true,
      reason: dueByWork && !dueByTime ? "warm-up — work done since the last handover" : "warm-up",
    };
  }

  return { due: false, reason: `below the warm-up band (${used}k < ${Math.round(warmUpK)}k)` };
}

/**
 * The rate context is filling, from recent readings — first/last over a
 * trailing window rather than every point, because the question this answers
 * ("how fast, right now") is about the recent slope, not a session's whole
 * history. Undefined with fewer than two readings inside the window: a rate
 * needs two points, and guessing one from a single sample is worse than
 * saying nothing.
 */
export function contextSlope(
  samples: { at: number; k: number }[],
  windowMs = 600_000,
  now: number = Date.now(),
): { kPerMin: number | undefined; minutesTo: (targetK: number) => number | undefined } {
  const cutoff = now - windowMs;
  const windowed = samples.filter((s) => s.at >= cutoff).sort((a, b) => a.at - b.at);

  if (windowed.length < 2) {
    return { kPerMin: undefined, minutesTo: () => undefined };
  }

  const first = windowed[0];
  const last = windowed[windowed.length - 1];
  const dtMin = (last.at - first.at) / 60_000;
  if (dtMin <= 0) return { kPerMin: undefined, minutesTo: () => undefined };

  const kPerMin = (last.k - first.k) / dtMin;
  return {
    kPerMin,
    minutesTo(targetK: number): number | undefined {
      if (kPerMin <= 0) return undefined; // flat or falling — no ETA to give
      const remaining = targetK - last.k;
      if (remaining <= 0) return 0;
      return remaining / kPerMin;
    },
  };
}

/**
 * Does a line read back off the pane actually carry the text just typed?
 *
 * The verification step in the read-back-first typing sequence (see arm()):
 * type with no newline, read the pane again, confirm before sending CR. Two
 * real failures this catches: a stray character surviving from something the
 * terminal did not fully clear, and — observed on 2026-09-13 — a long `/goal
 * …` line folding in the terminal and landing as a pasted message instead of
 * a slash command, which a length- or hash-based check would not catch but a
 * literal prefix match does.
 *
 * Tolerant of a leading `❯` prompt marker and trailing whitespace, because
 * `readBack` may be a raw line straight off the pane rather than one already
 * run through promptUnsentText's own stripping.
 *
 * Observed twice live on 2026-09-18: a real terminal WRAPS long input lines,
 * so the pane read-back shows the intended text broken across several lines
 * with continuation whitespace, the exact-prefix check failed, Enter was
 * never sent, and the typed goal was left sitting unsubmitted on the input
 * line. Both sides are therefore normalized the same way — strip a leading
 * `❯`, collapse every whitespace run (spaces, tabs, newlines) to a single
 * space, trim — before the startsWith compare. Collapsing whitespace is safe
 * here because the intended text is pasted verbatim: only the pane re-flows
 * it, so any whitespace difference in the read-back is wrapping, not
 * corruption, while word-level damage (truncation, a pasted-message fold,
 * wrong words) still fails the prefix check.
 *
 * Observed live on 2026-09-20: very long input lines (>400 chars) cause
 * Claude Code to either scroll the input box so only the visible tail is
 * shown in the read-back, or collapse a pasted line into a placeholder like
 * "[Pasted text #8]" followed by the tail. When the pane reads back only the
 * tail of the intended line, the prefix check fails, blocking all long goals.
 * Tail matching now accepts read-backs that strip the paste placeholder and
 * appear as a suffix of the intended line, provided they are ≥30 chars or
 * empty (pure placeholder). A short tail is rejected to avoid false positives.
 */
export function typedLineMatches(readBack: string, intended: string): boolean {
  const normalize = (line: string) =>
    line.replace(/^\s*❯\s*/, "").replace(/\s+/g, " ").trim();

  const normalizedReadBack = normalize(readBack);
  const normalizedIntended = normalize(intended);

  // Existing rule: prefix match (handles wrapping).
  if (normalizedReadBack.startsWith(normalizedIntended)) {
    return true;
  }

  // A terminal that wraps mid-word makes the join add a space inside a word;
  // compare with all whitespace removed as well.
  const squash = (t: string) => t.replace(/\s+/g, "");
  if (squash(normalizedReadBack).startsWith(squash(normalizedIntended))) {
    return true;
  }

  // Strip Claude Code paste placeholder.
  const placeholder = /^\[Pasted text #\d+\]\s*/;
  const collapsed = placeholder.test(normalizedReadBack);
  const strippedReadBack = normalizedReadBack.replace(placeholder, "");

  // Accept an empty read-back ONLY behind the placeholder (the entire paste
  // collapsed). An empty line with no placeholder means nothing was pasted.
  if (strippedReadBack === "") {
    return collapsed;
  }

  // Tail match: read-back appears as the end of intended, if long enough.
  if (
    strippedReadBack.length >= 30 &&
    (normalizedIntended.endsWith(strippedReadBack) ||
      squash(normalizedIntended).endsWith(squash(strippedReadBack)))
  ) {
    return true;
  }

  return false;
}

/**
 * Whether the pane shows Claude Code's vim-keybinding status indicator — the
 * ONLY condition under which escapeInputMode's 'i' keystroke means anything.
 *
 * Sending 'i' on a pane WITHOUT vim mode enabled is not neutral: nothing
 * intercepts it as a modal command, so it lands as a literal character in an
 * ordinary input line — this project's own reference note on typing into a
 * Claude pane records exactly that ("a stray `i` lands literally"). Sent
 * unconditionally, the read-back-first sequence would then never see what it
 * typed match what it reads back, abort with Ctrl-U every time, and the
 * session would never arm — silently and permanently, on every non-vim
 * session. Checking the indicator before ever sending the keystroke is what
 * keeps the same sequence safe on both.
 */
export function needsVimEscape(paneText: string): boolean {
  return /--\s*(INSERT|NORMAL)\s*--/.test(paneText);
}

/**
 * Whether a pane's tab title names a Claude session rather than a bare shell.
 * iTerm titles encode the foreground process: idle Claude tabs report
 * "(claude)", busy ones "(node)"; both are the session, only a title with
 * neither is a shell. `atPrompt` alone cannot tell them apart, because an
 * idle Claude pane sits at its own input line too.
 */
export function isClaudePane(name: string | undefined): boolean {
  return (
    !!name &&
    (name.toLowerCase().includes("claude") || name.includes("(node)") || name.includes("(npm)") || name.includes("(bun)"))
  );
}

/**
 * What to do about text already sitting in a session's input line, before
 * typing anything — the pure decision behind the read-back-first sequence in
 * arm() and send_to_session.
 *
 * NEVER type on top of live input and never clear it on sight: typing over
 * it mangles two things into one prompt, and clearing on sight was tried
 * once already and reverted (see test/manage-unsent-prompt.test.ts's own
 * header) because a terminal's greyed-out Tab-completion suggestion cannot
 * be told apart from someone mid-sentence in a captured pane — a real
 * sentence eaten by an over-eager clear is worse than a delayed handover.
 *
 * So: EMPTY types immediately. Anything else is only ever SKIPPED — retried
 * next tick, 20s away — unless the IDENTICAL text has now persisted for
 * `GHOST_TICKS` consecutive ticks (2 minutes) while the session is idle, at
 * which point it reads as an abandoned ghost rather than someone typing, and
 * only then is it cleared. Text that changes between ticks is someone
 * typing, full stop — the caller resets `sameForTicks` to 1 on any change,
 * which alone keeps this skipping for as long as that keeps happening.
 *
 * The one exception to "skip and retry" is a clear that already failed for
 * this line (`clearFailed`): then the answer is "stop" — no clear, no type —
 * until the caller sees the line empty. A clear whose Ctrl-U the session
 * never executed must not be re-ordered into another clear-then-type, because
 * each round of it appended another paste to the pile (2026-10-20 CaseLeaf).
 *
 * `idleMs` and `band` are threaded through into the return value rather than
 * only consumed here so the caller can log the evidence for a clear-then-type
 * decision without recomputing it — a decision this rare is worth a complete
 * log line, not a re-derivation from parts scattered across the caller.
 */
const GHOST_TICKS = 6; // 6 * TICK_MS(20s) = 2 minutes

export function inputLineDecision(input: {
  text: string;
  sameForTicks: number;
  idle: boolean;
  idleMs?: number;
  band?: string;
  /** A clear-then-type was already ordered for this line and the line did not
   *  empty — one failed clear per line, then hands off (see the "stop" below). */
  clearFailed?: boolean;
}): {
  action: "type" | "skip" | "clear-then-type" | "stop";
  logCleared?: string;
  sameForTicks: number;
  idleMs?: number;
  band?: string;
} {
  const { text, sameForTicks, idle, idleMs, band } = input;
  if (!text) return { action: "type", sameForTicks, idleMs, band };

  /**
   * A FAILED CLEAR ESCALATES TO HANDS-OFF, NOT TO A RETRY.
   *
   * 2026-10-20 04:25, CaseLeaf: the session's CLI deferred keystrokes
   * mid-turn, Ctrl-U cleared nothing, and arm() — having no verification —
   * pasted anyway. The line still held its text, so the next ghost window
   * ordered clear-then-type AGAIN, and again, each cycle appending another
   * /goal paste: ~7 concatenated lines piled onto the input buffer over two
   * minutes, to submit as one giant broken line at the turn boundary. So the
   * decision after a failed clear is "stop" — no clear, no type — until the
   * line observably empties on its own (the turn boundary submits or clears
   * it). One failed clear per line, then hands off; the caller lifts the
   * escalation only when a read comes back empty.
   */
  if (input.clearFailed) return { action: "stop", sameForTicks, idleMs, band };

  if (sameForTicks >= GHOST_TICKS && idle) {
    const totalSec = sameForTicks * (TICK_MS / 1000);
    const durationLabel = `${Math.floor(totalSec / 60)}m${String(Math.round(totalSec % 60)).padStart(2, "0")}s`;
    return {
      action: "clear-then-type",
      logCleared:
        `clearing persistent input-line text before typing: "${text}" ` +
        `(identical for ${sameForTicks} ticks / ${durationLabel}, idle ${Math.round((idleMs ?? 0) / 1000)}s, band=${band ?? "unknown"})`,
      sameForTicks,
      idleMs,
      band,
    };
  }

  return { action: "skip", sameForTicks, idleMs, band };
}

/** This session's context in thousands of tokens, from its own transcript. */
async function contextK(m: ManagedSession): Promise<number | null> {
  const tty = m.tty ?? (await snapshotTty(m.sessionId));
  const pid = tty ? processReading(tty).pid : null;
  return pid ? transcriptReading(pid).contextK : null;
}

/**
 * Close a rollover out, however it ended, and guarantee an arming follows.
 *
 * EVERY exit from a rollover goes through here, which is the point. When the
 * clearing of this state and the scheduling of the next arming are separate
 * acts at separate call sites, some branch eventually does the first without
 * the second — and that branch leaves a cleared session sitting at an empty
 * prompt, reporting "working", for as long as the ordinary arming rules take to
 * notice. Binding the two together makes that combination unwriteable.
 *
 * `lastRearmAt = 0` is the sentinel that says arm on the next tick regardless
 * of the on-screen goal marker. That is not a shortcut: after a clear the
 * marker is a leftover from a screen that no longer exists, so the one signal
 * that would hold the arming back is also the one signal guaranteed to be
 * stale.
 */
function endRollover(m: ManagedSession): void {
  delete m.handoverAskedAt;
  delete m.handoverWas;
  delete m.clearTypedAt;
  delete m.contextAtClear;
  // clearPendingSince deliberately survives: it records a clear that is still
  // out there somewhere, and forgetting it is what let a second one be typed.
  m.lastRearmAt = 0;
  delete m.queuedArmAt;
}

/** A clear was seen to land. Forget it, and let rollovers happen again. */
function clearLanded(m: ManagedSession): void {
  delete m.clearPendingSince;
  endRollover(m);
}

/**
 * Is there text sitting unsent in the session's prompt?
 *
 * TYPING ON TOP OF IT DESTROYS IT. The manager pastes into the same input line
 * a person types into, and it sends a backspace first to escape vi normal
 * mode — so an objective armed over half-typed text eats a character of that
 * text and then runs the two together as one prompt. The operator's sentence
 * and the standing objective arrive merged and mangled, and neither does what
 * it meant to.
 *
 * This never bit while nobody was at the keyboard, which is exactly the kind of
 * assumption that holds until an operator sits down at seven in the morning and
 * starts a sentence.
 *
 * The live input line is the one enclosed by the terminal's rules at the foot
 * of the pane, not the `❯` lines further up — those are scrollback, commands
 * that already ran. So the rule immediately above it is what identifies it.
 */
export function promptUnsentText(content: string): string | null {
  const lines = content.split("\n");
  // Bottom-up: the live box is the LAST rule-framed ❯ line. An older box
  // remnant in scrollback (a redraw) must never outvote it, even when the
  // live one is empty.
  for (let i = lines.length - 1; i >= 1; i--) {
    // The rule may carry a title — "──── Name ──" — so match its start, not
    // the whole line. Requiring the run of box-drawing characters up front
    // keeps this from matching prose that happens to begin with a dash.
    const isRuleAbove = /^\s*[─—-]{10,}/.test(lines[i - 1]);
    if (!isRuleAbove) continue;
    const m = lines[i].match(/^\s*❯\s*(.*)$/);
    if (!m) continue;
    // A line longer than the pane wraps onto continuation lines inside the
    // box, down to the closing rule; the unsent text is all of them. Without
    // a closing rule (cut-off capture) only the ❯ line is trusted.
    const parts = [m[1].trim()];
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*[─—-]{10,}/.test(lines[j])) break;
      parts.push(lines[j].trim());
      if (j === lines.length - 1) parts.length = 1;
    }
    const typed = parts.filter(Boolean).join(" ");
    // The terminal's own hint about held input is not the operator's text.
    if (!typed || /^press up to edit/i.test(typed)) return null;
    return typed;
  }
  return null;
}

/**
 * "The hub has control": a managed session with a standing objective. Text on
 * its input line is, nearly always, Claude Code's own suggested next prompt
 * (ghost text), not something the operator typed — so it never holds the arm,
 * the nudge or the API retry.
 * Unmanaged sessions keep the hold.
 */
export function hubHasControl(m: Pick<ManagedSession, "objective">): boolean {
  return !!m.objective?.trim();
}

/** True when `sessionId` is a managed session with a standing objective (the hub has control). */
export function isSupervisedSession(sessionId: string): boolean {
  const m = state[sessionId];
  return !!m && hubHasControl(m);
}

/**
 * Type a nudge only onto an empty input line. Same gate as the arm
 * (armDeferredByInput: a ghost suggestion counts as empty, real text defers):
 * the operator's unsent text is never cleared, never typed over, and no
 * keystroke is sent while it is there. Returns false when deferred.
 */
export async function typeNudge(
  m: ManagedSession,
  text: string,
  deps: { deferred: () => Promise<boolean>; type: (sessionId: string, text: string) => unknown },
  what = "nudge",
): Promise<boolean> {
  if (await deps.deferred()) {
    note(m, `${what}: input line holds unsent text — not typing`);
    return false;
  }
  await deps.type(m.sessionId, text);
  return true;
}

function realNudgeDeps(m: ManagedSession) {
  return {
    deferred: () => armDeferredByInput(m.sessionId, "nudge", {
      readPane: () => readPaneAsync(m.sessionId, { fresh: true }),
      deposit: () => {},
      log: (t: string) => log(`[manage:${m.name}] ${t}`),
      readStyled: () => captureSessionStyled(m.sessionId, 60),
    }),
    type: (id: string, t: string) => typeIntoSession(id, t),
  };
}

export function promptHasUnsentText(content: string): boolean {
  return promptUnsentText(content) !== null;
}

/**
 * Floor for {@link paneLooksIdle}: never call a pane idle before it has sat
 * this long unchanged, no matter how empty it looks — a pane can be static
 * for a few seconds between real turns too.
 */
export const PANE_IDLE_FLOOR_MS = 5 * 60_000;

// Claude Code's own working indicator: "Word… (12s · ↓ ...)" or
// "Word… (1m 3s · ↓ ...)". A finished turn reads "Word for Xm Ys · done
// H:MM ..." with no "…" before a paren, so it never matches this.
const SPINNER_RE = /…\s*\(\d+(?:m\s*\d+)?s/;

// promptUnsentText() treats the terminal's own "queued messages" hint as no
// text (it isn't something an operator typed), but for idleness it means the
// opposite: messages are still waiting to run, so the pane is not idle.
const QUEUED_HINT_RE = /❯\s*press up to edit/i;

/**
 * Escape hatch for the arm gate ONLY. sessionIsWorking() reads any transcript
 * activity within WORKING_RECENT_MS as "working", which holds for a session
 * whose turn has already ended but which is running a long background shell
 * (e.g. `pai worker run`) that keeps streaming progress into the transcript
 * for up to an hour. This looks at the pane instead: quiet long enough,
 * nothing typed, nothing spinning.
 */
export function paneLooksIdle(paneText: string, quietMs: number, floorMs = PANE_IDLE_FLOOR_MS, supervised = false): boolean {
  if (quietMs < floorMs) return false;
  if (!supervised && promptUnsentText(paneText) !== null) return false;

  const lastLines = paneText.split("\n").slice(-8).join("\n");
  if (QUEUED_HINT_RE.test(lastLines)) return false;
  if (SPINNER_RE.test(lastLines)) return false;

  return true;
}

/**
 * Expand the date tokens in a handover path, against the clock right now.
 *
 * Deliberately resolved at the moment of use. A managed session is meant to
 * outlive the day it started on, so any date fixed at the moment the path was
 * SET is a date that will be wrong by morning — and wrong in the quietest way,
 * since the file it names still exists and still opens.
 *
 * Exported for the tests, which is also where the accepted tokens are pinned.
 */
export function resolveHandoverPath(template: string, at: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const yyyy = String(at.getFullYear());
  const mm = p(at.getMonth() + 1);
  const dd = p(at.getDate());
  return template
    .replace(/\{date\}/gi, `${yyyy}-${mm}-${dd}`)
    .replace(/\{yyyy\}/gi, yyyy)
    .replace(/\{mm\}/gi, mm)
    .replace(/\{dd\}/gi, dd);
}

/** Did the handover actually land? Read the file; do not believe the session. */
function handoverChanged(m: ManagedSession): boolean {
  // The path asked for, not the template resolved afresh: if the clock crossed
  // midnight between the request and this check, resolving again would compare
  // a file nobody was asked to write against a fingerprint taken from another.
  const path = m.handoverAskedPath ?? (m.handoverFile ? resolveHandoverPath(m.handoverFile) : undefined);
  if (!path) return false;
  return fileFingerprint(path) !== (m.handoverWas ?? "");
}

/** The pane device for a session, captured once at start. */
async function snapshotTty(sessionId: string): Promise<string | undefined> {
  return (await discoverLiveSessions()).find((s) => s.id === sessionId)?.tty;
}

/** The checkout a process is sitting in, or null if it is not in one. */
/**
 * The checkout a session is working in, or undefined when it cannot be told.
 *
 * Undefined is a real answer here and must not be faked: a session whose
 * checkout is unknown gets no mirror at all, which is better than a mirror
 * written somewhere plausible.
 */
async function repoRootForSession(sessionId: string): Promise<string | undefined> {
  const tty = await snapshotTty(sessionId);
  if (!tty) return undefined;
  const proc = processReading(tty);
  if (!proc.pid) return undefined;
  return repoRootFor(proc.pid, proc.uuid) ?? undefined;
}

function repoRootFor(pid: string, uuid?: string): string | null {
  try {
    const cwd = sessionProjectCwd(pid, uuid);
    if (!cwd) return null;
    const root = execFileSync("/usr/bin/env", ["git", "-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 4_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return root || null;
  } catch {
    return null;
  }
}

let state: State = loadState();
let dormant: State = loadDormant();
let timer: NodeJS.Timeout | null = null;

function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return String(h);
}

function note(m: ManagedSession, what: string): void {
  // Local time, like the daemon log. A history stamped in UTC beside a log
  // stamped locally is two clocks in one investigation, and the whole point of
  // this record is to be read at three in the morning by someone in a hurry.
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const at = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  m.history.push({ at, what });
  if (m.history.length > 40) m.history = m.history.slice(-40);
  log(`[manage:${m.name}] ${what}`);
}

/**
 * Tell the operator something happened, in THEIR session's own chat.
 *
 * Goes out unconditionally, because the normal path already does the right
 * thing with an absent phone: it pushes over APNs and queues for catch-up. An
 * alert is a MESSAGE — a rollover, a dead session — and a message is still
 * worth reading an hour after it was sent, which is precisely what the queue is
 * for. Gating this on a live connection would mean the events worth waking
 * someone for are the ones only delivered when they were already watching.
 *
 * It is routed to the managed session's OWN chat id, never "". Routing with an
 * empty id drops the text into whatever session is active in the app right now
 * (live 2026-11-29: a Capgemini stall-recovery note landed in PAI and buzzed
 * the phone 50 times). The push title names the session so a person can tell
 * whose manager is talking.
 *
 * Failure is swallowed on purpose. The manager's job is keeping a session
 * working; it must not stop doing that because a notification did not go out.
 */
function alertOperator(sessionId: string, text: string): void {
  // Same text within ALERT_DEDUP_MS goes out once: a wall of identical bubbles
  // (425 in one night, 2026-11-27) must be impossible whatever the caller does.
  const now = Date.now();
  const last = recentAlerts.get(text);
  if (last !== undefined && now - last < ALERT_DEDUP_MS) return;
  recentAlerts.set(text, now);
  if (recentAlerts.size > 200) for (const [k, t] of recentAlerts) if (now - t >= ALERT_DEDUP_MS) recentAlerts.delete(k);
  try {
    getAibpBridge()?.routeToMobile(sessionId, text, "TEXT");
  } catch (e) {
    log(`[manage] could not reach the phone — ${(e as Error).message}`);
  }
}

/**
 * The periodic reading — sent only if someone is actually looking.
 *
 * The opposite call from an alert, for the opposite kind of content. "Armed
 * twice, 400k context" is worth knowing at the time and worth nothing four
 * hours later, so queueing it would mean picking the phone up to a stack of
 * expired weather reports with the one that mattered somewhere inside. No app
 * connected, no report, and nothing kept to deliver later.
 */
function reportToOperator(text: string): void {
  if (!hasPailotClients()) return;
  // A fleet-wide report belongs to no single session; "" is the app's own
  // inbox here, which is what a periodic status summary is for.
  alertOperator("", text);
}

/**
 * Alert the operator about a BLOCKED session, with a screenshot if one can
 * be had.
 *
 * A picture of the actual prompt is worth having — "blocked" alone does not
 * say whether it is a two-line yes/no or a wall of text — but capturing one
 * means stealing the operator's window focus for a moment (see
 * captureSessionPng), so it is only attempted at all when a phone is
 * actually there to receive it. Any failure along the way — no client
 * connected, the window could not be found, the capture itself errored —
 * falls back to the plain text alert rather than saying nothing.
 */
async function alertBlocked(m: ManagedSession, caption: string): Promise<void> {
  if (hasPailotClients()) {
    try {
      const shot = await captureSessionPng(m.sessionId);
      if (shot) {
        getAibpBridge()?.routeToMobile(m.sessionId, caption, "IMAGE", {
          imageBase64: shot.buffer.toString("base64"),
          mimeType: shot.mime,
        });
        return;
      }
    } catch (e) {
      log(`[manage:${m.name}] blocked-alert screenshot failed — ${(e as Error).message}`);
    }
  }
  alertOperator(m.sessionId, caption);
}

/**
 * The two registers an event can earn, and why they are not one.
 *
 * `logOnly` is the record: what the manager did, written into the session's
 * history and the daemon log, where a person looks for it when they go looking.
 * `alert` is the record PLUS a message to the operator, wherever they are.
 *
 * The line between them is not who caused the event — it is whether the
 * operator has anything to DO about it. A handover written, a clear landed,
 * a shift over by schedule: routine steps of the job the manager was told to
 * run, and sixteen buzzes a night is how a channel teaches its reader to
 * ignore it; the periodic report carries their count. What gets buzzed is
 * what needs attention: a session that exited to a shell, a goal that would
 * not land, a demanded arm the operator's own text is holding, a handover
 * that was asked for and never came, a screen that has not moved for an
 * hour, a grant the operator is being asked to renew.
 *
 * Routine armings are not here either way. They are real, and frequent, and
 * belong in the periodic report where they arrive as a count instead of
 * sixteen buzzes.
 */
function logOnly(m: ManagedSession, what: string): void {
  note(m, what);
}

/** A note that is ALSO worth the operator's attention. See `logOnly`. */
function alert(m: ManagedSession, what: string): void {
  note(m, what);
  alertOperator(m.sessionId, `${m.name} — ${what}`);
}

/** How long between re-alerts about a handover episode that keeps missing. */
const HANDOVER_MISS_REALERT_MS = 60 * 60_000;

/**
 * Record a missed handover ask: log it every cycle, notify the operator once
 * per episode and then at most hourly while it persists.
 *
 * Live 2026-11-28: Capgemini ran a goal continuously, so the hook ask was
 * ignored every ~6 minutes and each miss buzzed the phone — 34 identical
 * pushes in twenty minutes, and the operator could not tell one episode from
 * thirty-four. The miss is real and must stay in the log every time; what the
 * phone needs is the first one, a heartbeat while it persists, and the close.
 */
export function handoverMissed(m: ManagedSession, what: string, now: number): void {
  m.handoverMisses = (m.handoverMisses ?? 0) + 1;
  const due = m.handoverMissedAt === undefined || now - m.handoverMissedAt >= HANDOVER_MISS_REALERT_MS;
  if (due) {
    m.handoverMissedAt = now;
    alert(m, `${what}${m.handoverMisses > 1 ? ` (${m.handoverMisses} missed asks in this episode)` : ""}`);
  } else {
    logOnly(m, `${what} (${m.handoverMisses} missed asks in this episode; operator notified ${Math.round((now - m.handoverMissedAt!) / 60_000)} min ago — not re-alerting)`);
  }
}

/** The window the "N armings in N min" figure covers. The report is asked-for
 *  only (see managerReportText); this is the count's span, not a send timer. */
const REPORT_EVERY_MS = 30 * 60_000;

/**
 * Armings since the last report, per session. NOT persisted, on purpose — the
 * count answers "how much has the manager had to intervene lately", and a
 * figure carried across a daemon restart would answer a different question
 * while looking like that one.
 */
const armingsSinceReport = new Map<string, number>();

/**
 * Rate-limiting state for the per-tick diagnostic context/trigger/band line —
 * NOT persisted, same reasoning as armingsSinceReport: it answers "did this
 * change since the last time it was logged", which only means anything
 * against readings from the same daemon run.
 */
const lastContextLog = new Map<string, { k: number; reason: string }>();

/**
 * How many CONSECUTIVE arm() calls have seen the identical text sitting
 * unsent in a session's input line — the memory inputLineDecision's
 * `sameForTicks` needs to tell a ghost from someone mid-sentence. NOT
 * persisted: a daemon restart losing this only delays a ghost-clear by up to
 * GHOST_TICKS more ticks, never causes one to fire early.
 */
const inputLineTracking = new Map<string, { text: string; sameForTicks: number; clearFailed?: boolean }>();

/**
 * The stable identity a report row belongs to, resolved against the live
 * enumeration. A `claude attach` pane views a background session, and several
 * panes may view the SAME one — keying by pane would then print one session as
 * several rows (seen live: three "◑ PAI (claude)" rows, 730k context, one
 * session). Keying by the attach uuid collapses them.
 */
function reportKey(m: ManagedSession, live: { id: string; aibrokerId?: string | null; attachUuid?: string }[]): string {
  const snap = live.find((s) => s.id === m.sessionId || s.aibrokerId === m.sessionId);
  return stableSessionKey({ attachUuid: snap?.attachUuid, paneId: snap?.id ?? m.sessionId, aibrokerId: snap?.aibrokerId ?? undefined });
}

/**
 * One report row per managed session, de-duplicated by stable session identity:
 * three records viewing one live session produce ONE row.
 */
export async function reportLines(
  managed: ManagedSession[],
  armingsSince: Map<string, number>,
  now: number,
  kOf: (m: ManagedSession) => number | null | Promise<number | null> = contextK,
  live?: { id: string; aibrokerId?: string | null; attachUuid?: string }[],
): Promise<string[]> {
  live ??= await discoverLiveSessions();
  const mins = Math.round(REPORT_EVERY_MS / 60_000);
  const rows = await Promise.all(managed
    .filter((m) => !m.paused)
    .map(async (m) => {
      const armings = armingsSince.get(m.sessionId) ?? 0;
      armingsSince.set(m.sessionId, 0);
      const k = await kOf(m);
      const quietFor = Math.round((now - m.lastChangeAt) / 60_000);
      const doing = quietFor >= 2 ? `quiet for ${quietFor} min` : "working";
      const last = m.history.at(-1);
      const row =
        `• ${m.name} — ${doing}` +
        (k !== null ? `, ${k}k context` : "") +
        `, ${armings} arming${armings === 1 ? "" : "s"} in ${mins} min` +
        (last ? `\n  last: ${last.what.slice(0, 110)}` : "");
      return { key: reportKey(m, live), row };
    }));
  return dedupeReportRows(rows);
}

/**
 * The reading the operator asked for: what every managed session is doing, in
 * one message.
 *
 * NEVER automatic. It used to ride the tick on a 30-minute timer and the
 * standing rule is that PAILot gets only replies to the operator's own asks —
 * a periodic "Manager report" was unsolicited notice, and a daemon restart made
 * the first tick fire it immediately, replaying state as a report the operator
 * never asked for (observed 2026-10-26 13:56, right after a kickstart). It is
 * produced only on an explicit ask: `manage status` / the MCP status call.
 * The tick no longer sends anything.
 */
export async function managerReportText(managed: ManagedSession[] = Object.values(state), now = Date.now()): Promise<string> {
  const lines = await reportLines(managed, armingsSinceReport, now);
  if (lines.length === 0) return "no sessions are being managed";
  return `Manager report\n${lines.join("\n")}`;
}

/**
 * Resolve a session by whatever the caller knows — its id, or its name.
 *
 * The hook knows the working directory and the terminal session; a person
 * knows the name. Both have to land on the same record.
 */
export async function resolveSession(idOrName: string): Promise<{ sessionId: string; name: string } | null> {
  return (await resolveSessionDetailed(idOrName)).resolved;
}

/** Why-not for a name: the sessions whose name merely CONTAINS it, never picked. */
export async function resolveSessionDetailed(idOrName: string): Promise<{ resolved: { sessionId: string; name: string } | null; near: string[] }> {
  const live = await discoverLiveSessions();
  // The terminal's own id may arrive as "w3t1p0:UUID"; the pane is the UUID.
  const id = idOrName.includes(":") ? (idOrName.split(":").pop() ?? idOrName) : idOrName;
  const byId = live.find((s) => s.id === id || s.aibrokerId === id);
  if (byId) return { resolved: { sessionId: byId.id, name: byId.paiName ?? byId.name ?? id }, near: [] };
  const r = pickSessionByName(live, idOrName, new Set(Object.keys(loadState())));
  return { resolved: r.pick ? { sessionId: r.pick.id, name: r.pick.paiName ?? r.pick.name ?? idOrName } : null, near: r.near };
}

/**
 * Name lookup for control commands (manage off/start, set_goal): an EXACT,
 * case-insensitive match on the chosen name or the pane title. A name that only
 * partly matches other sessions is never resolved — `manage "MDF - Webseiten"
 * off` once hit a different session whose title merely contained it. Those are
 * returned as `near` so the refusal can list the candidates.
 *
 * A session already under management wins among exact matches: pane titles are
 * not unique, and a plain shell in the project directory carries the same one.
 */
export function pickSessionByName<S extends { id: string; name?: string | null; paiName?: string | null }>(
  live: S[],
  idOrName: string,
  managed: Set<string>,
): { pick: S | undefined; near: string[] } {
  const needle = idOrName.toLowerCase();
  const exactOf = (s: S) => (s.paiName ?? "").toLowerCase() === needle || (s.name ?? "").toLowerCase() === needle;
  const exactHits = live.filter(exactOf);
  const pick =
    exactHits.find((s) => managed.has(s.id) && (s.paiName ?? "").toLowerCase() === needle) ??
    exactHits.find((s) => managed.has(s.id)) ??
    exactHits.find((s) => (s.paiName ?? "").toLowerCase() === needle) ??
    exactHits[0];
  const near = pick ? [] : live
    .filter((s) => `${s.paiName ?? ""}\n${s.name ?? ""}`.toLowerCase().includes(needle))
    .map((s) => `"${s.paiName ?? s.name ?? s.id}" (${s.id})`);
  return { pick, near };
}

/**
 * A managed session was renamed: follow it. The recorded name in managers.json
 * and the brief file the goal line points at are keyed by the name, so both move
 * with it; otherwise the goal text names a file of a name the session no longer has.
 */
export function syncManagedName(sessionId: string, newName: string): boolean {
  const m = state[sessionId];
  if (!m || !newName || m.name === newName) return false;
  const oldPath = join(BRIEF_DIR, `${briefSlug(m)}.md`);
  m.name = newName;
  const newPath = join(BRIEF_DIR, `${briefSlug(m)}.md`);
  if (oldPath !== newPath && existsSync(oldPath)) {
    try { renameSync(oldPath, newPath); } catch { /* the next arming rewrites the brief under the new name */ }
  }
  saveState(state);
  return true;
}

/**
 * What is actually running in this pane, from the PROCESS TABLE.
 *
 * WHY THIS EXISTS AT ALL. Everything below used to be inferred from the text on
 * screen, and that is hopeless: three filters in a row settled on chrome, one of
 * them reporting a "use /clear to free up context" tip as the session's activity
 * for minutes. Parsing a terminal UI means guessing at somebody's prompt theme,
 * their status line and the framework's own banners — a proxy for a question the
 * operating system answers exactly.
 *
 * Each pane has a tty and the session process sits on it. That answers exactly
 * ONE question, which is the one worth asking here: is there a `claude` on this
 * tty at all, or is the pane a bare shell? A goal typed at a shell prompt runs
 * as shell commands — that has happened, and it was harmless only by luck.
 *
 * It does NOT answer "is it working". An earlier version read that from a
 * `caffeinate` child and it discriminated perfectly across five panes — and it
 * is still the wrong thing to depend on, because it is an implementation detail
 * of one client on one operating system. A signal that happens to correlate
 * today is the definition of a proxy, and this file has been caught by four of
 * them already. That question belongs to the transcript below, which is the
 * session's own record rather than a side effect of it.
 */
function processReading(tty: string): { isSession: boolean; pid: string | null; uuid?: string } {
  const dev = tty.replace(/^\/dev\//, "");
  let out = "";
  try {
    out = timeCall("manage:ps-tty", () =>
      execFileSync("/bin/ps", ["-t", dev, "-o", "pid=,ppid=,etime=,command="], {
        encoding: "utf8",
        timeout: 4_000,
      }));
  } catch {
    // No processes on that tty, or ps refused. Either way nothing can be said.
    return { isSession: false, pid: null };
  }
  return parseProcessReading(out);
}

/** processReading without blocking the event loop (the recurring tick uses this one). */
async function processReadingAsync(tty: string): Promise<{ isSession: boolean; pid: string | null; uuid?: string }> {
  const dev = tty.replace(/^\/dev\//, "");
  const out = await runCaptureAsync("/bin/ps", ["-t", dev, "-o", "pid=,ppid=,etime=,command="], 4_000);
  return out === null ? { isSession: false, pid: null } : parseProcessReading(out);
}

function parseProcessReading(out: string): { isSession: boolean; pid: string | null; uuid?: string } {
  const rows = out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      return m ? { pid: m[1], ppid: m[2], etime: m[3], cmd: m[4] } : null;
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  const claude = rows.find((r) => /(^|\/)claude$/.test(r.cmd.split(/\s+/)[0]));
  if (!claude) return { isSession: false, pid: null };

  // A `claude attach <id>` viewer's cwd is not the session's; the id is.
  return { isSession: true, pid: claude.pid, uuid: parseAttachUuid(claude.cmd) ?? parseSessionIdArg(claude.cmd) };
}

/**
 * Pure extraction of context usage from raw transcript JSONL lines.
 *
 * Split out of transcriptReading() so the one rule that matters here — NO
 * usage on the tail means the context reading is UNKNOWN, never a claimed
 * zero — is checkable without a process table, lsof, or a file on disk.
 *
 * `undefined` covers every case where nothing can be said: no parseable
 * lines, no assistant message on the tail, or an assistant message whose
 * `usage` field is absent. A real reading of zero tokens (a brand new
 * session) is not this case and is returned as `0`, which is why the
 * distinction is undefined-vs-number rather than falsy-vs-truthy.
 */
/**
 * How long an API-error streak must span before the operator hears about it.
 *
 * A single error is a hiccup — Claude Code retries and usually recovers. The
 * incident this exists for (2026-12-01) was 14 consecutive server_error turns
 * over four hours with the manager logging "goal still active" every tick.
 * Three errors alone would buzz on any transient blip; three spread over at
 * least 20 minutes means every retry has failed and the session is genuinely
 * frozen while its goal stays armed.
 */
const API_ERROR_STREAK_MIN = 3;
const API_ERROR_STREAK_SPAN_MS = 20 * 60_000;

/**
 * The trailing run of API-error assistant entries in a transcript tail.
 *
 * Scans from the newest entry backwards: `isApiErrorMessage === true` or text
 * starting with "API Error:" marks an error entry; any other assistant entry
 * is a success and ends the streak (returning null — the session recovered).
 * Non-assistant entries (user echoes, system informational lines like
 * "Goal still active … retrying in 1 min") are skipped: they are noise around
 * the errors, not evidence either way. Unparseable lines (a truncated tail
 * read) are likewise ignored rather than treated as a success, so a partial
 * read never fabricates recovery.
 */
export function apiErrorStreak(lines: string[]): { count: number; firstAt: number; lastText: string } | null {
  let count = 0;
  let firstAt = 0;
  let lastText = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // truncated tail line: not evidence of anything
    }
    if (j.type !== "assistant") continue;
    const text = Array.isArray(j.message?.content)
      ? j.message.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("")
      : typeof j.message?.content === "string" ? j.message.content : "";
    const isErr = j.isApiErrorMessage === true || text.startsWith("API Error:");
    if (!isErr) {
      // Scanning newest→oldest: a success met while collecting errors is OLDER
      // than them (the session recovered before this streak began), so it ends
      // the scan but not the streak. A success that IS the newest entry — hit
      // before any error — means there is no trailing run at all.
      if (count === 0) return null;
      break;
    }
    count++;
    const t = Date.parse(j.timestamp ?? "");
    if (Number.isFinite(t)) firstAt = t;
    if (!lastText) lastText = text;
  }
  return count > 0 ? { count, firstAt, lastText } : null;
}

/**
 * Alert the operator ONCE per streak when a session's turns keep ending in
 * API errors (see apiErrorStreak). Returns true if an alert went out.
 *
 * Read from the transcript tail, not the pane: during the incident the retry
 * entries kept the screen moving, so every pane-based "quiet" gate continued
 * past the check — this must run before those gates. Arming is untouched:
 * the errors are outside the session (a blocked router), and re-typing /goal
 * into a session stuck in its own retry wait would only pile up input.
 */
function apiErrorAlert(m: ManagedSession, now: number): boolean {
  let tail: string[];
  try {
    const file = m.transcriptFile ?? sessionTranscriptFile(m.sessionId);
    if (!file) return false;
    // The streak threshold is 3 entries over 20 minutes; the last ~200 lines
    // bound that generously. readGoalRelevantTail already reads backwards in
    // megabyte chunks, so this is a slice of what was cheaply available —
    // never a whole-file read.
    tail = readGoalRelevantTail(file).slice(-200);
  } catch {
    return false; // unreadable transcript: say nothing rather than guess
  }
  const streak = apiErrorStreak(tail);
  if (!streak) {
    if (m.apiErrorStreakSince !== undefined) {
      delete m.apiErrorStreakSince;
      note(m, "API errors cleared — a successful turn landed");
    }
    return false;
  }
  if (streak.count < API_ERROR_STREAK_MIN || now - streak.firstAt < API_ERROR_STREAK_SPAN_MS) return false;
  if (m.apiErrorStreakSince !== undefined) return false; // already told about this streak
  m.apiErrorStreakSince = now;
  const spanMin = Math.round((now - streak.firstAt) / 60_000);
  const snippet = streak.lastText.slice(0, 160);
  void alertBlocked(m, `⚠️ ${m.name} — every turn has ended in an API error for ${spanMin}m (${streak.count} errors). Latest: ${snippet}`);
  note(m, `API error streak (${streak.count} over ${spanMin}m) — alerted the operator, not re-arming`);
  return true;
}

export function usageFromLines(lines: string[]): number | undefined {
  const msgs: any[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j.type === "assistant" || j.type === "user") msgs.push(j);
    } catch { /* a truncated first line is normal when tailing */ }
  }
  const lastAssistant = [...msgs].reverse().find((m) => m.type === "assistant");
  const u = lastAssistant?.message?.usage;
  if (!u) return undefined;
  return Math.round(((u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)) / 1000);
}

/**
 * What the session is doing, from its own transcript — the authority.
 *
 * THE PROCESS TABLE WAS THE SECOND WRONG ANSWER. Reading the screen was the
 * first: three filters in a row settled on chrome. Then `caffeinate`, which
 * discriminated perfectly across five panes and is still wrong to depend on —
 * it is an implementation detail of one client on one operating system, and a
 * signal that happens to correlate today is the definition of a proxy. The
 * question was never "what did this spawn", it is "what is the session doing",
 * and the session writes that down itself.
 *
 * Every session keeps a JSONL transcript: one entry per message, each carrying
 * a timestamp, the tool being called by name, and real token usage. From it,
 * without parsing a single line of terminal output:
 *
 *   - WORKING or NOT: the last entry is a tool call awaiting its result, or it
 *     is finished text. No inference from spinners.
 *   - WHAT: the tool's own name, as the client recorded it.
 *   - CONTEXT: summed from usage rather than scraped off somebody's status bar,
 *     which required a particular status bar and gave nothing without it.
 *   - WHEN: the entry's timestamp, so "how long has this been going" is a
 *     subtraction rather than a guess.
 */
/**
 * A running process's cwd, from the operating system — the actual authority
 * on where a session is rooted (a name or a config value could lag a `cd`).
 * Shared by everything below that needs it, so it is resolved with one lsof
 * call per session per tick rather than once per caller.
 */
function sessionCwd(claudePid: string): string | null {
  return processCwd(claudePid);
}

/**
 * The session's project directory. A `claude attach` viewer sits in HOME, so
 * its process cwd names no project; the transcript named by the session id
 * records the real one in the `cwd` of its newest record. Process cwd is the
 * fallback when the id is unknown or the transcript carries no cwd.
 */
export function sessionProjectCwd(
  claudePid: string,
  uuid?: string,
  root?: string,
  procCwd: (pid: string) => string | null = sessionCwd,
): string | null {
  const file = uuid ? sessionTranscriptFile(uuid, root) : null;
  if (file) {
    try {
      const lines = readTailLines(file, 200);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const cwd = JSON.parse(lines[i]).cwd;
          if (typeof cwd === "string" && cwd) return cwd;
        } catch { /* blank or truncated line */ }
      }
    } catch { /* unreadable transcript: fall back */ }
  }
  return procCwd(claudePid);
}

/**
 * The transcript directory for a session's own project, derived from its cwd.
 * Shared by transcriptReading (the live session's own tail) and the
 * measured-compaction reading (every .jsonl in the project, not only the
 * live one).
 */
export function projectTranscriptDir(claudePid: string, uuid?: string): string | null {
  const byId = uuid ? sessionTranscriptFile(uuid) : null;
  if (byId) return dirname(byId);
  const cwd = sessionCwd(claudePid);
  if (!cwd) return null;
  const dir = join(homedir(), ".claude", "projects", projectDirName(cwd));
  return existsSync(dir) ? dir : null;
}

/**
 * Claude Code's directory name under ~/.claude/projects for a cwd: every
 * non-alphanumeric character becomes a dash (spaces, dots, "~", "_" too), so
 * "/a/08 - Others/x" is "-a-08---Others-x". Replacing only "/" misses any
 * cwd with a space and leaves the session's context reading unknown.
 */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

const transcriptFileCache = new Map<string, string>();

/**
 * The transcript named by a Claude session id (full uuid or the short prefix
 * `claude attach` takes), found under any project dir. The id is the only
 * thing that identifies a background session's file: its viewer process sits
 * in HOME, so the cwd-derived project dir is some other session's. Cached per
 * id; re-resolved when the cached file is gone.
 */
export function sessionTranscriptFile(uuid: string, root = join(homedir(), ".claude", "projects")): string | null {
  const key = `${root}\0${uuid.toLowerCase()}`;
  const cached = transcriptFileCache.get(key);
  if (cached && existsSync(cached)) return cached;
  transcriptFileCache.delete(key);
  try {
    const prefix = uuid.toLowerCase();
    for (const d of readdirSync(root)) {
      let names: string[];
      try { names = readdirSync(join(root, d)); } catch { continue; }
      const hit = names.find((f) => f.endsWith(".jsonl") && f.toLowerCase().startsWith(prefix));
      if (hit) {
        const path = join(root, d, hit);
        transcriptFileCache.set(key, path);
        return path;
      }
    }
  } catch { /* no projects dir */ }
  return null;
}

/**
 * Where a handover goes when nobody has named a file — the convention this
 * project already uses without the manager's help, so a session asked cold
 * has somewhere sane to write rather than nowhere at all.
 *
 * `notesDirExists` is passed in rather than checked here so this stays pure
 * and testable without touching a filesystem: the caller does one existsSync
 * and hands in the answer.
 */
export function defaultHandoverTarget(cwd: string | null, notesDirExists: boolean): string | null {
  if (!cwd || !notesDirExists) return null;
  return join(cwd, "Notes", "TODO.md");
}

/**
 * The project's configured handover sink, from `.pai/project.yaml`
 * (`status.sink: forge` + `status.forge.anchor` / `repo`, the schema PAI's
 * forge-sink owns). Null for the default `todo` sink or no file, so the
 * caller falls through to Notes/TODO.md. Walks up from the session's cwd.
 * ponytail: line scan, not a YAML parse — only three scalar keys are read;
 * switch to the yaml package if the schema grows structure.
 */
export function projectSinkDescription(cwd: string | null): string | null {
  let dir = cwd;
  for (let i = 0; dir && i < 8; i++, dir = dirname(dir) === dir ? null : dirname(dir)) {
    const file = join(dir, ".pai", "project.yaml");
    if (!existsSync(file)) continue;
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { return null; }
    const key = (k: string) => text.match(new RegExp(`^\\s+${k}:\\s*["']?([^\\s#"']+)`, "m"))?.[1];
    if (key("sink") !== "forge") return null;
    const anchor = key("anchor");
    const repo = key("repo");
    return (
      `the forge handover issue named by the anchor${anchor ? ` #${anchor}` : ""}${repo ? ` in ${repo}` : ""} ` +
      `(this project's status sink in .pai/project.yaml) — replace the section between <!-- pai:continue --> and <!-- /pai:continue --> in it`
    );
  }
  return null;
}

/** Precedence: explicit handoverFile > project status sink > Notes/TODO.md default. */
export function pickHandoverTarget(i: {
  handoverFile?: string;
  sinkDescription: string | null;
  defaultPath: string | null;
}): { path?: string; description?: string; source: "explicit" | "project sink" | "default" | "none" } {
  if (i.handoverFile) return { path: resolveHandoverPath(i.handoverFile), source: "explicit" };
  if (i.sinkDescription) return { description: i.sinkDescription, source: "project sink" };
  if (i.defaultPath) return { path: i.defaultPath, source: "default" };
  return { source: "none" };
}

/**
 * The live transcript's tail. File mtime is not evidence of life: a stale
 * transcript keeps getting non-message records appended. Among the five most
 * recently modified files, the live one is the one whose last user/assistant
 * record is newest; files with no such record in the tail rank last.
 * Only the tail is read — these files reach tens of megabytes.
 */
export function liveTranscriptTail(dir: string): { file: string; raw: string } | null {
  let best: { file: string; raw: string; at: number } | null = null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => ({ f, m: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
    .slice(0, 5);
  for (const { f } of files) {
    const raw = readTailLines(join(dir, f), 200).join("\n");
    let at = -1;
    for (const line of raw.split("\n")) {
      try {
        const j = JSON.parse(line);
        if ((j.type === "assistant" || j.type === "user") && j.timestamp) at = Date.parse(j.timestamp);
      } catch { /* blank or truncated line */ }
    }
    if (!best || at > best.at) best = { file: f, raw, at };
  }
  return best;
}

function transcriptReading(claudePid: string, uuid?: string): {
  working: boolean | null;
  doing: string | null;
  contextK: number | null;
  lastAt: number | null;
  file?: string;
} {
  const none = { working: null, doing: null, contextK: null, lastAt: null };
  try {
    // The file named by the session id wins; the newest-in-project guess is
    // only for a session whose id is not known.
    const byId = uuid ? sessionTranscriptFile(uuid) : null;
    let raw: string;
    let file: string;
    if (byId) {
      raw = readTailLines(byId, 200).join("\n");
      file = byId;
    } else {
      const dir = projectTranscriptDir(claudePid);
      if (!dir) return none;
      const picked = liveTranscriptTail(dir);
      if (!picked) return none;
      raw = picked.raw;
      file = join(dir, picked.file);
    }

    const msgs: any[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        if (j.type === "assistant" || j.type === "user") msgs.push(j);
      } catch { /* a truncated first line is normal when tailing */ }
    }
    if (!msgs.length) return none;

    const last = msgs[msgs.length - 1];
    const lastAt = last.timestamp ? Date.parse(last.timestamp) : null;

    // A tool call with no result after it is work in flight. A finished
    // assistant message is a turn that has ended.
    const lastAssistant = [...msgs].reverse().find((m) => m.type === "assistant");
    const content = lastAssistant?.message?.content;
    const toolUse = Array.isArray(content) ? content.filter((c: any) => c.type === "tool_use") : [];
    const working = last.type === "assistant" ? toolUse.length > 0 : true;

    const doing = toolUse.length
      ? toolUse.map((t: any) => t.name).join(", ")
      : last.type === "user"
        ? "waiting on a tool result"
        : null;

    // Same rule as usageFromLines(): no usage on the tail is UNKNOWN, not a
    // reading of zero. Re-parses the same raw text rather than reusing `msgs`
    // above so the pure extraction stays the single source of truth for what
    // counts as "no usage" — duplicating the parse is cheap against 40 lines.
    const contextK = usageFromLines(raw.split("\n")) ?? null;

    return { working, doing, contextK, lastAt, file };
  } catch {
    return none;
  }
}

interface OverrideReading {
  pct: number | undefined;
  source: "session env" | "settings.json";
}
const overridePctCache = new Map<string, { at: number; reading: OverrideReading | undefined }>();

/**
 * `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, read from where it actually governs the
 * running session — its own process environment — falling back to the
 * config file a fresh process would inherit it from. Cached for a minute per
 * pid: `ps -E` is not free to run every 20-second tick for every managed
 * session, and this value does not change inside a running process.
 */
function readOverridePct(pid: string | null): OverrideReading | undefined {
  const key = pid ?? "no-pid";
  const cached = overridePctCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached.reading;

  let reading: OverrideReading | undefined;
  if (pid) {
    try {
      // macOS `ps -E` appends the process environment after the command.
      const out = execFileSync("/bin/ps", ["-E", "-p", pid, "-o", "command="], {
        encoding: "utf8",
        timeout: 4_000,
      });
      const m = out.match(/CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=(\d+)/);
      if (m) reading = { pct: Number(m[1]), source: "session env" };
    } catch { /* process gone, or ps refused — fall through to the config file */ }
  }
  if (!reading) {
    try {
      const settings = JSON.parse(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8"));
      const v = settings?.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
      if (v !== undefined && v !== null && v !== "") reading = { pct: Number(v), source: "settings.json" };
    } catch { /* no settings file, or unreadable — assumed default applies */ }
  }
  overridePctCache.set(key, { at: Date.now(), reading });
  return reading;
}

type TranscriptCompaction = { measured: ReturnType<typeof measuredCompactK>; model: string | undefined };
const measuredCompactCache = new Map<string, { mtime: number; result: TranscriptCompaction }>();

/** Window classes tell a ~200-270k window apart from a 1M one by where it compacted. */
const SMALL_WINDOW_MAX_K = 300;
function windowClass(k: number): "small" | "large" {
  return k <= SMALL_WINDOW_MAX_K ? "small" : "large";
}

/** The model named by the newest assistant entry in a transcript tail. */
export function transcriptModel(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.includes('"model"')) continue;
    try {
      const j = JSON.parse(l);
      if (j.type === "assistant" && typeof j.message?.model === "string") return j.message.model;
    } catch { /* truncated line */ }
  }
  return undefined;
}

/**
 * The last `n` lines of a file via ONE bounded backwards read (at most
 * `maxBytes`), never the whole file and never a child process. Transcripts
 * reach 100 MB; `tail -n 200` on lines of MB each (tool results) handed the
 * event loop tens of MB to split and parse and blocked it for seconds. The
 * first line of a window that does not start at byte 0 is partial and dropped.
 */
export function readTailLines(file: string, n: number, maxBytes = 2 * 1024 * 1024): string[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const r = readSync(fd, buf, got, buf.length - got, start + got);
      if (r <= 0) break;
      got += r;
    }
    const lines = buf.subarray(0, got).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return lines.slice(-n);
  } finally {
    closeSync(fd);
  }
}

/**
 * One transcript's auto-compactions plus its model (read from the transcript
 * metadata). Reads a tail of the file, cached by mtime.
 */
function transcriptCompaction(file: string): TranscriptCompaction | undefined {
  let mtime: number;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
  const cached = measuredCompactCache.get(file);
  if (cached && cached.mtime === mtime) return cached.result;

  let lines: string[] = [];
  try {
    lines = readTailLines(file, 500, 8 * 1024 * 1024);
  } catch { /* file raced a delete, or tail refused */ }
  const result = { measured: measuredCompactK(lines), model: transcriptModel(lines) };
  measuredCompactCache.set(file, { mtime, result });
  return result;
}

/** measuredCompactK for ONE session's own transcript; automatic compactions only. */
export function measuredCompactForTranscript(file: string): ReturnType<typeof measuredCompactK> {
  return transcriptCompaction(file)?.measured;
}

/**
 * The measured compaction point for THIS session, in order of authority:
 *  (a) this session's own auto-compactions;
 *  (b) else auto-compactions of other transcripts in the project, but only
 *      those with the same model and the same window class (a 259k event from
 *      a smaller-window session must never pull a 1M session's trigger down);
 *      manual /compact is excluded by measuredCompactK;
 *  (c) else undefined (caller falls back to the settings override).
 * `source` names which of these answered. The 40 newest files bound the work.
 */
export function measuredCompactForProject(
  file: string,
  windowK = 1000,
): (NonNullable<ReturnType<typeof measuredCompactK>> & { source: "own" | "project" }) | undefined {
  const own = transcriptCompaction(file);
  if (own?.measured) return { ...own.measured, source: "own" };

  const dir = dirname(file);
  let files: string[] = [];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => join(dir, f))
      .filter((f) => f !== file)
      .map((f) => ({ f, t: (() => { try { return statSync(f).mtimeMs; } catch { return 0; } })() }))
      .sort((a, b) => b.t - a.t)
      .slice(0, 40)
      .map((x) => x.f);
  } catch { /* directory gone */ }
  const wantClass = windowClass(windowK);
  const all: { at: string; preTokens: number }[] = [];
  for (const f of files) {
    const r = transcriptCompaction(f);
    if (!r?.measured) continue;
    if (own?.model && r.model && r.model !== own.model) continue;
    all.push(...r.measured.events.filter((e) => windowClass(e.preTokens / 1000) === wantClass));
  }
  if (!all.length) return undefined;
  all.sort((a, b) => a.preTokens - b.preTokens);
  return { k: Math.round(all[0].preTokens / 1000), events: all.slice(0, 3), source: "project" };
}

/**
 * The compaction point to plan a session's handover around, and a one-line
 * account of where that number came from — printed in `status` and in the
 * per-tick log line, because a number nobody can trace back to a source is a
 * number nobody can debug when it is wrong again.
 */
export function compactionReading(
  m: ManagedSession,
  pid: string | null,
  file: string | null | undefined,
  overridePct?: number | null,
): { effectiveK: number; label: string } {
  const windowK = m.contextWindowK ?? 1000;
  const measured = file ? measuredCompactForProject(file, windowK) : undefined;
  // `undefined` reads the real override (live path); a test passes a number to
  // pin it, or null to pin "no override" without touching settings.json.
  const override = overridePct === undefined ? readOverridePct(pid) : overridePct === null ? undefined : { pct: overridePct, source: "test" };
  const effectiveK = effectiveCompactK({ windowK, overridePct: override?.pct, measuredK: measured?.k });

  let label: string;
  const configuredK = effectiveCompactK({ windowK, overridePct: override?.pct });
  if (measured && measured.k > configuredK) {
    const src = override ? `${override.source} override=${override.pct}` : `assumed ${ASSUMED_OVERRIDE_PCT}`;
    label = `${src}; measured ${measured.k.toLocaleString("en-US")}k is stale-high and ignored`;
  } else if (measured) {
    const vals = measured.events.map((e) => e.preTokens.toLocaleString("en-US")).join(" / ");
    label = `measured: min of ${measured.events.length} event${measured.events.length > 1 ? "s" : ""} ${vals} ${measured.source === "own" ? "in this session" : "across this project's same-model, same-window transcripts"}`;
    // A small-window transcript in a large-window project used to be trusted
    // as the trigger here: live 2026-11-28, Capgemini (1M window) read its
    // trigger as ~259k from one 258,845-token event and asked for handovers
    // every ~6 minutes all afternoon. The windowClass filter above is a
    // coarse guard (SMALL_WINDOW_MAX_K = 300); this is the precise one: an
    // event below half of THIS session's known window cannot be its trigger,
    // whatever class bucket it landed in. Dropping it re-derives effectiveK
    // from the configured/assumed value rather than trusting the outlier.
    const kept = measured.events.filter((e) => e.preTokens >= windowK * 500);
    if (kept.length < measured.events.length) {
      label += ` — dropped ${measured.events.length - kept.length} event${measured.events.length - kept.length > 1 ? "s" : ""} far below this session's ${windowK.toLocaleString("en-US")}k window (under half of it, so not a compaction of this session)`;
      if (!kept.length) {
        const configured = effectiveCompactK({ windowK, overridePct: override?.pct });
        label += `; trigger from ${override ? `${override.source} override=${override.pct}` : `assumed ${ASSUMED_OVERRIDE_PCT}`} instead`;
        return { effectiveK: configured, label };
      }
      // Partial drop: re-derive the trigger from the kept events only, so a
      // surviving outlier cannot set the number (effectiveCompactK still
      // trusts measurements downwards only).
      const keptK = Math.round(Math.min(...kept.map((e) => e.preTokens)) / 1000);
      return { effectiveK: effectiveCompactK({ windowK, overridePct: override?.pct, measuredK: keptK }), label };
    }
  } else if (override) {
    label = `${override.source} override=${override.pct}`;
  } else {
    label = `assumed ${ASSUMED_OVERRIDE_PCT}, no history, no override`;
  }
  return { effectiveK, label };
}

/**
 * The status line, assembled from the sources in order of authority.
 *
 * The transcript first, because it is the session's own record: the tool by
 * name, the context from real usage, the time of the last entry. The process
 * table second, for the one thing it settles — whether this is a session at
 * all. The screen last and only for the goal marker, which exists nowhere else.
 *
 * Each line says where it came from. That is not decoration: the pane readings
 * have been wrong for ninety minutes at a stretch, and a reader who cannot tell
 * which number came from the transcript and which was scraped off a status bar
 * cannot tell which one to doubt.
 */
function fmtAge(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 90 ? `${s}s` : `${Math.round(s / 60)} min`;
}

async function liveReading(sessionId: string, idleSec: number, m?: ManagedSession): Promise<string> {
  const snap = (await discoverLiveSessions()).find((s) => s.id === sessionId);
  const proc = snap?.tty ? processReading(snap.tty) : { isSession: false, pid: null };

  if (!proc.isSession) {
    return "  no session process on that pane — it is a bare shell, or the session has exited";
  }

  const uuid = proc.uuid ?? snap?.attachUuid;
  const t: ReturnType<typeof transcriptReading> = proc.pid
    ? transcriptReading(proc.pid, uuid)
    : { working: null, doing: null, contextK: null, lastAt: null };
  const out: string[] = [];

  if (t.lastAt !== null) {
    const agoSec = Math.round((Date.now() - t.lastAt) / 1000);
    out.push(
      `  ${t.working ? "working" : "idle"} · last transcript entry ${agoSec < 90 ? `${agoSec}s` : `${Math.round(agoSec / 60)} min`} ago` +
        (t.doing ? ` · ${t.doing}` : ""),
    );
    if (t.file) {
      let age = "";
      try { age = `, written ${fmtAge(Date.now() - statSync(t.file).mtimeMs)} ago`; } catch { /* gone */ }
      out.push(`  transcript ${t.file}${age}`);
    }
    if (t.contextK !== null) {
      out.push(`  context ${t.contextK}k tokens (from the transcript's own usage, not the status bar)`);
      // The trigger, fill rate and ETA are only meaningful alongside a
      // session's own margin, so all three are printed together and only
      // when a managed session (`m`) is available to supply it.
      if (m) {
        const { effectiveK, label } = compactionReading(m, proc.pid, t.file);
        const marginK = resolvedMarginK(m);
        const warmUpK = Math.round(effectiveK - marginK);
        out.push(`  compaction trigger ≈${Math.round(effectiveK)}k (${label})`);
        const slope = contextSlope(m.contextSamples ?? []);
        if (slope.kPerMin === undefined) {
          out.push(`  filling rate unknown (not enough recent readings) · handover from ${warmUpK}k`);
        } else {
          const eta = slope.minutesTo(warmUpK);
          out.push(
            `  filling ~${slope.kPerMin >= 0 ? "" : "-"}${Math.abs(Math.round(slope.kPerMin))}k/min` +
              (eta === undefined
                ? ` · handover from ${warmUpK}k (not approaching it)`
                : ` · ~${Math.round(eta)} min to handover at ${warmUpK}k`),
          );
        }
      }
    }
  } else {
    out.push(`  a session is running, but its transcript could not be read — falling back to the screen`);
  }

  const content = await readPane(sessionId);
  if (GOAL_ACTIVE.test(content)) {
    out.push(`  goal marker present on screen (a proxy — it lingers after a goal is met)`);
  }
  out.push(`  pane unchanged for ${idleSec}s`);
  return out.join("\n");
}

/**
 * What the session appears to be doing, right now, read fresh.
 *
 * EVERYTHING HERE IS A READING AND IS LABELLED AS ONE. The goal marker is
 * scraped off a status line and has been wrong by ninety minutes; "busy" is
 * inferred from a spinner. The point is not to be authoritative — it is that
 * asking the manager what is going on should not require going and looking, and
 * a reading you know is a reading beats no reading at all.
 */
function paneReading(content: string): string {
  if (!content) return "  the pane could not be read";

  const lines = content.split("\n").map((l) => l.trimEnd());
  const marker = GOAL_ACTIVE.test(content);
  // Two formats appear depending on the status line in use: "81% context used"
  // and "Context: 730K / 1000K". Reading only the first reported nothing at all
  // on a session using the second, which looks exactly like a session with no
  // context reading rather than a reader that cannot see this one.
  const ctx =
    content.match(/(\d{1,3})%\s*context\s*used/i)?.[1] ??
    (() => {
      const m = content.match(/Context:\s*([\d.]+)K\s*\/\s*([\d.]+)K/i);
      return m ? String(Math.round((Number(m[1]) / Number(m[2])) * 100)) : undefined;
    })();
  const busy = /·\s*↓|tokens\)|esc to interrupt|✻|✽/i.test(content);

  /**
   * What it is doing — taken from the STRUCTURE, not from guessing at prose.
   *
   * Three attempts failed before this one, each a filter over "which line looks
   * like real output": a blocklist of chrome (missed two entries), then a
   * word-count test (settled on a "Use /clear to start fresh" tip and reported
   * it as the session's activity for minutes on end). Both were proxies for a
   * question the terminal already answers explicitly.
   *
   * Looking at an actual pane settles it. Tool invocations are marked with a
   * bullet and name what is running. The activity line carries the elapsed time
   * and the tokens drawn. Those are the two facts worth having, they are
   * identifiable by their own markers rather than by their wording, and the tip
   * banner that fooled the last version shares a prefix with real output but
   * carries neither marker.
   */
  const doing = lines.filter((l) => /^\s*⏺/.test(l)).slice(-1)[0]?.replace(/^\s*⏺\s*/, "");
  const activity = content.match(/([A-Za-z]+…)\s*\(([^)]*)\)/);
  const elapsed = activity?.[2];

  const parts = [
    `  looks ${busy ? "busy" : "idle"}`,
    ctx ? `context ${ctx}%` : null,
    // The elapsed time is the number that tells you whether to worry. A session
    // ninety minutes into one turn is either deep in something or stuck, and
    // both are worth knowing; neither is visible from "busy".
    elapsed ? `on this turn ${elapsed.replace(/\s*·\s*/g, ", ")}` : null,
    `goal marker ${marker ? "present" : "absent"}${marker ? " (a proxy — it lingers after a goal is met)" : ""}`,
  ].filter(Boolean);

  return `  ${parts.join(" · ")}${doing ? `\n  doing: ${doing.trim().slice(0, 110)}` : ""}`;
}

/**
 * Collapse text to a single line, for anything about to be TYPED at a prompt.
 *
 * At a prompt a newline is the submit key, so a multi-line objective does not
 * arrive as a long goal — it arrives as a short one, followed by its own
 * remainder as a second, contextless prompt, and the session acts on both. The
 * damage is silent: what was sent looks right in the state file and wrong only
 * on screen.
 *
 * Applied at the point text becomes keystrokes rather than at each point text
 * is set, so it covers every route in — shell heredoc, MCP call, appended
 * text, operator notes — including the ones added later.
 */
export function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/**
 * When a change to the objective actually reaches the session.
 *
 * Printed because the answer is "not yet", and that has already been misread as
 * the change having failed. Editing an objective types nothing at the session;
 * it changes what the NEXT arming says, and arming waits for the session to
 * stop. Saying so costs one line and removes the whole question.
 */
function landsWhen(m: ManagedSession): string {
  if (m.paused) return "  The manager is paused — nothing is armed until you resume it.";
  return (
    "  This arms on the next tick — every ask is now, and a line typed at a\n" +
    "  session mid-turn queues at the turn boundary and interrupts nothing."
  );
}

/**
 * Standing rules: how to work, written once, typed at every arming.
 *
 * WHY THIS IS NOT PART OF THE OBJECTIVE. The objective is re-typed verbatim on
 * every arming, so for a long time it was the only thing that survived — and
 * that made it the only place to put a rule you wanted obeyed all night. The
 * result was an operator hand-writing the same paragraph into every goal, for
 * every project: bound your waits, report when you start an item and when you
 * finish, one commit per item, never send the quit keystroke, bring the app to
 * the front before looking at it, put test files here. Two thirds of a goal
 * that was supposed to say "work through this list".
 *
 * That cost never announced itself. Nothing failed; a person just retyped
 * knowledge the machine already had, and any line they forgot that night was a
 * rule that silently did not apply. So the rules live in one file, apply to
 * every managed session, and the objective goes back to being the task.
 *
 * A FILE RATHER THAN A CLI FIELD, deliberately: these are read and edited far
 * more often than they are written, and a paragraph is easier to revise in an
 * editor than to re-type through a shell. `manage rules` prints the path.
 */
const RULES_FILE = join(homedir(), ".aibroker", "manage-rules.txt");

/**
 * The standing rules, or "" when none are set. Never throws.
 *
 * A file whose first line is `@` followed by a path is a POINTER, and the rules
 * are read from there instead. That exists so the text can have one owner: the
 * same rules belong in the working repository, where they are version
 * controlled, reviewed with the code and read by sessions nobody is managing —
 * and copying them here as well would be two places holding one piece of
 * knowledge, which is a certainty of drift rather than a risk of it. Point at
 * the repository's copy and an edit there is in force at the next arming.
 *
 * One level of indirection only. A pointer to a pointer is a loop waiting to
 * be written, and nothing here is worth that.
 */
export function readStandingRules(path = RULES_FILE): string {
  try {
    if (!existsSync(path)) return "";
    const raw = readFileSync(path, "utf8");
    const target = raw.trim().match(/^@\s*(\S.*)$/m);
    if (target) {
      const p = expandHome(target[1].trim());
      return existsSync(p) ? oneLine(readFileSync(p, "utf8")) : "";
    }
    return oneLine(raw);
  } catch {
    return "";
  }
}

/** Where the rules are read from, for saying so out loud. */
export function standingRulesSource(path = RULES_FILE): string {
  try {
    if (!existsSync(path)) return path;
    const target = readFileSync(path, "utf8").trim().match(/^@\s*(\S.*)$/m);
    return target ? target[1].trim() : foldHome(path);
  } catch {
    return path;
  }
}

/**
 * A path with the home directory folded back to `~`, and the reverse.
 *
 * The pointer is written by a machine and read by a person, and an absolute
 * path carries the account name of whoever ran the command. That is nobody's
 * business in a file that may be copied to another machine, pasted into a bug
 * report or checked in by accident — and the same rules file on two machines
 * should not need two different pointers.
 */
export function foldHome(p: string, home = homedir()): string {
  return p === home ? "~" : p.startsWith(`${home}/`) ? `~/${p.slice(home.length + 1)}` : p;
}

export function expandHome(p: string, home = homedir()): string {
  return p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p;
}

/** Write the standing rules. Passing empty text removes them. */
export function writeStandingRules(text: string, path = RULES_FILE): void {
  const body = text.trim();
  if (!body) {
    try { if (existsSync(path)) unlinkSync(path); } catch { /* nothing to remove */ }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body.endsWith("\n") ? body : `${body}\n`);
}

/**
 * The most a goal may be, in characters.
 *
 * Measured, not guessed: the receiving prompt answers "Goal condition is
 * limited to 4000 characters" and rejects the whole thing. It cost an evening
 * of armings that reported "typed, but the words never appeared" — true, and
 * silent about the reason. Kept under the real limit so a rules file that grows
 * by a sentence does not walk back over it.
 */
const GOAL_MAX_CHARS = 3800;

/**
 * The most a LINE TYPED AT A SESSION may be, in characters.
 *
 * Measured twice: above roughly 300 characters the prompt turns the typed
 * `/goal` into a pasted attachment, Enter never submits it, and the text sits
 * in the operator's input line while the log says "armed". Only a short line
 * arms. Everything long goes to a brief file the line points at (see
 * {@link buildGoalLine}); 250 leaves headroom under the measured point.
 */
const GOAL_LINE_MAX_CHARS = 250;

/** Where per-session briefs are written. */
const BRIEF_DIR = join(homedir(), ".aibroker", "manage-briefs");

/** `/goal` plus whichever of the given bits are non-empty, one line, no doubled spaces. */
function assembleGoalLine(agentish: string, objective: string, rulesPointer: string, screenGrant: string): string {
  const bits = [agentish, objective, rulesPointer, screenGrant].filter((s) => s.length > 0);
  return oneLine(`/goal ${bits.join(" ")}`);
}

/** Cut `s` to at most `max` characters, breaking at a word and marking the cut. */
function truncateAtWord(s: string, max: number): string {
  if (max <= 0) return "…";
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${lastSpace > 0 ? cut.slice(0, lastSpace) : cut}…`;
}

/**
 * The fitted goal line, and the (possibly shortened) objective that ended up
 * in it — the latter is what a caller must use to verify the arming landed,
 * since the fragment it waits for has to be a real substring of what was
 * actually typed.
 *
 * Shrinks in the order a reader can spare things: the AG2 header first (it
 * says nothing the session doesn't already know after its first arming), then
 * the rules pointer down to its shortest form, then the screen grant down to
 * just the time, and only as a last resort the objective itself — which is
 * the one thing nobody asked to have shortened, so it is never dropped
 * entirely, only trimmed at a word boundary.
 */
function fitGoal(
  parts: { objective: string; agentish: string; rulesPointer: string; screenGrant?: string },
  max: number,
): { line: string; objective: string } {
  const { objective } = parts;
  const agentish = parts.agentish;
  let rulesPointer = parts.rulesPointer;
  let screenGrant = parts.screenGrant ?? "";

  let line = assembleGoalLine(agentish, objective, rulesPointer, screenGrant);
  if (line.length <= max) return { line, objective };

  line = assembleGoalLine("", objective, rulesPointer, screenGrant);
  if (line.length <= max) return { line, objective };

  if (rulesPointer) {
    rulesPointer = "Rules: read ~/.aibroker/manage-rules.txt first.";
    line = assembleGoalLine("", objective, rulesPointer, screenGrant);
    if (line.length <= max) return { line, objective };
  }

  if (screenGrant) {
    const time = screenGrant.match(/until\s+(\d{1,2}:\d{2})/i)?.[1];
    if (time) screenGrant = `Screen: yours until ${time}.`;
    line = assembleGoalLine("", objective, rulesPointer, screenGrant);
    if (line.length <= max) return { line, objective };
  }

  const overhead = assembleGoalLine("", "", rulesPointer, screenGrant).length;
  const fittedObjective = truncateAtWord(objective, max - overhead - 1);
  return { line: assembleGoalLine("", fittedObjective, rulesPointer, screenGrant), objective: fittedObjective };
}

/**
 * Pure wrapper around {@link fitGoal} for callers that only want the line —
 * pinned by test/manage-goal-line-fit.test.ts so the shrink order above
 * cannot drift without a failing test.
 */
export function fitGoalLine(
  parts: { objective: string; agentish: string; rulesPointer: string; screenGrant?: string },
  max: number,
): string {
  return fitGoal(parts, max).line;
}

/**
 * `until 08:00` — an END, rather than a length.
 *
 * The two are not interchangeable in use, even though either can be converted
 * into the other. A person deciding at midnight says "until eight" because
 * eight is when they will be back; working out that this is seven and three
 * quarter hours is arithmetic done at the exact moment somebody is too tired to
 * do it, and a slip lands as a permission that ends in the dark.
 *
 * Reads the NEXT time the clock shows that hour, so "until 08:00" said at
 * midnight means this morning and said at nine means tomorrow. Returns null
 * when no such phrase is there, which is most of the time.
 */
export function parseUntilClock(text: string, now: Date = new Date()): number | null {
  const m = text.match(/\b(?:until|till|til)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (!m) return null;

  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const half = (m[3] ?? "").toLowerCase();
  if (hour > 23 || minute > 59) return null;
  if (half === "pm" && hour < 12) hour += 12;
  if (half === "am" && hour === 12) hour = 0;

  const target = new Date(now);
  target.setHours(hour, minute, 0, 0);
  // Already gone today means they mean tomorrow — the usual case for a night.
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return target.getTime();
}

/** Sensible default when a shift names no length. Long enough to be worth arming. */
const SHIFT_DEFAULT_HOURS = 8;
/** Nobody should be able to hand over a machine for longer than a day by accident. */
const SHIFT_MAX_HOURS = 24;

/**
 * Read a shift request out of a sentence.
 *
 * Deliberately forgiving about wording and strict about values: the caller is a
 * model turning "you are free to work on the issues for eight hours with your
 * controls, two workers at most" into an action, and the failure to avoid is a
 * shift that silently lasts a different length than the one that was said.
 */
export function parseShift(
  text: string,
  now: Date = new Date(),
): { hours: number; visual: boolean; workers: number } {
  const t = text.toLowerCase();
  // An end time beats a length, because somebody who said both meant the end.
  const endsAt = parseUntilClock(t, now);
  const h = t.match(/(\d+(?:[.,]\d+)?)\s*(h\b|hours?|hrs?)/);
  const m = t.match(/(\d+)\s*(m\b|minutes?|mins?)/);
  const hours = endsAt !== null
    ? (endsAt - now.getTime()) / 3_600_000
    : h ? Number(h[1].replace(",", ".")) : m ? Number(m[1]) / 60 : SHIFT_DEFAULT_HOURS;

  // The screen is withheld unless it was actually offered. A shift that grants
  // the pointer because nobody said not to is the wrong way round.
  const visual = /\b(your controls|with controls|visual|you have the screen|screen is yours)\b/.test(t)
    && !/\b(no screen|without the screen|not visual|headless|screen is mine|i need the screen)\b/.test(t);

  const w = t.match(/(\d+)\s*(workers?|sessions?|in parallel)|(?:max(?:imum)?|up to)\s*(?:of\s*)?(\d+)/);
  const workers = w ? Number(w[1] ?? w[3]) : 1;

  return {
    hours: Math.min(SHIFT_MAX_HOURS, Math.max(0.25, hours)),
    visual,
    workers: Math.min(8, Math.max(1, workers)),
  };
}

// ── self-supervision: one call from the session itself ───────────────────────

/** "self" or omitted means the caller's own session; anything else is taken as given. */
export function resolveManageTarget(session: string | undefined, callerId: string | undefined): string | null {
  const s = (session ?? "").trim();
  return !s || /^(self|yourself|myself|me|this|here)$/i.test(s) ? (callerId ?? null) : s;
}

/** Put goal / until / every on a managed entry; the screen is never granted by supervise. */
export function applySupervise(m: ManagedSession, goal: string, until: number | null, every: number | null): void {
  if (goal) {
    m.objective = goal;
    m.pending = [];
    m.lastRearmAt = 0;
    delete m.queuedArmAt;
  }
  if (every !== null) m.nudgeEveryMin = every;
  if (until !== null) m.shift = { until, workers: 1, visual: false, startedAt: Date.now(), plain: true };
  m.paused = false;
  note(m, `supervise: until ${until !== null ? hhmm(until) : "open-ended"}, nudge every ${m.nudgeEveryMin ?? "-"} min`);
}

/**
 * Change the standing objective on a managed entry.
 *
 * EVERY ask for arming is now (2026-10-17 14:48), and a changed objective is
 * an ask: the new text must reach the session, not whenever the lapse timer
 * next gets around to it, but on the very next tick. `0` is the sentinel the
 * arm gates read as "arm now" — idle or queued behind a running turn, which
 * is safe because a queued line lands at the turn boundary and interrupts
 * nothing.
 */
export function setObjective(m: ManagedSession, objective: string): void {
  m.objective = objective;
  m.lastRearmAt = 0;
  delete m.queuedArmAt;
}

/**
 * Queue an operator instruction, and demand the arming that delivers it.
 *
 * The queue only goes out with an arming, so an instruction that did not
 * demand one waited for the lapse timer — an arming that had nothing to do
 * with what the operator just said, and one they may wait the better part of
 * an hour for. Every ask is now: the instruction rides out on the next tick.
 */
export function queueInstruction(m: ManagedSession, instruction: string): void {
  m.pending.push(instruction);
  m.lastRearmAt = 0;
  delete m.queuedArmAt;
}

// ── only the operator ends or shortens a goal ────────────────────────────────

export const AGENT_REFUSAL =
  'refused: ending, pausing or shortening a goal needs the operator to have said so to THIS session in the last 10 minutes — ask them in plain words (e.g. "unarm <session>"), then retry; or run it from your own terminal';
const PROMPT_TTL_MS = 10 * 60_000;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const promptDir = () => join(homedir(), ".aibroker", "operator-prompts");

/** Written by hooks/operator-manage-token.mjs for every prompt the human typed. */
export function writeOperatorPrompt(callerId: string, now = Date.now()): void {
  mkdirSync(promptDir(), { recursive: true, mode: 0o700 });
  writeFileSync(join(promptDir(), `${slug(callerId)}.json`), JSON.stringify({ at: now }), { mode: 0o600 });
}

/** True when a human prompt reached one of the caller's identities within the TTL (uuid prefixes match from 8 chars). */
export function hasFreshOperatorPrompt(callerIds: string[], now: number): boolean {
  const ids = callerIds.map(slug).filter(Boolean);
  let files: string[] = [];
  try { files = readdirSync(promptDir()); } catch { return false; }
  for (const f of files) {
    const key = f.replace(/\.json$/, "");
    if (!ids.some((id) => id === key || (Math.min(id.length, key.length) >= 8 && (id.startsWith(key) || key.startsWith(id))))) continue;
    try {
      const at = (JSON.parse(readFileSync(join(promptDir(), f), "utf8")) as { at?: number }).at;
      if (typeof at === "number" && now - at < PROMPT_TTL_MS && at <= now + 60_000) return true;
    } catch { /* unreadable marker */ }
  }
  return false;
}

/**
 * Agents cannot end or shorten a goal on their own say-so. Returns the refusal,
 * or null when the call may go ahead. `operator` is set only by the CLI
 * (outside any agent environment); otherwise the CALLING session must have
 * received a human-typed prompt within the last 10 minutes (the prompt hook
 * records it; the target may be the caller or any named session).
 * ponytail: a process that writes the daemon socket directly can still claim
 * `operator`; the socket is local-user trust, tighten with a peer credential.
 */
export async function refuseAgentManage(
  sessionIdOrName: string,
  rawArg: string,
  opts: { until?: string },
  operator: boolean,
  now = Date.now(),
  callerIds: string[] = [],
): Promise<string | null> {
  if (operator) return null;
  const arg = rawArg.trim().toLowerCase();
  const resolved = await resolveSession(sessionIdOrName);
  const cur = resolved ? state[resolved.sessionId]?.shift?.until : undefined;

  const ending =
    /^(off|stop)$/.test(arg) ? "off" :
    arg === "pause" ? "pause" :
    /^shift\s+(off|stop|end|stand down)\b/.test(arg) ? "shift-off" : null;
  if (ending) return hasFreshOperatorPrompt(callerIds, now) ? null : AGENT_REFUSAL;

  const shift = arg.match(/^shift\b\s*([\s\S]*)$/);
  const next = shift ? now + parseShift(shift[1], new Date(now)).hours * 3_600_000 : opts.until ? parseUntilSpec(opts.until, new Date(now)) : null;
  // Minute precision: the same clock time is not a shortening because of float/ms drift.
  const minute = (t: number) => Math.floor(t / 60_000);
  return next !== null && cur !== undefined && cur > now && minute(next) < minute(cur) ? AGENT_REFUSAL : null;
}

/** "08:00", "until 8pm", "8h", "90m" → epoch ms; null when it reads as none of these. */
export function parseUntilSpec(spec: string, now: Date = new Date()): number | null {
  const t = spec.trim().toLowerCase();
  if (/^\d{1,2}(:\d{2})?\s*(am|pm)?$/.test(t)) return parseUntilClock(`until ${t}`, now);
  if (/^(until|till|til)\s/.test(t)) return parseUntilClock(t, now);
  const d = t.match(/^(?:for\s+)?(\d+(?:[.,]\d+)?)\s*(h|hr|hrs|hours?|m|min|mins|minutes?)$/);
  if (!d) return null;
  const n = Number(d[1].replace(",", "."));
  const ms = n * (/^h/.test(d[2]) ? 3_600_000 : 60_000);
  return now.getTime() + Math.min(ms, SHIFT_MAX_HOURS * 3_600_000);
}

const NUDGE_EVERY_MIN = 5;
const NUDGE_EVERY_MAX = 480;

/** Minutes between idle nudges: 30, "30", "30m", "1h". Null outside 5..480. */
export function parseEveryMin(v: string | number | undefined): number | null {
  const t = String(v ?? "").trim().toLowerCase();
  const m = t.match(/^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?|m|min|mins|minutes?)?$/);
  if (!m) return null;
  const n = Math.round(Number(m[1]) * (m[2] && m[2].startsWith("h") ? 60 : 1));
  return n >= NUDGE_EVERY_MIN && n <= NUDGE_EVERY_MAX ? n : null;
}

/** When the next nudge (with `every`) or the ~46-50 min lapse re-arm falls due. */
export function nextDueAt(m: ManagedSession, lastReplyAt: number | null = null): number | null {
  if (m.paused) return null;
  if (m.nudgeEveryMin) {
    return Math.max(m.lastChangeAt, m.lastNudgeAt ?? 0, m.lastRearmAt, lastReplyAt ?? 0) + m.nudgeEveryMin * 60_000;
  }
  return m.lastRearmAt + GOAL_MAX_AGE_MS;
}

/**
 * Should a short "continue the goal" line be typed now? Only for a session
 * with an `every` interval whose goal marker is still shown (a missing marker
 * is the full re-arm, handled by reasonToArm), idle for that long, with an
 * EMPTY input line — text there is somebody's, same rule as pointer-guard.
 * The caller has already ruled out a busy session.
 */
export function nudgeDue(m: ManagedSession, content: string, now: number, lastReplyAt: number | null = null): boolean {
  if (!m.nudgeEveryMin || m.paused || shiftOver(m, now)) return false;
  if (!GOAL_ACTIVE.test(content)) return false;
  if (!hubHasControl(m) && promptUnsentText(content) !== null) return false;
  if (QUEUED_HINT_RE.test(content.split("\n").slice(-8).join("\n"))) return false;
  const due = nextDueAt(m, lastReplyAt);
  return due !== null && now >= due;
}

/**
 * Cooldown for the "turn ended with nothing running" nudge. A session with a
 * brief interval (`every`) is nudged on THAT interval, counted from its last
 * reply / change / nudge / arm; only a session without one keeps the 3-minute
 * cooldown. (2026-12-05: PAI, 45-min brief, was nudged every 3 min because
 * this branch ignored the interval.)
 */
export function stopNudgeDue(m: ManagedSession, now: number, lastReplyAt: number | null): boolean {
  if (m.nudgeEveryMin) return now >= (nextDueAt(m, lastReplyAt) ?? Infinity);
  return now - (m.lastNudgeAt ?? 0) >= STOP_NUDGE_COOLDOWN_MS;
}

export const NUDGE_TEXT = "Continue working toward your standing goal.";

/**
 * The API-retry banner, seen live 2026-10-17 14:50:
 *
 *   Goal still active · the API was unavailable or the connection dropped ·
 *   retrying in 1 min (1/3) · send a message to retry now
 *
 * Claude Code retries three times, then gives up — and the goal sits frozen
 * over a session that is not working but sleeping between retries. The banner
 * itself offers the way out — any message retries now — so the manager takes
 * it: one minimal continue per minute, for as long as the banner lasts,
 * deterministically and with no cap, because a stretch of API trouble can
 * outlast any count.
 */
export const API_RETRY =
  /the API was unavailable or the connection dropped|retrying in \d+ min \(\d+\/3\)/;

/** At most one retry-breaking message per minute while the banner persists. */
export const API_RETRY_EVERY_MS = 60_000;

/** The history note about the banner dedups; the nudge itself is 1/60s, not the note. */
const API_RETRY_NOTE_EVERY_MS = 5 * 60_000;

export const API_RETRY_TEXT = "Continue now — the API is back. Pick the turn up where it dropped.";

/**
 * Type the retry-breaking continue when this pane shows the banner and a
 * minute has passed since the last one. Never over text sitting unsent on the
 * input line (skip silently; the next tick tries again), never while paused,
 * never past a shift's end — the banner is not a reason to restart a
 * stood-down session. Returns true when a line went out.
 *
 * The tick calls it before the busy gate: the retry wait IS the busy state
 * here, and typing mid-turn is safe because the line queues at the turn
 * boundary. `type` is injectable so the caller's exact behavior is testable
 * without a terminal; the tick passes nothing and gets the real one.
 */
export function apiRetryNudge(
  m: ManagedSession,
  content: string,
  now: number,
  type: (sessionId: string, text: string) => unknown = typeIntoSession,
  ctrlU: (sessionId: string) => unknown = sendControlU,
): boolean {
  if (m.paused || shiftOver(m, now)) return false;
  if (!API_RETRY.test(content)) return false;
  const onLine = promptUnsentText(content);
  if (onLine !== null && !hubHasControl(m)) return false;
  if (now - (m.lastApiRetryAt ?? 0) < API_RETRY_EVERY_MS) return false;
  if (onLine !== null) {
    note(m, `API retry: typed over input-line text "${onLine.slice(0, 80)}" (${onLine.length} chars) after Ctrl-U`);
    // Same transport, sent in order: the Ctrl-U keystroke goes out before the typed line.
    void Promise.resolve(ctrlU(m.sessionId)).then(() => type(m.sessionId, API_RETRY_TEXT));
  } else {
    type(m.sessionId, API_RETRY_TEXT);
  }
  m.lastApiRetryAt = now;
  if (!m.apiRetryNotedAt || now - m.apiRetryNotedAt >= API_RETRY_NOTE_EVERY_MS) {
    note(m, "API-retry banner on the pane — typed a continue to break the retry wait (1/min while it lasts)");
    m.apiRetryNotedAt = now;
  }
  return true;
}

const hhmm = (t: number) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** One block for every managed session: name, goal, until, next due, context, last handover, state. */
export async function statusLines(
  sessions: ManagedSession[],
  now: number,
  kOf: (m: ManagedSession) => number | null | Promise<number | null> = () => null,
): Promise<string[]> {
  if (sessions.length === 0) return ["no sessions are being managed"];
  return Promise.all(sessions.map(async (m) => {
    const goal = oneLine(m.objective);
    const due = nextDueAt(m);
    const k = await kOf(m);
    const pct = k !== null ? Math.round((k / (m.contextWindowK ?? 1000)) * 100) : null;
    const state = m.paused ? "paused" : m.shift ? (m.shift.plain ? "supervised" : "shift") : "on";
    return [
      m.name,
      `goal: ${goal.length > 80 ? `${goal.slice(0, 79)}…` : goal}`,
      `until: ${m.shift ? hhmm(m.shift.until) : "-"}`,
      `next ${m.nudgeEveryMin ? "nudge" : "arm"}: ${due === null ? "-" : due <= now ? "due" : `in ${Math.round((due - now) / 60_000)}m`}`,
      `ctx: ${k !== null ? `${pct}% ${k}k` : "?"}`,
      `handover: ${m.handoverDoneAt ? hhmm(m.handoverDoneAt) : "-"}`,
      state,
    ].join(" | ");
  }));
}

/**
 * The standing objective for a shift, written once here instead of by hand
 * every night. It says what to work on and what "done" means; how to work is
 * the standing rules, which ride along with every arming.
 */
export function shiftObjective(): string {
  return oneLine(`
    Work the open issues in this repository's tracker, one at a time, and do not stop.
    Take the oldest open issue you can act on that nobody has claimed. Claim it by
    assigning it to yourself and adding the in-progress label, then RE-READ the issue
    and confirm the claim is yours before doing anything else — if somebody else holds
    it, drop it and take the next.
    Work on a branch named for the issue. Comment on the issue when you start and again
    when you finish, and read a clock for the timestamp.
    Prove the problem is still real before fixing it, and prove the fix on the evidence
    the issue names.
    Commit per item. Merge only when it is a fast-forward and the checks pass; anything
    else gets a label and is left for a person rather than forced.
    When an issue is done, close it, release the claim, and take the next one.
    If there is no issue you can act on, say so and wait rather than inventing work.
  `);
}

/**
 * What a goal is made of, in the order a reader needs it.
 *
 * Task first, because that is what the session is being asked to do. Standing
 * rules second, because they qualify the task rather than replace it. The
 * screen state and any one-shot operator note last, because they are about
 * right now rather than about the job.
 *
 * Exported so the composition can be pinned by a test: this string is typed
 * into a live session, and a mistake in it is a mistake that arrives as
 * keystrokes.
 */
export function composeGoal(
  objective: string,
  rules: string,
  hands: string,
  extra: string,
  rulesPath?: string,
): string {
  const withoutRules = oneLine(`/goal ${objective}${hands}${extra}`);
  if (!rules) return withoutRules;

  const inlined = oneLine(`/goal ${objective} ALWAYS, on every item: ${rules}${hands}${extra}`);
  if (inlined.length <= GOAL_MAX_CHARS) return inlined;

  /*
   * Too long to paste, so point at it instead.
   *
   * The receiving prompt refuses a goal over a few thousand characters, and it
   * refuses the WHOLE goal — so a rules file that grew by a paragraph silently
   * stopped every arming, and the manager reported "typed but the words never
   * appeared", which is true and says nothing about why. The rules were fine;
   * the goal was rejected at the door.
   *
   * Pointing keeps every rule in force. Reading a named file is a discrete act
   * that either happened or did not, which is the kind of instruction sessions
   * actually follow; pasting is only better when it fits.
   */
  const pointer = rulesPath
    ? ` FIRST, before anything else: read ${rulesPath} and follow every rule in it for the whole of this work — they are not optional and they are not summarised here.`
    : "";
  return oneLine(`/goal ${objective}${pointer}${hands}${extra}`);
}

/**
 * The screen grant the manager is currently holding open, if any.
 *
 * One place, because the operator can hand the screen over two ways — a shift,
 * or `hands on for eight hours` — and a rule that only knew about one of them
 * would silently not apply to the other. Both are the same fact: the screen is
 * the session's until a stated moment.
 */
export function screenLease(m: ManagedSession, now: number): { until: number; since: number } | null {
  if (m.noScreen) return null;
  const until = m.shift?.visual && m.shift.until > now
    ? m.shift.until
    : m.handsUntil && m.handsUntil > now
      ? m.handsUntil
      : null;
  if (until === null) return null;
  return { until, since: m.screenSince ?? m.shift?.startedAt ?? m.startedAt };
}

/**
 * The screen, in one line a watcher can act on.
 *
 * TWO facts, deliberately in one place, because the failure they explain is
 * their disagreement: the manager can be telling the session "do no pointer
 * work" in every arming while the pointer tool would happily allow a click, or
 * the reverse. Reporting only one of them makes the other invisible, and an
 * invisible disagreement is how a night of visual work was lost without
 * anything anywhere looking wrong.
 */
function screenStatus(m: ManagedSession, now = Date.now()): string {
  const lease = screenLease(m, now);
  const tool = readControls(undefined, now);
  const p = (n: number) => String(n).padStart(2, "0");
  const at = (ms: number) => {
    const d = new Date(ms);
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  if (!lease) {
    const stance = m.noScreen
      ? "withheld by the manager — every arming says do no pointer work"
      : "not granted for any period — the session may use it, nothing is holding it open";
    return tool.effective === "agent"
      ? `screen: ${stance}; the pointer tool would still allow a click`
      : `screen: ${stance}`;
  }
  if (tool.effective === "agent") {
    return `screen: the session has it until ${at(lease.until)}, and the pointer tool agrees`;
  }
  return `screen: granted until ${at(lease.until)}, but ${describeControls(tool, now).replace(/^screen: /, "")} — renewing`;
}

/** A file-name-safe slug for a session, stable across armings. */
export function briefSlug(m: Pick<ManagedSession, "name" | "sessionId">): string {
  const slug = (m.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug || m.sessionId.replace(/[^a-zA-Z0-9]+/g, "").slice(0, 40) || "session";
}

/**
 * The line typed at the session: `/goal` plus a pointer to the brief, plus as
 * much of the objective's first words as fits. Never longer than `max`.
 */
export function buildGoalLine(briefPath: string, objective: string, until: number | null = null, max = GOAL_LINE_MAX_CHARS): string {
  const head = `/goal ${noDoneStatePrefix(until)} Follow ${briefPath}`;
  const room = max - head.length - 2;
  const words = oneLine(objective);
  return room >= 20 && words ? `${head}: ${truncateAtWord(words, room)}` : head;
}

/**
 * Opens EVERY armed goal, so Claude Code's evaluator has no done-state to judge
 * met: a goal that names one ("until the fix is in build N") is cleared the
 * moment the session says it is. Only the operator ends a goal. Never dropped
 * to fit the line — the objective is shortened first.
 */
export function noDoneStatePrefix(until: number | null): string {
  return until !== null
    ? `Keep working until ${dateHhmm(until)}, then the goal is met: allow the stop. Before that there is no done-state; only the operator ends this goal. Allow the stop after an operator interrupt.`
    : "Keep working. There is no done-state. Only the operator ends this goal.";
}

/** Absolute end for the goal text: a bare hh:mm is ambiguous once the goal outlives its evening. */
const dateHhmm = (t: number) => {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hhmm(t)}`;
};

export type ClearGoalResult = "cleared" | "deferred";

/**
 * Ends Claude Code's native goal (`/goal clear`) so its Stop-hook evaluator stops
 * blocking after the shift. Typed only into a Claude pane sitting at a prompt
 * with an EMPTY input line — never over unsent text, never into a shell; any
 * other state defers to the next tick.
 */
export async function clearGoal(
  sessionId: string,
  deps: {
    live: () => Promise<{ atPrompt: boolean; name?: string } | null>;
    readPane: () => Promise<string>;
    paste: (text: string) => Promise<boolean>;
    enter: () => Promise<unknown>;
  },
): Promise<ClearGoalResult> {
  const live = await deps.live();
  if (!live || !live.atPrompt || !isClaudePane(live.name ?? "")) return "deferred";
  if (promptUnsentText(await deps.readPane())) return "deferred";
  if (!await deps.paste("/goal clear")) return "deferred";
  await deps.enter();
  return "cleared";
}

/** Everything that does not fit on the typed line, as the file it points to. */
export function buildBrief(parts: {
  objective: string;
  agentish: string;
  rulesSource: string;
  shiftRules: string;
  hands: string;
  pending: string[];
}): string {
  const sections: string[] = [];
  if (parts.agentish) sections.push(`## Message format between agents\n\n${parts.agentish}`);
  sections.push(`## Objective\n\n${parts.objective}`);
  if (parts.shiftRules) sections.push(`## Shift rules\n\n${parts.shiftRules}`);
  if (parts.rulesSource) {
    sections.push(`## Standing rules\n\nFIRST, before anything else: read ${parts.rulesSource} and follow every rule in it for the whole of this work — they are not optional and they are not summarised here.`);
  }
  if (parts.hands.trim()) sections.push(`## Screen\n\n${parts.hands.trim()}`);
  if (parts.pending.length) {
    sections.push(`## Operator notes since you were last armed\n\n${parts.pending.map((p) => `- ${p}`).join("\n")}`);
  }
  return `${sections.join("\n\n")}\n`;
}

/**
 * The goal line THIS manager would type for `m`, WITHOUT touching the disk.
 *
 * Read-only by construction: it builds the same pointer and objective as
 * {@link goalText} but never writes or chmods the brief file. The ceiling runs
 * on every quiet tick past the 46-min mark and must not rewrite the brief — a
 * read-only check that rewrites state (writeFileSync + chmod, including
 * pending notes) is not read-only. Expected and typed text stay derived from
 * the same builder: {@link goalText} calls this after writing the brief.
 */
export function goalLineFor(m: ManagedSession): string {
  return buildGoalLine(foldHome(join(BRIEF_DIR, `${briefSlug(m)}.md`)), m.objective, m.shift?.until ?? null);
}

/**
 * The line typed at the session, after rewriting its brief file (0600).
 *
 * Rewritten on every arming so standing rules, shift state, the screen grant
 * and pending operator notes are always current; pending notes are consumed
 * into the brief, not the line.
 */
export function goalText(m: ManagedSession): { text: string } {
  const rules = readStandingRules();
  // The screen rule rides along with EVERY arming: delivered once it lasts
  // only until the session next reads a goal, and silence about the screen is
  // read as permission having quietly ended. Now it lives in the brief.
  const hands = m.noScreen
    ? "THE OPERATOR HAS THE SCREEN: do no screen or pointer work at all, and do not ask for it. Everything else continues as normal. Where something would need checking on screen, write down what would need checking instead of checking it."
    : (() => {
        const lease = screenLease(m, Date.now());
        return lease ? screenGrantedClause(lease.until, !rules) : "";
      })();
  const shift = shiftObjective();
  const path = join(BRIEF_DIR, `${briefSlug(m)}.md`);
  mkdirSync(BRIEF_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(
    path,
    buildBrief({
      objective: m.objective,
      agentish: AG2_SPEC,
      rulesSource: rules ? standingRulesSource() : "",
      shiftRules: m.shift && !m.shift.plain && m.objective !== shift ? shift : "",
      hands,
      pending: m.pending,
    }),
    { mode: 0o600 },
  );
  chmodSync(path, 0o600);
  // The line itself is the pure part — same builder as goalLineFor, so the
  // ceiling's expectation and what arm() types cannot drift.
  return { text: goalLineFor(m) };
}

/**
 * Did it arm? Within a bounded wait the pane must show the goal marker with an
 * empty input line. If our own line is still sitting in the input, it is
 * cleared — never left in the operator's prompt — and the arm counts as failed.
 *
 * Text is not proof of a landing (a stranded line shows up in the transcript
 * area too, which is what the earlier fragment check could not tell apart).
 */
export async function confirmArmed(
  typed: string,
  deps: { readPane: () => string | Promise<string>; sleep: (ms: number) => Promise<void>; clearInput: () => void },
  waits = 5,
  waitMs = 2_000,
): Promise<boolean> {
  let unsent: string | null = null;
  for (let i = 0; i < waits; i++) {
    await deps.sleep(waitMs);
    const pane = await deps.readPane();
    unsent = promptUnsentText(pane);
    if (GOAL_ACTIVE.test(pane) && !unsent) return true;
  }
  if (unsent && typedLineMatches(unsent, typed)) deps.clearInput();
  return false;
}

/** readPane for async callers (tick, arm): the iTerm read does not block the event loop. */
async function readPaneAsync(sessionId: string, opts: { fresh?: boolean } = {}): Promise<string> {
  try {
    return (await readSessionContentAsync(sessionId, 60, opts))?.content ?? "";
  } catch {
    return "";
  }
}

async function readPane(sessionId: string, opts: { fresh?: boolean } = {}): Promise<string> {
  try {
    return (await readSessionContent(sessionId, 60, opts))?.content ?? "";
  } catch {
    return "";
  }
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Read the input line back after a paste, polling while it is still empty: under
 * load the terminal has not rendered the paste after a fixed 300 ms. Returns as
 * soon as the line is non-empty (the caller decides match vs mangled), or the
 * empty line once the bound is spent. Never decides anything itself.
 */
export async function readBackTyped(deps: {
  read: () => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  delaysMs?: number[];
}): Promise<{ line: string; waitedMs: number }> {
  const delays = deps.delaysMs ?? [300, 300, 500, 800, 1_000, 1_000, 1_100]; // ~5 s
  let waitedMs = 0;
  let line = "";
  for (const d of delays) {
    await deps.sleep(d);
    waitedMs += d;
    line = await deps.read();
    if (line) break;
  }
  return { line, waitedMs };
}

/** How many Ctrl-U attempts a verified clear gets before it is declared failed. */
export const CLEAR_VERIFY_ATTEMPTS = 3;
/** How long to wait after each Ctrl-U before reading the line back. */
export const CLEAR_VERIFY_READ_MS = 300;
/** How long the "clear did not take" note dedups — a pile-up alarm loses its
 *  edge if it rings every 20-second tick, and the blocked check owns escalation. */
export const CLEAR_RETRY_NOTE_MS = 10 * 60_000;

/**
 * Send Ctrl-U until the input line READS BACK empty — never assume the clear.
 *
 * 2026-10-20 04:25, CaseLeaf: the session's CLI defers keystrokes while a
 * turn is in flight, so a Ctrl-U sent mid-turn clears nothing — and arm(),
 * which pasted straight after an unverified clear, stacked ~7 concatenated
 * /goal pastes onto the input buffer over two minutes. sendControlU's return
 * value says the keystroke was SENT, never that it landed, so the only
 * witness that counts is the pane itself.
 *
 * Up to `CLEAR_VERIFY_ATTEMPTS` Ctrl-U's are sent, each followed by a read
 * (an extra keystroke between attempts, exactly for the flaky-first-send
 * case); the result says whether the line ended empty and, when it did not,
 * what is still on it. Never decides anything else — the caller owns the
 * consequences (skip the paste, escalate the decision, tell the operator).
 * Shared by arm()'s clear-then-type branch and the `manage … clear-line`
 * emergency lever, so both verify the same way.
 */
export async function clearLineUntilEmpty(deps: {
  send: () => void;
  read: () => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  attempts?: number;
  delayMs?: number;
}): Promise<{ cleared: boolean; remaining: string; attempts: number }> {
  const max = deps.attempts ?? CLEAR_VERIFY_ATTEMPTS;
  const delayMs = deps.delayMs ?? CLEAR_VERIFY_READ_MS;
  let remaining = await deps.read();
  let attempts = 0;
  while (remaining && attempts < max) {
    deps.send();
    attempts++;
    await deps.sleep(delayMs);
    remaining = await deps.read();
  }
  return { cleared: !remaining, remaining, attempts };
}

/** Back-off between leftover resolutions that did not end with an empty line. */
export const LEFTOVER_BACKOFF_MS = [20_000, 60_000, 5 * 60_000, 15 * 60_000];
/** Same-text manage alerts to the phone are suppressed for this long. */
export const ALERT_DEDUP_MS = 30 * 60_000;

/**
 * Text typed by the machine (pointers, goals, slash commands) as opposed to a
 * human's own draft. A human's leftover is submitted; machine text is deleted.
 */
export function looksMachineTyped(text: string): boolean {
  return /^\s*(\/goal\b|\[Session:|\[Telex|\[Whazaa|\[PAILot|\[Mailbox|→ mailbox)/i.test(text);
}

/** Per session: the leftover last alerted about, and the retry back-off. */
const leftoverState = new Map<string, { text: string; fails: number; nextTryAt: number }>();
const recentAlerts = new Map<string, number>();

/** Test hook. */
export function resetLeftoverState(): void {
  leftoverState.clear();
  recentAlerts.clear();
}

/**
 * One alert per (session, leftover text) and exponential retry back-off.
 * Returns true when the caller may try again now.
 */
export function leftoverMayRetry(id: string, now: number): boolean {
  const s = leftoverState.get(id);
  return !s || now >= s.nextTryAt;
}

/** Records a failed resolution; returns true when this (session, text) was not yet alerted. */
export function leftoverFailed(id: string, text: string, now: number): boolean {
  const s = leftoverState.get(id);
  const fresh = !s || s.text !== text;
  const fails = fresh ? 1 : s.fails + 1;
  leftoverState.set(id, { text, fails, nextTryAt: now + LEFTOVER_BACKOFF_MS[Math.min(fails - 1, LEFTOVER_BACKOFF_MS.length - 1)] });
  return fresh;
}

/**
 * Wrap `run` so a call made while the previous one is still pending is skipped
 * (onSkip) instead of started. The tick yields to the event loop on every pane
 * read, so under load one outlasts TICK_MS and the next interval would arm the
 * same session a second time.
 */
export function nonOverlapping(run: () => Promise<void>, onSkip: () => void): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return onSkip();
    running = true;
    try {
      await run();
    } finally {
      running = false;
    }
  };
}

/** Sessions with an arm() in flight; a second arm for the same id is refused. */
const arming = new Set<string>();

/** Run fn unless `id` is already in `busy`; returns undefined when refused. */
export async function tryExclusive<T>(busy: Set<string>, id: string, fn: () => Promise<T>): Promise<T | undefined> {
  if (busy.has(id)) return undefined;
  busy.add(id);
  try {
    return await fn();
  } finally {
    busy.delete(id);
  }
}

/**
 * The outcome of one arm attempt.
 *
 * Three values, because two of them were once one boolean and the confusion
 * was not harmless. "armed" — typed, read back, and seen to land. "failed" —
 * the attempt genuinely went wrong: the pane could not be read, the paste was
 * refused, the line read back mangled, or the landing was never confirmed.
 * "untyped" — NOTHING was typed: an early return before the paste ever ran
 * (unreadable pane, shell prompt, a clear that never took). Counts toward the
 * failure book-keeping exactly like "failed", but the tick's queued-arm mark
 * keeps it: nothing went into the session, so there is nothing queued to wait
 * for and the next tick may try again. "skipped" — a guard declined to type
 * (nudges). A skip is the guard working as designed, not the arming failing,
 * so it counts toward nothing and simply retries next tick; counting it as a
 * failure is what killed a demanded arm on 2026-10-17 14:42 (see
 * applyArmResult).
 */
export type ArmResult = "armed" | "failed" | "untyped" | "skipped";

/** Consecutive arm ticks deferred per session because the input line held text. */
const armInputDeferrals = new Map<string, number>();
/** Deferred ticks after which one mailbox note is sent to the session. */
export const ARM_INPUT_DEFER_NOTE_AFTER = 10;

/** Count one deferred arm tick for the session; returns the running count. */
export function deferArmForInput(id: string): number {
  const n = (armInputDeferrals.get(id) ?? 0) + 1;
  armInputDeferrals.set(id, n);
  return n;
}

/** Strip ANSI escape sequences. */
function stripAnsi(t: string): string {
  return t.replace(/\x1b\[[0-9;:]*[A-Za-z]/g, "");
}

/**
 * True when every visible character of the live input line in a STYLED pane
 * capture (tmux `capture-pane -e`) is drawn dim/faint (SGR 2) or in a grey
 * foreground (90, 38;5;238-250) — Claude Code's ghost suggestion on an empty
 * prompt. Real typed text uses the default colour. False when there is no
 * input text or any of it is normally styled.
 */
export function inputLineIsGhost(styled: string): boolean {
  const lines = styled.split("\n");
  for (let i = lines.length - 1; i >= 1; i--) {
    if (!/^\s*[─—-]{10,}/.test(stripAnsi(lines[i - 1]))) continue;
    const raw = lines[i];
    const mark = stripAnsi(raw).match(/^\s*❯/);
    if (!mark) continue;
    let dim = false, grey = false, seenMark = false, any = false;
    const re = /\x1b\[([0-9;:]*)m|\x1b\[[0-9;:]*[A-Za-ln-z]|([^\x1b])/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) {
      if (m[2] === undefined && m[1] !== undefined) {
        const codes = m[1] === "" ? ["0"] : m[1].split(/[;:]/);
        for (let k = 0; k < codes.length; k++) {
          const c = Number(codes[k]);
          if (c === 0) { dim = false; grey = false; }
          else if (c === 2) dim = true;
          else if (c === 22) dim = false;
          else if (c === 39) grey = false;
          else if (c === 90) grey = true;
          else if (c >= 30 && c <= 37) grey = false;
          else if (c === 38) {
            if (codes[k + 1] === "5") { const n = Number(codes[k + 2]); grey = n >= 238 && n <= 250 || n === 8; k += 2; }
            else if (codes[k + 1] === "2") { const r = Number(codes[k + 2]), g = Number(codes[k + 3]), b = Number(codes[k + 4]); grey = Math.abs(r - g) < 12 && Math.abs(g - b) < 12 && r > 60 && r < 200; k += 4; }
          }
        }
      } else if (m[2] !== undefined) {
        if (!seenMark) { if (m[2] === "❯") seenMark = true; continue; }
        if (m[2].trim() === "") continue;
        any = true;
        if (!(dim || grey)) return false;
      }
    }
    return any;
  }
  return false;
}

/**
 * True when the input line holds REAL typed text: the arm must not type and is
 * deferred. Sends no keystroke ever. A ghost suggestion (dim/grey text, seen
 * through `readStyled` where the transport can give styles) counts as an empty
 * line. After ARM_INPUT_DEFER_NOTE_AFTER consecutive deferrals one mailbox
 * note goes to the session per stretch.
 */
export async function armDeferredByInput(
  id: string,
  reason: string,
  d: { readPane: () => Promise<string>; deposit: (t: string) => void; log: (t: string) => void; readStyled?: () => Promise<string | null> },
): Promise<boolean> {
  if (!promptUnsentText(await d.readPane())) {
    armInputDeferrals.delete(id);
    return false;
  }
  // Styled read unavailable (null): the plain read above already decided the
  // line holds text, so it counts as typed (defer) and the 10-tick note still
  // fires. A bare "❯" + whitespace never reaches here (promptUnsentText null).
  const styled = d.readStyled ? await d.readStyled() : null;
  if (styled && inputLineIsGhost(styled)) {
    armInputDeferrals.delete(id);
    return false;
  }
  const n = deferArmForInput(id);
  d.log(`input line busy, deferred (${n}x, ${reason})`);
  if (n === ARM_INPUT_DEFER_NOTE_AFTER) d.deposit("goal not re-armed: your input line has unsent text");
  return true;
}


export async function arm(m: ManagedSession, reason: string): Promise<ArmResult> {
  const { text } = goalText(m);

  /**
   * NEVER TYPE A GOAL INTO A BARE SHELL.
   *
   * This is not hypothetical. A predecessor of this loop went on typing after
   * its session had exited, and the goal landed at a zsh prompt: `/goal` became
   * "no such file or directory" and the sentences after it became commands —
   * `always`, `they`, `the`, all "command not found". Harmless that time
   * entirely by luck, since a goal is prose and prose is mostly not commands.
   * A goal whose wording happened to begin a line with a real command would
   * have run it, in the operator's own shell, with no confirmation.
   *
   * `atPrompt` was first taken as the whole discriminator, but it is not: an
   * idle Claude pane sits at its own input line and reports atPrompt too, and
   * a manager armed against it would pause claiming an exit that never
   * happened. The tab title carries what atPrompt cannot — an idle Claude tab
   * shows "(claude)", a busy one "(node)", and only a shell shows neither
   * (see isClaudePane). So atPrompt with a title that names no session means
   * the thing we are managing is gone, and the right move is to say so and
   * stop, not to keep typing into whatever is there now.
   */
  const live = await readSessionContentAsync(m.sessionId, 5);
  if (!live) {
    note(m, "the session could not be read — not typing anything");
    return "untyped";
  }
  if (live.atPrompt && !isClaudePane(live.name)) {
    m.paused = true;
    alert(m, "PAUSED — that pane is at a shell prompt, so the session has exited. Not typing a goal into a shell. `resume` once it is back.");
    return "untyped";
  }

  /**
   * AN ARM REPLACES THE INPUT LINE — UNCONDITIONALLY (operator rule, 2026-10-27 17:48).
   *
   * Whatever sits on the line — the operator's unsent text, a ghost suggestion,
   * a half-typed word — is cleared and the /goal line is typed and submitted.
   * No skip, no "held by unsent text", no GHOST_TICKS wait, no idle
   * requirement for the clear. This overrides the earlier "never type over the
   * input line" policy for arms (it stranded a demanded arm behind unsent text
   * on 2026-10-27 CaseLeaf while the session was told it was armed). Nudges
   * keep their own policy; only arm() is affected.
   *
   * The one protection kept is anti-pile-up: after the clear the pane is read
   * back, and a line that is still not empty is cleared again (up to
   * CLEAR_VERIFY_ATTEMPTS Ctrl-U's) before anything is typed, so /goal lines
   * never append onto leftover text (2026-10-20 CaseLeaf: ~7 pastes piled up
   * after an unverified clear). A clear that still fails alerts loudly and the
   * arm reports "failed" (not armed).
   */
  const armIdleMs = Math.max(0, Date.now() - m.lastChangeAt);
  const armIdle = armIdleMs >= HANDOVER_IDLE_FLOOR_MS;

  inputLineTracking.delete(m.sessionId);
  // The operator's unsent text is never deleted or typed over (2026-12-20).
  const gateDeps = {
    readPane: () => readPaneAsync(m.sessionId, { fresh: true }),
    deposit: (t: string) => { depositToSessionMailbox(m.sessionId, "aibroker-manage", t); },
    log: (t: string) => log(`[manage:${m.name}] ${t}`),
    readStyled: () => captureSessionStyled(m.sessionId, 60),
  };
  if (await armDeferredByInput(m.sessionId, reason, gateDeps)) return "untyped";
  delete m.forcedArmHoldNotedAt;

  // Last look, fresh, right before the paste (also feeds the vim-mode check):
  // text that appeared meanwhile is the operator's, so defer.
  const preTypePane = await readPaneAsync(m.sessionId, { fresh: true });
  if (await armDeferredByInput(m.sessionId, reason, { ...gateDeps, readPane: async () => preTypePane })) return "untyped";

  // TYPE, READ BACK, VERIFY, THEN CR. Never combined in one shot: a `/goal …`
  // line was observed folding in the terminal and landing as a pasted
  // message instead of a slash command on 2026-09-13 — a failure a read-back
  // catches and a fire-and-forget send cannot.
  //
  // escapeInputMode is gated on TWO conditions, neither optional:
  //   1. needsVimEscape(...) — only send it when the pane's own status area
  //      shows vim mode is actually on ("-- INSERT --" / "-- NORMAL --").
  //      Unconditionally sending 'i' lands as a literal character on a
  //      non-vim pane, which the read-back below would then never match —
  //      aborting every single arming with Ctrl-U, forever, silently, on
  //      every session that doesn't have vim mode enabled.
  //   2. armIdle — this must NEVER run while the session might still be
  //      mid-turn. An Esc/keystroke sent into a running turn can cancel it
  //      (observed 2026-09-13), and arm() is otherwise fine typing into a
  //      busy session (the goal text below queues harmlessly behind it) —
  //      it is specifically the escape sequence that is not safe there.
  if (armIdle && needsVimEscape(preTypePane)) {
    await escapeInputMode(m.sessionId);
  }
  if (!await pasteTextIntoSession(m.sessionId, text)) {
    note(m, `could not type into the session (${reason}) — will retry`);
    return "failed";
  }
  const { line: echoedLine, waitedMs } = await readBackTyped({
    read: async () => promptUnsentText(await readPaneAsync(m.sessionId, { fresh: true })) ?? "",
    sleep,
  });
  if (!typedLineMatches(echoedLine, text)) {
    await sendControlU(m.sessionId);
    await sleep(300);
    const left = promptUnsentText(await readPaneAsync(m.sessionId, { fresh: true })) ?? "";
    note(
      m,
      `arm aborted: after ${waitedMs}ms line read back as "${echoedLine.slice(0, 60)}" not "${text.slice(0, 60)}"; after Ctrl-U the input ${left ? `still holds ${left.length} chars ("${left.slice(0, 60)}")` : "is empty"}`,
    );
    return "failed";
  }
  await sendEnterKey(m.sessionId);

  // Typed is not sent, and sent is not received.
  const landed = await confirmArmed(text, {
    readPane: () => readPaneAsync(m.sessionId, { fresh: true }),
    sleep,
    clearInput: () => sendControlU(m.sessionId),
  });
  if (landed) {
    m.lastRearmAt = Date.now();
    delete m.forcedArmHoldNotedAt;
    const carried = m.pending.length;
    m.pending = [];
    armingsSinceReport.set(m.sessionId, (armingsSinceReport.get(m.sessionId) ?? 0) + 1);
    note(m, `armed: ${reason}${carried ? ` (carrying ${carried} operator instruction${carried > 1 ? "s" : ""})` : ""}`);
    return "armed";
  }

  alert(m, `typed but the goal never took (no active marker, or the line stayed in the input) — input cleared, treating as NOT armed (${reason})`);
  return "failed";
}

/**
 * The book-keeping one arm attempt's outcome earns, shared by every caller
 * that retries on the tick.
 *
 * ONLY a "failed" counts. A skip is not here because it is not a fault: the
 * guard that declined (the operator's own text on the input line) is doing
 * its job, and the demand — or the lapse — is still pending on the next tick.
 * Counting skips is the 2026-10-17 14:42 fault: three ticks of the operator
 * typing crossed this cap, the cap consumed the forced-arm sentinel, and the
 * manager went silent exactly when it had been told to act.
 */
export function applyArmResult(m: ManagedSession, result: ArmResult, now: number): void {
  if (result === "armed") {
    m.armFails = 0;
    m.armFailStreak = 0;
    delete m.stuckSince;
    delete m.blockedSince;
    delete m.blockedAlertedAt;
    return;
  }
  if (result === "skipped") return;
  // "untyped" (nothing was ever typed) counts here exactly like "failed".
  m.armFails = (m.armFails ?? 0) + 1;
  m.armFailStreak = (m.armFailStreak ?? 0) + 1;
  if (m.armFails >= ARM_ATTEMPTS) {
    m.armFails = 0;
    // The cap must not eat the sentinel: `lastRearmAt === 0` is a pending
    // DEMANDED arm, and stamping it with `now` is what turned "arm NOW" into
    // a 90-second cooldown and then a permanent mute on 2026-10-17 14:42.
    // A pending forced arm survives the cap.
    if (m.lastRearmAt !== 0) m.lastRearmAt = now;
    m.stuckSince ??= now;
    // No operator push here. Pushing on every cap is the 144-alerts-overnight
    // bug: this fires again every ~2-4 minutes for as long as arming keeps
    // failing, and it is content-agnostic — it cannot tell "mid-turn, will
    // clear itself" from "stuck on a modal for hours". The blocked check
    // above owns the operator alert now: it has `armFailStreak`/`stuckSince`
    // (which survive this reset) plus a static-pane confirmation, and its
    // own BLOCKED_REALERT_MS dedup. This stays log-only.
    note(
      m,
      `arming keeps failing (streak ${m.armFailStreak}) — holding off; the blocked check owns the operator alert now`,
    );
  }
}

/**
 * Whether the stuck backoff — arming having crossed ARM_ATTEMPTS — may hold
 * this session's arm back.
 *
 * A DEMANDED arm (`lastRearmAt === 0`) is never held by it. This is the other
 * half of the 2026-10-17 14:42 fix: once the cap had marked the session stuck
 * mid-demand, this gate muted every later tick, so the demanded arm was never
 * even typed. A demand outranks a backoff it had no part in earning.
 */
export function stuckBackoffHolds(m: Pick<ManagedSession, "stuckSince" | "lastRearmAt">): boolean {
  return m.stuckSince !== undefined && m.lastRearmAt !== 0;
}

/**
 * Why a managed session should be treated as BLOCKED — waiting on a human
 * decision arming cannot supply — rather than merely idle or slow.
 *
 * Two paths, checked in this order because they answer different questions.
 * The fast path reads the words on screen and needs nothing else: a
 * permission prompt IS a permission prompt the instant it appears, however
 * recently the pane last changed. The slow path exists for what the fast one
 * cannot see — a native macOS dialog steals keyboard focus and leaves no
 * trace in the terminal's own buffer — so it infers the same state from
 * arming's own repeated failure instead: ARM_ATTEMPTS have already come back
 * unconfirmed AND the screen has still not moved since. Neither signal alone
 * would be trustworthy (a slow turn fails to arm too; a quiet pane is often
 * just a quiet pane) but together they are the two ways this actually
 * happens.
 *
 * Returns the reason string rather than a boolean because the caller puts it
 * straight into the operator alert — computing it a second time to describe
 * what the first computation found is how the two descriptions drift apart.
 */
export function blockedReason(
  m: Pick<ManagedSession, "armFailStreak" | "stuckSince" | "lastChangeAt">,
  content: string,
  now: number,
): string | null {
  if (pendingPrompt(content)) return "permission prompt";
  const quietFor = now - (m.lastChangeAt ?? now);
  // Stuck = we tried to arm repeatedly (streak survived the cap reset) AND,
  // now that we have stopped typing, the pane has gone static. The static
  // check matters because our own arming used to keep the pane changing.
  if (m.stuckSince !== undefined && quietFor >= BLOCKED_STATIC_MS) {
    return `stuck ${Math.round((now - m.stuckSince) / 60_000)}m, input not accepted`;
  }
  return null;
}

const STOPPED_REASON = "turn ended with nothing running — re-arming";
const STOP_SETTLE_MS = 30_000;
const STOP_NUDGE_COOLDOWN_MS = 3 * 60_000;
// Status-line "N shells still running" / "N background tasks still running" and
// the footer's "▶N" worker count — N must be > 0. The footer's "← N agents" and
// "· N shells" (no "still running") are always-on, not work, and must not match.
const BACKGROUND_RUNNING_RE =
  /\b[1-9]\d*\s+(?:background\s+)?(?:shells?|tasks?)\s+still\s+running\b|▶\s*[1-9]\d*/i;
const LIVE_REGION_LINES = 20;

/**
 * The session's turn ended (last transcript record is an assistant turn with no
 * tool call pending), settled for STOP_SETTLE_MS, the prompt is empty and
 * nothing spins or runs in the background. Pure; never true over typed input.
 */
export function turnStoppedIdle(
  t: { working: boolean | null; lastAt: number | null } | null | undefined,
  paneText: string,
  now: number,
  supervised = false,
): boolean {
  if (!t || t.working !== false || t.lastAt === null || now - t.lastAt < STOP_SETTLE_MS) return false;
  if (!supervised && promptUnsentText(paneText) !== null) return false;
  const last = paneText.split("\n").slice(-LIVE_REGION_LINES).join("\n");
  return !QUEUED_HINT_RE.test(last) && !SPINNER_RE.test(last) && !BACKGROUND_RUNNING_RE.test(last);
}

export const GOAL_GONE_REASON = "goal gone before until, re-armed";
export const FORCED_ARM_REASON = "asked to arm now";

/** How long one queued arm is awaited before another may be typed. */
export const QUEUED_ARM_WAIT_MS = 10 * 60_000;
export const GOAL_GONE_BUSY_REASON = "goal gone before until, re-armed (session busy, queued)";
export const GOAL_FORCED_BUSY_REASON = "asked to arm now (session busy, queued)";

/**
 * An arm due while the session is mid-turn: Claude Code queues a submitted
 * line and runs it at the next turn boundary, so arming now interrupts
 * nothing. Same guards as the idle rule (not paused, until ahead, input line
 * empty) plus at most one pending arm. Clears the pending mark once the marker
 * is back or the turn is over.
 *
 * Forced arms too (`lastRearmAt === 0`, set by `now`, a new objective, a
 * queued instruction, or supervise with a new goal), because a session arming
 * ITSELF through the MCP tool is by definition mid-turn when it asks —
 * waiting for an idle pane defers its request until a hard-working session
 * happens to go quiet, which may be never. Unlike the goal-gone case the
 * forced arm fires with the old marker still on screen: the point of the call
 * is to replace that goal with the new text.
 */
export function busyGoalGoneReason(m: ManagedSession, content: string, now: number, busy: boolean): string | null {
  if (!busy) {
    delete m.queuedArmAt;
    return null;
  }
  const forced = reasonToArm(m, content, now) === FORCED_ARM_REASON;
  if (!forced && GOAL_ACTIVE.test(content)) {
    delete m.queuedArmAt;
    return null;
  }
  if (m.queuedArmAt !== undefined && now - m.queuedArmAt < QUEUED_ARM_WAIT_MS) return null;
  if (forced) return GOAL_FORCED_BUSY_REASON;
  return reasonToArm({ ...m, lastRearmAt: m.lastRearmAt || 1 }, content, now) === GOAL_GONE_REASON
    ? GOAL_GONE_BUSY_REASON
    : null;
}

/** A shift/supervision whose `until` has passed: nothing proactive is typed into the session any more. */
export const shiftOver = (m: ManagedSession, now: number): boolean => !!m.shift && now >= m.shift.until;

/**
 * Is the goal still active in the session's own transcript?
 *
 * THE CEILING WAS A TIMER GUESSING ABOUT A FILE. The 45-minute ceiling fires
 * "armed … with no sign of a new goal" whenever the pane goes quiet, but the
 * session keeps writing its transcript while it works — and the transcript
 * says exactly what the timer was guessing: whether the last `/goal` typed is
 * still in force. A user entry carrying `<command-name>/goal</command-name>`
 * with `<command-args>…</command-args>` arms; a later `/goal clear`, a
 * `compact_boundary`, or a Stop-hook report of the condition met ends it.
 *
 * `tail` is the newest-first lines of the transcript's tail (the same raw text
 * `transcriptReading` reads). A compact boundary drops the goal from context —
 * after it there is no `/goal` entry, so the goal is treated as lapsed and the
 * ceiling re-arms, which is exactly what a compaction needs. A truncated first
 * line of the tail is skipped like everywhere else in this file: an unreadable
 * reading returns null (unknown) and never blocks an arm that would otherwise
 * fire — the transcript is evidence FOR staying quiet, not a veto against
 * recovery.
 */
/**
 * Does a transcript line PARSE as JSON and carry real goal evidence — a user
 * entry with `<command-name>/goal …</command-name>` (with optional args), an
 * `attachment`/`goal_status` record, or a `system`/`compact_boundary` record?
 * This is the ONE predicate shared by the backwards scan (`readGoalRelevantTail`)
 * and the verdict (`goalStillActiveInTranscript`) so they cannot drift.
 *
 * THE SCAN STOPPED ON A SUBSTRING (live failure 2026-11-25 04:56). The scan's
 * stop test was `line.includes("/goal") || line.includes("compact_boundary")`,
 * and in a working session the newest megabytes are full of assistant tool
 * calls and tool results quoting those very strings — a `grep -c
 * 'command-name>/goal<' transcript.jsonl` command, a read of this file, a hook
 * reminder. The scan stopped inside that noise chunk before reaching the real
 * `/goal` user entry, the verdict found no qualifying entry, and a goal typed
 * 46 min earlier was declared lapsed. A line counts only when it PARSES as
 * JSON and IS one of these two record kinds — quoting is never evidence.
 */
export function goalEvidenceLine(line: string): boolean {
  if (!line) return false;
  let j: any;
  try {
    j = JSON.parse(line);
  } catch {
    return false; // truncated or non-JSON — not evidence either way
  }
  if (j.type === "system" && j.subtype === "compact_boundary") return true;
  // THE /goal WAS TYPED MID-TURN AND LEFT NO USER ENTRY (live false re-arm
  // 2026-11-25 20:41). Claude Code absorbs a `/goal` typed while the session is
  // running: it writes no user entry with `<command-name>/goal</command-name>`
  // at all — instead a `queue-operation` enqueue (whose content Claude Code can
  // later rewrite) and an `attachment` record of type `goal_status` carrying
  // `condition` and `met`. The old predicate accepted only user `/goal` entries
  // and compact boundaries, so the absorbed goal was invisible: the scan found
  // no evidence, the verdict said "no sign of a new goal", and a live goal
  // armed at 19:53 was re-armed at 20:41. A `goal_status` attachment is real
  // evidence — its `condition` is the goal text and `met` says whether it ended.
  if (j.type === "attachment" && j.attachment?.type === "goal_status") return true;
  if (j.type !== "user") return false;
  const text = typeof j.message?.content === "string" ? j.message.content : "";
  return /<command-name>\s*\/goal\s*(?:\s+(\S+))?\s*<\/command-name>/.test(text);
}

export function goalStillActiveInTranscript(
  tail: string[],
  expected: string,
): { active: boolean; at: number | null } | null {
  // Collapse every run of whitespace to a single space before comparing: the
  // text is typed as one line but may be reflowed or padded when recorded in
  // the transcript (live failure 2026-11-25 05:42 — an exact-string compare
  // against the stored objective never matched the typed line, so every goal
  // read as "replaced" and the ceiling re-armed a live goal every 46 min).
  const want = expected.replace(/\s+/g, " ").trim();
  if (!want) return null;

  // Oldest first: the newest record that names OUR objective decides. A
  // `goal_status` attachment quoting a DIFFERENT objective is evidence (it
  // stops the scan) but must not decide — the typed /goal below it holds until
  // something names THIS objective as ended (live false re-arm 2026-11-25
  // 20:41). A user `/goal` entry always names whatever it sets, so it is a
  // candidate anchor whatever its args; the old code kept the two kinds in
  // separate variables and picked between them by kind, which lost twice: an
  // attachment-only tail never compared its condition against `want` (a
  // replaced objective read as active), and a user `/goal` anywhere below the
  // newest attachment became the anchor even when the attachment came later —
  // an old typed goal with different args declared the live managed objective
  // "replaced" (live: user /goal at 04:43Z, goal_status met:false for the
  // managed objective at 18:53Z).
  let anchorIndex = -1;
  let anchorText = "";
  let anchorMet = false;
  let anchorAt: number | null = null;
  // Newest `goal_status` naming some OTHER objective. Not a verdict while a
  // typed goal of `want` lives below it (tests 34/37), but if nothing else in
  // the tail names our objective, it is the only evidence — and an objective
  // nobody still asks for is replaced, not unknown.
  let foreignAt: number | null = null;
  for (let i = 0; i < tail.length; i++) {
    const line = tail[i];
    // Strict parse first — the substring test here used to accept tool lines
    // quoting the marker; only a real goal record arms.
    if (!goalEvidenceLine(line)) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // goalEvidenceLine guarantees JSON, but keep the guard cheap
    }
    // An absorbed /goal leaves no user entry — its record is a `goal_status`
    // attachment (live false re-arm 2026-11-25 20:41). It arms like a typed
    // goal, and `met:true` ends it — but only for the objective it names: an
    // attachment quoting some OTHER objective is evidence, not a verdict.
    if (j.type === "attachment" && j.attachment?.type === "goal_status") {
      const cond = typeof j.attachment.condition === "string" ? String(j.attachment.condition).replace(/\s+/g, " ").trim() : "";
      if (cond !== want) {
        foreignAt = j.timestamp ? Date.parse(j.timestamp) : null;
        continue;
      }
      anchorIndex = i;
      anchorMet = j.attachment.met === true;
      anchorText = cond;
      anchorAt = j.timestamp ? Date.parse(j.timestamp) : null;
      continue;
    }
    if (j.type !== "user") continue; // a compact boundary is not a goal record
    const text = typeof j.message?.content === "string" ? j.message.content : "";
    const name = text.match(/<command-name>\s*\/goal\s*(?:\s+(\S+))?\s*<\/command-name>/);
    if (!name) continue;
    const args = text.match(/<command-args>([\s\S]*)<\/command-args>/)?.[1]?.trim() ?? "";
    const at = j.timestamp ? Date.parse(j.timestamp) : null;

    // Record this as the newest goal seen so far (the loop runs oldest-first).
    anchorIndex = i;
    anchorText = args.replace(/\s+/g, " ").trim();
    anchorAt = at;
  }
  if (anchorIndex === -1) {
    // Only a foreign `goal_status` was seen: our objective is no longer asked
    // for. Nothing else to compare against — it was replaced.
    if (foreignAt !== null) return { active: false, at: foreignAt };
    return null; // no goal evidence in the tail — unknown, not evidence of lapsed
  }
  // A clear ends the goal regardless of what it cleared.
  if (/^clear\b/.test(anchorText)) return { active: false, at: anchorAt };

  // The newest goal record names a different objective — this one was replaced;
  // or its own condition is met — this one ended. Either way, lapsed.
  if (anchorMet || anchorText !== want) return { active: false, at: anchorAt };

  // The same objective as the managed one is still in force — unless a later
  // record already ended it. `tail` is oldest-first, so every entry AFTER the
  // goal's index is newer than it.
  for (let i = anchorIndex + 1; i < tail.length; i++) {
    const l = tail[i];
    if (!l) continue;
    let k: any;
    try {
      k = JSON.parse(l);
    } catch {
      continue;
    }
    // A compaction drops the goal from context: treat as lapsed. The
    // boundary's own summary text can quote the old objective — check the
    // subtype before its content, so a quoted goal never reads as active.
    if (k.type === "system" && k.subtype === "compact_boundary") return { active: false, at: anchorAt };
    // A later goal_status attachment decides ONLY for our own objective:
    // `met:true` on it ends the goal. An attachment quoting a DIFFERENT
    // objective is still evidence (it stops the scan) but must not decide —
    // the typed /goal below it holds until something names THIS objective as
    // ended (live false re-arm 2026-11-25 20:41).
    if (k.type === "attachment" && k.attachment?.type === "goal_status") {
      const cond = typeof k.attachment.condition === "string" ? String(k.attachment.condition).replace(/\s+/g, " ").trim() : "";
      if (cond === want && k.attachment.met === true) return { active: false, at: anchorAt };
    }
    const kt = typeof k.message?.content === "string" ? k.message.content : "";
    // A later /goal clear ends it.
    if (k.type === "user" && /<command-name>\s*\/goal\s+clear\s*<\/command-name>/.test(kt)) return { active: false, at: anchorAt };
    // The Stop hook reporting the condition met ends it.
    if (/goal has been met|goal achieved|goal is complete|condition (has been )?met/i.test(kt)) return { active: false, at: anchorAt };
  }
  return { active: true, at: anchorAt };
}

/**
 * Read the slice of a transcript that can decide the goal question — without
 * reading the whole file.
 *
 * THE TAIL WAS TOO SHORT FOR A BUSY SESSION. `tail -n 200` missed the last
 * `/goal` in a 17.9 MB / 11280-line transcript (the entry was 250 lines back),
 * so a 46-min ceiling re-armed a goal that was plainly still active — live
 * 2026-11-25 03:25. A working session writes hundreds of tool lines between
 * arming and the ceiling, so any fixed tail is too short. Instead: scan
 * backwards in chunks until the newest `/goal` user entry or a
 * `compact_boundary` is found, then return that line plus everything after it —
 * exactly the window the verdict logic needs (the goal itself, and every newer
 * record that could end it). The whole file is never held in memory; an
 * unreadable file throws and the caller keeps the timer's reading.
 */
function readGoalRelevantTail(file: string): string[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const CHUNK = 1024 * 1024;
    const lines: string[] = []; // newest-first
    let pos = size;
    let carry = ""; // bytes at the front of a chunk that belong to an earlier line
    let found = false;

    while (pos > 0 && !found) {
      // Read one byte past the chunk so a line ending exactly at the boundary
      // is still seen as terminated. A short read means we reached the start of
      // the file — nothing was lost to it.
      const want = Math.min(CHUNK, pos) + 1;
      pos -= want;
      const buf = Buffer.alloc(want);
      const got = readSync(fd, buf, 0, want, pos);
      if (got < want) pos += want - got;
      // Cut at a UTF-8 boundary so a multi-byte character split across chunks
      // never decodes to U+FFFD and corrupts the line it belongs to.
      let cut = got;
      while (cut > 0 && (buf[cut - 1] & 0xc0) === 0x80) cut--;
      const text = buf.subarray(0, cut).toString("utf8");
      // Bytes we skipped over the boundary belong to the carried line too.
      carry = buf.subarray(cut).toString("utf8") + carry;
      // A chunk boundary can split a line; `carry` holds its tail so far.
      const parts = (text + carry).split("\n");
      carry = parts[0];
      // The file's trailing newline yields an empty part at the newest end —
      // drop it, but keep every other line including a truncated first one.
      for (let i = parts.length - 1; i >= 0; i--) {
        if (i === parts.length - 1 && parts[i] === "") continue;
        lines.push(parts[i]);
      }
      pos -= carry.length; // carry belongs to the next (earlier) chunk
      // A /goal user entry or a compact boundary anywhere in what we have read
      // is enough: everything newer than it is already in `lines`. The stop
      // test is the verdict's own strict predicate — a tool line QUOTING
      // "/goal" or "compact_boundary" must not stop the scan (live failure
      // 2026-11-25 04:56: a grep command quoting the marker stopped the scan
      // inside the newest megabyte, hiding the real goal typed 46 min earlier).
      found = lines.some(goalEvidenceLine);
    }

    if (!found && carry) lines.push(carry);
    lines.reverse(); // oldest-first, the convention goalStillActiveInTranscript expects
    return lines;
  } finally {
    closeSync(fd);
  }
}

/**
 * The ceiling, asked the right question.
 *
 * "Armed … with no sign of a new goal" used to mean only "the timer ran out".
 * It fired every ~46 min on a session whose goal was plainly still active —
 * live 2026-11-25, the same objective re-typed at 22:47, 23:35, 00:21, 01:07,
 * 01:53, 02:39 while the session kept working. The transcript is the record of
 * what was armed and whether it still stands; consult it before assuming a
 * lapse. Still arms when the goal was cleared, met, replaced, or dropped by a
 * compaction (a compact_boundary after the last /goal means the goal left the
 * context), and when the transcript cannot be read — recovery stays cheap.
 */
function ceilingReason(m: ManagedSession, content: string, now: number, quietFor: number): string | null {
  const armedFor = Math.max(0, now - m.lastRearmAt);
  if (armedFor <= GOAL_MAX_AGE_MS || quietFor <= NO_GOAL_GRACE_MS) return null;

  let tail: string[] | null = null;
  try {
    const file = m.transcriptFile ?? sessionTranscriptFile(m.sessionId);
    if (!file) return null;
    tail = readGoalRelevantTail(file);
  } catch { /* unreadable transcript: the timer's reading stands */ }

  // Compare against the line THIS manager would type now, not the stored
  // objective: the typed line is `/goal <no-done-state prefix> Follow <brief>:
  // <truncated objective>` (see goalLineFor/buildGoalLine), so matching the raw
  // objective against `<command-args>` always read "replaced" and re-armed a
  // live goal every ceiling (live failure 2026-11-25 05:42). Derived from the
  // same builder the arming path uses, so expected and typed cannot drift.
  // Read-only on purpose: goalText would rewrite the brief file (writeFileSync
  // + chmod, consuming pending notes) on every quiet tick past the 46-min mark
  // — a ceiling check must not mutate the brief it is only reading against.
  const verdict = goalStillActiveInTranscript(tail ?? [], goalLineFor(m).replace(/^\/goal\s+/, ""));
  if (verdict?.active) {
    // THE LOG SAID A TIME THAT WAS NOT THE GOAL'S. "last /goal at 06:26 AM" was
    // printed while the newest /goal entry was typed at 05:43 (live 2026-11-25
    // 06:28): the time came from the transcript's newest message, not the
    // verdict's own `at` — the timestamp of the /goal entry that decided this.
    // Print the verdict's time, in local 24-hour HH:MM like every other stamp
    // here; null (a goal entry with no parseable timestamp) prints "?".
    const atStr = verdict.at !== null ? hhmm(verdict.at) : "?";
    logOnly(m, `goal still active (last /goal at ${atStr}) — not re-arming`);
    return null;
  }
  return `armed ${minutesSince(m.lastRearmAt, now)} with no sign of a new goal, and quiet for ${Math.round(quietFor / 1000)}s — assuming it lapsed`;
}

export function reasonToArm(m: ManagedSession, content: string, now: number): string | null {
  if (m.paused || shiftOver(m, now)) return null;

  if (OUT_OF_GOAL.some((re) => re.test(content))) return "the session reported its goal could not be achieved";

  // `now` zeroes the timestamp to force an arming. Without this the age is
  // computed from the epoch and the log says "armed 29779818 min ago", which is
  // true of a number and nonsense about the world — the kind of line that costs
  // somebody ten minutes at three in the morning.
  if (m.lastRearmAt === 0) return FORCED_ARM_REASON;

  const quietFor = Math.max(0, now - m.lastChangeAt);
  const armedFor = Math.max(0, now - m.lastRearmAt);
  const marker = GOAL_ACTIVE.test(content);

  // The goal was cleared (the session's own doing, or the evaluator's) while the
  // operator's stretch is still running: no lapse timer, re-arm on this tick.
  // Paused is the operator's; an occupied input line is never typed over.
  if (!marker && m.shift && m.shift.until > now && (hubHasControl(m) || promptUnsentText(content) === null)) return GOAL_GONE_REASON;

  if (!marker && quietFor > NO_GOAL_GRACE_MS) return `no goal armed (idle ${Math.round(quietFor / 1000)}s)`;

  /**
   * The ceiling — but only over a session that has gone quiet.
   *
   * It exists because the on-screen marker lingers after a goal is met, so a
   * session that finished long ago can look armed forever. What it must not do
   * is fire over a session that is plainly still working, and it did: a
   * six-hour turn crosses the ceiling every forty-five minutes, so the standing
   * objective was re-typed into a session far past the point it describes.
   *
   * That is not the harmless duplicate it first appears. An objective is
   * usually written as a starting instruction — go through all of X, sort them,
   * begin — and delivering it to a session deep in the work reads as an
   * instruction to start over. The manager's own recovery mechanism becomes the
   * thing that undoes the work.
   *
   * A moving pane is direct evidence the session is engaged, and evidence beats
   * the inference drawn from a timer. So the ceiling now needs both: the goal
   * looks old AND nothing is happening.
   */
  const ceiling = ceilingReason(m, content, now, quietFor);
  if (ceiling) return ceiling;
  return null;
}

/**
 * A file whose modification time proves the manager loop is still turning.
 *
 * The process being alive is NOT the same claim, and only the weaker one is
 * observable from outside: a wedged loop inside a healthy process satisfies
 * launchd, answers the socket, and manages nothing. Whatever supervises this
 * from outside needs a fact that only a completed tick can produce, so each
 * tick stamps one.
 *
 * Written every tick rather than on change, because "nothing changed" is a
 * normal and frequent outcome here — a heartbeat that stops during quiet
 * periods reports the healthy case as a failure.
 */
const HEARTBEAT_FILE = join(homedir(), ".aibroker", "manage-heartbeat");

function beat(): void {
  try {
    writeFileSync(HEARTBEAT_FILE, String(Date.now()));
  } catch {
    // A heartbeat that cannot be written must not take the manager down with
    // it; the supervisor treats silence as a stall, which is the safe reading.
  }
}

/**
 * Look for blocking modals, but not on every tick.
 *
 * The check costs an AppleScript round trip, and the machine running these
 * sessions is often the machine they are driving — the same contention that
 * makes a pane read slow. Once a minute is far faster than a person noticing,
 * and cheap enough to leave running forever.
 */
const DIALOG_EVERY_TICKS = 3;
let tickCount = 0;

/** When the current iTerm enumeration failure began; null while reliable. Logged, never alerted. */
let enumerationDownSince: number | null = null;

async function answerBlockingDialogs(): Promise<void> {
  if (Object.keys(state).length === 0) return;
  for (const d of await listDialogsAsync()) {
    const pressed = await answerDialogAsync(d);
    if (pressed) {
      log(`[dialogs] pressed "${pressed}" on ${d.process} — ${d.title}`);
      // A system dialog belongs to no managed session; the app's own inbox is right here.
      alertOperator("", `A system dialog was blocking work — pressed "${pressed}" on ${d.process}${d.title ? ` (${d.title})` : ""}.`);
    } else {
      // Unrecognised prompt: say so and leave it. A dialog nobody can answer
      // safely still needs somebody told, or it blocks the night in silence.
      alertOperator(
        "",
        `A dialog from ${d.process} is on screen and I will not answer it — buttons: ${d.buttons.join(", ") || "none readable"}${d.title ? ` — "${d.title}"` : ""}.`,
      );
    }
  }
}

async function tick(now = Date.now()): Promise<void> {
  setLagPhase("manage:tick");
  let dirty = false;
  beat();

  // A failed osascript enumeration returns [] identically to a genuinely
  // empty machine — reported "ok" with 0 sessions is exactly the silent
  // failure this exists to catch. Reuses the flag every `sessions`/`status`
  // caller already sets; no separate probe.
  const reliable = wasLastEnumerationReliable();
  if (!reliable && enumerationDownSince === null) {
    enumerationDownSince = now;
    const impostors = await findItermBundleIdImpostorsAsync();
    log(`[manage] iTerm enumeration unreliable — episode started${impostors.length ? ` (impostors: ${impostors.map((i) => i.pid).join(", ")})` : ""}`);
  } else if (reliable && enumerationDownSince !== null) {
    log(`[manage] iTerm enumeration recovered after ${Math.round((now - enumerationDownSince) / 1000)}s`);
    enumerationDownSince = null;
  }

  if (++tickCount % DIALOG_EVERY_TICKS === 0) {
    try {
      await answerBlockingDialogs();
    } catch (e) {
      log(`[dialogs] check failed — ${(e as Error).message}`);
    }
  }

  // The live enumeration, once per tick: the drop rule needs it, and the
  // per-session readings below reuse it rather than re-enumerating.
  const liveSnaps = reliable ? await discoverLiveSessionsAsync() : [];
  if (reliable) {
    const before = Object.keys(state).length;
    reattachDormant(liveSnaps, now);
    if (Object.keys(state).length !== before) dirty = true;
  }

  /**
   * A record whose terminal is gone, or whose Claude process is gone, stops
   * being managed — with ONE log line, not a report row.
   *
   * This is what ended the 15314-minute "quiet" rows and the "could not type —
   * will retry" loop for a session that no longer exists: the record survived
   * the session, so every tick kept describing it and every failed type kept
   * promising a retry against nothing. Dropping it is the end of that loop.
   * Guarded on a RELIABLE enumeration: a failed osascript returns [] exactly
   * like an empty machine, and dropping live sessions on that is worse than
   * reporting a stale one.
   */
  const dropIfGone = (m: ManagedSession, proc: { isSession: boolean; pid: string | null } | null, working?: boolean): boolean => {
    const paneExists = liveSnaps.some((s) => s.id === m.sessionId || (s.aibrokerId && s.aibrokerId === m.sessionId));
    const verdict = reliable
      ? shouldDrop(m, { paneExists, proc, now, working })
      : { drop: false, reason: "" };
    if (!verdict.drop) return false;
    const why =
      verdict.reason === "gone"
        ? "the terminal or its Claude process is gone"
        : verdict.reason === "unreadable"
          ? `its pane has been unreadable for ${Math.round((now - (m.unreadableSince ?? now)) / 60_000)} min`
          : `quiet and not running for ${minutesSince(m.lastChangeAt, now)}`;
    log(`[manage] dropped ${m.name} from management — ${why}; not reporting a session that is not there`);
    if (verdict.reason !== "quiet-limit" && shelveDormant(dormant, m, now)) {
      saveDormant(dormant);
      log(`[manage] ${m.name} carries a goal — kept dormant, re-attached when the session is seen again`);
    }
    delete state[m.sessionId];
    // The retry memories die with the record: nothing may keep typing, or
    // promising to retry, at a session that has been dropped.
    inputLineTracking.delete(m.sessionId);
    arming.delete(m.sessionId);
    armingsSinceReport.delete(m.sessionId);
    lastContextLog.delete(m.sessionId);
    return true;
  };

  for (const m of Object.values(state)) {
    const content = await readPaneAsync(m.sessionId);
    if (!content) {
      // A session that cannot be read is not necessarily gone; the tick skips
      // it, but the clock starts. Past DROP_UNREADABLE_MS the terminal is gone
      // and the record goes with it — one log line, not a report row forever.
      m.unreadableSince ??= now;
      if (dropIfGone(m, null)) {
        dirty = true;
        continue;
      }
      continue;
    }
    if (m.unreadableSince !== undefined) {
      delete m.unreadableSince;
      dirty = true;
    }

    const h = hash(content);
    if (h !== m.lastHash) {
      m.lastHash = h;
      m.lastChangeAt = now;
      dirty = true;
    }

    // Resolved once and reused for everything below that needs the pane's
    // process and project — the context sample, the diagnostic log line, and
    // (further down) the handover-due decision. Re-resolving per use is what
    // this file did before and it is one lsof/ps/tail call each time; doing
    // it once per session per tick is the same reading at a fraction of the
    // cost.
    const tickTty = m.tty ?? liveSnaps.find((s) => s.id === m.sessionId)?.tty;
    const tickProc = tickTty ? await processReadingAsync(tickTty) : null;
    // A pane with no Claude on it is a gone session: drop it here, BEFORE any
    // typing happens below, so the "could not type — will retry" loop cannot
    // run against a terminal that no longer holds a session.
    if (dropIfGone(m, tickProc)) {
      dirty = true;
      continue;
    }
    const tickPid = tickProc?.pid ?? null;
    const tickUuid = tickProc?.uuid ?? (tickTty ? liveSnaps.find((s) => s.id === m.sessionId)?.attachUuid : undefined);
    if (tickPid) await primeProcessCwd(tickPid);
    setLagPhase(`manage:${m.name}:transcript`);
    const tickTranscript = tickPid ? transcriptReading(tickPid, tickUuid) : null;
    setLagPhase(`manage:${m.name}:decide`);
    // The ceiling check reads the goal's history from this file (see
    // ceilingReason); recorded here so it is resolved once per tick with the
    // rest of the process lookups rather than again at arm-decision time.
    if (tickTranscript?.file && m.transcriptFile !== tickTranscript.file) {
      m.transcriptFile = tickTranscript.file;
      dirty = true;
    }
    // A turn that ended with nothing running is a stop, not work: the 2-minute
    // "recent transcript" window must not hide it.
    const stopped = turnStoppedIdle(tickTranscript, content, now, hubHasControl(m));
    const working = !stopped && sessionIsWorking(tickTranscript, now);
    const tickUsed = tickTranscript?.contextK ?? null;
    const tickCwd = tickPid ? sessionProjectCwd(tickPid, tickUuid) : null;

    // Sample context for the fill-rate reading in `status`. Pushed only when
    // a real number is available — never a synthetic 0 for a tick where the
    // transcript could not be read, which would read as a session that
    // stopped filling rather than one that could not be measured this tick.
    if (tickUsed !== null) {
      m.contextSamples ??= [];
      m.contextSamples.push({ at: now, k: tickUsed });
      if (m.contextSamples.length > 90) m.contextSamples = m.contextSamples.slice(-90);
      dirty = true;
    }

    /**
     * DIAGNOSTIC: one log line per session per tick, rate-limited.
     *
     * The daemon log had NO record of the context reading or the handover
     * decision anywhere — `liveReading()`'s numbers are computed on demand
     * for `manage status` and never written down otherwise, so the ONE
     * question worth asking after the fact ("was a handover due, and why
     * didn't it fire") had no evidence to answer it from. This is that
     * evidence. Rate-limited to when the reading actually moves — every 20s
     * tick logging an unchanged number would bury the log exactly as badly
     * as saying nothing.
     */
    // Idle for the handover ask's own purposes: NOT "time since the last
    // transcript entry" alone — a long-running tool call leaves that entry
    // old while the session is still working. Only counts as idle time when
    // the transcript's own `working` flag says the turn has actually ended;
    // otherwise forced to 0, which fails every idle floor regardless of how
    // long that entry has sat there.
    const tickIdleMs =
      tickTranscript?.working === false && tickTranscript.lastAt !== null
        ? Math.max(0, now - tickTranscript.lastAt)
        : 0;

    const tickCompaction = compactionReading(m, tickPid, tickTranscript?.file);
    const tickHandoverDecision = handoverDue({
      contextK: tickUsed ?? undefined,
      effectiveK: tickCompaction.effectiveK,
      marginK: resolvedMarginK(m),
      lastAskAt: m.handoverDoneAt,
      handoverDoneK: m.handoverDoneK,
      idleMs: tickIdleMs,
      now,
    });
    /**
     * Same decision with the idle gate lifted: what the hook can deliver
     * regardless of whether the session is ever idle. The re-ask rules stay
     * in — a hook ask is an ask exactly like a typed one, so the gap floor and
     * the new-work floor apply to it too. Lifting only `idleMs` used to let a
     * busy session be asked again seconds after its handover landed (live
     * 2026-11-24: asked at 676k, handover written, asked again 20s later).
     */
    const tickHookDecision = handoverDue({
      contextK: tickUsed ?? undefined,
      effectiveK: tickCompaction.effectiveK,
      marginK: resolvedMarginK(m),
      lastAskAt: m.handoverDoneAt,
      handoverDoneK: m.handoverDoneK,
      idleMs: Number.MAX_SAFE_INTEGER,
      now,
    });
    {
      const prevLog = lastContextLog.get(m.sessionId);
      const kMoved = tickUsed !== null && (prevLog?.k === undefined || Math.abs(tickUsed - prevLog.k) >= 10);
      const reasonMoved = prevLog?.reason !== tickHandoverDecision.reason;
      if (kMoved || reasonMoved || !prevLog) {
        const band = tickUsed !== null ? bandOf(tickUsed, tickCompaction.effectiveK, resolvedMarginK(m)) : "below";
        log(
          `[manage] ${m.name} context=${tickUsed !== null ? `${tickUsed}k` : "unknown"} ` +
            `trigger≈${Math.round(tickCompaction.effectiveK)}k(${tickCompaction.label}) band=${band} ` +
            `due=${tickHandoverDecision.due} reason=${tickHandoverDecision.reason}`,
        );
        lastContextLog.set(m.sessionId, { k: tickUsed ?? (prevLog?.k ?? -1), reason: tickHandoverDecision.reason });
      }
    }

    // The quiet-limit drop, after the transcript reading exists so "not
    // running" is the transcript's own answer rather than the pane's silence.
    if (dropIfGone(m, tickProc, working)) {
      dirty = true;
      continue;
    }

    /**
     * THE BACKSTOP: a managed session whose screen has not moved in a long time.
     *
     * Every specific fault above is a fault somebody already thought of. This
     * one is for the faults nobody has thought of yet, and it is deliberately
     * ignorant of causes: it does not care whether a rollover misfired, a goal
     * failed to land, a clear ate the prompt, or something new. It knows only
     * that a session under management has shown no sign of life for a long
     * time, which is never a state worth preserving.
     *
     * Arming is the response because arming is the cheap direction to be wrong
     * in. Against a genuinely busy session it queues one prompt behind a long
     * turn, costing nothing; against a dead one it is the whole recovery. The
     * asymmetry is the argument — and it is why this fires on a signal as crude
     * as "nothing changed", which no more precise test would improve on.
     *
     * Excluded once `stuckSince` is set: that means arming has already been
     * tried and failed enough to be classed as stuck, and this backstop's
     * response — type into it, and count the typing itself as a change — is
     * exactly the loop the blocked-alert exists to stop. Firing here would
     * reset `lastChangeAt` right when the blocked check needs it to keep
     * climbing, silently clearing the confirmed-blocked state without the
     * session having moved at all.
     */
    if (!m.paused && !m.handoverAskedAt && !m.stuckSince && now - m.lastChangeAt > STUCK_AFTER_MS) {
      // ROUTINE SELF-RECOVERY: the manager arms and moves on. The operator has
      // nothing to do, so this is a log line only — never a push (live
      // 2026-11-29: 50 of these buzzed the phone into whatever session was
      // open). A recovery that keeps failing ends up in the blocked alert,
      // which IS operator-facing.
      logOnly(
        m,
        `nothing has moved on that screen for ${minutesSince(m.lastChangeAt, now)} — arming, because a managed session is never meant to be still this long`,
      );
      // Counted as a change so a session that stays stuck is not re-armed every
      // tick: this is a recovery, and a recovery that repeats is a loop.
      m.lastChangeAt = now;
      m.lastRearmAt = 0;
      delete m.queuedArmAt;
      dirty = true;
    }

    /**
     * A timed screen decision reverts itself.
     *
     * Checked before anything else in the tick, because the whole value is that
     * it happens without a person: "hands on for eight hours" has to hand the
     * screen back at the eighth hour whether or not anybody is awake to ask.
     */
    /**
     * The end of a shift, which is a stand-down and not a kill.
     *
     * Arming stops; nothing is interrupted. A session mid-turn finishes it, and
     * the objective stays so that `resume` picks the work up rather than
     * starting it over. Announced once, because a fleet that quietly stopped
     * looks exactly like a fleet that is still going.
     */
    if (m.shift && now >= m.shift.until && !m.shift.endReported) {
      m.shift.endReported = true;
      m.paused = true;
      // A grant must never outlive the shift it was made for. Handing it back
      // here means the operator finds their own machine in the morning without
      // having to remember which of the night's decisions is still in force.
      if (m.shift.visual) {
        try {
          returnToOperator("shift ended — grant returned by the manager");
          delete m.screenSince;
        } catch (e) {
          log(`[manage:${m.name}] could not return the screen — ${(e as Error).message}`);
        }
      }
      logOnly(m, `shift over after ${Math.round((now - m.shift.startedAt) / 3_600_000)}h — no longer arming; the objective is kept, \`resume\` continues it`);
      dirty = true;
    }
    // After the window the native goal must stop blocking the session's Stop.
    // Once per shift; retried each tick until the pane is at an empty prompt.
    if (m.shift && now >= m.shift.until && !m.shift.goalCleared) {
      const r = await clearGoal(m.sessionId, {
        live: () => readSessionContentAsync(m.sessionId, 5),
        readPane: () => readPaneAsync(m.sessionId, { fresh: true }),
        paste: (t) => pasteTextIntoSession(m.sessionId, t),
        enter: () => sendEnterKey(m.sessionId),
      });
      if (r === "cleared") {
        m.shift.goalCleared = true;
        logOnly(m, "goal window ended — cleared the session's goal (/goal clear) so it no longer blocks the stop");
        dirty = true;
      }
    }

    /**
     * Keep the screen for as long as the shift was given.
     *
     * The grant is an idle window, refreshed by each pointer call, so a session
     * that spends two hours reading code and running tests loses the screen for
     * having worked — and finds out only when it next needs to look at
     * something. Renewing here is the arming rule applied to the other half of
     * what was handed over: a standing decision has to be restated to survive,
     * whether it is the objective or the controls.
     *
     * The operator always wins. An operator hold taken AFTER the shift began is
     * a deliberate act and is left alone — reported once, then obeyed.
     */
    const lease = screenLease(m, now);
    if (lease) {
      try {
        const controls = readControls();
        const v = screenVerdict(controls, lease.since, lease.until, now);
        if (v.action === "renew") {
          grantUntil(lease.until, `held until ${new Date(lease.until).toISOString()} by the manager`);
          note(m, `screen grant renewed — ${v.why}`);
          dirty = true;
        } else if (v.action === "stand-off" && !m.screenStandOffReported) {
          m.screenStandOffReported = true;
          /*
           * "The operator" is the safe reading, not a proven one.
           *
           * The pointer tool's file records only that somebody wrote an
           * operator hold; a session standing itself down writes exactly the
           * same thing. Leaving the screen alone is right either way — it is
           * the operator's machine — but reporting it as their doing, when the
           * lease still had time on it, hides the case that has already cost a
           * night: a session deciding on its own that its time was up. So the
           * message says how much was left and lets a person judge.
           */
          const left = Math.max(0, Math.round((lease.until - now) / 60_000));
          alert(
            m,
            `the screen went back to the operator with ${left} min still on the grant — leaving it with them; visual work stops, everything else carries on. If that was not you, the session stood itself down: \`hands on until HH:MM\` puts it back`,
          );
          m.noScreen = true;
          m.lastRearmAt = 0;
          delete m.queuedArmAt;
          dirty = true;
        }
      } catch (e) {
        log(`[manage:${m.name}] screen check failed — ${(e as Error).message}`);
      }
    } else if (m.noScreen) {
      /*
       * The mirror case: the manager is withholding while the pointer tool
       * would allow a click. Somebody handed the screen over without the
       * manager hearing about it, and the next arming will countermand them —
       * that is exactly how a night of visual work was lost, and it stayed
       * invisible because nothing compared the two.
       */
      try {
        const tool = readControls(undefined, now);
        if (tool.effective === "agent" && !m.screenDisagreementReported) {
          m.screenDisagreementReported = true;
          const ends = new Date(tool.until!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          alert(
            m,
            `the screen was handed over outside the manager (grant runs to ${ends}) — I am still telling it to do no pointer work, so the two disagree. \`hands on until ${ends}\` makes it stick`,
          );
          dirty = true;
        } else if (tool.effective !== "agent" && m.screenDisagreementReported) {
          delete m.screenDisagreementReported;
          dirty = true;
        }
      } catch (e) {
        log(`[manage:${m.name}] screen check failed — ${(e as Error).message}`);
      }
    }

    /*
     * A shift outranks a timed hands decision that expires inside it.
     *
     * The night this was written for: a screen grant made with `hands on for
     * N hours` ran out while the work it was made for was still going. The
     * manager did exactly as told — typed "my controls", the session stopped
     * all visual work and announced it had handed the controls back — and
     * nothing gave them back, because a timed decision knows only its own
     * clock. Hours of visual work were lost to a permission that expired
     * while the permission it was part of was still running.
     */
    if (m.handsUntil && now >= m.handsUntil && m.shift?.visual && now < m.shift.until) {
      m.handsUntil = m.shift.until;
      m.handsWas = false;
      note(m, "timed screen grant extended to the end of the shift, which is still running");
      dirty = true;
    }

    if (m.handsUntil && now >= m.handsUntil) {
      const wasOff = m.handsWas === true;
      delete m.handsUntil;
      delete m.handsWas;
      m.noScreen = !wasOff;
      if (m.noScreen) delete m.screenSince;
      else m.screenSince = now;
      await typeIntoSession(
        m.sessionId,
        m.noScreen
          ? "The time you had the screen for is up — my controls. The operator may be back at the machine, so stop screen and pointer work now, write down how far you got and what still needs checking on screen, and carry on with everything that does not need it."
          : "your controls. The screen is yours again — the operator's hold has expired. You may resume visual work where your notes left it.",
      );
      logOnly(m, m.noScreen ? "timed grant expired — screen work stopped" : "timed hold expired — screen work permitted again");
      dirty = true;
    }

    /**
     * A clear that was typed earlier, landing late.
     *
     * Kept OUTSIDE the rollover block because that block is no longer running
     * by the time this usually happens: the rollover gave up waiting, the
     * session stayed in its turn for another half hour, and the clear finally
     * executed with nothing left watching for it. Without this, the pending
     * flag would never be lifted and the session could never roll over again —
     * a safety catch that, having done its job once, quietly became a lock.
     */
    if (m.clearPendingSince && !m.clearTypedAt) {
      if (CLEARED_BANNER.test(content) && !QUEUED_INPUT.test(content)) {
        logOnly(m, `the clear typed ${minutesSince(m.clearPendingSince, now)} ago has landed — arming the fresh session`);
        clearLanded(m);
        dirty = true;
      }
    }

    /**
     * ROLLING OVER BEFORE THE WALL.
     *
     * A session that fills its context does not degrade gracefully; it starts
     * losing the thread while still appearing to work, which is the worst of
     * both — it is producing output nobody should trust. So at a threshold it
     * is asked to write down what it knows, and only once that is ON DISK is it
     * cleared and re-armed.
     *
     * THE ORDER IS THE WHOLE DESIGN, and the previous attempt at this got it
     * wrong: it cleared first and deleted the very file it was meant to
     * preserve. Nothing here deletes anything, the handover is verified by
     * reading the file back rather than by the session saying it wrote one, and
     * a session that does not produce a handover is left alone rather than
     * cleared. Losing a cycle is recoverable; clearing an unrecorded session is
     * not.
     */
    if (!m.paused && m.handoverAskedAt) {
      const wrote = handoverChanged(m);
      if (wrote && !m.clearAfterHandover) {
        /**
         * HANDOVER WRITTEN, AND THAT IS THE WHOLE JOB.
         *
         * Clearing used to follow automatically and it was the wrong half of
         * the idea. A clear cannot execute while a turn is running, and a
         * session working towards a goal does not end its turn — so the clear
         * waited in the input queue, and every fresh attempt added another,
         * until a queue of them stood ready to fire in sequence against
         * whatever sessions happened to exist by then.
         *
         * Meanwhile the thing it was protecting against turned out to be
         * handled: the terminal compacts by itself at the limit and the
         * session carries on working through it. What compaction costs is
         * detail, and detail is exactly what the handover has already written
         * to disk. So the valuable half runs and the dangerous half does not,
         * unless somebody asks for it by name.
         */
        log(`[manage] ${m.name} handover written (${m.handoverAskedPath ?? "project TODO Continue section"} changed)`);
        // The episode this session was being nagged about is over: close it in
        // the log only. The operator already got the miss; a recovery that
        // succeeded needs no further action from them.
        if (m.handoverMisses !== undefined && m.handoverMisses > 0) {
          logOnly(m, `handover landed after ${m.handoverMisses} missed ask${m.handoverMisses > 1 ? "s" : ""} — the session is back on track`);
        }
        delete m.handoverMisses;
        delete m.handoverMissedAt;
        try { unlinkSync(handoverMarkerPath(m.sessionId)); } catch { /* already consumed */ }
        logOnly(m, "handover written — leaving the session to compact on its own rather than clearing it");
        m.handoverDoneAt = now;
        m.handoverDoneK = (await contextK(m)) ?? undefined;
        delete m.handoverAskedAt;
        delete m.handoverWas;
        delete m.handoverAskedPath;
        dirty = true;
        continue;
      }
      if (wrote) {
        /**
         * A CLEAR CANNOT LAND WHILE A GOAL IS ARMED.
         *
         * Observed rather than reasoned: the goal enforcement blocks the turn
         * from ending, the terminal will not read queued input until the turn
         * ends, and so `/clear` sits in the input line indefinitely while the
         * session repeats that it has nothing to add. The blocker does give up
         * after several attempts, which is why this waits rather than retries.
         *
         * TYPING IT AGAIN IS THE WRONG MOVE and the tempting one: a second
         * `/clear` queues behind the first and fires afterwards, against the
         * FRESH context — wiping the very session that just started. So this
         * types once, then watches the context figure, which is the artefact.
         */
        if (!m.clearTypedAt) {
          if (m.clearPendingSince && now - m.clearPendingSince < CLEAR_PENDING_MAX_MS) {
            // An earlier clear is still unaccounted for. Typing another would
            // put two in a queue that fires against two different sessions.
            logOnly(
              m,
              `a clear typed ${minutesSince(m.clearPendingSince, now)} ago has still not landed — not typing another, and not rolling over again until it does`,
            );
            endRollover(m);
            dirty = true;
            continue;
          }
          logOnly(m, "handover written — asking it to clear");
          await typeIntoSession(m.sessionId, "/clear");
          m.clearTypedAt = now;
          m.clearPendingSince = now;
          m.contextAtClear = (await contextK(m)) ?? undefined;
          dirty = true;
          continue;
        }

        /**
         * DID THE CLEAR LAND? ASK THE SCREEN, NOT ONLY THE NUMBER.
         *
         * The context figure was the sole test and it failed in the one way
         * that mattered: `contextK` can return null — the pane's pid, and
         * thence its transcript, is not always resolvable — and a null at the
         * moment the clear was typed leaves `contextAtClear` undefined, which
         * makes the drop test unsatisfiable FOREVER AFTER. Not flaky: a
         * rollover begun during that blind moment could never be seen to
         * finish, however cleanly it did.
         *
         * So the pane corroborates, via the startup banner — see
         * CLEARED_BANNER for why that particular mark and not the more obvious
         * one. Either witness alone is enough; neither is trusted to be
         * available.
         */
        /**
         * THE BANNER IS THE PROOF. THE NUMBER IS ONLY THE DETAIL.
         *
         * A falling context figure was the original test and it cannot do the
         * job, because a clear is not the only thing that empties a context:
         * the terminal compacts on its own near the limit, and compaction
         * produces exactly the same collapse in the same figure. Believing it
         * would mean declaring a clear that never happened, dropping the guard
         * that stops another being typed, and arming a session that is still
         * mid-turn with clears queued behind it.
         *
         * Compaction redraws no banner. Only starting and clearing do, and
         * inside this window only clearing is possible — so the banner alone
         * decides, and the number is reported beside it because it is useful
         * to read, not because it is being trusted.
         */
        const nowK = await contextK(m);
        const fell = m.contextAtClear !== undefined && nowK !== null && nowK < m.contextAtClear / 2;
        if (CLEARED_BANNER.test(content) && !QUEUED_INPUT.test(content)) {
          logOnly(
            m,
            fell
              ? `cleared — fresh session on the pane, context fell from ${m.contextAtClear}k to ${nowK}k; re-arming`
              : "cleared — the pane is showing a fresh session; re-arming",
          );
          clearLanded(m);
          dirty = true;
          continue;
        }

        if (now - m.clearTypedAt > HANDOVER_GRACE_MS) {
          /**
           * GIVING UP ON THE ROLLOVER IS NOT GIVING UP ON THE SESSION.
           *
           * This is where eight hours went. The branch was right to refuse a
           * SECOND clear — that would fire against a fresh context and wipe
           * it — but it also declined to arm, and those are different acts. It
           * then left `lastRearmAt` untouched, so ordinary arming stayed
           * blocked behind the stale on-screen goal marker until the 45-minute
           * ceiling expired. A cleared session sat at an empty prompt for the
           * whole of it, reading as "working" the entire time.
           *
           * Arming is safe under BOTH readings of an ambiguous outcome. If the
           * clear did land, arming is exactly what the fresh session needs. If
           * it did not, arming re-states the objective to a session that still
           * has its context, which costs one prompt. There is no reading in
           * which doing nothing is the better move, so this no longer does
           * nothing.
           */
          alert(
            m,
            "the clear was typed and could not be confirmed — NOT typing a second one, " +
              "but arming anyway: an armed session is safe whether or not the clear landed",
          );
          endRollover(m);
          dirty = true;
        }
        continue;
      }
      if (now - m.handoverAskedAt > HANDOVER_GRACE_MS) {
        // NOTIFICATION, once per episode — see handoverMissed().
        handoverMissed(m, "asked for a handover and did not get one — NOT clearing, the session keeps its context", now);
        try { unlinkSync(handoverMarkerPath(m.sessionId)); } catch { /* consumed already */ }
        delete m.handoverAskedAt;
        delete m.handoverWas;
        dirty = true;
      }
      // Still waiting. Do not arm anything on top of a session that is writing.
      continue;
    }

    // No new rollover while a clear is still unaccounted for. Context stays
    // high precisely because the clear has not landed, so without this the
    // threshold re-qualifies the session every tick and the rollover machinery
    // runs in a circle, each lap adding another clear to the queue.
    //
    // NOTE: `m.handoverFile` is NOT required here. It used to be, and that
    // was the actual root cause found by investigation — the ask never fires
    // for a session nobody has run `manage <session> handover <path>` on,
    // whatever the threshold arithmetic says, and most managed sessions never
    // have that command run on them. A named file stays the explicit,
    // preferred target; an unnamed session still gets asked, at a sane
    // default (see defaultHandoverTarget) or, failing that, with no path at
    // all rather than not asking.
    /**
     * A hook-delivered handover that landed: record it on the hook's own
     * clock and clear the pending ask, so the next tick cannot re-ask a
     * session that just wrote its handover down.
     */
    if (m.hookAskedAt && m.hookAskedPath) {
      const hookWrote = fileFingerprint(m.hookAskedPath) !== (m.hookWas ?? "");
      if (hookWrote) {
        log(`[manage] ${m.name} handover written via hook (${m.hookAskedPath} changed)`);
        // The episode this session was being nagged about is over: close it in
        // the log only. The operator already got the miss; a recovery that
        // succeeded needs no further action from them.
        if (m.handoverMisses !== undefined && m.handoverMisses > 0) {
          logOnly(m, `handover landed after ${m.handoverMisses} missed ask${m.handoverMisses > 1 ? "s" : ""} — the session is back on track`);
        }
        delete m.handoverMisses;
        delete m.handoverMissedAt;
        try { unlinkSync(handoverMarkerPath(m.sessionId)); } catch { /* consumed already */ }
        m.handoverDoneAt = now;
        m.handoverDoneK = (await contextK(m)) ?? undefined;
        delete m.hookAskedAt;
        delete m.hookWas;
        delete m.hookAskedPath;
        delete m.handoverAskedAt;
        delete m.handoverWas;
        delete m.handoverAskedPath;
        dirty = true;
      } else if (now - m.hookAskedAt > HANDOVER_GRACE_MS) {
        // The hook asked and nothing was written: give up on it the same way
        // a typed ask is given up on, so the clock stops counting forever.
        // NOTIFICATION, once per episode — see handoverMissed().
        handoverMissed(m, "asked for a handover via hook and did not get one — NOT clearing, the session keeps its context", now);
        try { unlinkSync(handoverMarkerPath(m.sessionId)); } catch { /* consumed already */ }
        delete m.hookAskedAt;
        delete m.hookWas;
        delete m.hookAskedPath;
        delete m.handoverAskedAt;
        delete m.handoverWas;
        delete m.handoverAskedPath;
        dirty = true;
      }
    }

    if (!m.paused && !m.handoverAskedAt && !m.clearPendingSince) {
      // Reuses the pid/context/decision already resolved once above, for
      // every managed session, so the diagnostic log and the actual ask are
      // never able to disagree about what was seen this tick.
      const used = tickUsed;
      const decision = tickHandoverDecision;
      const viaHook = !decision.due && tickHookDecision.due;
      const grownBy = used !== null && m.handoverDoneK !== undefined ? used - m.handoverDoneK : null;

      if (decision.due || viaHook) {
        const notesDirExists = tickCwd ? existsSync(join(tickCwd, "Notes")) : false;
        const target = pickHandoverTarget({
          handoverFile: m.handoverFile,
          sinkDescription: projectSinkDescription(tickCwd),
          defaultPath: defaultHandoverTarget(tickCwd, notesDirExists),
        });
        const askedPath = target.path;

        m.handoverAskedAt = now;
        m.handoverAskedPath = askedPath;
        m.handoverWas = askedPath ? fileFingerprint(askedPath) : undefined;

        if (viaHook) {
          /**
           * THE HOOK PATH KEEPS ITS OWN CLOCK.
           *
           * `handoverDoneAt` is only ever set by a typed ask's read-back, and
           * a busy session never confirms one — so the hook path had no clock
           * of its own and was asked again seconds after the handover it just
           * delivered (live 2026-11-24: asked at 676k, written, asked again at
           * 685k twenty seconds later). This records the ask and watches the
           * same target file the typed path watches; when it changes, the handover
           * landed and the gap/new-work rules below hold the next ask off.
           */
          writeHandoverMarker(m.sessionId, {
            contextK: used ?? 0,
            triggerK: Math.round(tickCompaction.effectiveK),
            target: askedPath ?? target.description ?? "the project's Notes/TODO.md ## Continue section",
            path: askedPath ?? null,
            askedAt: now,
          });
          m.hookAskedAt = now;
          m.hookAskedPath = askedPath;
          m.hookWas = askedPath ? fileFingerprint(askedPath) : undefined;
          log(
            `[manage] ${m.name} handover asked via hook at ${used}k (band ${bandOf(used ?? 0, tickCompaction.effectiveK, resolvedMarginK(m))}) ` +
              `target=${askedPath ?? "Notes/TODO.md ## Continue"} reason=${tickHookDecision.reason}`,
          );
          note(m, `at ${used}k tokens (${tickHookDecision.reason}) — handover ask left for the hook (session is busy)`);
          dirty = true;
          continue;
        }
        const topUp = m.handoverDoneAt !== undefined && (decision.reason === "refresh" || decision.reason.startsWith("warm-up — work"));
        await typeIntoSession(
          m.sessionId,
          buildHandoverInstruction({
            kind: decision.reason === "immediate" ? "urgent" : topUp ? "top-up" : "first",
            usedK: used,
            grownByK: grownBy,
            askedPath,
            description: target.description,
            clearAfter: !!m.clearAfterHandover,
          }),
        );
        logOnly(
          m,
          `at ${used}k tokens (${decision.reason})` +
            (grownBy !== null ? `, ${grownBy}k of new work since the last one` : "") +
            ` — asked for a handover${m.clearAfterHandover ? " before rolling over" : " before it compacts"}` +
            (target.source !== "none" ? ` — target (${target.source}): ${askedPath ?? target.description}` : " — no target resolved, asked without naming a path"),
        );
        // The idle age that justified typing into this session now — the
        // un-gated ask reaches every managed session, not just the one
        // opted-in session it used to, so the evidence for "this was a safe
        // moment to interrupt it" belongs in the log every single time.
        log(
          `[manage] ${m.name} handover asked via typed at ${used}k (band ${bandOf(used ?? 0, tickCompaction.effectiveK, resolvedMarginK(m))})`,
        );
        log(
          `[manage] ${m.name} asked for handover: context=${used}k band=${bandOf(used ?? 0, tickCompaction.effectiveK, resolvedMarginK(m))} ` +
            `idle=${Math.round(tickIdleMs / 1000)}s target=${askedPath ?? "none"}`,
        );
        dirty = true;
        continue;
      }
    }

    /**
     * BLOCKED: waiting on a human decision that arming cannot supply.
     *
     * This is the fix for a session that hit a permission or security
     * prompt overnight — even bypass mode escalates some of these — and sat
     * answered by nobody for four hours while the manager kept typing the
     * goal at it and logging "will retry". Typing MORE text at a modal does
     * not help; at best it queues, at worst it lands somewhere the operator
     * never sees. So this is checked BEFORE any arm attempt below, and it
     * never answers the prompt itself — only says, loudly, that it exists.
     *
     * Gated on holding a screen grant (`lease`, computed above) because
     * confirming a screenshot requires bringing that iTerm2 window to the
     * front via AppleScript, which steals whatever window currently has the
     * operator's focus. Without a grant that is not this manager's window to
     * take, so a session in that state gets no special handling here and
     * simply keeps going through the ordinary arm path below — worse than
     * ideal, but never worse than before this existed.
     *
     * Gated on the pane having been quiet for WORKING_RECENT_MS: a session
     * whose transcript moved inside that window is mid-turn, not stuck, so
     * neither blockedReason nor the alert below run for it at all. This
     * delays a real permission prompt's alert by up to WORKING_RECENT_MS
     * from when it would otherwise fire — it never suppresses one, since a
     * genuinely stuck session goes quiet on the transcript too.
     */
    /**
     * API-RETRY KEEP-ALIVE — ahead of every gate below that continues on a
     * busy or blocked pane, because the retry wait IS the busy state here and
     * waiting it out loses the stretch: Claude Code retries three times and
     * gives up, leaving the goal frozen over a session that is only sleeping
     * between its own retries. The banner coexists with "Goal still active",
     * so this never re-arms — it only breaks the retry wait.
     */
    // API-ERROR STREAK ALERT — ahead of every gate below that continues on a
    // busy pane: during the incident the retry entries kept the transcript
    // moving, so `working` was true and nothing after it ever ran. Reading is
    // from the transcript tail; arming is untouched (see apiErrorAlert).
    if (apiErrorAlert(m, now)) dirty = true;

    if (apiRetryNudge(m, content, now)) {
      dirty = true;
      continue;
    }

    // Goal gone — or a forced arm (now / supervise with a new goal, asked by a
    // session that is itself mid-turn) — mid-turn: queue the arm behind the
    // turn instead of waiting for an idle tick.
    /**
     * THE FIRST ARM AFTER A SET_GOAL IS NOT HELD BY THE IDLE GATE.
     *
     * `set_goal`/`supervise` set `lastRearmAt = 0`, the "arm now" sentinel, and
     * the contract says the `/goal` line is typed even mid-turn — Claude Code
     * queues a submitted line and runs it at the next turn boundary. But the
     * idle gate below only ever let an arm through when the pane went quiet,
     * so a session that never goes quiet was never armed: live 2026-11-24, a
     * goal set at 21:45:06 sat "arm pending" for three minutes and the operator
     * had to type `/goal` by hand. A forced arm is exactly the case the queue
     * path exists for; `busyGoalGoneReason` already handles it once `working`
     * is true, but a session that looks idle-but-not-yet-armed falls through
     * the gate below too. So: any forced arm whose read-back sees an empty
     * input line goes out now, idle or not — only never over unsent text, which
     * `arm()` itself enforces via promptUnsentText.
     */
    const forcedArm = m.lastRearmAt === 0 && !m.paused && !shiftOver(m, now) && (hubHasControl(m) || promptUnsentText(content) === null)
      && !(m.queuedArmAt && now - m.queuedArmAt < QUEUED_ARM_WAIT_MS);
    if (forcedArm) {
      const queued = await tryExclusive(arming, m.sessionId, () => arm(m, FORCED_ARM_REASON));
      if (queued === undefined || queued === "untyped") {
        // Nothing went out this tick; the sentinel survives and the next tick tries again.
        note(m, `${FORCED_ARM_REASON} — could not type it this tick, will retry`);
      } else {
        m.lastRearmAt = now;
        delete m.queuedArmAt;
        if (queued === "failed") note(m, `${FORCED_ARM_REASON} — typed mid-turn, not confirmed yet; it queues behind the turn`);
        else note(m, `${FORCED_ARM_REASON} — armed`);
      }
      dirty = true;
      continue;
    }

    const queuedReason = busyGoalGoneReason(m, content, now, working && !paneLooksIdle(content, now - m.lastChangeAt, PANE_IDLE_FLOOR_MS, hubHasControl(m)));
    if (queuedReason && now - m.lastRearmAt >= REARM_COOLDOWN_MS) {
      // Pending whether or not the read-back saw it land: a queued line is invisible until the turn ends.
      m.queuedArmAt = now;
      const queued = await tryExclusive(arming, m.sessionId, () => arm(m, queuedReason));
      // Keep the mark whenever a line was typed and Enter sent — "armed" or
      // "failed" (typed mid-turn, unconfirmed: it queues invisibly behind the
      // turn). Dropping it on "failed" retypes another /goal every tick and
      // piles them up behind the turn. Only "untyped" (nothing was ever typed)
      // or undefined (lock busy) clears it, so the next tick may try again.
      if (queued === undefined || queued === "untyped") delete m.queuedArmAt;
      if (queued === "failed") note(m, `${queuedReason} — not confirmed, waiting for the turn to end or the marker`);
      dirty = true;
      continue;
    }

    if (!m.paused && lease) {
      if (working) {
        const hadState = m.blockedSince !== undefined || m.blockedAlertedAt !== undefined || m.stuckSince !== undefined;
        if (hadState) {
          delete m.stuckSince;
          delete m.blockedSince;
          delete m.blockedAlertedAt;
          m.armFailStreak = 0;
          dirty = true;
          note(m, `working (transcript moved <${Math.round(WORKING_RECENT_MS / 1000)}s ago) — not blocked, not arming`);
        }
        continue;
      }
      const blocked = blockedReason(m, content, now);
      if (blocked) {
        if (!m.blockedAlertedAt || now - m.blockedAlertedAt >= BLOCKED_REALERT_MS) {
          const quietMin = Math.round(Math.max(0, now - m.lastChangeAt) / 60_000);
          m.blockedSince ??= now;
          m.blockedAlertedAt = now;
          const caption =
            `⚠️ ${m.name} looks blocked (${blocked}) — no change for ${quietMin}m. ` +
            `Needs your approve/decline; I will not answer it.`;
          void alertBlocked(m, caption);
          note(m, `blocked (${blocked}) — alerted the operator, not arming`);
          dirty = true;
        }
        continue;
      }
      // Recovery. Gated on having ALREADY confirmed-and-alerted a block —
      // not merely on armFailStreak/stuckSince being set — because quietFor
      // is, by construction, still under BLOCKED_STATIC_MS for the entire
      // ramp from "stuck" to "confirmed blocked": clearing on that alone
      // would wipe stuckSince on the very next tick, every time, and the
      // alert below would never get a chance to fire. Once blockedSince
      // exists, though, BLOCKED_STATIC_MS of true silence already elapsed,
      // so a later drop in quietFor is unambiguously the session moving on
      // its own, not an artifact of this manager's own last typed attempt.
      if (m.blockedSince !== undefined || m.blockedAlertedAt !== undefined) {
        m.armFailStreak = 0;
        delete m.stuckSince;
        delete m.blockedSince;
        delete m.blockedAlertedAt;
        dirty = true;
      }
    }

    // Mid-turn — typing here queues invisibly and the read-back that confirms
    // an arming can never see it land. Logged at most once every 5 minutes
    // (the skip itself runs every tick regardless) so a session in a long
    // turn does not fill its own history with the same line.
    if (working && !paneLooksIdle(content, now - m.lastChangeAt, PANE_IDLE_FLOOR_MS, hubHasControl(m))) {
      if (!m.busyNotedAt || now - m.busyNotedAt >= 5 * 60_000) {
        note(
          m,
          `busy — transcript moved <${Math.round(WORKING_RECENT_MS / 1000)}s ago and pane not idle; not arming`,
        );
        m.busyNotedAt = now;
        dirty = true;
      }
      continue;
    }

    // Once arming has failed enough to be considered stuck, stop typing into
    // the session — the only way BLOCKED_STATIC_MS of true quiet is ever
    // reached is if this manager is not the one refreshing the pane every
    // REARM_COOLDOWN_MS. This is what actually fixes the overnight bug: the
    // old code kept re-arming (and re-spamming) forever because each retype
    // reset lastChangeAt and the freeze detector never got a quiet window.
    //
    // But a DEMANDED arm is never held here (2026-10-17 14:42): the cap had
    // marked the session stuck while the operator was mid-demand, and this
    // gate then muted every tick after it — the demanded arm was never even
    // typed. A demand outranks a backoff it had no part in earning.
    if (stuckBackoffHolds(m)) continue;

    if (now - m.lastRearmAt < REARM_COOLDOWN_MS) continue;

    let reason = reasonToArm(m, content, now);
    const over = shiftOver(m, now);
    if (over && m.shift && !m.shift.lapseNoted) {
      m.shift.lapseNoted = true;
      note(m, "until passed — no more nudges/arms");
      dirty = true;
    }
    if (stopped && !m.paused && !over && (!reason || reason.startsWith("no goal armed")) && !GOAL_ACTIVE.test(content)) {
      reason = STOPPED_REASON;
    }
    if (!reason && stopped && !m.paused && !over && stopNudgeDue(m, now, tickTranscript?.lastAt ?? null)) {
      // Marker still up but the turn ended on nothing: nudge (on the brief's interval when it has one), not at the lapse timer.
      if (!await typeNudge(m, NUDGE_TEXT, realNudgeDeps(m))) continue;
      m.lastNudgeAt = now;
      note(m, `${STOPPED_REASON.replace("re-arming", "nudged to continue")}`);
      dirty = true;
      continue;
    }
    if (!reason) {
      // Idle at an empty prompt past the `every` interval: a short nudge, not the full goal.
      if (nudgeDue(m, content, now, tickTranscript?.lastAt ?? null)) {
        if (!await typeNudge(m, NUDGE_TEXT, realNudgeDeps(m))) continue;
        m.lastNudgeAt = now;
        note(m, `idle ${m.nudgeEveryMin}+ min at an empty prompt — nudged to continue`);
        dirty = true;
      }
      continue;
    }

    /**
     * A GOAL THAT CANNOT BE CONFIRMED IS NOT RETRIED FOREVER.
     *
     * Arming types the objective and then reads it back off the pane; when the
     * read fails the attempt is honestly recorded as not armed, and the
     * arm-now sentinel stays set so the next tick tries again. That is right
     * once and wrong indefinitely: a session busy in a long turn queues the
     * text instead of showing it, so the read keeps failing while every
     * attempt adds another copy of the goal to its input queue. Three of them
     * waiting to fire in sequence is the same fault the clears had, reached by
     * a different road.
     *
     * So the retries are counted and stopped. Backing off restores the
     * ordinary rules — the session is still managed, and the next genuine
     * lapse arms it — and the operator is told, because a manager that has
     * given up on delivering a goal is the one thing it must never do quietly.
     *
     * Counting is for GENUINE FAILURES only. On 2026-10-17 14:42 the count
     * also took guard skips: the operator, mid-demand ("arm NOW"), was typing
     * into the pane, three occupied-line ticks crossed the cap, the cap
     * consumed the forced-arm sentinel, and the manager — told to act — never
     * typed at all. A guard declining is the system working, not the attempt
     * failing.
     */
    const armed = await tryExclusive(arming, m.sessionId, () => arm(m, reason));
    if (armed === undefined) continue; // another arm for this session is in flight
    dirty = true;
    applyArmResult(m, armed, now);
  }

  if (dirty) saveState(state);
  // No report here, ever. The manager report is asked-for only
  // (managerReportText, via `manage status` / the MCP call); a tick that pushed
  // one on a timer — and fired it immediately after a daemon restart — was the
  // unsolicited notice the operator's standing rule forbids.
}

/**
 * One tick over one entry of the caller's, for tests.
 *
 * The live loop reads the module's state; a test that wants to watch ONE
 * decision — a handover landing, a clear coming in, a session that stopped
 * answering — would otherwise have to write managers.json and share the
 * module's state with every other entry in it. So the entry is installed
 * under its own id for the duration of the tick and taken back afterwards,
 * and the live loop is untouched. Nothing else about a tick changes: same
 * reads, same writes to the entry it is handed.
 */
export async function runTickForTest(now: number, entry: ManagedSession): Promise<void> {
  const saved = state[entry.sessionId];
  state[entry.sessionId] = entry;
  try {
    await tick(now);
  } finally {
    if (saved === undefined) delete state[entry.sessionId];
    else state[entry.sessionId] = saved;
  }
}

/**
 * Records that describe no live terminal stop being managed, at load.
 *
 * Daemon start used to replay every stale record as a report; now stale
 * records are simply dropped here, with one log line each, and the loop starts
 * clean. Only pane-existence drops run at load — a quiet-limit drop needs the
 * transcript's "not running" reading, which the tick has. Guarded on a
 * reliable enumeration: a failed osascript must not empty the machine.
 */
async function dropGoneOnLoad(): Promise<void> {
  const live = await discoverLiveSessions();
  if (!wasLastEnumerationReliable()) return;
  let dropped = 0;
  for (const m of Object.values(state)) {
    const paneExists = live.some((s) => s.id === m.sessionId || (s.aibrokerId && s.aibrokerId === m.sessionId));
    if (!paneExists) {
      log(`[manage] dropped ${m.name} from management — its terminal no longer exists; not reporting a session that is not there`);
      if (shelveDormant(dormant, m, Date.now())) {
        saveDormant(dormant);
        log(`[manage] ${m.name} carries a goal — kept dormant, re-attached when the session is seen again`);
      }
      delete state[m.sessionId];
      dropped++;
    }
  }
  if (dropped) saveState(state);
  reattachDormant(live, Date.now());
}

/**
 * The handover instruction typed into a session — one text for both callers:
 * the watcher before a compaction and `aibroker handover` / `/handover` now.
 *
 * A dated handover starts empty each day, and an empty one is worse than none:
 * it reads as authoritative and says nothing. So the instruction carries the
 * rule for that case rather than assuming the session will think of it.
 * Wording follows `kind`: urgent has no time to spare; top-up is about the work
 * SINCE the last one; first is a plain request; now is the operator's ask with
 * no context figure, and also covers what a post-compact self needs (open
 * workers and specs, decisions, lessons).
 */
export function buildHandoverInstruction(i: {
  kind: "urgent" | "top-up" | "first" | "now";
  usedK?: number | null;
  grownByK?: number | null;
  askedPath?: string | null;
  description?: string | null;
  clearAfter?: boolean;
  exists?: (p: string) => boolean;
}): string {
  const exists = i.exists ?? existsSync;
  const carry = i.askedPath && !exists(i.askedPath)
    ? `That file does not exist yet — start it by carrying forward from the most recent handover beside it whatever still matters, especially anything written nowhere else. `
    : "";
  const whereClause = i.askedPath
    ? `Update ${i.askedPath}. ${carry}`
    : i.description
      ? `Update ${i.description}. `
      : `Write it to your project's handover file (its ## Continue section, or wherever this project's convention keeps that) — nothing was set or found automatically, so use your own judgement about where that lives here. `;
  const used = i.usedK ?? "?";
  const lead =
    i.kind === "urgent"
      ? `URGENT — write your handover NOW. You are at ${used}k tokens and compaction is imminent; there is no time left to keep working first. `
      : i.kind === "top-up"
        ? `Bring your handover up to date — you are at ${used}k tokens${i.grownByK != null ? `, ${i.grownByK}k of work since you last wrote it` : ""}, and the terminal will compact before long. Everything you have learned in that stretch is currently written nowhere but this context, which is the part compaction takes. `
        : i.kind === "now"
          ? `Write your handover now, for your post-compact self — the operator asked for it. `
          : `Write your handover now — you are at ${used}k tokens and the terminal will compact before long. `;
  const scope = i.kind === "now"
    ? `Cover: the TODO.md Continue section, the session note, open workers and specs, decisions made and lessons learned. `
    : "";
  return (
    lead +
    whereClause +
    scope +
    `Three things: where the current item stands, what you would do next and why, ` +
    `and — the irreplaceable part — anything you know that is written nowhere else. Commit it. ` +
    (i.clearAfter
      ? `You will be cleared once that file has changed on disk, and not before.`
      : `Then carry straight on with the work; you are not being cleared. And keep that file current as you go — anything you work out after writing it is at risk until it is on disk.`)
  );
}

/**
 * Handover now, on the operator's word: type the handover instruction into the
 * named session (the caller's own by default, resolved by the CLI). Works with
 * or without a goal or a watcher. Does not touch the watcher's handover clocks.
 */
export async function handoverNow(
  sessionIdOrName: string,
  deps: {
    type?: (id: string, text: string) => unknown;
    cwdOf?: (sessionId: string) => Promise<string | null>;
  } = {},
): Promise<ManageResult> {
  const resolved = await resolveSession(sessionIdOrName);
  if (!resolved) return { ok: false, message: `no live session matches "${sessionIdOrName}"` };
  const m = state[resolved.sessionId];
  const cwd = deps.cwdOf ? await deps.cwdOf(resolved.sessionId) : await sessionCwdFor(resolved.sessionId);
  const target = pickHandoverTarget({
    handoverFile: m?.handoverFile,
    sinkDescription: projectSinkDescription(cwd),
    defaultPath: defaultHandoverTarget(cwd, cwd ? existsSync(join(cwd, "Notes")) : false),
  });
  const text = buildHandoverInstruction({ kind: "now", askedPath: target.path, description: target.description, clearAfter: !!m?.clearAfterHandover });
  await (deps.type ?? typeIntoSession)(resolved.sessionId, text);
  if (m) {
    m.handoverDoneAt = Date.now();
    saveState(state);
  }
  return { ok: true, message: `handover requested from ${resolved.name}${target.path ? ` — target ${target.path}` : ""}` };
}

async function sessionCwdFor(sessionId: string): Promise<string | null> {
  try {
    const snap = (await discoverLiveSessionsAsync()).find((s) => s.id === sessionId);
    const proc = snap?.tty ? await processReadingAsync(snap.tty) : null;
    if (!proc?.pid) return null;
    await primeProcessCwd(proc.pid);
    return sessionProjectCwd(proc.pid, proc.uuid ?? snap?.attachUuid);
  } catch {
    return null;
  }
}

/** Bring shelved watchers back onto sessions that are live again; persists both sides. */
function reattachDormant(live: Parameters<typeof restoreDormant>[2], now: number): void {
  if (!Object.keys(dormant).length) return;
  const names = restoreDormant(state, dormant, live, now);
  saveDormant(dormant);
  if (names.length) {
    saveState(state);
    for (const n of names) log(`[manage] ${n} — watcher restored with its goal after the session was seen again`);
  }
}

/**
 * Rename a managed session's recorded name in the daemon's in-memory state and
 * save it, for `aibroker owner rename`. Editing managers.json instead would be
 * overwritten by the next saveState of this copy.
 */
export function renameManagedOwner(oldName: string, newName: string, dryRun: boolean): string[] {
  const ids = Object.values(state).filter((m) => m.name === oldName).map((m) => m.sessionId);
  if (ids.length && !dryRun) {
    for (const id of ids) state[id].name = newName;
    saveState(state);
  }
  return ids;
}

export function startManagerLoop(): void {
  if (timer) return;
  state = loadState();
  void dropGoneOnLoad();
  const n = Object.keys(state).length;
  if (n) log(`[manage] resuming ${n} managed session${n > 1 ? "s" : ""}`);
  let skipLogged = false;
  const guarded = nonOverlapping(tick, () => {
    if (skipLogged) return;
    skipLogged = true;
    log("[manage] tick still running — skipping overlapping tick");
  });
  timer = setInterval(() => {
    void guarded()
      .then(() => { skipLogged = false; })
      .catch((e) => log(`[manage] tick failed — ${(e as Error).message}`));
  }, TICK_MS);
  timer.unref?.();
}

export interface ManageResult {
  ok: boolean;
  message: string;
  managed?: boolean;
}

/**
 * The off path's one job: make the session stop being managed, under every key
 * it may be filed under.
 *
 * managers.json is keyed by sessionId, and a relaunched pane gets a new one —
 * so `delete state[resolveSession(name)]` removes nothing (or a different,
 * newer entry) while the stale same-name entry survives and keeps arming the
 * session the operator just stopped. Returns the stale keys it removed so the
 * caller can name them in the log.
 */
export function stopManaging(s: Record<string, ManagedSession>, sessionId: string, name: string): string[] {
  const stale = Object.keys(s).filter((k) => k !== sessionId && s[k].name === name);
  delete s[sessionId];
  for (const k of stale) delete s[k];
  return stale;
}

/**
 * The whole operator surface, in one call.
 *
 * `/manage <objective>`  start managing this session with that objective
 * `/manage <message>`    once running, an instruction carried into the next arming
 * `/manage`              what is it doing
 * `/manage off`          stop
 * `/manage pause|resume` stop arming without forgetting the objective
 * `/manage now`          arm immediately, whatever the signals say
 */
export async function handleManage(
  sessionIdOrName: string,
  rawArg: string,
  opts: { goal?: string; until?: string; every?: string | number } = {},
): Promise<ManageResult> {
  const arg = (rawArg ?? "").trim();

  // Every managed session in one block — before any peer forwarding or
  // single-session resolution, since "all" names no session. This is the
  // operator's ASK for the manager report: the only place it is ever produced.
  if (sessionIdOrName.trim().toLowerCase() === "all" && (!arg || arg.toLowerCase() === "status")) {
    return { ok: true, message: await managerReportText(Object.values(state), Date.now()) };
  }

  /**
   * `machine/session` is managed by that machine's own hub.
   *
   * Not proxied, delegated. The remote hub owns its panes, reads its own
   * transcripts and types into its own terminals; a manager here would be
   * guessing about all three across a network. So the objective is handed over
   * and lives there, which is also what makes it survive this machine being
   * closed — the developer keeps working when the manager goes home, which is
   * the entire point of giving them their own computer.
   */
  {
    const { forwardToPeer } = await import("./peer-handlers.js");
    const forwarded = await forwardToPeer(sessionIdOrName, "manage", { arg });
    if (forwarded) {
      return forwarded.ok
        ? { ok: true, message: forwarded.result?.message ?? "done", managed: forwarded.result?.managed }
        : { ok: false, message: forwarded.error ?? "the peer refused it" };
    }
  }

  const { resolved, near } = await resolveSessionDetailed(sessionIdOrName);
  if (!resolved) {
    return { ok: false, message: `no live session is named "${sessionIdOrName}"${near.length ? ` — not guessing; similar: ${near.join(", ")}. Use the exact name or the id.` : ""}` };
  }

  const { sessionId, name } = resolved;
  // The registry's current name is the truth: a rename since supervision began must show here.
  const currentName = getPersistentSessionName(sessionId);
  if (currentName) syncManagedName(sessionId, currentName);

  /**
   * supervise — a session puts itself under the manager in one call:
   * {goal, until, every}. goal = standing objective, until = end of the
   * stretch (clock time or duration), every = idle-nudge interval in minutes.
   */
  if (arg.toLowerCase() === "supervise") {
    const until = opts.until ? parseUntilSpec(opts.until) : null;
    const every = opts.every !== undefined && opts.every !== "" ? parseEveryMin(opts.every) : null;
    if (opts.until && until === null) return { ok: false, message: `cannot read until="${opts.until}" — use a clock time (08:00) or a duration (8h, 90m)` };
    if (opts.every !== undefined && opts.every !== "" && every === null) return { ok: false, message: `every="${opts.every}" must be ${NUDGE_EVERY_MIN}-${NUDGE_EVERY_MAX} minutes` };
    const goal = (opts.goal ?? "").trim();
    if (!state[sessionId]) {
      if (!goal) return { ok: false, message: `${name} is not being managed — supervise needs a goal` };
      const started = await handleManage(sessionId, `start ${goal}`);
      if (!started.ok) return started;
    }
    const m = state[sessionId];
    applySupervise(m, goal, until, every);
    saveState(state);
    startManagerLoop();
    return {
      ok: true,
      managed: true,
      message: `${name} is supervised${until !== null ? ` until ${hhmm(until)}` : ""}${m.nudgeEveryMin ? `, nudged after ${m.nudgeEveryMin} min idle` : ""}.${goal ? "\n  arm pending, next tick (not typed yet; typed at once when idle, queued behind the running turn when busy)." : ""}\n  ${(await statusLines([m], Date.now(), contextK))[0]}`,
    };
  }

  const existing = state[sessionId];
  const word = arg.toLowerCase();

  // handover-now — the operator's ask: the same instruction the watcher sends
  // before a compact, typed now. Needs no goal and no watcher.
  if (word === "handover-now") return handoverNow(sessionId);

  // help — the grammar, from the thing that implements it.
  //
  // Written here rather than in the CLI and the hook and the tool description,
  // because three copies of one list is how they end up disagreeing. Everything
  // that answers `manage` reads this same text.
  if (word === "help" || word === "?" || word === "--help" || word === "-h") {
    return {
      ok: true,
      managed: !!existing,
      message:
        `manage — keep a session working on a standing objective.\n\n` +
        `  <objective>   start managing, or once running, an instruction carried\n` +
        `                into the next arming ("do the tests before the docs")\n` +
        `  start <text>  start managing, or REPLACE the objective when already managed\n` +
        `  instruct <text>\n` +
        `                a one-shot note for the next arming (same as plain text)\n` +
        `  status        what the session looks like right now, and what the\n` +
        `                manager has done. Also: state, what, info, show\n` +
        `  hands off     the operator needs the screen: stops visual work at once,\n` +
        `                keeps everything else going, and says why\n` +
        `  hands on      give the screen back\n` +
        `  hands on|off for 8 hours | 30m | until 08:00\n` +
        `                same, but it reverts by itself — a permission that ends\n` +
        `                only when somebody remembers outlives its reason.\n` +
        `                \`until\` takes the next time the clock reads it, which is\n` +
        `                what somebody deciding at midnight actually means\n` +
        `  handover <path> [clear]\n` +
        `                where this session writes what it knows. It is asked to update\n` +
        `                that file once context nears the compaction trigger (measured\n` +
        `                from this project's own history where possible, else assumed),\n` +
        `                then carries on — the terminal compacts by itself and the file\n` +
        `                is what survives it. Add "clear" to also clear the session\n` +
        `                (queues, in a long turn)\n` +
        `  handover-at <k>\n` +
        `                this session's own warm-up margin in K tokens below the\n` +
        `                trigger, instead of the ${HANDOVER_MARGIN_K_DEFAULT}k default (range ${MARGIN_K_MIN}-${MARGIN_K_MAX})\n` +
        `  set <text>    REPLACE the standing objective. Plain text on a running\n` +
        `                manager is a one-shot note; this changes what it re-arms\n` +
        `  add <text>    EXTEND the standing objective. Say it to the session\n` +
        `                instead and the next arming forgets it\n` +
        `  rules [text|from <path>|clear]\n` +
        `                HOW to work, as opposed to what to work on: typed into every\n` +
        `                arming of every managed session, so it is written once rather\n` +
        `                than into each objective by hand. No argument shows them\n` +
        `  shift [8h | until 08:00] [your controls] [2 workers]\n` +
        `                a bounded stretch of autonomous work on the tracker's open\n` +
        `                issues: objective, screen decision, expiry and arming in one\n` +
        `                sentence. \`shift off\` stands it down without killing it\n` +
        `  now           arm immediately, whatever the signals say — safe mid-turn,\n` +
        `                the /goal line queues behind a running turn\n` +
        `  clear-line    emergency: Ctrl-U the session's input line, up to 3 tries,\n` +
        `                each verified by reading the line back; reports what remains\n` +
        `  pause         stop arming, keep the objective\n` +
        `  resume        start arming again\n` +
        `  off           stop managing entirely\n` +
        `  help          this\n\n` +
        `Three ways in:\n` +
        `  aibroker manage <session> …   any shell. Works while the session is busy.\n` +
        `  /btw manage …                 inside the session; answers by notification,\n` +
        `                                because a busy session cannot print a reply.\n` +
        `  /btw manage <in words>        anything not in the list above goes to the\n` +
        `                                model, which reads it and calls the tool.\n\n` +
        `${existing ? `Currently managing ${name}: ${existing.objective}` : `${name} is not being managed.`}`,
    };
  }

  /**
   * rules — the standing "how to work" text, shared by every managed session.
   *
   * Answers on its own rather than through a session, because the rules are not
   * a property of one: setting them from whichever pane happens to be to hand
   * must not depend on which session that is.
   */
  const rulesMatch = arg.match(/^rules(?:\s+([\s\S]+))?$/i);
  if (rulesMatch) {
    const rest = (rulesMatch[1] ?? "").trim();
    if (!rest || rest.toLowerCase() === "show") {
      const current = readStandingRules();
      return {
        ok: true,
        managed: !!existing,
        message: current
          ? `standing rules, typed into every arming of every managed session:\n\n  ${current}\n\n` +
            `  read from ${standingRulesSource()} — edit them there.\n` +
            `  \`manage rules from <path>\` points at a file the working repository owns.\n` +
            `  \`manage rules clear\` removes them.`
          : `no standing rules set.\n\n` +
            `  These are the lines you would otherwise write into every objective by hand —\n` +
            `  how to work, as opposed to what to work on. They are typed at every arming, so\n` +
            `  they survive a compaction, and they are shared by every managed session.\n\n` +
            `  Set them with \`manage rules <text>\`, write ${RULES_FILE} directly, or\n` +
            `  \`manage rules from <path>\` to let the working repository own the text.`,
      };
    }
    const from = rest.match(/^from\s+(\S.*)$/i);
    if (from) {
      const target = foldHome(expandHome(from[1].trim()));
      writeStandingRules(`@${target}`);
      const got = readStandingRules();
      return {
        ok: true,
        managed: !!existing,
        message: got
          ? `standing rules now read from ${target} — edit them there and the next arming has them.\n  ${got.slice(0, 160)}${got.length > 160 ? "…" : ""}`
          : `pointed at ${target}, but nothing readable is there yet. The pointer stays; armings carry no rules until that file exists.`,
      };
    }
    if (rest.toLowerCase() === "clear") {
      writeStandingRules("");
      return { ok: true, managed: !!existing, message: "standing rules cleared — objectives now carry only themselves." };
    }
    writeStandingRules(rest);
    return {
      ok: true,
      managed: !!existing,
      message:
        `standing rules set — they go into every arming, of every managed session.\n  ${oneLine(rest).slice(0, 200)}${rest.length > 200 ? "…" : ""}\n` +
        `  Stored at ${RULES_FILE}.`,
    };
  }

  /**
   * shift — a bounded stretch of autonomous work, set up in one sentence.
   *
   * Everything the operator used to type by hand: the objective, the screen
   * decision and its expiry, the arming, and how long it all lasts.
   */
  /*
   * Only the word "shift", and only leading.
   *
   * The first version also accepted "go" and "work", which read well and was
   * wrong: "work through the open items first" is how half of all objectives
   * begin, and it would have been swallowed as a shift request — silently
   * replacing what the operator typed with the issue-driven objective. A verb
   * that can be mistaken for the start of a sentence is not a verb.
   */
  const shiftMatch = arg.match(/^shift\b\s*([\s\S]*)$/i);
  if (shiftMatch) {
    const rest = (shiftMatch[1] ?? "").trim();
    if (!existing) {
      return { ok: false, message: `${name} is not being managed yet. Start with an objective first, or use \`manage ${name} <objective>\`.` };
    }
    if (/^(off|stop|end|stand down)\b/i.test(rest)) {
      const had = existing.shift;
      delete existing.shift;
      existing.paused = true;
      note(existing, "shift ended by the operator — no longer arming");
      saveState(state);
      return {
        ok: true,
        managed: true,
        message: had
          ? `shift ended. ${name} keeps its objective and is no longer re-armed; whatever it is doing now runs to its natural stop.\n  \`manage ${name} resume\` picks it up again.`
          : `${name} had no shift running. It is paused now either way.`,
      };
    }

    const { hours, visual, workers } = parseShift(rest);
    const until = Date.now() + hours * 3_600_000;
    if (!existing.objective.trim()) existing.objective = shiftObjective();
    existing.paused = false;
    existing.noScreen = !visual;
    existing.handsUntil = until;
    existing.handsWas = !visual;
    existing.shift = { until, workers, visual, startedAt: Date.now() };
    if (visual) existing.screenSince = Date.now();
    else delete existing.screenSince;
    delete existing.screenStandOffReported;
    delete existing.screenDisagreementReported;
    // Record the grant now rather than waiting for the session to ask for it.
    // The operator said the screen was its own for these hours; the pointer
    // tool is where that has to be written down for a click to be allowed.
    let screenLine = "";
    if (visual) {
      try {
        grantUntil(until, `held for a shift ending ${new Date(until).toISOString()}`);
        screenLine = `  Screen granted and held until ${new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} — renewed on every tick, so it cannot lapse while working.\n`;
      } catch (e) {
        screenLine = `  Could not record the screen grant (${(e as Error).message}) — pointer work may be refused.\n`;
      }
    }
    // Arm on the next tick rather than typing over whatever is on screen now.
    existing.lastRearmAt = 0;
    delete existing.queuedArmAt;
    note(existing, `shift started: ${hours}h, ${visual ? "screen granted" : "no screen"}, up to ${workers} worker(s)`);
    saveState(state);

    const ends = new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return {
      ok: true,
      managed: true,
      message:
        `${name} is on shift for ${hours} hour(s), until ${ends}.\n` +
        `  ${visual ? "The screen is its own until then, and reverts by itself." : "No screen work — the operator has the machine."}\n` +
        screenLine +
        `  ${existing.objective === shiftObjective() ? "Objective set to the tracker's open issues" : "Objective kept, the shift's issue-work rules go in the brief"}; the standing rules ride along with every arming.\n` +
        (workers > 1
          ? `  Asked for ${workers} workers. Only one runs today — worktrees and the claim protocol are designed but not built, and a second worker without them would share a checkout with the first.\n`
          : "") +
        `  It arms on the next tick. \`manage ${name} shift off\` stands it down without killing it.`,
    };
  }

  if (word === "off" || word === "stop") {
    // Under a dead pane id the entry is still there, just not under the id
    // resolveSession returned — "was not being managed" is only true when no
    // key carries this name at all.
    const somewhere = !!existing || Object.keys(state).some((k) => state[k].name === name);
    if (!somewhere) return { ok: true, message: `${name} was not being managed`, managed: false };
    const stale = stopManaging(state, sessionId, name);
    saveState(state);
    if (stale.length) log(`[manage:${name}] removed stale key(s) ${stale.join(", ")} — the pane was relaunched`);
    log(`[manage:${name}] stopped by the operator`);
    return { ok: true, message: `stopped managing ${name}`, managed: false };
  }

  // "status" is what a person actually types when they want the status, and the
  // first version took it as an objective and started managing the session with
  // the objective "status". Anything that reads as a question about state is a
  // question about state; only text that is not one of these becomes an
  // objective. Getting this wrong is silent and sets the session working on a
  // word.
  const ASKING = new Set(["status", "state", "what", "what?", "?", "info", "show"]);
  if (!arg || ASKING.has(word)) {
    if (!existing) return { ok: true, message: `${name} is not being managed. /manage <objective> to start.`, managed: false };
    const last = existing.history.slice(-4).map((h) => `  ${h.at.slice(11)} ${h.what}`).join("\n");
    // 0 is the sentinel for "arm on the next tick", not a timestamp. Subtracting
    // from it prints the age of the epoch — a seven-digit number, in the one
    // window where somebody is watching this line to see whether an arming
    // happened. Say what the state actually is instead.
    const armed =
      existing.lastRearmAt === 0
        ? "arming on the next tick"
        : `last armed ${minutesSince(existing.lastRearmAt, Date.now())} ago`;
    const idle = Math.round((Date.now() - existing.lastChangeAt) / 1000);
    // Two separate things, kept separate: what the manager has DONE, and what
    // the session appears to be doing. Running them together is how a record of
    // one gets read as evidence about the other.
    return {
      ok: true,
      managed: true,
      message:
        `managing ${name}${existing.paused ? " (paused)" : ""}\n` +
        `objective: ${existing.objective}\n` +
        `\nright now:\n` +
        (await liveReading(sessionId, idle, existing)) +
        // Who holds the screen belongs in the live reading, not in the
        // manager's own record: it is a fact about the machine right now, and
        // it is the one a watcher cannot get any other way.
        `\n  ${screenStatus(existing)}` +
        `\n\nthe manager: ${armed}` +
        (existing.pending.length ? `, ${existing.pending.length} instruction(s) waiting to go out` : "") +
        (last ? `\n${last}` : ""),
    };
  }

  /**
   * set — REPLACE the standing objective, rather than adding a note to it.
   *
   * Without this there was no way to correct one. Free text on a running
   * manager becomes a one-shot instruction, so a mistake in the objective could
   * only be answered by a note that itself expires — and the objective is
   * re-read on EVERY arming, so anything wrong in it is re-asserted forever
   * rather than misleading once. That is the difference between an objective
   * and a message, and it is why this needs its own verb.
   */
  const setMatch = arg.match(/^(?:set|objective|replace|start)\s+([\s\S]+)$/i);
  if (setMatch && existing) {
    const before = existing.objective;
    setObjective(existing, setMatch[1].trim());
    // Notes written against the old objective may not make sense against the
    // new one; say so rather than silently carrying them over.
    const dropped = existing.pending.length;
    existing.pending = [];
    note(existing, `objective replaced${dropped ? `, ${dropped} pending instruction(s) dropped with it` : ""}`);
    saveState(state);
    return {
      ok: true,
      managed: true,
      message:
        `objective replaced for ${name}.\n  was: ${before.slice(0, 80)}${before.length > 80 ? "…" : ""}\n  now: ${existing.objective.slice(0, 80)}${existing.objective.length > 80 ? "…" : ""}\n` +
        landsWhen(existing) +
        (dropped ? `\n  ${dropped} pending instruction(s) dropped — they were written against the old objective.` : ""),
    };
  }

  /**
   * add — EXTEND the standing objective instead of replacing it.
   *
   * The alternative is to say it to the session directly, and for anything whose
   * result lands on disk that works fine. It fails for anything meant to steer
   * the work, and fails silently: the objective is re-typed at every arming, so
   * the session is periodically returned to a description of the job that never
   * mentioned the thing you added. Rewriting the whole objective to append one
   * sentence is the workaround this exists to remove, and a costly one, since
   * retyping something long is how a constraint gets dropped by accident.
   *
   * Joined with a space rather than a paragraph break because this text is typed
   * at a prompt, where a newline submits — see goalText.
   */
  const addMatch = arg.match(/^(?:add|also|append|extend)\s+([\s\S]+)$/i);
  if (addMatch && existing) {
    const extra = addMatch[1].trim();
    setObjective(existing, `${existing.objective} Also: ${extra}`);
    note(existing, `objective extended: ${extra.slice(0, 80)}`);
    saveState(state);
    return {
      ok: true,
      managed: true,
      message:
        `objective extended for ${name}.\n  added: ${extra}\n` +
        landsWhen(existing),
    };
  }

  /**
   * hands off / hands on — take the screen back without stopping the work.
   *
   * `pause` is the wrong tool for this: it stops the manager, and what is
   * wanted is the opposite — the session keeps working, it just stops touching
   * the screen. A session driving the pointer is the one thing that cannot
   * share a machine with its operator.
   *
   * DELIVERY IS THE HARD PART, and an instruction carried into the next arming
   * is useless here: the next arming may be twenty minutes away and the pointer
   * is moving now. Two things happen instead, and neither waits for a goal.
   *
   * First, the message is typed into the session directly, so it lands at the
   * next tool-call boundary — seconds, for a session that is clicking.
   *
   * Second, it opens with the exact phrase the screen-control tool's own hook
   * watches for. That revokes control at the TOOL, so the next click fails with
   * an error explaining why, rather than depending on the session having read
   * and obeyed a sentence. Enforced beats cooperative when the cost of it being
   * ignored is the operator losing their pointer mid-sentence.
   */
  const handsMatch = arg.match(/^hands?\s+(off|on)\b\s*(.*)$/i);
  if (handsMatch || word === "nogui" || word === "gui") {
    const off = handsMatch ? /off/i.test(handsMatch[1]) : word === "nogui";
    if (!existing) return { ok: false, message: `${name} is not being managed` };

    /**
     * A DURATION, because the useful case is bounded in both directions.
     *
     * "hands on for eight hours" is the overnight grant: it may drive the screen
     * while nobody is at the machine, and it gives the screen BACK before
     * somebody sits down — without that person having to remember to revoke it.
     * "hands off for thirty minutes" is the mirror: take the machine, and have
     * visual work resume by itself rather than staying stopped because nobody
     * said the word.
     *
     * Both matter for the same reason: a permission that only ends when a person
     * remembers to end it is a permission that outlives its reason.
     */
    const said = handsMatch?.[2] ?? "";
    const untilClock = parseUntilClock(said);
    const dur = untilClock === null
      ? said.match(/(?:for\s+)?(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes)\b/i)
      : null;
    if (untilClock !== null) {
      existing.handsUntil = untilClock;
      existing.handsWas = off;
    } else if (dur) {
      const n = Number(dur[1]);
      const unit = dur[2].toLowerCase();
      const ms = /^h/.test(unit) ? n * 3_600_000 : n * 60_000;
      existing.handsUntil = Date.now() + ms;
      existing.handsWas = off;
    } else {
      delete existing.handsUntil;
      delete existing.handsWas;
    }

    existing.noScreen = off;
    // A grant that starts now: recorded so a later operator hold can be told
    // apart from this one having lapsed. Handing the screen back clears it.
    if (off) {
      delete existing.screenSince;
    } else {
      existing.screenSince = Date.now();
      delete existing.screenStandOffReported;
    delete existing.screenDisagreementReported;
    }
    if (off) {
      // The reason comes FIRST, and the phrase is inside a sentence rather than
      // barked on its own. "my controls" alone revokes the tool and explains
      // nothing — a session that has just lost the pointer mid-task, with no
      // reason given, will either guess or stop, and both are worse than being
      // told. What it needs is: why, what to stop, what to leave behind, what to
      // do instead, and when this ends.
      const msg =
        "THE OPERATOR NEEDS THE SCREEN — my controls. This is not a fault and not a criticism of what you were doing; " +
        "they have come back to the machine and cannot share a pointer with you. " +
        "So: stop all screen and pointer work now, mid-task if necessary. " +
        "Write into your notes exactly how far you got and what still needs verifying on screen, in enough detail that somebody can resume it cold — that record is the only thing being asked of the work you are abandoning. " +
        "Then KEEP WORKING on everything that does not need the screen: reading code, diagnosing, writing, tests, notes. There is plenty of that. " +
        "Do not stop and do not wait. The screen comes back to you when you are told the controls are yours again.";
      await typeIntoSession(sessionId, msg);
      note(existing, "hands off — screen work stopped, non-visual work continues");
    } else {
      await typeIntoSession(sessionId, "your controls. The screen is yours again — you may resume visual work where your notes left it.");
      note(existing, "hands on — screen work permitted again");
    }
    saveState(state);
    return {
      ok: true,
      managed: true,
      message:
        (off
          ? `${name}: screen work stopped and the message is on its way. It keeps working on everything that needs no screen, and every arming carries the same rule.`
          : `${name}: screen work permitted again.`) +
        (existing.handsUntil
          ? `\n  reverts by itself at ${new Date(existing.handsUntil).toLocaleTimeString("de-DE")} — no need to remember.`
          : `\n  stays this way until you say otherwise.`),
    };
  }

  /**
   * handover <path> — where this session writes what it knows.
   *
   * Rollover is OFF until this is set, deliberately. Clearing a session that has
   * nowhere to write is destroying it, and a default guess at a path would be a
   * guess about somebody's project conventions with an unrecoverable failure
   * mode. Naming the file is the act of consenting to be rolled over.
   */
  /**
   * `handover <path> [clear]` — where to write, and whether to clear after.
   *
   * The trailing word is what makes clearing opt-in. It reads as an
   * afterthought and is the opposite: without it this asks a session to record
   * what it knows and then leaves it alone, which is the behaviour that has
   * actually held up. With it, the session is also cleared — worth having for a
   * session that idles between items, and worth refusing to do by default for
   * one that works in long turns, where the clear cannot execute and merely
   * queues.
   */
  const handoverMatch = arg.match(/^handover\s+(.+)$/i);
  if (handoverMatch && existing) {
    const rest = handoverMatch[1].trim();
    const wantsClear = /\s+clear$/i.test(rest);
    const path = rest.replace(/\s+clear$/i, "").trim();
    const previous = existing.handoverFile;
    existing.handoverFile = path;
    existing.clearAfterHandover = wantsClear;
    delete existing.handoverDoneAt;
    delete existing.handoverDoneK;
    delete existing.handoverAskedPath;
    const resolved = resolveHandoverPath(path);

    /**
     * Tell the session its target moved, now rather than at the next threshold.
     *
     * A session that maintains its handover as it works — which is the habit
     * worth having — keeps writing to whatever path it last heard. Left
     * uninformed it goes on updating a file nobody will read again, and the
     * change looks like it worked right up until the moment somebody needs the
     * file. Sent unconditionally: it is one line, it is only sent when the path
     * actually changed, and withholding it to protect whatever might be on the
     * input line trades a certain wrong file for a possible retyped sentence.
     */
    if (previous && previous !== path) {
      await typeIntoSession(
        sessionId,
        `Your handover file has moved: write it to ${resolved} from now on, not ${resolveHandoverPath(previous)}. ` +
          (existsSync(resolved)
            ? `Keep it current as you work.`
            : `It does not exist yet — start it by carrying forward whatever still matters from the old one, especially anything written nowhere else, and keep it current as you work.`),
      );
    }
    note(
      existing,
      `handover file set to ${path} — asked for ${resolvedMarginK(existing)}k below the compaction trigger${wantsClear ? ", then cleared" : ", no clear"}`,
    );
    saveState(state);
    return {
      ok: true,
      managed: true,
      message:
        `${name} will be asked to hand over ${resolvedMarginK(existing)}k below wherever its compaction trigger turns out to be (see \`manage ${name} status\` for the current reading), into ${path}.\n` +
        (resolved === path
          ? ""
          : `  Today that resolves to ${resolved}; the date is worked out each time it is asked for, not now.\n`) +
        (wantsClear
          ? `  It is then cleared, once that file has changed on disk and not before.\n` +
            `  Note: a clear cannot run while a turn is in progress — for a session that works in\n` +
            `  long turns it will queue rather than take effect. Prefer the default there.`
          : `  It is NOT cleared — it keeps its context and carries on, and the terminal compacts\n` +
            `  when it needs to. The handover is what makes that compaction cheap.\n` +
            `  Add the word "clear" after the path if you want the old behaviour.`) +
        (existsSync(resolved)
          ? ""
          : `\n  NOTE: ${resolved} does not exist yet. It counts as changed when first written, and the\n  request will tell the session to carry forward what still matters from the most recent one beside it.`),
    };
  }

  /**
   * handover-at <k> — this session's own warm-up margin, overriding the
   * default 50k.
   *
   * A fixed FRACTION of a fixed window cannot be right for every session —
   * that was tried (0.82 of a 1000k window) and the ground moved under it:
   * the same configured override produced compactions averaging ~1000k
   * before 2026-09-12 and ~784k after. So the margin is now measured from
   * wherever the trigger actually turns out to be for THIS project (see
   * effectiveCompactK / measuredCompactK), and this only ever overrides how
   * far below that point to ask — in K tokens, not a share of anything.
   */
  const handoverAtMatch = arg.match(/^handover-at\s+(\d+)\s*$/i);
  if (handoverAtMatch && existing) {
    const n = Number(handoverAtMatch[1]);
    if (!Number.isFinite(n) || n < MARGIN_K_MIN || n > MARGIN_K_MAX) {
      return {
        ok: false,
        message: `handover-at must be a whole number of K tokens between ${MARGIN_K_MIN} and ${MARGIN_K_MAX} (got "${handoverAtMatch[1]}")`,
      };
    }
    const wasK = resolvedMarginK(existing);
    existing.handoverMarginK = n;
    note(existing, `handover warm-up margin set to ${n}k below the trigger`);
    saveState(state);
    return {
      ok: true,
      managed: true,
      message: `${name} will now be asked to hand over ${n}k below its compaction trigger (was ${wasK}k).`,
    };
  }

  if (word === "pause" || word === "resume") {
    if (!existing) return { ok: false, message: `${name} is not being managed` };
    existing.paused = word === "pause";
    saveState(state);
    return { ok: true, managed: true, message: `${word === "pause" ? "paused" : "resumed"} managing ${name}` };
  }

  /**
   * clear-line — the manual emergency lever behind the 2026-10-20 pile-up.
   *
   * When a session's input line is holding a pile the manager correctly
   * refuses to touch, a person still needs a way to empty it by hand. This
   * sends Ctrl-U up to three times, reading the line back between attempts
   * (the same verified clear arm() uses), and reports what the line reads
   * afterwards — empty, or how many characters survived. It changes nothing
   * else: no manager is created, no state is touched, and it answers for any
   * live session whether managed or not. A session whose CLI is deferring
   * keystrokes will fail all three attempts and say so, which is the honest
   * answer.
   */
  if (word === "clear-line") {
    const clear = await clearLineUntilEmpty({
      send: async () => { await sendControlU(sessionId); },
      read: async () => promptUnsentText(await readPaneAsync(sessionId, { fresh: true })) ?? "",
      sleep,
    });
    return clear.cleared
      ? {
          ok: true,
          managed: !!existing,
          message: `${name}: input line is empty${clear.attempts ? ` after Ctrl-U ×${clear.attempts}` : " (already clear)"}`,
        }
      : {
          ok: false,
          managed: !!existing,
          message:
            `${name}: clear did not take — ${clear.remaining.length} chars still on the input line after Ctrl-U ×${clear.attempts}: ` +
            `"${clear.remaining.slice(0, 80)}"`,
        };
  }

  if (!existing) {
    /**
     * REFUSE TO MANAGE ANYTHING THAT IS NOT A SESSION.
     *
     * `aibroker manage status <session>` — keyword first, session second —
     * resolved to the plain shell the command was typed in, and the remainder
     * became an objective: a manager was created for a `-zsh` pane, silently,
     * with the objective "status <session>". Nothing would ever have come of it
     * except goals typed at a shell prompt.
     *
     * The arm path already refuses a bare shell. That is too late: by then a
     * manager exists, appears in every listing, and has to be found and removed
     * by somebody who did not create it on purpose. Check at the point of
     * creation, where the mistake is still one command old.
     *
     * atPrompt alone is not that check: an idle Claude pane reports atPrompt
     * too — its own input line — so refusing on it alone turned away a live
     * but idle session. Only a title that names no session (see isClaudePane)
     * is a shell to refuse.
     */
    const probe = await readSessionContent(sessionId, 5);
    if (probe?.atPrompt && !isClaudePane(probe.name)) {
      return {
        ok: false,
        message:
          `${name} is a shell prompt, not a running session — refusing to manage it.\n` +
          `If you meant a different session, name it first: aibroker manage <session> <objective>`,
      };
    }

    const objective = arg.match(/^start\s+([\s\S]+)$/i)?.[1].trim() ?? arg;
    const m: ManagedSession = {
      sessionId,
      name,
      objective,
      pending: [],
      history: [],
      // EVERY ask for arming is now (2026-10-17 14:48). The grace period this
      // line once gave — don't arm on top of whatever the session is doing as
      // the operator types — predates safe mid-turn queuing: a queued arm
      // lands at the turn boundary and interrupts nothing, so its reason is
      // gone, and 0 arms on the very next tick.
      lastRearmAt: 0,
      lastChangeAt: Date.now(),
      lastHash: hash(await readPane(sessionId)),
      tty: await snapshotTty(sessionId),
      paused: false,
      // Pinned here so every later write goes to the checkout this session was
      // started in, whatever the pane does afterwards.
      repoRoot: await repoRootForSession(sessionId),
      startedAt: Date.now(),
    };
    state[sessionId] = m;
    note(m, "started");
    saveState(state);
    startManagerLoop();
    return {
      ok: true,
      managed: true,
      message: `managing ${name}. It will be re-armed with this objective whenever it stops:\n  ${objective}`,
    };
  }

  if (word === "now") {
    existing.lastRearmAt = 0;
    delete existing.queuedArmAt;
    saveState(state);
    return { ok: true, managed: true, message: `${name} will be armed on the next tick` };
  }

  const instruction = arg.match(/^instruct\s+([\s\S]+)$/i)?.[1].trim() ?? arg;
  queueInstruction(existing, instruction);
  note(existing, `operator: ${instruction.slice(0, 80)}`);
  saveState(state);
  return {
    ok: true,
    managed: true,
    message: `noted for ${name} — it goes out with the next arming (${existing.pending.length} pending)`,
  };
}
