/**
 * adapters/iterm/core.ts — Low-level iTerm2 AppleScript primitives.
 *
 * Foundation of all iTerm2 communication. Wraps `osascript` and `spawnSync`
 * with zero transport-specific imports.
 */

import { execFile, spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { log } from "../../core/log.js";
import { parseAttachUuid, parseSessionIdArg } from "../../core/claude-attach.js";
import { transcriptCwd } from "../../core/claude-transcript-cwd.js";
import { acceptDevChannelsDialog } from "../../core/claude-launch.js";
import { timeCall } from "../../core/call-timing.js";
import { itermInPlay } from "../../transport/policy.js";

/**
 * Throttle identical failures so a persistent fault logs steadily, not per-poll —
 * but COUNT the suppressed ones and say how many.
 *
 * Throttling alone loses the rate, and the rate is the diagnosis. Two failures
 * a minute and two thousand a minute produce an identical log at a 30s throttle,
 * so a flapping fault reads the same as an occasional one. This is the same
 * trap as a deferral that is logged but not counted: the record exists and
 * still cannot tell you whether the thing is nearly fine or completely broken.
 */
const lastLogged = new Map<string, number>();
const suppressed = new Map<string, number>();

function logThrottled(key: string, message: string): void {
  const now = Date.now();
  const prev = lastLogged.get(key) ?? 0;
  if (now - prev < 30_000) {
    suppressed.set(key, (suppressed.get(key) ?? 0) + 1);
    return;
  }
  const hidden = suppressed.get(key) ?? 0;
  suppressed.set(key, 0);
  lastLogged.set(key, now);
  log(hidden > 0 ? `${message} (+${hidden} more in the last ${Math.round((now - prev) / 1000)}s)` : message);
}

/**
 * Environment for any child that can touch AppKit. iTerm exports
 * __CFBundleIdentifier into its shells; a child that inherits it registers with
 * LaunchServices AS iTerm2 (an "impostor") for as long as it runs.
 */
export function cleanChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { __CFBundleIdentifier: _drop, ...rest } = env;
  return rest;
}

// spawnSync defaults to a 1 MiB buffer; a full scrollback read can exceed it.
const OSASCRIPT_MAX_BUFFER = 64 * 1024 * 1024;

/** Log (throttled) why an osascript run produced no answer. NEVER fail silently — see below. */
function reportOsascriptFailure(
  script: string,
  timeoutMs: number,
  r: { status: number | null; signal: string | null; error?: Error; stderr: string },
): void {
  // NEVER fail silently here. Every session feature — send_to_session,
  // session_content, dispatch — is built on this call, and a null turns into
  // an empty session list that is indistinguishable from "nothing is open".
  // A timeout 50ms over budget therefore looked exactly like an empty
  // machine, and took the whole hub down with nothing in the log to show it.
  const first = script.trim().split("\n")[0].slice(0, 60);
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
  const stderr = r.stderr.trim().slice(0, 200);
  logThrottled(
    `${first}|${timedOut}`,
    timedOut
      ? `osascript TIMED OUT after ${timeoutMs}ms — callers will see an empty result. Script: ${first}…`
      : `osascript failed (status ${r.status}${r.signal ? `, signal ${r.signal}` : ""})` +
        `${stderr ? `: ${stderr}` : ""}. Script: ${first}…`,
  );
}

/**
 * Run osascript with a script on stdin; null (and a throttled log line) on any failure.
 *
 * NOT spawnSync. A synchronous child freezes this process's whole event loop
 * for the call's duration, and when iTerm was wedged on 2026-11-17 that meant
 * ~30 s blocks — six in a row — during which IPC answered nothing, the MQTT
 * loopback missed keep-alives ("keep alive timeout", then "connack timeout")
 * and `aibroker mailbox wait` hung. The daemon must stay responsive while iTerm
 * hangs; an awaited child that times out and is killed keeps the loop turning.
 * Same null-on-failure contract and failure log as before, same in-flight
 * coalescing: every osascript path in the process goes through here.
 */
function runOsascript(args: string[], script: string, timeoutMs: number): Promise<string | null> {
  return runOsascriptAsync(args, script, timeoutMs);
}

/**
 * runOsascript without blocking the event loop. A pane read pulls iTerm's whole
 * scrollback through osascript (seconds for a 7000-line pane); done with
 * spawnSync that stalls IPC, the MQTT loopback and adapter health polls for the
 * duration. Same null-on-failure contract and failure log as the sync twin.
 */
function runOsascriptAsync(args: string[], script: string, timeoutMs: number): Promise<string | null> {
  // One in-flight child per identical script: a poller whose tick outlasts its
  // interval (machine under load) joins the pending run instead of stacking
  // another osascript behind it.
  const key = `${args.join(" ")}\u0000${script}`;
  const pending = osascriptInFlight.get(key);
  if (pending) return pending;
  const p = spawnOsascriptAsync(args, script, timeoutMs).finally(() => { osascriptInFlight.delete(key); });
  osascriptInFlight.set(key, p);
  return p;
}

const osascriptInFlight = new Map<string, Promise<string | null>>();

function spawnOsascriptAsync(args: string[], script: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn("osascript", args, { stdio: ["pipe", "pipe", "pipe"], env: cleanChildEnv() });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    // On timeout: SIGKILL and answer NOW. Waiting for "close" would hang on a child
    // (or grandchild) still holding the stdio pipes open - the very wedge guarded against.
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      child.stdout.destroy(); child.stderr.destroy();
      done(null, "SIGKILL");
    }, timeoutMs);
    const done = (status: number | null, signal: string | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (status !== 0 || error) {
        const e = error ?? (timedOut ? Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) : undefined);
        reportOsascriptFailure(script, timeoutMs, { status, signal, error: e, stderr: Buffer.concat(err).toString() });
        resolve(null);
      } else {
        resolve(Buffer.concat(out).toString().trim());
      }
    };
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", (e) => done(null, null, e));
    child.on("close", (status, signal) => done(timedOut ? null : status, signal));
    child.stdin.on("error", () => {});
    child.stdin.end(script);
  });
}

// Default budget. Deliberately generous: exceeding it yields null, which every
// caller turns into "nothing there" rather than "I could not tell", so a tight
// default trades a rare slow call for a silent wrong answer. iTerm AppleScript
// cost scales with open sessions and scrollback, both of which grow over time.
// For OTHER apps only — iTerm is addressed through runItermJxa.
export async function runAppleScript(script: string, timeoutMs = 15_000): Promise<string | null> {
  // No osascript off macOS — not a failure, so nothing to log or throttle.
  if (process.platform !== "darwin") return null;
  return runOsascript([], script, timeoutMs);
}

/** Alias — runAppleScript is async now; same null-on-failure contract and log. */
export const runAppleScriptAsync = runAppleScript;

/**
 * Run a short-lived tool without blocking the event loop. Resolves with its
 * stdout (also when it exits non-zero but printed something, as lsof does when
 * a pid vanished), or null when it produced nothing / could not run.
 */
export function runCaptureAsync(cmd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        const out = typeof stdout === "string" ? stdout : "";
        resolve(err && !out ? null : out);
      });
    } catch {
      resolve(null);
    }
  });
}

export const REAL_ITERM_SUFFIX = "/iTerm.app/Contents/MacOS/iTerm2";

/**
 * Parser half of itermPid(), split out for testing. Input is `ps -Ao pid=,comm=`;
 * only a process whose executable is iTerm's own is accepted, so a bundle-id
 * impostor (osascript/helper that inherited __CFBundleIdentifier) is never picked.
 */
export function parseItermPid(psOutput: string): number | null {
  for (const line of psOutput.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (m && m[2].endsWith(REAL_ITERM_SUFFIX)) return parseInt(m[1], 10);
  }
  return null;
}

let cachedItermPid: number | null = null;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Pid of the real iTerm, from the cache only — re-resolved by every async path
 * (itermPidAsync, and any osascript failure invalidates it). Never a sync spawn:
 * even a 5 s `ps` on a wedged machine stalls IPC and MQTT keep-alives, and the
 * daemon's iTerm paths are all async now. CLI entry points resolve through
 * itermPidAsync first.
 */
export function itermPid(): number | null {
  if (process.platform !== "darwin") return null;
  if (cachedItermPid !== null && pidAlive(cachedItermPid)) return cachedItermPid;
  return null;
}

let itermPidInFlight: Promise<number | null> | null = null;

/** itermPid() with a live (async) resolve when the cache is cold. */
export function itermPidAsync(): Promise<number | null> {
  if (process.platform !== "darwin") return Promise.resolve(null);
  if (cachedItermPid !== null && pidAlive(cachedItermPid)) return Promise.resolve(cachedItermPid);
  cachedItermPid = null;
  if (itermPidInFlight) return itermPidInFlight;
  itermPidInFlight = runCaptureAsync("ps", ["-Ao", "pid=,comm="], 5_000)
    .then((out) => {
      if (!out) return null;
      cachedItermPid = parseItermPid(out);
      return cachedItermPid;
    })
    .finally(() => { itermPidInFlight = null; });
  return itermPidInFlight;
}

/**
 * JXA helpers every body can use. A window, tab or session that is being closed
 * can return null (or throw) from windows()/tabs()/sessions()/any property, so
 * each level is read inside try/catch and null entries are skipped: one closing
 * window must never abort the walk.
 */
export const JXA_WALK_PRELUDE = `  function safeList(f) {
    try { var l = f(); return l ? l : []; } catch (e) { return []; }
  }
  function eachSession(fn) {
    safeList(function () { return app.windows(); }).forEach(function (w) {
      if (!w) return;
      safeList(function () { return w.tabs(); }).forEach(function (t) {
        if (!t) return;
        safeList(function () { return t.sessions(); }).forEach(function (s) {
          if (!s) return;
          try { fn(s); } catch (e) {}
        });
      });
    });
  }`;

/** The JXA program run for a body: `app` is bound to the real iTerm process, the body returns a string. */
export function buildItermJxa(pid: number, body: string): string {
  return `(function () {\n  var app = Application(${pid});\n${JXA_WALK_PRELUDE}\n${body}\n})()`;
}

/**
 * Run an enumeration, and if it fails (null) retry once after a short pause —
 * a window closing mid-walk is usually gone by then.
 */
/** Retry an enumeration once after a short, awaited pause — a window closing
 *  mid-walk is usually gone by then. Async: neither the run nor the pause may
 *  block the event loop (the old sync twin slept with Atomics.wait). */
export async function withEnumRetry(
  run: () => Promise<string | null>,
  delayMs = 300,
): Promise<string | null> {
  const first = await run();
  if (first !== null) return first;
  await new Promise((r) => setTimeout(r, delayMs));
  return run();
}

/** Alias — the retry is async now. */
export const withEnumRetryAsync = withEnumRetry;

/**
 * Run JXA against iTerm, addressed by PROCESS ID — never by name, bundle id or
 * path, all of which LaunchServices resolves through the bundle-id registry
 * that an impostor process poisons (-600 / -1708). The body sees `app` and
 * must `return` a string. Same failure value as runAppleScript: null.
 */
export async function runItermJxa(body: string, timeoutMs = 15_000): Promise<string | null> {
  const pid = await itermPidAsync();
  if (pid === null) return null;
  const out = await runOsascript(["-l", "JavaScript"], buildItermJxa(pid, body), timeoutMs);
  if (out === null) cachedItermPid = null; // maybe iTerm restarted; resolve afresh next time
  return out;
}

/** Alias — every osascript path is async now; kept so imports read the same everywhere. */
export const runItermJxaAsync = runItermJxa;

/**
 * Plain-object indirection so tests can replace the osascript call without
 * mocking node:child_process — a builtin's named export is a fixed snapshot
 * taken once at module load, so reassigning it post-load (the usual mock
 * technique) silently does nothing. Callers that must honour a swap (the
 * transport wrapper, enumeration) read through this object rather than
 * importing the function directly.
 */
export const _internal = {
  runAppleScript,
  runItermJxa,
  snapshotAllSessions,
  /** The one `ps` pass behind isClaude — swappable for tests (see ttysRunningClaude). */
  runPsTtys: (): Promise<string | null> => runCaptureAsync("ps", ["-ao", "tty=,pid=,command="], 10_000),
  /**
   * Test seam: an EMPTY stub answer means "iTerm did not answer", and the
   * reliability flag must say so — otherwise those rows get cached and replayed
   * as truth to the next caller (live in tests: one test's fixture answered
   * another's). Production writes this flag only from a real osascript failure.
   */
  markEnumUnreliableForTests: (): void => { lastSnapshotOk = false; },
};

export function stripItermPrefix(id: string | undefined): string | undefined {
  if (!id) return id;
  const colonIdx = id.lastIndexOf(":");
  return colonIdx >= 0 ? id.slice(colonIdx + 1) : id;
}

/**
 * JXA body that finds the session with this id and runs `body` on it.
 * `body` sees `app`, `aWindow`, `aTab`, `aSession` and must `return` a string;
 * `fallback` is a JS expression returned when no session matches.
 */
export function withSessionJxa(sessionId: string, body: string, fallback = '""'): string {
  return `  var wanted = ${JSON.stringify(sessionId)};
  var windows = safeList(function () { return app.windows(); });
  for (var wi = 0; wi < windows.length; wi++) {
    var aWindow = windows[wi];
    if (!aWindow) continue;
    var tabs = safeList(function () { return aWindow.tabs(); });
    for (var ti = 0; ti < tabs.length; ti++) {
      var aTab = tabs[ti];
      if (!aTab) continue;
      var sessions = safeList(function () { return aTab.sessions(); });
      for (var si = 0; si < sessions.length; si++) {
        var aSession = sessions[si];
        if (!aSession) continue;
        var matched = false;
        try { matched = aSession.id() === wanted; } catch (e) {}
        if (matched) {
${body}
        }
      }
    }
  }
  return ${fallback};`;
}

/** Type raw text into a session as though typed, without a trailing newline. */
async function writeToSession(sessionId: string, textJs: string): Promise<boolean> {
  const body = withSessionJxa(
    sessionId,
    `          aSession.write({ text: ${textJs}, newline: false });\n          return "ok";`,
    '"not_found"',
  );
  // Through _internal, like every other external primitive: a direct call binds
  // the original function once at load and silently ignores a test swap.
  return (await _internal.runItermJxa(body)) === "ok";
}

export async function sendKeystrokeToSession(sessionId: string, asciiCode: number): Promise<boolean> {
  return writeToSession(sessionId, `String.fromCharCode(${asciiCode})`);
}

export async function sendEscapeSequenceToSession(sessionId: string, dirChar: string): Promise<boolean> {
  return writeToSession(sessionId, JSON.stringify(`\x1b[${dirChar}`));
}

export async function typeIntoSession(sessionId: string, text: string): Promise<boolean> {
  // Claude Code terminal can get stuck in vi normal mode.
  // Send 'i' (insert) then backspace to ensure we're in editing mode.
  await sendKeystrokeToSession(sessionId, 105); // 'i'
  await sendKeystrokeToSession(sessionId, 127); // backspace (DEL)
  if (!(await pasteTextIntoSession(sessionId, text))) return false;
  await sendKeystrokeToSession(sessionId, 13);
  return true;
}

export async function pasteTextIntoSession(sessionId: string, text: string): Promise<boolean> {
  return writeToSession(sessionId, JSON.stringify(text));
}

export async function findClaudeSession(): Promise<string | null> {
  const script = `  var out = "";
  eachSession(function (s) {
    out += s.id() + "\\t" + s.name() + "\\n";
  });
  return out;`;

  const result = await runItermJxa(script);
  if (!result) return null;

  const lines = result.split("\n").filter(Boolean);
  for (const line of lines) {
    const tabIdx = line.indexOf("\t");
    if (tabIdx < 0) continue;
    const id = line.substring(0, tabIdx);
    const name = line.substring(tabIdx + 1).toLowerCase();
    if (name.includes("claude")) {
      log(`Found claude session: ${id} ("${line.substring(tabIdx + 1)}")`);
      return id;
    }
  }
  return null;
}

export async function isClaudeRunningInSession(sessionId: string): Promise<boolean> {
  const script = withSessionJxa(
    sessionId,
    `          return aSession.isAtShellPrompt() ? "shell" : "running";`,
    '"not_found"',
  );
  const result = await runItermJxa(script);
  if (result === "running") return true;
  if (result === "shell") {
    log(`Session ${sessionId} is at shell prompt — Claude has exited.`);
  } else {
    log(`Session ${sessionId} not found in iTerm2.`);
  }
  return false;
}

/** Is iTerm running? Async `pgrep` — a sync spawn here would block the event loop. */
export async function isItermRunning(): Promise<boolean> {
  if (!itermInPlay()) return false;
  const out = await runCaptureAsync("pgrep", ["-x", "iTerm2"], 3_000);
  // pgrep prints the pid on success and nothing when no process matches.
  return out !== null && out.trim() !== "";
}

export async function isItermSessionAlive(sessionId: string): Promise<boolean> {
  const script = withSessionJxa(sessionId, `          return "alive";`, '"gone"');
  return (await runItermJxa(script)) === "alive";
}

/** Is the screen locked? Async `ioreg` + in-process match — a sync spawn here would block the event loop. */
export async function isScreenLocked(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  // Same read as the old `ioreg -n Root -d1 -a | grep -c CGSSessionScreenIsLocked`,
  // minus the shell: grep counted a property NAME in the plist dump, so an
  // in-process substring match answers identically.
  const out = await runCaptureAsync("ioreg", ["-n", "Root", "-d1", "-a"], 3_000);
  return out !== null && out.includes("CGSSessionScreenIsLocked");
}

/**
 * Write a line to a tty device.
 *
 * This used to build `sh -c "printf '%s\n' '<text>' > <ttyPath>"`. Two things
 * were wrong with that. The path was interpolated unquoted, so everything after
 * the `/dev/ttys` prefix the check required was shell syntax rather than a
 * filename. And the text — arbitrary inbound WhatsApp/Telegram/Todoist content —
 * was held inside single quotes by one hand-rolled escape that had to stay
 * exactly right forever. Neither risk is worth running a shell to copy bytes
 * into a file descriptor, so it no longer runs one.
 */
export function writeToTty(ttyPath: string, text: string): boolean {
  if (!/^\/dev\/ttys[A-Za-z0-9]+$/.test(ttyPath)) {
    log(`writeToTty: invalid tty path "${ttyPath}"`);
    return false;
  }

  try {
    if (!statSync(ttyPath).isCharacterDevice()) {
      log(`writeToTty: not a character device: ${ttyPath}`);
      return false;
    }
    writeFileSync(ttyPath, text + "\n");
  } catch (err) {
    log(`writeToTty: failed for ${ttyPath} — ${(err as Error).message}`);
    return false;
  }

  log(`writeToTty: delivered ${text.length} chars to ${ttyPath}`);
  return true;
}

export interface SessionSnapshot {
  id: string;
  name: string;
  profileName: string;
  tabTitle: string | null;
  tty: string;
  atPrompt: boolean;
  paiName: string | null;
  /**
   * Durable, transport-stable id. For tmux this is the pane's @aibroker_id
   * (survives server restarts, unlike the volatile %N pane id). For iTerm it is
   * undefined — the GUID in `id` is already stable. Persistent-name lookups key
   * on this when present so a tmux session keeps its name across %N churn.
   */
  aibrokerId?: string | null;
  /** Working directory, when the host reports it (tmux; iTerm via its "path" variable, null without shell integration). */
  cwd?: string | null;
  /** Host this row came from; absent means iTerm. */
  transport?: "iterm" | "tmux";
  /**
   * Whether a Claude is actually running on this terminal, read from the
   * process table. Undefined when that could not be read — a caller must then
   * fall back to guessing from the title rather than treat "unknown" as "no".
   */
  isClaude?: boolean;
  /**
   * True for a `pai worker follow` pane (iTerm variable `user.paiWorkerPane`
   * set). Kept in the snapshot for internal lookups; list surfaces drop it.
   */
  workerPane?: boolean;
  /**
   * Set when the foreground job is `claude attach <uuid>`: this pane only
   * views a Claude background session, and the uuid (or prefix) names it.
   */
  attachUuid?: string;
}

/**
 * The session variable "path" is the shell-integration working directory, read
 * in the same JXA pass as the rest (no process spawn). Empty, "missing value"
 * or a non-absolute string means iTerm does not know it: null, never a guess.
 */
export function parseItermPath(raw: string | undefined): string | null {
  const v = (raw ?? "").trim();
  return v.startsWith("/") ? v : null;
}

/**
 * snapshotAllSessions — Fast enumeration of all iTerm2 sessions.
 *
 * Single JXA pass: id, name, tty, tab.title per session.
 * ~1.5s for 16 sessions (vs >30s timeout with the old combined script).
 *
 * What is still dropped vs the original (kept out for speed):
 * - `is at shell prompt`: adds ~180ms/session (3.3s for 18). Derived from name instead.
 * - `profile name`: ~0.6s overhead, always "Default" in practice.
 * - `variable named "user.paiName"`: paiName is read from ~/.aibroker/session-names.json
 *   by the caller via getAllPersistentSessionNames() — authoritative, no iTerm corruption.
 *
 * `tab.title` IS fetched (one variable read, measured ~1.5s total for 16 sessions). It was
 * wrongly dropped in v0.7.10, which collapsed the display precedence `paiName ?? tabTitle ?? name`
 * down to `paiName ?? name` — so any session without a persistent paiName rendered the raw
 * iTerm process string ("claude (node)") instead of its tab title. Restoring it fixes that.
 *
 * atPrompt heuristic: iTerm2's title reporter encodes the foreground process in the
 * tab name — "(node)" = Claude Code running (not at prompt). "(-zsh)", "(-bash)",
 * "(ssh)", bare path names = shell at prompt. Accurate for sessions display.
 */
/**
 * Which terminals have a Claude running on them, asked of the process table.
 *
 * The alternative was reading the window title, and a title is a rumour: it
 * tracks whatever the foreground process last called itself, so the launcher —
 * `node …/pai`, sitting in its picker — was titled `pai (node)`, matched the
 * "(node) means Claude" heuristic, and listed ITSELF as a session. It could not
 * be named, could not be dispatched to, and reappeared under a new id every
 * time the picker was opened.
 *
 * One `ps` for the whole table, not one per session: this runs on every
 * enumeration, and a call per pane would multiply by however many tabs are
 * open — the same shape of mistake as the AppleScript timeout that scaled with
 * tab count.
 */
/** ttysRunningClaude — async; a sync `ps` here would block the event loop. */
async function ttysRunningClaude(pids?: Map<string, string>): Promise<Map<string, string | undefined>> {
  // Through _internal, like every other external primitive: a direct call
  // cannot be swapped from outside, and a test must be able to make the
  // process table unreadable (empty output → isClaude undefined → the title
  // heuristic) without marking its fixture ttys measured-shells.
  const out = await _internal.runPsTtys();
  return out ? parseClaudeTtys(out, pids) : new Map();
}

/** Parse `ps -ao tty=,pid=,command=` into tty -> attach uuid (undefined for a plain Claude). */
function parseClaudeTtys(out: string, pids?: Map<string, string>): Map<string, string | undefined> {
  // tty -> the session uuid a `claude attach` viewer shows, undefined for a plain Claude
  const found = new Map<string, string | undefined>();
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\S+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const [, tty, pid, command] = m;
    // The binary, not a path that merely mentions it: an MCP server living
    // under a .claude directory is not a session.
    if (/(^|\/)claude(\s|$)/.test(command)) {
      const key = tty.startsWith("/dev/") ? tty : `/dev/${tty}`;
      // A `claude attach <uuid>` viewer shows another session's uuid; a
      // plain `claude --session-id <uuid>` names its OWN session. Both make
      // the transcript-cwd lookup meaningful.
      found.set(key, parseAttachUuid(command) ?? parseSessionIdArg(command));
      pids?.set(key, pid);
    }
  }
  return found;
}

/** Parse `lsof -Fpn` output (p<pid> then n<path> lines) into pid -> cwd. */
export function parseLsofCwds(out: string): Map<string, string> {
  const res = new Map<string, string>();
  let pid: string | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line.startsWith("n") && pid && line.startsWith("n/")) res.set(pid, line.slice(1));
  }
  return res;
}

/** cwd of each given pid in ONE async lsof call (macOS has no /proc); empty on failure. */
async function cwdsOfPids(pids: string[]): Promise<Map<string, string>> {
  if (!pids.length) return new Map();
  const out = await runCaptureAsync("/usr/sbin/lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"], 10_000);
  return out ? parseLsofCwds(out) : new Map();
}


/**
 * Reuse window for one enumeration, mirroring HybridSessionManager's own
 * SYNC_COALESCE_MS (core/hybrid.ts) — same fix, same number, because this is
 * the function that manager's own coalescing was built to protect. It only
 * covers callers that go through `discover()`; every other caller (hub IPC
 * `status`/`aibp_status`/`send_to_session`, PAILot's per-message session-name
 * lookups, the MQTT "sessions"/"refresh" handler) calls this directly and was
 * paying the full ~1.5-4s osascript+ps cost on every single request, back to
 * back, which is what was blocking the daemon's one event loop.
 */
const SNAPSHOT_TTL_MS = 3_000;
/** A sync caller is served a result up to this old while an async refresh runs; it spawns only on a cold start. */
const SNAPSHOT_STALE_LIMIT_MS = 60_000;
let cachedSnapshots: SessionSnapshot[] | null = null;
let cachedAt = 0;

// Fetch id, name, tty, tab.title. Skip `profile name` (~0.6s) and
// `is at shell prompt` (~3.3s) — both derived or irrelevant.
const ENUM_SCRIPT = `  var out = "";
  eachSession(function (s) {
    var tabTitle = "";
    try { tabTitle = s.variable({ named: "tab.title" }); } catch (e) {}
    var workerPane = "";
    try { workerPane = s.variable({ named: "user.paiWorkerPane" }) || ""; } catch (e) {}
    var path = "";
    try { path = s.variable({ named: "path" }) || ""; } catch (e) {}
    out += [s.id(), s.name(), s.tty(), tabTitle, workerPane, path].join("\\t") + "\\n";
  });
  return out;`;

/**
 * True enumeration, always uncached. Split out so callers that must see a
 * mutation they just made (e.g. a session removed 600ms ago) can bypass the
 * memo via `snapshotAllSessions({ fresh: true })` instead of waiting out the
 * TTL.
 */
/**
 * Back-off while iTerm's enumeration keeps failing.
 *
 * Without this, every caller during a wedged-iTerm episode issued a fresh
 * 30 s osascript (plus withEnumRetry's second attempt) on every tick and every
 * request — six 30 s timeouts in three minutes on 2026-11-17, each one another
 * keep-alive lost. During an "unreliable" episode the next real attempt waits:
 * first failure +60 s, second +120 s, then flat at ENUM_BACKOFF_MAX_MS. A
 * successful enumeration clears the ladder immediately, so a one-off hiccup is
 * never punished twice.
 */
const ENUM_BACKOFF_BASE_MS = 60_000;
const ENUM_BACKOFF_MAX_MS = 120_000;
let enumFailures = 0;
let enumBackoffUntil = 0;

function enumBackoffMs(): number {
  return Math.min(ENUM_BACKOFF_BASE_MS * 2 ** (enumFailures - 1), ENUM_BACKOFF_MAX_MS);
}

/** True while an enumeration attempt is allowed; false during the back-off window. */
function enumAttemptAllowed(now: number): boolean {
  return now >= enumBackoffUntil;
}

function onEnumSuccess(): void {
  enumFailures = 0;
  enumBackoffUntil = 0;
}

/** The next attempt is only allowed after the grown window. */
function onEnumFailure(now: number): void {
  enumFailures++;
  enumBackoffUntil = now + enumBackoffMs();
}

/** Test hook: put the back-off ladder into a known state. */
export function _resetEnumBackoffForTest(): void {
  enumFailures = 0;
  enumBackoffUntil = 0;
}

async function snapshotAllSessionsUncached(): Promise<SessionSnapshot[]> {
  // iTerm is not in play (tmux transport / non-macOS): an empty answer, and a
  // reliable one — "no iTerm sessions" is true, not a dropped enumeration.
  if (!itermInPlay()) {
    lastSnapshotOk = true;
    return [];
  }
  // Single-flight + back-off: while a previous failure's window is open, no
  // new osascript runs — callers share the last good snapshot (the memo above
  // serves it) rather than stacking another 30 s child on a wedged iTerm.
  if (!enumAttemptAllowed(Date.now())) {
    lastSnapshotOk = false;
    return [];
  }
  // Timeout scales with the work: iTerm's AppleScript cost grows with the
  // number of open sessions, so a fixed budget silently expires as the user
  // opens more tabs. A previous 4s constant was measured at ~1.5s for 16
  // sessions and called "safe headroom"; at 22 sessions the same script took
  // 4.05s and every enumeration returned empty, killing all session features
  // at once. Budget generously — this is a correctness floor, not a latency
  // target, and a slow answer beats a confidently wrong empty one.
  const result = await withEnumRetryAsync(() => _internal.runItermJxa(ENUM_SCRIPT, 30_000));
  if (!result) {
    lastSnapshotOk = false;
    onEnumFailure(Date.now());
    return [];
  }
  lastSnapshotOk = true;
  onEnumSuccess();

  const claudePids = new Map<string, string>();
  const claudeTtys = await ttysRunningClaude(claudePids);
  const pidCwds = await cwdsOfPids([...claudePids.values()]);
  return buildSnapshots(result, claudeTtys, claudePids, pidCwds);
}

function buildSnapshots(
  result: string,
  claudeTtys: Map<string, string | undefined>,
  claudePids: Map<string, string>,
  pidCwds: Map<string, string>,
): SessionSnapshot[] {
  const sessions: SessionSnapshot[] = [];
  for (const line of result.split("\n").filter(Boolean)) {
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const name = parts[1];
    // Derive atPrompt from name heuristic: "(node)" = Claude Code running (not at prompt).
    // "(-zsh)", "(-bash)", "(ssh)", bare path = at shell prompt.
    const atPrompt = !name.includes("(node)") && !name.includes("(npm)") && !name.includes("(bun)");
    sessions.push({
      id: parts[0],
      name,
      profileName: "Default",   // profile name skipped for speed; always "Default" in practice
      tty: parts[2],
      atPrompt,
      tabTitle: (parts[3] && parts[3] !== "missing value" && parts[3] !== "") ? parts[3] : null,
      // Measured, where the title was only guessed. Undefined when the process
      // table could not be read, so callers keep their old heuristic rather
      // than conclude that nothing is a session.
      isClaude: claudeTtys.size ? claudeTtys.has(parts[2]) : undefined,
      // paiName is null here — callers merge from getAllPersistentSessionNames()
      paiName: null,
      workerPane: Boolean(parts[4]) && parts[4] !== "missing value",
      // The Claude process's own directory when there is one: the "path"
      // variable is the shell's, which stays at $HOME for a launcher-started Claude.
      // A viewer (`claude attach`) shows another process's session: that
      // session's transcript knows where it works, the viewer's cwd does not.
      // `?? undefined` after parseItermPath: null would poison the whole
      // coalesced window for every consumer reading `snap.cwd`, and a
      // decorated display name (displayName(paiName, cwd)) needs the field to
      // be present to match the target the list shows.
      cwd: (claudeTtys.get(parts[2]) ? transcriptCwd(claudeTtys.get(parts[2])!) : null)
        ?? (claudePids.has(parts[2]) ? pidCwds.get(claudePids.get(parts[2])!) : undefined) ?? parseItermPath(parts[5]) ?? undefined,
      attachUuid: claudeTtys.get(parts[2]),
    });
  }
  return sessions;
}

/**
 * Whether the LAST enumeration actually talked to iTerm, or fell back to `[]`
 * because osascript errored. A dispatcher that reads an empty array as "no
 * session, safe to launch" cannot tell a truly empty machine from an iTerm
 * that failed to answer — this is the flag that lets it tell them apart.
 * Never true while a failed `[]` sits in the cache — see snapshotAllSessions.
 */
let lastSnapshotOk = true;

export function wasLastSnapshotReliable(): boolean {
  return lastSnapshotOk;
}

export interface ItermBundleIdImpostor {
  pid: number;
  executablePath: string;
}

/**
 * Parser half of findItermBundleIdImpostors(), split out for testing without
 * a subprocess. `lsappinfo list` entries look like:
 *   125) "iTerm2" ASN:0x0-0x412ec2ab: (in front)
 *       bundleID="com.googlecode.iterm2"
 *       executable path="/Applications/iTerm.app/Contents/MacOS/iTerm2"
 *       pid = 66665 ...
 * A child launched with iTerm's exported __CFBundleIdentifier registers under
 * the same bundle id from a different executable — that mismatch is the tell.
 */
export function parseLsappinfoImpostors(text: string): ItermBundleIdImpostor[] {
  const impostors: ItermBundleIdImpostor[] = [];
  const entries = text.split(/\n(?=[ \t]*\d+\)\s)/);
  for (const entry of entries) {
    const bundleMatch = entry.match(/bundleID="([^"]*)"/);
    if (!bundleMatch || bundleMatch[1] !== "com.googlecode.iterm2") continue;
    const pathMatch = entry.match(/executable path="([^"]*)"/);
    const pidMatch = entry.match(/pid\s*=\s*(\d+)/);
    if (!pathMatch || !pidMatch) continue;
    const executablePath = pathMatch[1];
    if (executablePath.endsWith(REAL_ITERM_SUFFIX)) continue;
    impostors.push({ pid: parseInt(pidMatch[1], 10), executablePath });
  }
  return impostors;
}

/**
 * Processes registered with LaunchServices under iTerm2's bundle id but NOT
 * running iTerm's own executable — e.g. an osascript/helper child that
 * inherited iTerm's __CFBundleIdentifier env var. While registered, anything
 * addressing iTerm by name or bundle id is routed to the impostor, which answers
 * with -600/-1708 (iTerm itself is addressed by pid, so it is immune). Diagnostic only: never kills
 * anything, never throws — on any error this is "found nothing" to a caller
 * that already treats [] as the safe default.
 */
export async function findItermBundleIdImpostors(): Promise<ItermBundleIdImpostor[]> {
  if (!itermInPlay()) return [];
  const out = await runCaptureAsync("/usr/bin/lsappinfo", ["list"], 3_000);
  return out ? parseLsappinfoImpostors(out) : [];
}

/** Alias — async now; a sync lsappinfo on a wedged machine blocks the event loop. */
export const findItermBundleIdImpostorsAsync = findItermBundleIdImpostors;

/**
 * Enumerate all iTerm2 sessions, reusing an answer up to SNAPSHOT_TTL_MS old.
 *
 * A failed enumeration (osascript error/timeout) is NEVER memoized: it used to
 * be cached the same as a real `[]`, so one bad poll made every session
 * "not found" for the full TTL window — observed live, `send_to_session`
 * reported an empty session list for a target that a listing seconds later
 * (past the TTL) showed as one of 14 live sessions. A failure now leaves the
 * previous good snapshot in place (or null, if there was none), so the next
 * call retries iTerm instead of replaying the failure.
 */
let snapshotInFlight: Promise<SessionSnapshot[]> | null = null;

/**
 * Enumerate all iTerm2 sessions. Same memo, same reliability flag — and never a
 * blocking child any more: the osascript/ps/lsof runs are awaited, so a wedged
 * iTerm cannot stall IPC, MQTT or the mailbox while a 30 s call times out.
 * Single-flight: overlapping callers share one in-flight enumeration (that is
 * what makes "never more than one enumeration osascript at a time" true), and
 * repeated failures back off (see the ladder above) instead of issuing a fresh
 * 30 s call every tick. During the back-off window the last good snapshot is
 * served with the reliability flag false, so callers that must not act on an
 * unreliable enumeration still refuse to.
 */
export function snapshotAllSessions(opts: { fresh?: boolean } = {}): Promise<SessionSnapshot[]> {
  const now = Date.now();
  if (!opts.fresh && cachedSnapshots && now - cachedAt < SNAPSHOT_TTL_MS) return Promise.resolve(cachedSnapshots);
  // A recent result exists: serve it, refresh behind it — handlers answer from
  // the memo within microseconds even while iTerm is wedged.
  if (cachedSnapshots && now - cachedAt < SNAPSHOT_STALE_LIMIT_MS) {
    refreshSnapshotInBackground();
    return Promise.resolve(cachedSnapshots);
  }
  return startEnumeration();
}

/** Return the in-flight enumeration, or start the one single-flight run. Never calls snapshotAllSessions. */
function startEnumeration(): Promise<SessionSnapshot[]> {
  if (snapshotInFlight) return snapshotInFlight;
  snapshotInFlight = snapshotAllSessionsUncached()
    .then((result) => {
      if (lastSnapshotOk) {
        cachedSnapshots = result;
        cachedAt = Date.now();
      } else if (cachedSnapshots) {
        // Failure: keep the previous good snapshot; an empty list must never read as "no sessions".
        return cachedSnapshots;
      }
      return result;
    })
    .finally(() => { snapshotInFlight = null; });
  return snapshotInFlight;
}

/** Alias — every enumeration path is async now. */
export const snapshotAllSessionsAsync = snapshotAllSessions;

let snapshotEpoch = 0;
/** Bumped by invalidateSnapshotCache; layers above that keep their own memo drop it when this moves. */
export function snapshotCacheEpoch(): number { return snapshotEpoch; }

let lastRefreshFailLogAt = 0;

/** Start (or join) one async enumeration; a failure keeps the old result and logs at most once a minute. */
function refreshSnapshotInBackground(): void {
  if (snapshotInFlight) return;
  startEnumeration().then(() => {
    if (!lastSnapshotOk && Date.now() - lastRefreshFailLogAt > 60_000) {
      lastRefreshFailLogAt = Date.now();
      log(`iterm: background session refresh failed; serving the last good result`);
    }
  }, () => {});
}

/** Force the next snapshotAllSessions() to re-enumerate rather than reuse. */
export function invalidateSnapshotCache(): void {
  cachedSnapshots = null;
  snapshotEpoch++;
}

/**
 * Clear the user.paiName variable from all live iTerm2 sessions.
 * Used for recovery when session names are corrupt.
 * Does a single AppleScript pass over all sessions.
 */
export async function clearAllPaiNames(): Promise<number> {
  const script = `  var cleared = 0;
  eachSession(function (s) {
    try { s.setVariable({ named: "user.paiName", to: "" }); cleared++; } catch (e) {}
  });
  return String(cleared);`;
  // Allow 10s since this iterates all sessions with variable writes
  const result = await runItermJxa(script, 10_000);
  return result ? parseInt(result, 10) || 0 : 0;
}

/**
 * Fire-and-forget: confirm Claude's development-channels dialog in an iTerm
 * session, if the command that started it carried the channel flag. Never throws.
 */
export function watchDevChannelsDialog(sessionId: string, opts?: { timeoutMs?: number }): void {
  void acceptDevChannelsDialog(
    {
      read: () => _internal.runItermJxa(withSessionJxa(sessionId, "          return aSession.text();")),
      enter: () => sendKeystrokeToSession(sessionId, 13),
    },
    opts,
  ).catch(() => false);
}
