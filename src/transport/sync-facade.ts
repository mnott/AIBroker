/**
 * transport/facade.ts (filename kept for history) — Drop-in replacements for
 * the iTerm primitives, with MULTI-TRANSPORT enumeration. ALL ASYNC: nothing
 * here may run a blocking child. A sync osascript in this layer is what froze
 * the daemon on 2026-11-17 — six 30 s blocks that starved IPC, MQTT keep-alives
 * and the mailbox while iTerm was wedged.
 *
 * The daemon historically imported `snapshotAllSessions`, `typeIntoSession`,
 * `pasteTextIntoSession`, and `isClaudeRunningInSession` directly from
 * adapters/iterm/core.ts. Those imports are repointed here. Every function keeps
 * the EXACT same signature.
 *
 * Transport selection (decided once at module load):
 *   AIBROKER_TRANSPORT=iterm  → iTerm only
 *   AIBROKER_TRANSPORT=tmux   → tmux only
 *   AIBROKER_TRANSPORT=multi  → both (subject to availability)
 *   unset / anything else     → AUTO: enumerate whatever is available right now
 *                               (non-macOS: tmux only — see policy.ts)
 *
 * AUTO is the default and is safe: on a Mac with no tmux server it resolves to
 * iTerm-only (byte-identical to the pre-transport behaviour — verified). The
 * instant a tmux server exists, its panes merge into the same session list, so
 * iTerm and tmux sessions show up together. This is what makes the iTerm→tmux
 * migration seamless and unblocks PAILot seeing both worlds at once.
 *
 * The iTerm path calls core.ts VERBATIM (raw SessionSnapshot: name=process name,
 * tabTitle separate, paiName=null) so every downstream consumer — gateway
 * displayName resolution, atPrompt heuristics, name matching — is unchanged.
 *
 * Per-id ops (send / busy) route by id shape: tmux pane ids start with "%",
 * iTerm uses GUIDs. With one transport active, everything routes to it.
 */

import * as realIterm from "../adapters/iterm/core.js";
import type { SessionSnapshot } from "../adapters/iterm/core.js";
import { ItermTransport } from "./iterm.js";
import { captureItermStyled } from "./iterm-styled.js";
import { TmuxTransport } from "./tmux.js";
import type { ManagedSession } from "./session-transport.js";
import { isClaudeReady, isClaudeTitleIdle, isClaudeFrameIdle } from "./screen.js";
import { audit } from "../daemon/audit.js";
import { log } from "../core/log.js";
import { transportPolicy } from "./policy.js";

const tmuxTransport = new TmuxTransport();
const itermTransport = new ItermTransport();

/**
 * Test seam: a test may load its OWN instance of adapters/iterm/core (with a
 * stubbed `runItermJxa`) and point this facade at it, so an enumeration can be
 * stubbed per-test without touching the module-level `_internal` global —
 * which concurrent tests would yank out from under each other. Production
 * never calls this; the default is the real module namespace.
 */
let iterm: typeof realIterm = realIterm;
export function setItermModuleForTests(mod: typeof realIterm): void {
  iterm = mod;
}

/**
 * Test seam: restrict which hosts are enumerated, per test. The policy is read
 * once at module load from the environment, so a test cannot pin the host via
 * AIBROKER_TRANSPORT after anything imported — and on this machine both hosts
 * answer, mixing real tmux panes into a fixture (observed: 6 recipients where
 * the stub listed 4). Production never calls this.
 */
let transportOverride: { allowIterm: boolean; allowTmux: boolean } | null = null;
export function setTransportOverrideForTests(host: "iterm" | "tmux"): void {
  transportOverride = host === "iterm" ? { allowIterm: true, allowTmux: false } : { allowIterm: false, allowTmux: true };
}
function effectivePolicy(): { allowIterm: boolean; allowTmux: boolean } {
  return transportOverride ?? { allowIterm, allowTmux };
}

/** Test seam: drop the merged memo so an enumeration re-runs (see setItermModuleForTests). */
export function invalidateSnapshotMemoForTests(): void {
  merged = null;
}

// Override GATES which transports are permitted; availability is then checked
// LIVE on every enumeration (NOT frozen at boot), so a tmux server started after
// the daemon launched is picked up immediately — no restart required. Likewise,
// iTerm yields nothing on a headless box (osascript absent), so AUTO degrades
// cleanly to tmux-only there.
const { allowIterm, allowTmux } = transportPolicy();

const IDLE_TTL_MS = 2_000;
const idleCache = new Map<string, { at: number; idle: boolean }>();

/**
 * tmux only sees the foreground command, so idle comes from the pane CONTENT
 * (`aibroker launch` pins the title, so Claude's ✳ marker never shows). Only
 * claude/node panes are captured, cached briefly; the ✳ title is the fallback
 * when capture fails.
 */
export async function tmuxAtPrompt(
  s: ManagedSession,
  capture: (id: string, lines: number) => string | null | Promise<string | null> = (id, n) => tmuxTransport.capture(id, n),
): Promise<boolean> {
  if (!s.busy) return true;
  if (!/^(claude|node)$/.test(s.command ?? "")) return false;
  const hit = idleCache.get(s.id);
  const now = Date.now();
  if (hit && now - hit.at < IDLE_TTL_MS) return hit.idle;
  const frame = await capture(s.id, 40);
  const idle = frame == null ? isClaudeTitleIdle(s.tabTitle) : isClaudeFrameIdle(frame);
  idleCache.set(s.id, { at: now, idle });
  return idle;
}

export async function tmuxToSnapshot(s: ManagedSession): Promise<SessionSnapshot> {
  return {
    id: s.id,
    name: s.name,
    profileName: "Default",
    tabTitle: s.tabTitle,
    tty: s.tty ?? "",
    atPrompt: await tmuxAtPrompt(s),
    // A claude foreground command is a Claude session, idle or not: without
    // this an idle pane (atPrompt) with no chosen name was listed as "shell".
    isClaude: s.command === "claude" ? true : undefined,
    // paiName merged from the persistent store by callers, exactly as for iTerm.
    paiName: null,
    // Durable id so persistent-name lookups survive %N churn across tmux restarts.
    aibrokerId: s.aibrokerId,
    cwd: s.cwd ?? null,
    transport: "tmux",
  };
}

const MEMO_TTL_MS = 3_000;
const STALE_LIMIT_MS = 60_000;
let merged: { rows: SessionSnapshot[]; at: number; epoch: number } | null = null;
let mergedInFlight: Promise<unknown> | null = null;

function refreshMergedInBackground(opts: { fresh?: boolean }): void {
  if (mergedInFlight) return;
  // Start the enumeration directly: going back through snapshotAllSessions would re-enter this branch (merged is still recent) before mergedInFlight is assigned.
  mergedInFlight = enumerateTransports(opts, Date.now()).catch(() => {}).finally(() => { mergedInFlight = null; });
}

/**
 * Enumerate sessions across all permitted transports, availability checked
 * live. `fresh` bypasses iTerm's short-lived cache — forwarded verbatim, see
 * adapters/iterm/core.ts. tmux's `listSessions()` has no such cache to bypass.
 *
 * Async, and the memo is what keeps handlers fast: a recent merged result is
 * answered from memory in microseconds while a refresh runs behind it as an
 * awaited child — so an IPC request or a mailbox wait answers inside a
 * millisecond even while an iTerm enumeration sits in its 30 s timeout.
 */
export function snapshotAllSessions(opts: { fresh?: boolean } = {}): Promise<SessionSnapshot[]> {
  const now = Date.now();
  // A tmux-only host (Linux) enumerates in milliseconds, so an explicit `fresh` is answered
  // by a real enumeration: a memo taken before the first pane existed (daemon boot) would
  // otherwise serve "no sessions" for a pane that is already there. Only iTerm's slow
  // osascript enumeration is kept off the handler path.
  if (opts.fresh && !effectivePolicy().allowIterm) return enumerateTransports(opts, now);
  if (merged && merged.epoch === iterm.snapshotCacheEpoch() && now - merged.at < STALE_LIMIT_MS) {
    // A recent result exists: handlers never spawn. Refresh behind it once it is past the memo TTL.
    if (opts.fresh || now - merged.at >= MEMO_TTL_MS) refreshMergedInBackground(opts);
    return Promise.resolve(merged.rows);
  }
  return enumerateTransports(opts, now);
}

/** Alias — every path here is async now. */
export const snapshotAllSessionsAsync = snapshotAllSessions;

/** Forget the memoized merged session list so the next snapshot enumerates fresh. */
export function dropSessionMemo(): void { merged = null; }

let transportsInFlight: Promise<SessionSnapshot[]> | null = null;

async function enumerateTransports(opts: { fresh?: boolean }, now: number): Promise<SessionSnapshot[]> {
  if (transportsInFlight) return transportsInFlight;
  const { allowIterm, allowTmux } = effectivePolicy();
  transportsInFlight = (async () => {
    // Query tmux first (returns [] if no server is running). This is the LIVE
    // availability check — a server that appears post-boot is seen immediately.
    const tmuxSessions = allowTmux ? await tmuxTransport.listSessions() : [];
    const itermSessions: SessionSnapshot[] = allowIterm ? await iterm.snapshotAllSessions(opts) : [];
    const viewers = allowIterm && tmuxSessions.length ? await tmuxTransport.attachedClientTtysAsync() : new Set<string>();
    const rows = await mergeTransports(itermSessions, tmuxSessions, () => viewers);
    if (wasLastEnumerationReliable()) merged = { rows, at: Date.now(), epoch: iterm.snapshotCacheEpoch() };
    return rows;
  })().finally(() => { transportsInFlight = null; });
  return transportsInFlight;
}

async function mergeTransports(
  iterm: SessionSnapshot[],
  tmuxSessions: ManagedSession[],
  viewerTtysOf: () => Set<string>,
): Promise<SessionSnapshot[]> {
  let itermSessions = iterm;
  if (allowIterm && tmuxSessions.length) {
    // De-dup nesting: an iTerm/Terminal tab running `tmux attach` is just a
    // VIEWER of tmux panes we already enumerate directly. Suppress those rows
    // so a tmux-hosted session appears once (as the tmux pane), not twice.
    // The link is the tty: a tmux client's tty IS the hosting tab's tty.
    const viewerTtys = viewerTtysOf();
    if (viewerTtys.size) itermSessions = itermSessions.filter((s) => !s.tty || !viewerTtys.has(s.tty));
  }
  return [...itermSessions, ...(await Promise.all(tmuxSessions.map(tmuxToSnapshot)))];
}

/**
 * Whether the LAST snapshotAllSessions() call actually enumerated iTerm,
 * rather than getting an osascript failure back as an indistinguishable `[]`.
 * tmux has no such failure mode here — `listSessions()` returning `[]` means
 * "no server", which is a real answer, not a dropped one.
 */
export function wasLastEnumerationReliable(): boolean {
  return allowIterm ? iterm.wasLastSnapshotReliable() : true;
}

/**
 * Decide whether an id belongs to tmux. tmux session ids are now durable
 * @aibroker_ids (a raw "%N" pane id may also appear during inbound translation).
 * A "%N" is unambiguously tmux; otherwise check whether a live tmux pane carries
 * that @aibroker_id (iTerm GUIDs won't match → routed to iTerm).
 */
export function routeToTmux(id: string): boolean {
  if (!allowTmux) return false;
  if (!allowIterm) return true; // tmux is the only permitted transport
  if (id.startsWith("%")) return true;
  return tmuxTransport.paneFor(id) != null;
}

/** Translate a caller's $TMUX_PANE into the durable @aibroker_id identity. */
export function aibrokerIdForPane(paneId: string): string | null {
  if (!allowTmux) return null;
  return tmuxTransport.aibrokerIdForPane(paneId);
}

/**
 * ── Shell-injection guard ───────────────────────────────────────────────────
 *
 * A session whose Claude has exited — crashed, suspended, or ended cleanly via
 * `pai end` — leaves its tab alive at a shell prompt, keeps its persistent PAI
 * name, and therefore still matches by project. Writing to it no longer reaches
 * Claude: it reaches zsh, and zsh EXECUTES what it is sent.
 *
 * Reproduced twice for real. A probe question ran as a command; separately, an
 * ordinary status message containing a fenced code block had its example
 * command executed, creating a live Todoist task. The payload does not need to
 * be adversarial — routine technical writing is full of backticks, which zsh
 * expands as command substitution.
 *
 * The guard belongs here rather than in each caller: send_to_session, inbound
 * WhatsApp/Telegram delivery, the session backend and PAILot chunk writes all
 * carry arbitrary text into a session, and enumerating them is exactly how one
 * gets missed. Callers that legitimately address a shell — launching a session
 * types `cd … && claude …` into a fresh tab — pass `allowShell`.
 */
const READY_TTL_MS = 2_000;
const readyCache = new Map<string, { at: number; ready: boolean }>();

/** Is this session showing a live Claude prompt? Cached briefly for chunked writes. Async: the capture never blocks the event loop. */
async function claudeHasTty(id: string): Promise<boolean> {
  const hit = readyCache.get(id);
  const now = Date.now();
  if (hit && now - hit.at < READY_TTL_MS) return hit.ready;

  const frame = await captureSession(id, 80);
  // Unreadable is NOT treated as safe: refusing a legitimate send is recoverable,
  // executing a message in a shell is not.
  const ready = frame !== null && isClaudeReady(frame);
  readyCache.set(id, { at: now, ready });
  return ready;
}

function refuse(id: string, text: string): false {
  log(
    `REFUSED write to ${id}: no live Claude prompt — its terminal is at a shell, ` +
    `which would execute the text rather than read it. ` +
    `First 60 chars: ${JSON.stringify(text.slice(0, 60))}`,
  );
  // Also record it. A refusal here is the single most safety-relevant thing
  // this process does, and until now it only reached a log nobody tails —
  // which makes it indistinguishable from never having happened. Only the
  // send_to_session path audited its own refusals; every other caller
  // (inbound WhatsApp/Telegram delivery, the session backend, PAILot chunk
  // writes) went through here and left no trace in the trail at all.
  audit({
    action: "refuse", actor: "aibroker:transport", target: id,
    outcome: "refused", body: text,
    reason: "target terminal is a shell, not a live Claude prompt — a shell would execute this",
  });
  return false;
}

/** Inject text + Enter into a session. Refuses a shell unless `allowShell`. */
export async function typeIntoSession(id: string, text: string, opts: { allowShell?: boolean } = {}): Promise<boolean> {
  if (!opts.allowShell && !(await claudeHasTty(id))) return refuse(id, text);
  if (routeToTmux(id)) return tmuxTransport.sendText(id, text, { enter: true });
  return iterm.typeIntoSession(id, text);
}

/** Inject text WITHOUT Enter (chunked / partial sends). Same guard. */
export async function pasteTextIntoSession(id: string, text: string, opts: { allowShell?: boolean } = {}): Promise<boolean> {
  if (!opts.allowShell && !(await claudeHasTty(id))) return refuse(id, text);
  if (routeToTmux(id)) return tmuxTransport.sendText(id, text, { enter: false });
  return iterm.pasteTextIntoSession(id, text);
}

/**
 * Clear whatever is on the input line with Ctrl-U, WITHOUT typing or
 * submitting anything. Used only by the read-back-first typing sequence, and
 * only after text has been confirmed to have sat unchanged for minutes — see
 * inputLineDecision. Never sent blind ahead of a type.
 */
export async function sendControlU(id: string): Promise<boolean> {
  if (routeToTmux(id)) return tmuxTransport.sendKeyAsync(id, "C-u");
  return iterm.sendKeystrokeToSession(id, 21);
}

/** Send a bare Enter/CR — the last step of the read-back-first sequence,
 *  only once the line has been read back and verified. */
export async function sendEnterKey(id: string): Promise<boolean> {
  if (routeToTmux(id)) return tmuxTransport.sendKeyAsync(id, "Enter");
  return iterm.sendKeystrokeToSession(id, 13);
}

/**
 * Escape a possible vi-normal-mode stall in the input box before typing.
 * iTerm-specific (AppleScript's `write text` into Claude Code's input can
 * land in vi normal mode); tmux's raw key injection never gets stuck this
 * way, so this is a no-op there. Safe to call on an already-empty line: 'i'
 * enters insert mode (or types nothing new if already in it beyond one
 * transient char), the backspace removes exactly what that keystroke added.
 */
export async function escapeInputMode(id: string): Promise<void> {
  if (routeToTmux(id)) return;
  await iterm.sendKeystrokeToSession(id, 105); // 'i'
  await iterm.sendKeystrokeToSession(id, 127); // backspace (DEL)
}

/** Drop a cached readiness verdict (call right after launching into a tab). */
export function invalidateReadyCache(id?: string): void {
  if (id) readyCache.delete(id); else readyCache.clear();
}

/** True when the session is currently showing a live Claude prompt. */
export async function isClaudeSession(id: string): Promise<boolean> {
  return claudeHasTty(id);
}

/**
 * Read what a session is currently showing. Used by checkpoint's ack detection,
 * which watches for the screen to change (message landed) and then settle
 * (Claude finished). Returns null when the session can't be read. Async: the
 * tmux/iTerm child is awaited, never spawnSync'd.
 */
export async function captureSession(id: string, lines?: number): Promise<string | null> {
  if (routeToTmux(id)) return tmuxTransport.capture(id, lines);
  return itermTransport.capture(id);
}

/**
 * Capture with SGR attributes kept, so dim/grey ghost text can be told from
 * typed text. tmux via capture-pane -e; iTerm via the iTerm2 Python API
 * (null when unavailable: callers treat that as "cannot tell").
 */
export async function captureSessionStyled(id: string, lines?: number): Promise<string | null> {
  if (routeToTmux(id)) return tmuxTransport.capture(id, lines, true);
  return captureItermStyled(id, lines);
}

/** True when a foreground program (Claude) is running, not at a shell prompt. */
export async function isClaudeRunningInSession(id: string): Promise<boolean> {
  if (routeToTmux(id)) return tmuxTransport.isBusy(id);
  return iterm.isClaudeRunningInSession(id);
}

/**
 * Set a tmux pane's title. Returns false for non-tmux ids — iTerm visuals are
 * set separately by the caller via the iTerm sessions adapter.
 */
export async function setSessionTitle(id: string, title: string): Promise<boolean> {
  if (routeToTmux(id)) return tmuxTransport.setTitle(id, title);
  return false;
}

/**
 * For a tmux pane id, return the iTerm2 session id of the tab currently viewing
 * it (via the tmux client tty → iTerm tty match), or null if detached / not on
 * iTerm. Uses the RAW iTerm enumeration (not the de-duped facade list, which
 * suppresses viewer tabs) so the host tab can still receive iTerm visuals.
 */
export async function itermViewerSessionId(tmuxPaneId: string): Promise<string | null> {
  if (!allowTmux || !allowIterm) return null;
  const tty = tmuxTransport.clientTtyForPane(tmuxPaneId);
  if (!tty) return null;
  return (await iterm.snapshotAllSessions()).find((s) => s.tty === tty)?.id ?? null;
}

/** Daemon-only diagnostic: module-load logging would leak into every CLI verb's stderr. */
export function logTransportPolicy(): void {
  log(`sync-facade: transports permitted = [${[allowIterm ? "iterm" : null, allowTmux ? "tmux" : null].filter(Boolean).join(", ")}] (availability checked live per enumeration)`);
}

/** One raw key for the input-clearing fallbacks: tmux key name or iTerm char code. */
async function sendRawKey(id: string, tmuxKey: string, code: number): Promise<boolean> {
  if (routeToTmux(id)) return tmuxTransport.sendKeyAsync(id, tmuxKey);
  return iterm.sendKeystrokeToSession(id, code);
}

/**
 * Stronger clear than a bare Ctrl-U (which only kills from the cursor back to
 * the start of the CURRENT line, so it leaves the tail of a line whose cursor
 * is mid-text and everything on other lines of a multi-line draft): End of
 * line (Ctrl-E), kill to line start (Ctrl-U), and — only when `escape` is
 * allowed, i.e. the session is idle, because Esc mid-turn can cancel the turn —
 * Escape twice, which Claude Code answers by clearing the whole prompt.
 */
export async function sendStrongClear(id: string, opts: { escape: boolean }): Promise<void> {
  await sendRawKey(id, "C-e", 5);
  await sendRawKey(id, "C-u", 21);
  if (opts.escape) {
    await sendRawKey(id, "Escape", 27);
    await sendRawKey(id, "Escape", 27);
  }
}

/** Delete `n` characters backwards (cursor first moved to the end). */
export async function sendBackspaces(id: string, n: number): Promise<void> {
  await sendRawKey(id, "C-e", 5);
  for (let i = 0; i < n; i++) await sendRawKey(id, "BSpace", 127);
}
