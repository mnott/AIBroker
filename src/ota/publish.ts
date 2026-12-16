/**
 * ota/publish.ts — the one publish call to the OTA install hub, shared by the
 * MCP tool `ota_publish` and the CLI `aibroker ota publish`.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { otaCurlArgs } from "../mcp/ota-args.js";
import { OTA_PORT } from "../daemon/ota.js";

export interface OtaPublishInput {
  slug: string;
  name: string;
  bundleId: string;
  version: string;
  platform: string;
  filePath: string;
  /** Optional build number; derived from the file when absent. */
  build?: string;
}

export interface OtaPublishResult {
  /** Install URL, when the hub returned one. */
  installUrl?: string;
  /** Raw hub response. */
  raw: string;
}

const SLUG_RE = /^[a-z0-9-]+$/;

/** Throws Error with a one-line reason on any invalid input or failure. */
export function validateOtaInput(f: OtaPublishInput): void {
  for (const k of ["slug", "name", "bundleId", "version", "platform", "filePath"] as const) {
    if (!f[k]) throw new Error(`Missing ${k}`);
  }
  if (!SLUG_RE.test(f.slug)) throw new Error(`Bad slug "${f.slug}": lowercase alphanumeric and hyphens only`);
  if (f.platform !== "ios" && f.platform !== "android") throw new Error(`Unknown platform "${f.platform}": use ios or android`);
  if (!existsSync(f.filePath)) throw new Error(`File not found: ${f.filePath}`);
}

/** "1.1.23 (40)" -> version 1.1.23, build 40. Anything else passes through. */
export function splitVersion(version: string): { version: string; build?: string } {
  const m = /^\s*(\S+)\s*\((\w[\w.-]*)\)\s*$/.exec(version);
  return m ? { version: m[1], build: m[2] } : { version };
}

function tool(cmd: string, args: string[], input?: Buffer): Buffer | null {
  const r = spawnSync(cmd, args, { input, maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 && !r.error ? r.stdout : null;
}

/** aapt/aapt2 candidates: PATH first, then Android SDK build-tools (highest version first). */
export function aaptCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const out = ["aapt", "aapt2"];
  const sdks = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, join(homedir(), "Library/Android/sdk")];
  for (const sdk of sdks) {
    if (!sdk) continue;
    const bt = join(sdk, "build-tools");
    let vers: string[] = [];
    try { vers = readdirSync(bt); } catch { continue; }
    vers.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of vers) for (const n of ["aapt", "aapt2"]) {
      const p = join(bt, v, n);
      if (existsSync(p)) out.push(p);
    }
  }
  return out;
}

/** Best effort: CFBundleVersion of an .ipa or versionCode of an .apk; undefined when unavailable. */
export function deriveBuild(filePath: string, platform: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    if (platform === "ios") {
      const list = tool("unzip", ["-Z1", filePath])?.toString("utf-8").split("\n");
      const entry = list?.find((l) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(l));
      if (!entry) return undefined;
      const plist = tool("unzip", ["-p", filePath, entry]);
      if (!plist) return undefined;
      const v = tool("plutil", ["-extract", "CFBundleVersion", "raw", "-o", "-", "-"], plist)?.toString("utf-8").trim();
      return v || undefined;
    }
    for (const bin of aaptCandidates(env)) {
      const out = tool(bin, ["dump", "badging", filePath])?.toString("utf-8");
      const v = out ? /versionCode='([^']+)'/.exec(out)?.[1] : undefined;
      if (v) return v;
    }
    return undefined;
  } catch { return undefined; }
}

/** Split a "V (B)" version and fill a missing build from the file. */
export function resolveOtaInput(f: OtaPublishInput): OtaPublishInput {
  const s = splitVersion(f.version);
  const build = f.build || s.build || deriveBuild(f.filePath, f.platform);
  return { ...f, version: s.version, ...(build ? { build } : {}) };
}

/**
 * The hub is on-demand (compose.yml keeps `restart: "no"` on purpose), so a
 * publish can arrive while the container is stopped. These hooks make the
 * start-on-demand path testable without Docker: `exec` stubs every external
 * command, `waitForHealthy` replaces the 30 s poll.
 */
export interface ExecResult { status: number | null; stdout: string; stderr: string }
export type ExecFn = (cmd: string, args: string[]) => ExecResult;

export interface PublishDeps {
  exec?: ExecFn;
  /** Poll probe() until it returns true or timeoutMs elapses. Defaults to a 500 ms poll. */
  waitForHealthy?: (probe: () => boolean, timeoutMs: number) => boolean;
}

export const OTA_CONTAINER = "aibroker-ota";
const HEALTH_URL = `http://127.0.0.1:${OTA_PORT}/healthz`;
const HEALTH_TIMEOUT_MS = 30_000;

function defaultExec(cmd: string, args: string[]): ExecResult {
  const r = spawnSync(cmd, args, { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultWaitForHealthy(probe: () => boolean, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (probe()) return true;
    sleepSync(500);
  }
  return probe();
}

function healthOk(exec: ExecFn): boolean {
  return exec("curl", ["-sf", "-m", "2", HEALTH_URL]).status === 0;
}

/**
 * Make sure the hub answers /healthz, starting it on demand when it does not.
 * Throws Error with a one-line cause when that is impossible. Never touches
 * the container's restart policy — the hub stays on-demand by design.
 */
export function ensureHubOta(deps: PublishDeps = {}): void {
  const exec = deps.exec ?? defaultExec;
  if (healthOk(exec)) return; // already up: the common case costs one curl

  if (exec("docker", ["info"]).status !== 0) {
    throw new Error(`OTA hub is down and Docker is not running — start Docker (Docker Desktop), then retry`);
  }
  if (exec("docker", ["inspect", OTA_CONTAINER]).status === 0) {
    const r = exec("docker", ["start", OTA_CONTAINER]);
    if (r.status !== 0) {
      throw new Error(`OTA hub is down and \`docker start ${OTA_CONTAINER}\` failed: ${(r.stderr || r.stdout || `exit ${r.status}`).trim().split("\n")[0]}`);
    }
  } else {
    // Container was never created (or was removed). Deliberately NOT running
    // `aibroker ota up` here: its composeExec calls process.exit on failure,
    // which would kill the daemon/MCP process this runs inside.
    throw new Error("OTA hub container missing: run `aibroker ota up` once");
  }

  const wait = deps.waitForHealthy ?? defaultWaitForHealthy;
  if (!wait(() => healthOk(exec), HEALTH_TIMEOUT_MS)) {
    throw new Error(`OTA hub did not become healthy within ${HEALTH_TIMEOUT_MS / 1000} s (${HEALTH_URL} unreachable)`);
  }
}

/**
 * The tailnet install URL when Tailscale Serve routes /install/ on 8443,
 * else undefined. The loopback URL the hub echoes back is useless on a
 * device; this is the one that works away from the host.
 */
export function tailnetInstallUrl(slug: string, exec: ExecFn): string | undefined {
  const r = exec("tailscale", ["serve", "status", "--json"]);
  if (r.status !== 0 || !r.stdout) return undefined;
  try {
    // Real shape of `tailscale serve status --json`:
    // {"TCP":{"8443":{"HTTPS":true}},
    //  "Web":{"<host>:8443":{"Handlers":{"/install/":{"Proxy":"http://127.0.0.1:8767/install/"}}}}}
    const j = JSON.parse(r.stdout);
    const web = j?.Web;
    if (typeof web !== "object" || web === null) return undefined;
    for (const [key, entry] of Object.entries(web as Record<string, unknown>)) {
      if (!key.endsWith(":8443")) continue;
      const handlers = (entry as { Handlers?: unknown })?.Handlers;
      if (typeof handlers !== "object" || handlers === null) continue;
      if (!("/install/" in (handlers as object))) continue;
      const host = key.slice(0, -":8443".length);
      return `https://${host}:8443/install/${slug}/`;
    }
    return undefined;
  } catch { return undefined; }
}

/** Upload the build via curl (multipart, no FormData polyfill needed). */
export function publishOta(f: OtaPublishInput, port: number = OTA_PORT, deps: PublishDeps = {}): OtaPublishResult {
  validateOtaInput(f);
  ensureHubOta(deps);
  const exec = deps.exec ?? defaultExec;
  const r = exec("curl", otaCurlArgs(port, resolveOtaInput(f)));
  if (r.status !== 0) {
    throw new Error(`OTA upload failed (curl exit ${r.status}): ${(r.stderr || r.stdout || "").trim().split("\n")[0] || "no response"}`);
  }
  const raw = r.stdout;
  const parsed = JSON.parse(raw);
  const hubUrl: string | undefined = parsed?.installUrl || `http://127.0.0.1:${port}/install/${f.slug}/`;
  const installUrl = tailnetInstallUrl(f.slug, exec) ?? (hubUrl ? `${hubUrl} (local only — tailscale serve not configured)` : undefined);
  return { installUrl, raw };
}
