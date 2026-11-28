/**
 * adapters/kokoro/sidecar.ts — client for the Metal TTS sidecar (tts-sidecar/server.py).
 *
 * The daemon spawns a Python process that loads Kokoro-82M on Apple Metal once
 * and answers synthesis requests over 127.0.0.1 TCP (~100 ms to first audio vs
 * ~4.5 s cold on the kokoro-js CPU path). This module owns:
 *   - backend selection (AIBROKER_TTS_BACKEND=cpu|mlx|torch|onnx; stored by setup)
 *   - spawning / restarting the sidecar and writing its port file
 *   - a streaming client that yields Float32 PCM chunks per sentence
 * Every failure — missing venv, dead process, protocol error — is swallowed by
 * the caller in tts.ts, which falls back to kokoro-js on CPU.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import net from "node:net";

import { log } from "../../core/log.js";
import { loadTtsConfig, parseBackend, venvPythonFor, type TtsBackend } from "./backend-select.js";
import type { SpeakLang } from "./lang-detect.js";

export const SIDECAR_SCRIPT_REL = "tts-sidecar/server.py";
export const VENV_PYTHON = join(homedir(), ".cache", "aibroker-tts", "mlx-venv", "bin", "python");
/** Where the running sidecar's port is recorded (daemon writes, clients read). */
export const PORT_FILE = join(homedir(), ".aibroker", "tts-sidecar.port");

const CONNECT_TIMEOUT_MS = 2_000;

/** How long tts.ts waits for a spawned-but-not-yet-ready sidecar before the CPU fallback. */
export const SIDECAR_WAIT_MS = 15_000;

/**
 * Which backend serves speech. Order: AIBROKER_TTS_BACKEND (explicit, honored as
 * given) > backend stored by `aibroker setup` > legacy mlx venv. A stored or
 * implied backend whose venv interpreter is missing falls back to cpu.
 */
export function resolveBackend(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  exists: (p: string) => boolean = existsSync,
): TtsBackend {
  const forced = parseBackend(env.AIBROKER_TTS_BACKEND);
  if (forced) return forced;
  const stored = loadTtsConfig(home)?.backend;
  const chosen: TtsBackend = stored ?? "mlx";
  if (chosen === "cpu") return "cpu";
  return exists(venvPythonFor(home, chosen)) ? chosen : "cpu";
}

/** Absolute path of the sidecar script, resolved against the repo root. */
export function sidecarScriptPath(): string {
  const fromEnv = process.env.AIBROKER_TTS_SIDECAR_SCRIPT;
  if (fromEnv) return fromEnv;
  // src/adapters/kokoro/sidecar.ts → repo root two levels up in src/, three in dist/
  return join(import.meta.dirname, "..", "..", "..", SIDECAR_SCRIPT_REL);
}

/** Write the port file with 0600 perms so only this user can read it. */
export function writePortFile(port: number): void {
  try {
    mkdirSync(dirname(PORT_FILE), { recursive: true });
    writeFileSync(PORT_FILE, `${port}\n`, { mode: 0o600 });
  } catch (err) {
    log(`tts-sidecar: could not write port file — ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function readPortFile(): number | null {
  try {
    const raw = readFileSync(PORT_FILE, "utf-8").trim();
    const port = Number(raw);
    return Number.isInteger(port) && port > 0 && port < 65_536 ? port : null;
  } catch {
    return null;
  }
}

export function removePortFile(): void {
  try { if (existsSync(PORT_FILE)) unlinkSync(PORT_FILE); } catch { /* ignore */ }
}

/** True when the recorded sidecar answers a connect on its port. */
export async function probeSidecar(port: number, timeoutMs = CONNECT_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => { sock.destroy(); resolve(false); }, timeoutMs);
    sock.once("connect", () => { clearTimeout(timer); sock.destroy(); resolve(true); });
    sock.once("error", () => { clearTimeout(timer); resolve(false); });
  });
}

/** One request: send JSON, read streamed chunk frames until done/error. */
export async function* streamSidecar(
  port: number,
  req: { text: string; voice: string; speed?: number; lang?: SpeakLang },
  signal?: AbortSignal,
): AsyncGenerator<{ audio: Float32Array; sampleRate: number }> {
  const sock = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => { s.destroy(); reject(new Error("sidecar connect timeout")); }, CONNECT_TIMEOUT_MS);
    s.once("connect", () => { clearTimeout(timer); resolve(s); });
    s.once("error", (e) => { clearTimeout(timer); reject(e); });
  });

  try {
    sock.write(JSON.stringify(req) + "\n");

    // One persistent listener set. Data arriving while the generator is
    // suspended (playback of a previous sentence) must be buffered, not
    // dropped: a flowing net.Socket discards it when no 'data' handler is
    // attached, which left readLine waiting forever after the first chunk.
    let buf = "";
    let closed = false;
    let socketErr: Error | null = null;
    let notify: (() => void) | null = null;
    const wake = () => { notify?.(); notify = null; };
    sock.on("data", (d: Buffer) => { buf += d.toString("utf-8"); wake(); });
    sock.once("end", () => { closed = true; wake(); });
    sock.once("error", (e: Error) => { socketErr = e; wake(); });

    let sampleRate = 24_000;
    const readLine = async (): Promise<string> => {
      for (;;) {
        if (signal?.aborted) throw new Error("TTS: synthesis aborted");
        if (socketErr) throw socketErr;
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          return line;
        }
        if (closed) throw new Error("sidecar closed stream");
        await new Promise<void>((resolve) => {
          notify = resolve;
          const onAbort = () => { notify = null; resolve(); };
          signal?.addEventListener("abort", onAbort, { once: true });
          // Do NOT wake() here: resolving the promise we just created would
          // spin forever (buf has no newline yet). Data arriving later calls
          // wake(); abort is handled by its own listener.
        });
      }
    };

    const header = JSON.parse(await readLine()) as { ok?: boolean; sample_rate?: number; error?: string };
    if (header.error) throw new Error(`sidecar: ${header.error}`);
    if (!header.ok) throw new Error("sidecar: missing ok header");
    sampleRate = header.sample_rate ?? 24_000;

    for (;;) {
      const line = JSON.parse(await readLine()) as { chunk_b64?: string; done?: boolean; error?: string };
      if (line.error) throw new Error(`sidecar: ${line.error}`);
      if (line.done) return;
      if (line.chunk_b64) {
        const raw = Buffer.from(line.chunk_b64, "base64");
        const pcm = new Float32Array(raw.length / 2);
        for (let i = 0; i < pcm.length; i++) pcm[i] = raw.readInt16LE(i * 2) / 32767;
        yield { audio: pcm, sampleRate };
      }
    }
  } finally {
    sock.destroy();
  }
}

/**
 * Keep a sidecar process alive. Call ensure() from the daemon loop (and before
 * each synthesis); it spawns when needed and restarts a dead one. Returns the
 * port of a live, warmed sidecar or null when this host cannot run one.
 */
export class SidecarSupervisor {
  private proc: ReturnType<typeof spawn> | null = null;
  private port: number | null = null;
  private restarting = false;

  constructor(private deps: {
    python?: string;
    script?: string;
    writePort?: (port: number) => void;
    removePort?: () => void;
    spawn?: typeof spawn;
  } = {}) {}

  async ensure(): Promise<number | null> {
    if (resolveBackend() === "cpu") return null;

    // Already up?
    if (this.proc && this.port !== null) {
      const alive = !this.proc.killed && await probeSidecar(this.port);
      if (alive) return this.port;
      this.proc = null;
      this.port = null;
    }

    // A sidecar from another daemon may already be listening.
    const filePort = readPortFile();
    if (filePort !== null && await probeSidecar(filePort)) {
      this.port = filePort;
      return filePort;
    }

    if (this.restarting) return null;
    this.restarting = true;
    try {
      const backend = resolveBackend();
      const python = this.deps.python ?? venvPythonFor(homedir(), backend);
      const script = this.deps.script ?? sidecarScriptPath();
      if (!existsSync(python)) { log(`tts-sidecar: venv python missing at ${python} — using CPU path`); return null; }
      if (!existsSync(script)) { log(`tts-sidecar: script missing at ${script} — using CPU path`); return null; }

      const spawnFn = this.deps.spawn ?? spawn;
      // port 0 would make the server exit; pick a fixed high port per process.
      const port = 39_000 + (process.pid % 1000);
      const logFd = join(homedir(), ".aibroker", "tts-sidecar.log");
      const out = { fd: undefined as number | undefined };
      try {
        const { openSync } = await import("node:fs");
        out.fd = openSync(logFd, "a");
      } catch { /* log to stderr of the daemon instead */ }

      // Tell the sidecar which English voice is configured (env resolution mirrors
      // tts.ts DEFAULT_VOICE) so its piper→Kokoro fallback uses it, not a hard-coded name.
      const defaultVoice = process.env.AIBROKER_TTS_VOICE_EN ?? process.env.AIBROKER_TTS_VOICE ?? "bm_fable";
      const proc = spawnFn(python, ["-I", script], {
        env: { ...process.env, AIBROKER_TTS_SIDECAR_PORT: String(port), AIBROKER_TTS_BACKEND: backend, AIBROKER_DEFAULT_TTS_VOICE: defaultVoice },
        stdio: ["ignore", out.fd ?? "inherit", out.fd ?? "inherit"],
        detached: false,
      });
      proc.on("exit", (code) => {
        log(`tts-sidecar: process exited (code ${code}) — CPU fallback until it restarts`);
        if (this.proc === proc) { this.proc = null; this.port = null; }
      });
      this.proc = proc;

      // Wait for the port file / a live listener (load + warm-up takes ~10 s).
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (await probeSidecar(port)) {
          this.port = port;
          (this.deps.writePort ?? writePortFile)(port);
          log(`tts-sidecar: ready on 127.0.0.1:${port} (${backend})`);
          return port;
        }
        if (proc.killed) break;
        await new Promise<void>((r) => setTimeout(r, 500));
      }
      log("tts-sidecar: did not become ready within 30s — CPU fallback");
      this.proc = null;
      this.port = null;
      return null;
    } finally {
      this.restarting = false;
    }
  }

  /** Current live port, or null. Does not spawn. */
  async currentPort(): Promise<number | null> {
    if (resolveBackend() === "cpu") return null;
    if (this.port !== null && await probeSidecar(this.port)) return this.port;
    const filePort = readPortFile();
    if (filePort !== null && await probeSidecar(filePort)) return filePort;
    return null;
  }

  /**
   * A sidecar is up, or a process we spawned is still warming it up. Used by
   * tts.ts to decide whether waiting for readiness beats an immediate CPU
   * fallback: live bug 2026-11-28 — a German reply requested ~1 s after the
   * daemon spawned the sidecar fell back to English-only kokoro-js, because
   * currentPort() saw no listener yet. Absent (no venv) or failed (spawn
   * timed out / exited) is false, so those still fall back at once.
   */
  async pending(): Promise<boolean> {
    if (resolveBackend() === "cpu") return false;
    return this.proc !== null && !this.proc.killed;
  }

  stop(): void {
    if (this.proc?.pid) { try { process.kill(this.proc.pid, "SIGTERM"); } catch { /* gone */ } }
    this.proc = null;
    this.port = null;
    (this.deps.removePort ?? removePortFile)();
  }
}

/** Daemon-wide singleton used by tts.ts and started from daemon/index.ts. */
export const sidecarSupervisor = new SidecarSupervisor();
