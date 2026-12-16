/**
 * deliver.ts — the single decision point for waking a session about a message
 * already deposited in its mailbox.
 *
 * A session whose channel is PROVEN — a channel event emitted to it was seen in
 * its transcript — reads the mailbox itself and gets a channel event: nothing
 * is typed. A live channel_poll alone is NOT enough: it proves the session's
 * MCP server runs, not that Claude Code shows the events (every router-backed
 * session has the channel gate off; measured 2026-12-16). Unproven -> the
 * pointer is typed through the pointer guard, as for a session without a channel.
 *
 * wakeAndConfirm() is the full shared path every caller uses (send_to_session,
 * mail-ingress, inbound, todoist): wake -> confirm the target took it (the
 * transcript gained the pointer or the mailbox drained; one Enter retry for a
 * typed pointer) -> a proven channel that went unconfirmed clears the proof and
 * falls back to the typed path. "Delivered" is only ever reported on that
 * confirmation, never on the write having happened.
 */

import {
  hasLiveChannel, mailboxKeys, claudeSessionOfId, peekSessionMailbox,
  isChannelProven, markChannelProven, clearChannelProven,
} from "../core/state.js";
import { typeWhenInputEmpty, type GuardResult } from "./pointer-guard.js";
import {
  findTranscript, transcriptSize, paneHasDialog, paneNotReady, BLOCKED_REASON, NOT_READY_REASON,
  confirmTypedDelivery, confirmChannelDelivery,
} from "./delivery-confirm.js";
import { readSessionContentAsync } from "./session-content.js";

export type WakeResult =
  | { typed: false; via: "channel" }
  | (GuardResult & { via: "typed" });

export interface WakeOpts {
  multi?: (n: number) => string;
  /** Test seams. */
  typer?: typeof typeWhenInputEmpty;
  now?: number;
  /** Skip the channel branch (channel emit was unconfirmed): type the pointer. */
  skipChannel?: boolean;
  /** Test seam: transcript path for the target, or null. Default: findTranscript(claudeSessionOfId(target)). */
  transcript?: string | null;
}

export function channelKeys(targetId: string): string[] {
  return mailboxKeys(targetId, claudeSessionOfId(targetId));
}

/** Whether the target currently receives channel events. */
export function targetHasChannel(targetId: string, now?: number): boolean {
  return hasLiveChannel(channelKeys(targetId), now);
}

/**
 * Whether the target's channel is trusted for delivery: live AND proven by a
 * confirmed channel event in its transcript. Unproven sessions get the typed
 * pointer even with a live channel_poll.
 */
export function channelUsable(targetId: string, now?: number): boolean {
  return targetHasChannel(targetId, now) && isChannelProven(claudeSessionOfId(targetId));
}

export async function deliverWake(targetId: string, pointerText: string, opts: WakeOpts = {}): Promise<WakeResult> {
  const proven = opts.skipChannel ? false : channelUsable(targetId, opts.now);
  if (proven) return { typed: false, via: "channel" };
  const typer = opts.typer ?? typeWhenInputEmpty;
  const r = await typer(targetId, pointerText, opts.multi ? { multi: opts.multi } : {});
  return { ...r, via: "typed" };
}

// ── The shared wake-and-confirm path ──

export interface WakeConfirmOpts {
  /** Build the pointer typed when several messages piled up. */
  multi?: (n: number) => string;
  /** Message was deposited in the mailbox (confirmation may accept a drain). */
  deposit?: boolean;
  /** Test seams. */
  typer?: typeof typeWhenInputEmpty;
  transcript?: string | null;
  /** Skip the channel branch entirely (test seam). */
  skipChannel?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  waitMs?: number;
  pollMs?: number;
  /** Separate Enter write for the one retry. */
  enter?: () => Promise<unknown>;
  /** Read the live pane; null when unreadable. Default: readSessionContentAsync. */
  readPane?: (targetId: string) => Promise<string | null>;
}

export type WakeConfirmResult =
  | { delivered: true; via: "channel" | "typed"; channelFallback?: boolean }
  | {
      delivered: false; queued: boolean;
      via: "channel" | "typed" | "none";
      blocked?: boolean; channelFallback?: boolean;
      /** Why nothing was confirmed — for the caller's audit/result. */
      reason: string;
    };

/**
 * Wake the target about its mailbox and confirm it took the message.
 *
 * Channel branch: only when the channel is proven; the emit is confirmed by
 * the transcript gaining the pointer or a channel turn (or a drain). Unconfirmed
 * clears the proof and falls back to the typed path once.
 * Typed branch: pointer-guard first, then transcript-growth / drain confirmation
 * with exactly one Enter retry. A permission dialog blocks typing (nothing is
 * typed there; the deposit already made the message recoverable).
 */
export async function wakeAndConfirm(
  targetId: string, pointerText: string, opts: WakeConfirmOpts = {},
): Promise<WakeConfirmResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());
  const timing = { ...(opts.waitMs !== undefined ? { waitMs: opts.waitMs } : {}), ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}) };
  const claudeId = claudeSessionOfId(targetId);
  const transcript = opts.transcript !== undefined ? opts.transcript : (claudeId ? findTranscript(claudeId) : null);
  const keys = mailboxKeys(targetId, claudeId);
  const hadMailbox = opts.deposit === true;
  // Captured BEFORE any emit or typing: growth after this point is the delivery.
  const offset = transcript ? transcriptSize(transcript) : 0;
  const confirmDeps = (enter: () => Promise<unknown>) => ({
    transcript, offset,
    mailboxSize: hadMailbox ? () => peekSessionMailbox(keys).length : null,
    hadMailbox, enter, sleep, now, ...timing,
  });
  const readPane = opts.readPane
    ?? (async (id: string) => {
      try { return (await readSessionContentAsync(id, 60, { fresh: true }))?.content ?? null; } catch { return null; }
    });
  const blockedAtDialog = async (): Promise<WakeConfirmResult | null> => {
    const pane = await readPane(targetId);
    if (pane === null) return null;
    if (paneNotReady(pane)) return { delivered: false, queued: hadMailbox, via: "none", blocked: true, reason: NOT_READY_REASON };
    if (!paneHasDialog(pane)) return null;
    return { delivered: false, queued: hadMailbox, via: "none", blocked: true, reason: BLOCKED_REASON };
  };
  const typedPointer = async (skipChannel: boolean, channelFallback = false): Promise<WakeConfirmResult> => {
    const blocked = await blockedAtDialog();
    if (blocked) return blocked;
    const guarded = await deliverWake(targetId, pointerText, {
      typer: opts.typer, multi: opts.multi, skipChannel,
      ...(opts.transcript !== undefined ? { transcript: opts.transcript } : {}),
    });
    if (!guarded.typed) {
      return {
        delivered: false, queued: hadMailbox, via: "typed", channelFallback,
        reason: guarded.via === "typed" ? guarded.reason : "unconfirmed",
      };
    }
    let ack = guarded.ack;
    if (ack === "ok") {
      const c = await confirmTypedDelivery(pointerText, confirmDeps(opts.enter ?? (async () => undefined)));
      if (!c.delivered) ack = "no-ack";
    }
    if (ack === "ok") {
      return { delivered: true, via: "typed", ...(channelFallback ? { channelFallback: true } : {}) };
    }
    const reason = ack === "unreadable"
      ? "could not read the target terminal, so submission could not be confirmed"
      : "typed, but the pointer did not reach the target's transcript (and the mailbox was not drained) within the wait, even after one Enter retry — the target may be mid-task";
    return { delivered: false, queued: hadMailbox, via: "typed", channelFallback, reason };
  };

  if (!opts.skipChannel && channelUsable(targetId, now())) {
    // A channel event can still be dropped by the gate. Delivered only when
    // the transcript shows it landed; otherwise the proof is cleared and the
    // typed path runs once.
    const seen = await confirmChannelDelivery(pointerText, confirmDeps(async () => undefined));
    if (seen) {
      markChannelProven(claudeId, now());
      return { delivered: true, via: "channel" };
    }
    clearChannelProven(claudeId);
    return typedPointer(true, true);
  }
  return typedPointer(false);
}