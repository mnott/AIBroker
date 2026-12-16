/**
 * deliver.ts — the single decision point for waking a session about a message
 * already deposited in its mailbox.
 *
 * A session with a live channel subscription (its MCP server polls
 * channel_poll) reads the mailbox itself and gets a channel event: nothing is
 * typed. Otherwise the pointer is typed through the pointer guard as before.
 */

import { hasLiveChannel, mailboxKeys, claudeSessionOfId } from "../core/state.js";
import { typeWhenInputEmpty, type GuardResult } from "./pointer-guard.js";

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
}

export function channelKeys(targetId: string): string[] {
  return mailboxKeys(targetId, claudeSessionOfId(targetId));
}

/** Whether the target currently receives channel events. */
export function targetHasChannel(targetId: string, now?: number): boolean {
  return hasLiveChannel(channelKeys(targetId), now);
}

export async function deliverWake(targetId: string, pointerText: string, opts: WakeOpts = {}): Promise<WakeResult> {
  if (!opts.skipChannel && targetHasChannel(targetId, opts.now)) return { typed: false, via: "channel" };
  const typer = opts.typer ?? typeWhenInputEmpty;
  const r = await typer(targetId, pointerText, opts.multi ? { multi: opts.multi } : {});
  return { ...r, via: "typed" };
}
