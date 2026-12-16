/**
 * delivery-confirm.ts — "delivered" means the target's transcript got the
 * pointer (or the mailbox entry was drained), never that the pane looked right.
 *
 * Why: submitAndConfirm() (dispatch.ts) decides "submitted" from screen text
 * alone: needle present in the frame and absent from the input box. The needle
 * is the first 48 chars of the pointer, identical for every message from the
 * same sender, so an earlier pointer still in the scrollback satisfies it the
 * instant it is typed — even when the new text never reached Claude (observed
 * 2026-12-16: Paperfull reported delivered, transcript unchanged, mailbox
 * undrained). A permission dialog also swallows typed text unnoticed.
 *
 * Flow: refuse to type at a dialog (blocked) -> type -> poll transcript growth
 * for the pointer / mailbox drain -> if neither, send Enter once more as a
 * separate write -> poll again -> else queued.
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sameClaudeSession } from "../core/claude-attach.js";

export const CONFIRM_WAIT_MS = 10_000;
export const CONFIRM_POLL_MS = 500;

export const BLOCKED_REASON = "target shows a permission dialog, not a prompt — nothing typed";

/** A Claude Code permission/choice dialog in the pane (not an input prompt). */
export function paneHasDialog(pane: string): boolean {
  const tail = pane.split("\n").filter((l) => l.trim()).slice(-20).join("\n");
  return /Do you want to (proceed|make this edit|create|allow|run)/i.test(tail)
    || (/❯\s*1\.\s*Yes/.test(tail) && /\b2\.\s*(Yes|No)/.test(tail))
    || /Esc to cancel · Tab to amend/.test(tail);
}

export const NOT_READY_REASON = "target not ready";

/**
 * The pane is not a Claude Code session waiting at its prompt: Claude's folder
 * trust dialog, or a bare shell prompt (Claude not started / exited). Typing
 * or sending Enter there answers the dialog ("No, exit") or runs shell input.
 */
export function paneNotReady(pane: string): boolean {
  const lines = pane.split("\n").filter((l) => l.trim()).slice(-20);
  const tail = lines.join("\n");
  if (/Is this a project you created or one you trust|Yes, I trust this folder|isn't trusted|Accessing workspace/i.test(tail)) return true;
  const claudeUi = /\? for shortcuts|bypass permissions|esc to interrupt|accept edits|╭─|│\s*>|❯/.test(tail);
  const last = lines[lines.length - 1] ?? "";
  return !claudeUi && /(?:[%$#➜❯>])\s*$/.test(last.trim());
}

/** Path of the transcript for a Claude session uuid, or null. */
export function findTranscript(uuid: string, projectsDir = join(homedir(), ".claude", "projects")): string | null {
  try {
    for (const dir of readdirSync(projectsDir)) {
      let files: string[];
      try { files = readdirSync(join(projectsDir, dir)); } catch { continue; }
      const f = files.find((x) => x.endsWith(".jsonl") && sameClaudeSession(x.slice(0, -6), uuid));
      if (f) return join(projectsDir, dir, f);
    }
  } catch { /* no projects dir */ }
  return null;
}

export function transcriptSize(file: string): number {
  try { return statSync(file).size; } catch { return 0; }
}

/** Whether a user entry containing `needle` was appended after byte `offset`. */
export function transcriptGainedPointer(file: string, offset: number, needle: string): boolean {
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    if (size <= offset) return false;
    fd = openSync(file, "r");
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    const esc = JSON.stringify(needle).slice(1, -1);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.includes('"user"')) continue;
      if (line.includes(esc) || line.includes(needle)) return true;
    }
  } catch { /* unreadable: not confirmed */ } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return false;
}

/** First non-empty line of the typed pointer, trimmed: the part the transcript will contain. */
export function pointerNeedle(pointer: string): string {
  return (pointer.split("\n").find((l) => l.trim()) ?? pointer).trim().slice(0, 60);
}

export interface ConfirmDeps {
  /** Transcript path for the target, or null when unknown. */
  transcript: string | null;
  /** Transcript size taken BEFORE typing. */
  offset: number;
  /** Mailbox entries still undrained (null: nothing was deposited). */
  mailboxSize: (() => number) | null;
  /** Mailbox had entries when we typed. */
  hadMailbox: boolean;
  /** Separate Enter write. */
  enter: () => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  waitMs?: number;
  pollMs?: number;
}

export type Confirmation = { delivered: true; retried: boolean } | { delivered: false; retried: boolean };

async function waitFor(d: ConfirmDeps, needle: string): Promise<boolean> {
  const end = d.now() + (d.waitMs ?? CONFIRM_WAIT_MS);
  for (;;) {
    if (d.transcript && transcriptGainedPointer(d.transcript, d.offset, needle)) return true;
    if (d.hadMailbox && d.mailboxSize && d.mailboxSize() === 0) return true;
    if (d.now() >= end) return false;
    await d.sleep(d.pollMs ?? CONFIRM_POLL_MS);
  }
}

/** Confirm a typed pointer reached the target; retries the submit (Enter) once. */
export async function confirmTypedDelivery(pointer: string, d: ConfirmDeps): Promise<Confirmation> {
  const needle = pointerNeedle(pointer);
  if (await waitFor(d, needle)) return { delivered: true, retried: false };
  await d.enter();
  if (await waitFor(d, needle)) return { delivered: true, retried: true };
  return { delivered: false, retried: true };
}

/** Marker a channel event leaves in the transcript's user turn. */
export const CHANNEL_MARKER = '<channel source="aibroker"';

/** Confirm a channel event landed: transcript gained the pointer or a channel turn, or the mailbox drained. No Enter retry. */
export async function confirmChannelDelivery(pointer: string, d: ConfirmDeps): Promise<boolean> {
  const needle = pointerNeedle(pointer);
  const end = d.now() + (d.waitMs ?? CONFIRM_WAIT_MS);
  for (;;) {
    if (d.transcript && (transcriptGainedPointer(d.transcript, d.offset, needle)
      || transcriptGainedPointer(d.transcript, d.offset, CHANNEL_MARKER))) return true;
    if (d.hadMailbox && d.mailboxSize && d.mailboxSize() === 0) return true;
    if (d.now() >= end) return false;
    await d.sleep(d.pollMs ?? CONFIRM_POLL_MS);
  }
}
