/**
 * Claude Code "channel" push: mailbox messages are delivered as
 * notifications/claude/channel instead of waiting for a poll or a prompt hook.
 * Pure pieces with injected deps so they are unit-testable.
 */
import { execFileSync } from "node:child_process";

export interface ChannelMessage {
  from?: string;
  kind?: string;
  content: string;
  timestamp?: number;
}

/** True when the parent claude command line loads aibroker as a channel. */
export function channelEnabled(
  ppidArgs: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.AIBROKER_CHANNEL === "1") return true;
  if (env.AIBROKER_CHANNEL === "0") return false;
  const tokens = ppidArgs.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t !== "--dangerously-load-development-channels" && t !== "--channels") continue;
    for (let j = i + 1; j < tokens.length && !tokens[j].startsWith("--"); j++) {
      if (tokens[j] === "server:aibroker" || tokens[j] === "aibroker") return true;
    }
  }
  return false;
}

/** Real dep: the command line of the parent process; any failure -> "". */
export function readParentArgs(): string {
  try {
    return execFileSync("ps", ["-o", "args=", "-p", String(process.ppid)], {
      timeout: 2000,
      encoding: "utf8",
    });
  } catch {
    return "";
  }
}

/** Same text hooks/drain-mailbox.mjs prints per message. */
export function formatChannelText(m: ChannelMessage, now: number = Date.now()): string {
  const when = m.timestamp ? new Date(m.timestamp).toLocaleTimeString("en-GB", { hour12: false }) : "";
  const waited = m.timestamp ? Math.round((now - m.timestamp) / 60000) : null;
  const age = waited !== null && waited >= 1 ? ` (waited ${waited} min)` : "";
  const label = m.kind === "beat" ? "Keepalive" : `Session:${m.from}`;
  return `[${label}] ${when}${age}\n${m.content}`;
}

export interface ChannelLoopDeps {
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  notify: (params: { content: string; meta: Record<string, string> }) => Promise<void>;
  enabled: boolean;
  intervalMs?: number;
  sessionId: string;
  now?: () => number;
}

function unwrapMessages(res: unknown): ChannelMessage[] {
  const r = res as { ok?: boolean; result?: { messages?: ChannelMessage[] }; messages?: ChannelMessage[] } | null;
  const msgs = r?.result?.messages ?? r?.messages;
  return Array.isArray(msgs) ? msgs : [];
}

/** Starts polling; returns stop(). Never throws, never writes to stdout. */
export function startChannelLoop(deps: ChannelLoopDeps): () => Promise<void> {
  if (!deps.enabled) return async () => {};
  const base = deps.intervalMs ?? 1000;
  const now = deps.now ?? Date.now;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = base;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const msgs = unwrapMessages(await deps.call("channel_poll", { sessionId: deps.sessionId }));
      if (msgs.length > 0) {
        for (const m of msgs) {
          const from = String(m.from ?? "").replace(/[^a-zA-Z0-9_.:-]/g, "_");
          await deps.notify({
            content: formatChannelText(m, now()),
            meta: { from, kind: m.kind === "beat" ? "beat" : "message" },
          });
        }
        await deps.call("session_mailbox_ack", { sessionId: deps.sessionId, count: msgs.length });
      }
      delay = base;
    } catch {
      delay = Math.min(delay * 2, 30_000);
    }
    if (!stopped) timer = setTimeout(tick, delay);
  };
  timer = setTimeout(tick, 0);

  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    try { await deps.call("channel_unsubscribe", { sessionId: deps.sessionId }); } catch { /* best-effort */ }
  };
}
