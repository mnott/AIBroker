/**
 * ipc/client.ts — MCP-side IPC client.
 *
 * WatcherClient connects to the watcher's Unix Domain Socket.
 * Socket path is injected so each consumer uses its own socket.
 */

import { connect, Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { execFileSync } from "node:child_process";
import { readlinkSync, readFileSync } from "node:fs";

import type { IpcRequest, IpcResponse } from "../types/ipc.js";
import { parseSessionIdArg } from "../core/claude-attach.js";

/**
 * The terminal this process is attached to, or undefined when there is none.
 *
 * Read from the file descriptor rather than by running `tty`: this is on the
 * path of every call, and spawning a process to learn something the kernel
 * already knows would be a cost paid thousands of times a day. Any of the three
 * standard descriptors will do — a caller with a redirected stdin usually still
 * has a terminal on stdout or stderr.
 */
let _callerTty: string | null | undefined;

function callerTty(): string | undefined {
  if (_callerTty !== undefined) return _callerTty ?? undefined;
  _callerTty = resolveTty();
  return _callerTty ?? undefined;
}

/**
 * The Claude session uuid this process runs under: the `--session-id` of the
 * nearest `claude` ancestor. Cached; undefined when no ancestor carries one.
 */
let _claudeSessionId: string | null | undefined;

function callerClaudeSessionId(): string | undefined {
  if (_claudeSessionId !== undefined) return _claudeSessionId ?? undefined;
  _claudeSessionId = null;
  // Claude Code exports its own session uuid; the daemon matches the first 8 hex to `claude attach <short>`.
  const fromEnv = process.env.CLAUDE_CODE_SESSION_ID?.trim();
  if (fromEnv && /^[0-9a-f]{8}/i.test(fromEnv)) return (_claudeSessionId = fromEnv);
  try {
    let pid = process.ppid;
    for (let hop = 0; hop < 8 && pid > 1; hop++) {
      const line = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 }).trim();
      const m = /^(\d+)\s+(.*)$/.exec(line);
      if (!m) break;
      const uuid = parseSessionIdArg(m[2]);
      if (uuid) { _claudeSessionId = uuid; break; }
      pid = Number(m[1]);
    }
  } catch {
    /* no ps, no answer — the iTerm id alone identifies the caller */
  }
  return _claudeSessionId ?? undefined;
}

/** True when a claude command line is a daemon-hosted session or the daemon itself. */
export function isDaemonHostedCommand(cmd: string): boolean {
  return /--bg-pty-host|--fork-session|\bdaemon run\b|--spawned-by/.test(cmd);
}

/** A Claude Code background job carries CLAUDE_JOB_DIR; it owns no terminal pane. */
export function isBackgroundJobEnv(env: NodeJS.ProcessEnv): boolean {
  return !!env.CLAUDE_JOB_DIR;
}

/** The Claude Code name of this background job: `name` in `$CLAUDE_JOB_DIR/state.json`. */
export function readJobName(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const n = readJobState(env)?.name;
  return typeof n === "string" && n.trim() ? n.trim() : undefined;
}

/** state.json of this background job (read per call: the name can change while the process lives). */
export function readJobState(env: NodeJS.ProcessEnv = process.env): { name?: unknown; sessionId?: unknown } | undefined {
  if (!env.CLAUDE_JOB_DIR) return undefined;
  try { return JSON.parse(readFileSync(join(env.CLAUDE_JOB_DIR, "state.json"), "utf8")); } catch { return undefined; }
}

/** The Claude session id of this background job: env first, else state.json. */
export function jobClaudeSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.CLAUDE_CODE_SESSION_ID?.trim();
  if (fromEnv && /^[0-9a-f]{8}/i.test(fromEnv)) return fromEnv;
  const id = readJobState(env)?.sessionId;
  return typeof id === "string" && /^[0-9a-f]{8}/i.test(id) ? id : undefined;
}

let _daemonHosted: boolean | undefined;

/** Whether any ancestor of this process is daemon-hosted (cached; false when unknown). */
function callerDaemonHosted(): boolean {
  if (_daemonHosted !== undefined) return _daemonHosted;
  _daemonHosted = false;
  if (isBackgroundJobEnv(process.env)) { _daemonHosted = true; return true; }
  try {
    let pid = process.ppid;
    for (let hop = 0; hop < 8 && pid > 1; hop++) {
      const line = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 }).trim();
      const m = /^(\d+)\s+(.*)$/.exec(line);
      if (!m) break;
      if (isDaemonHostedCommand(m[2])) { _daemonHosted = true; break; }
      pid = Number(m[1]);
    }
  } catch { /* no ps: no answer */ }
  return _daemonHosted;
}

function resolveTty(): string | null {
  // The direct case: a CLI run straight in the pane owns the terminal.
  for (const fd of [0, 1, 2]) {
    try {
      const path = readlinkSync(`/dev/fd/${fd}`);
      if (path.startsWith("/dev/tty")) return path;
    } catch {
      /* not a terminal, or no such descriptor — try the next */
    }
  }

  /*
   * The indirect case, and the one that matters: an MCP server is spawned by
   * the session with pipes for stdio, so it owns no terminal while sitting
   * squarely inside the session whose identity is in question. Its ancestors
   * do own one — walk up until a process reports a terminal, and that is the
   * pane the whole tree lives in.
   *
   * Cached for the life of the process: a session does not move between panes,
   * and this is otherwise on the path of every call.
   */
  try {
    let pid = process.pid;
    for (let hop = 0; hop < 8; hop++) {
      const line = execFileSync("ps", ["-o", "ppid=,tty=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 5_000,
      }).trim();
      if (!line) return null;
      const [ppid, tty] = line.split(/\s+/);
      if (tty && tty !== "??" && tty !== "?") return tty.startsWith("/dev/") ? tty : `/dev/${tty}`;
      if (!ppid || ppid === "0" || ppid === "1") return null;
      pid = Number(ppid);
      if (!Number.isFinite(pid)) return null;
    }
  } catch {
    /* no ps, no permission, no answer — identity falls back to the claim */
  }
  return null;
}

/**
 * What a caller with no terminal identity at all announces itself as — the
 * sessionId of last resort below. The hub treats this literal as "the caller
 * could not be named from the environment", which is the trigger for PAI's
 * session-map resolution (daemon/pai-session-map.ts).
 */
export const UNKNOWN_SESSION_ID = "unknown-session";

export class WatcherClient {
  private readonly socketPath: string;

  constructor(socketPath: string) {
    /*
     * A worker child process (`pai worker run`, PAI_WORKER=1) inherits
     * TERM_SESSION_ID/ITERM_SESSION_ID/TMUX_PANE from the pane it was spawned
     * in — same env, same tty, so nothing here can tell it apart from the pane
     * owner by inspection. Observed live: a worker's `send_to_session` calls
     * were audited as `actor: "session:AIBroker"`, the pane owner's own name,
     * and its `aibroker_receive` drained the pane owner's real mailbox before
     * the pane owner's own session ever saw the messages in it.
     *
     * A worker gets a fabricated id instead of the inherited one — distinct
     * per process, and never matching any live session, so a reply to it
     * fails rather than silently reaching the wrong pane. Hyphen, not colon:
     * callerItermId() strips everything before a colon (the iTerm
     * `w0t0p0:UUID` format), which would otherwise eat "worker" and leave a
     * bare pid.
     */
    this.socketPath = socketPath;
  }

  /** Computed per call, never cached: a background job's identity outranks every inherited terminal id. */
  private get sessionId(): string {
    if (process.env.PAI_WORKER === "1") return `worker-${process.pid}`;
    if (isBackgroundJobEnv(process.env)) return UNKNOWN_SESSION_ID;
    return process.env.TERM_SESSION_ID ?? UNKNOWN_SESSION_ID;
  }

  get session(): string {
    return this.sessionId;
  }

  private get defaultName(): string {
    const cwd = process.cwd();
    const home = homedir();
    if (cwd === home) return "Home";
    return basename(cwd);
  }

  // ── Public API ──

  async register(name?: string): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = { name: name ?? this.defaultName };
    const itermSessionId = process.env.ITERM_SESSION_ID;
    if (itermSessionId) params.itermSessionId = itermSessionId;
    if (process.env.TMUX_PANE) params.tmuxPane = process.env.TMUX_PANE;
    return this.call("register", params);
  }

  async rename(name: string): Promise<Record<string, unknown>> {
    return this.call("rename", { name });
  }

  async status(): Promise<Record<string, unknown>> {
    return this.call("status", {});
  }

  async send(message: string, recipient?: string, channel?: string): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = { message };
    if (recipient !== undefined) params.recipient = recipient;
    if (channel !== undefined) params.channel = channel;
    return this.call("send", params);
  }

  async receive(from?: string): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = {};
    if (from !== undefined) params.from = from;
    return this.call("receive", params);
  }

  async contacts(search?: string, limit?: number): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = {};
    if (search !== undefined) params.search = search;
    if (limit !== undefined) params.limit = limit;
    return this.call("contacts", params);
  }

  async chats(search?: string, limit?: number): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = {};
    if (search !== undefined) params.search = search;
    if (limit !== undefined) params.limit = limit;
    return this.call("chats", params);
  }

  async wait(timeoutMs: number): Promise<Record<string, unknown>> {
    return this.call("wait", { timeoutMs });
  }

  async login(): Promise<Record<string, unknown>> {
    return this.call("login", {});
  }

  async history(params: { jid?: string; chatId?: string; count?: number }): Promise<Record<string, unknown>> {
    return this.call("history", params as Record<string, unknown>);
  }

  async tts(params: { text: string; voice?: string; speed?: number; jid?: string; recipient?: string; channel?: string }): Promise<Record<string, unknown>> {
    return this.call("tts", params as Record<string, unknown>);
  }

  async voiceConfig(action: "get" | "set", updates?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call("voice_config", { action, ...updates });
  }

  async sendFile(filePath: string, recipient?: string, caption?: string, prettify?: boolean): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = { filePath };
    if (recipient !== undefined) params.recipient = recipient;
    if (caption !== undefined) params.caption = caption;
    if (prettify !== undefined) params.prettify = prettify;
    return this.call("send_file", params);
  }

  async speak(text: string, voice?: string): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = { text };
    if (voice !== undefined) params.voice = voice;
    return this.call("speak", params);
  }

  async discover(): Promise<Record<string, unknown>> {
    return this.call("discover", {});
  }

  async sessions(): Promise<Record<string, unknown>> {
    return this.call("sessions", {});
  }

  async switchSession(target: string): Promise<Record<string, unknown>> {
    return this.call("switch", { target });
  }

  async endSession(target: string): Promise<Record<string, unknown>> {
    return this.call("end_session", { target });
  }

  async command(text: string): Promise<Record<string, unknown>> {
    return this.call("command", { text });
  }

  async dictate(maxDuration?: number): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = {};
    if (maxDuration !== undefined) params.maxDuration = maxDuration;
    return this.call("dictate", params);
  }

  async restart(): Promise<Record<string, unknown>> {
    return this.call("restart", {});
  }

  async broadcastStatus(status: string): Promise<Record<string, unknown>> {
    return this.call("broadcast_status", { status });
  }

  // ── Generic call (for daemon CLI and adapter registration) ──

  async call_raw(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call(method, params);
  }

  // ── Internal transport ──

  private call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let socket: Socket | null = null;
      let done = false;
      let buffer = "";
      let timer: ReturnType<typeof setTimeout> | null = null;

      function finish(err: Error | null, value?: Record<string, unknown>): void {
        if (done) return;
        done = true;
        if (timer !== null) { clearTimeout(timer); timer = null; }
        try { socket?.destroy(); } catch { /* ignore */ }
        if (err) reject(err); else resolve(value!);
      }

      socket = connect(this.socketPath, () => {
        // A hosted caller (background job) inherits the spawning pane's env
        // ids; it must not present them as its own identity.
        const hosted = process.env.PAI_WORKER !== "1" && (isBackgroundJobEnv(process.env) || callerDaemonHosted());
        const request: IpcRequest = {
          id: randomUUID(),
          sessionId: hosted ? UNKNOWN_SESSION_ID : this.sessionId,
          method,
          params,
        };
        // Same reasoning as the constructor: a worker must never claim the
        // pane's inherited env-var identity.
        const isWorker = process.env.PAI_WORKER === "1";
        const itermId = isWorker || hosted ? undefined : process.env.ITERM_SESSION_ID;
        if (itermId) request.itermSessionId = itermId;
        if (!isWorker && !hosted && process.env.TMUX_PANE) request.tmuxPane = process.env.TMUX_PANE;
        // A daemon-hosted caller owns no terminal: the tty the ancestor walk
        // finds is the daemon spawner's, so it is withheld and flagged instead.
        if (hosted) {
          request.daemonHosted = true;
        } else {
          const tty = callerTty();
          if (tty) request.callerTty = tty;
        }
        const claudeSessionId = isWorker ? undefined
          : (isBackgroundJobEnv(process.env) ? jobClaudeSessionId() : undefined) ?? callerClaudeSessionId();
        if (claudeSessionId) request.claudeSessionId = claudeSessionId;
        if (!isWorker && isBackgroundJobEnv(process.env)) {
          request.isJob = true;
          const jobName = readJobName();
          if (jobName) request.jobName = jobName;
        }
        socket!.write(JSON.stringify(request) + "\n");
      });

      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);

        let response: IpcResponse;
        try {
          response = JSON.parse(line) as IpcResponse;
        } catch {
          finish(new Error(`IPC parse error: ${line}`));
          return;
        }

        // The wire contract (IpcResponse): `ok` is the transport status and
        // the refusal reason rides in `error`. A caller that tests `result.ok`
        // instead reads a perfectly successful call as "refused" whenever the
        // payload itself carries no ok field — which is exactly how a
        // delivered broadcast printed "refused" (live 2026-11-18: id d4zy5,
        // all five recipients answered, the CLI still refused). Surface the
        // refusal as an error HERE so every caller gets one honest failure
        // path instead of a silent misread.
        if (!response.ok) {
          finish(new Error(response.error ?? "IPC call failed"));
        } else if (response.result && response.result.ok === false) {
          finish(new Error(typeof response.result.error === "string" ? response.result.error : "daemon refused the call"));
        } else {
          finish(null, response.result ?? {});
        }
      });

      socket.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
          finish(new Error("Watcher not running. Start it with the appropriate watch command."));
        } else {
          finish(err);
        }
      });

      socket.on("end", () => {
        if (!done) finish(new Error("IPC connection closed before response"));
      });

      timer = setTimeout(() => finish(new Error("IPC call timed out")), 310_000);
    });
  }
}
