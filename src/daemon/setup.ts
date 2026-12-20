/**
 * daemon/setup.ts — `aibroker setup` / `aibroker uninstall`.
 *
 * One idempotent command wires the four things a user otherwise does by hand:
 * the service (systemd --user on Linux, LaunchAgent on macOS), the MCP server
 * registration for Claude Code, the Claude Code hooks, and ~/.aibroker/env.
 * Every host fact (home, platform, which binaries exist, running a command) is
 * behind `Sys`, so tests run under a temp HOME without touching the machine.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectBackend, installPlan, loadTtsConfig, runInstall, saveTtsConfig, type InstallDeps, type TtsBackend } from "../adapters/kokoro/backend-select.js";
import { resolveBin } from "../core/bins.js";
import { plistEnvEntries, serviceEnv, xmlEscape } from "../core/service-env.js";

export interface Sys {
  home: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  execPath: string;
  nodeVersion: string;
  /** Root of the installed aibroker package (holds dist/, hooks/, templates/). */
  pkgRoot: string;
  user: string;
  uid: number;
  /** Absolute path of a binary, or null when it is not installed. */
  which(bin: string): string | null;
  /** Run a command; never throws. */
  run(cmd: string, args: string[]): { ok: boolean; out: string };
}

/**
 * The first `node` on PATH that is the running binary, so a versioned path
 * (Homebrew Cellar) becomes its stable alias. Falls back to execPath.
 */
export function stableNodePath(execPath: string, pathEnv: string, realpath: (p: string) => string): string {
  try {
    const want = realpath(execPath);
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      const cand = join(dir, "node");
      try { if (realpath(cand) === want) return cand; } catch { /* not on this entry */ }
    }
  } catch { /* execPath unresolvable */ }
  return execPath;
}

export function realSys(): Sys {
  const home = process.env.HOME || userInfo().homedir;
  return {
    home,
    platform: process.platform,
    env: process.env,
    execPath: stableNodePath(process.execPath, process.env.PATH ?? "", realpathSync),
    nodeVersion: process.version,
    pkgRoot: join(dirname(fileURLToPath(import.meta.url)), "..", ".."),
    user: userInfo().username,
    uid: process.getuid?.() ?? 0,
    which: (bin) => {
      const p = resolveBin(bin);
      return p !== bin ? p : null;
    },
    run: (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 15_000 });
      return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    },
  };
}

// ── paths ─────────────────────────────────────────────────────────────────

export const UNIT_NAME = "aibroker.service";
export const PLIST_LABEL = "com.aibroker.daemon";
export const unitPath = (s: Sys) => join(s.home, ".config", "systemd", "user", UNIT_NAME);
export const plistPath = (s: Sys) => join(s.home, "Library", "LaunchAgents", `${PLIST_LABEL}.plist`);
export const envFilePath = (s: Sys) => join(s.home, ".aibroker", "env");
export const daemonLogPath = (s: Sys) => join(s.home, ".aibroker", "daemon.log");
export const claudeJsonPath = (s: Sys) => join(s.home, ".claude.json");
export const settingsPath = (s: Sys) => join(s.home, ".claude", "settings.json");
export const cliJs = (s: Sys) => join(s.pkgRoot, "dist", "daemon", "cli.js");
export const mcpJs = (s: Sys) => join(s.pkgRoot, "dist", "mcp", "index.js");
export const hooksDir = (s: Sys) => join(s.pkgRoot, "hooks");

// ── hooks plan ────────────────────────────────────────────────────────────

export interface HookSpec { event: string; matcher?: string; file: string }

/**
 * Which hook file runs on which Claude Code event, from each file's own header
 * and docs/mailbox.md. budget-stop.mjs is left out on purpose: it reads PAI's
 * advisor file and only means something on a PAI install.
 */
export const HOOK_PLAN: HookSpec[] = [
  { event: "SessionStart", file: "session-start.mjs" },
  { event: "UserPromptSubmit", file: "drain-mailbox.mjs" },
  { event: "UserPromptSubmit", file: "manage-hook.mjs" },
  { event: "UserPromptSubmit", file: "handover-due.mjs" },
  { event: "UserPromptSubmit", file: "voice-reply.mjs" },
  { event: "PostToolUse", file: "handover-due.mjs" },
  { event: "Stop", file: "aibroker-route-guard.mjs" },
  { event: "PreToolUse", matcher: "Task|Agent", file: "aibroker-progress.mjs" },
  { event: "PreToolUse", matcher: "mcp__aibroker__aibroker_rename", file: "aibroker-rename-title.mjs" },
];

const q = (p: string) => (/\s/.test(p) ? `"${p}"` : p);
const hookCommand = (s: Sys, file: string) => `${q(s.execPath)} ${q(join(hooksDir(s), file))}`;

type Json = Record<string, any>;
interface HookGroup { matcher?: string; hooks?: { type?: string; command?: string }[] }

const commandsIn = (settings: Json, event: string): string[] =>
  ((settings.hooks?.[event] ?? []) as HookGroup[]).flatMap((g) => (g.hooks ?? []).map((h) => h.command ?? ""));

/** Wired already, from any install dir: same hook file under any hooks/ directory. */
const isHookFile = (c: string, file: string) => c.includes(`/hooks/${file}`) || c.includes(`\\hooks\\${file}`);
const hasHookFile = (settings: Json, event: string, file: string) =>
  commandsIn(settings, event).some((c) => isHookFile(c, file));

export function mergeHooks(settings: Json, s: Sys): { settings: Json; added: string[]; present: string[]; updated: string[] } {
  const next: Json = { ...settings, hooks: structuredClone(settings.hooks ?? {}) };
  const added: string[] = [];
  const present: string[] = [];
  const updated: string[] = [];
  // Collapse repeats of our own hook file within one event (a second install or
  // a hand-merge left two): one hook, one run per event.
  for (const h of HOOK_PLAN) {
    let seen = false;
    for (const g of (next.hooks[h.event] ?? []) as HookGroup[]) {
      if (!g.hooks) continue;
      g.hooks = g.hooks.filter((c) => {
        if (!c.command || !isHookFile(c.command, h.file)) return true;
        if (seen) { updated.push(`${h.event} ${h.file} (duplicate removed)`); return false; }
        seen = true;
        return true;
      });
    }
    if (next.hooks[h.event]) next.hooks[h.event] = (next.hooks[h.event] as HookGroup[]).filter((g) => !g.hooks || g.hooks.length);
  }
  for (const h of HOOK_PLAN) {
    const label = `${h.event}${h.matcher ? `[${h.matcher}]` : ""} ${h.file}`;
    if (hasHookFile(next, h.event, h.file)) {
      // Rewrite a stale command (e.g. a node path from before an upgrade) in place.
      const want = hookCommand(s, h.file);
      let stale = false;
      for (const g of (next.hooks[h.event] ?? []) as HookGroup[]) {
        for (const c of g.hooks ?? []) {
          if (c.command && isHookFile(c.command, h.file) && c.command !== want) { c.command = want; stale = true; }
        }
      }
      if (stale) updated.push(label); else present.push(h.file);
      continue;
    }
    const group: HookGroup = { ...(h.matcher ? { matcher: h.matcher } : {}), hooks: [{ type: "command", command: hookCommand(s, h.file) }] };
    next.hooks[h.event] = [...(next.hooks[h.event] ?? []), group];
    added.push(label);
  }
  return { settings: next, added, present, updated };
}

/** Remove exactly the entries whose command lives under this install's hooks/ dir. */
export function unmergeHooks(settings: Json, s: Sys): { settings: Json; removed: number } {
  const dir = hooksDir(s);
  let removed = 0;
  const hooks: Json = {};
  for (const [event, groups] of Object.entries((settings.hooks ?? {}) as Record<string, HookGroup[]>)) {
    const kept: HookGroup[] = [];
    for (const g of groups) {
      const keep = (g.hooks ?? []).filter((h) => !(h.command ?? "").includes(dir));
      removed += (g.hooks ?? []).length - keep.length;
      if (keep.length) kept.push({ ...g, hooks: keep });
    }
    if (kept.length) hooks[event] = kept;
  }
  const next: Json = { ...settings };
  if (Object.keys(hooks).length) next.hooks = hooks; else delete next.hooks;
  return { settings: next, removed };
}

// ── MCP entry ─────────────────────────────────────────────────────────────

/** The `aibroker` entry in ~/.claude.json: whether present and the .js it launches. */
export function readMcpEntry(s: Sys): { found: boolean; target?: string; command?: string } {
  const cfg = readJson(claudeJsonPath(s));
  const e = cfg?.mcpServers?.aibroker;
  if (!e) return { found: false };
  const args: string[] = Array.isArray(e.args) ? e.args : [];
  return { found: true, command: e.command, target: args.find((a) => typeof a === "string" && a.endsWith(".js")) };
}

function readJson(path: string): Json | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")) as Json; } catch { return null; }
}

// ── rendering ─────────────────────────────────────────────────────────────

/**
 * PATH + AIBROKER_* from the invoking shell, minus what ~/.aibroker/env defines:
 * the daemon loads that file itself, and by the time setup runs the CLI has
 * already merged it into process.env, so copying it would duplicate secrets
 * into the unit and freeze them there.
 */
function captureEnv(s: Sys): Record<string, string> {
  const own = new Set((readIf(envFilePath(s)) ?? "").split("\n").map((l) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l)?.[1]).filter(Boolean));
  const env = serviceEnv(s.env);
  for (const k of own) if (k !== "PATH") delete env[k as string];
  return env;
}

const sdQuote = (v: string) => { const e = v.replace(/%/g, "%%"); return /\s/.test(e) ? `"${e}"` : e; };

export function renderUnit(s: Sys): string {
  const template = readFileSync(join(s.pkgRoot, "templates", "systemd", UNIT_NAME), "utf8");
  const envLines = Object.entries(captureEnv(s))
    .map(([k, v]) => `Environment="${`${k}=${v}`.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`)
    .join("\n");
  return template
    .replace("@EXEC_START@", `${sdQuote(s.execPath)} ${sdQuote(cliJs(s))} start`)
    .replace("@ENVIRONMENT@", envLines);
}

export function renderPlist(s: Sys): string {
  const env = { ...captureEnv(s), HOME: s.home };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>${PLIST_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${xmlEscape(s.execPath)}</string>
        <string>${xmlEscape(cliJs(s))}</string>
        <string>start</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>${plistEnvEntries(env)}</dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>${xmlEscape(daemonLogPath(s))}</string>
    <key>StandardErrorPath</key><string>${xmlEscape(daemonLogPath(s))}</string>
</dict>
</plist>
`;
}

export const ENV_TEMPLATE = `# AIBroker environment: KEY=value per line, read by the daemon at start.
# Restart the daemon after editing (aibroker restart).
#
# AIBROKER_TRANSPORT=tmux
# PAILOT_PORT=8765
# TODOIST_API_TOKEN=
`;

// ── actions (dry-run aware) ───────────────────────────────────────────────

export interface Opts { service: boolean; mcp: boolean; hooks: boolean; dryRun: boolean; force: boolean; purge: boolean }

export function parseOpts(argv: string[]): Opts {
  return {
    service: !argv.includes("--no-service"),
    mcp: !argv.includes("--no-mcp"),
    hooks: !argv.includes("--no-hooks"),
    dryRun: argv.includes("--dry-run"),
    force: argv.includes("--force"),
    purge: argv.includes("--purge"),
  };
}

type Say = (line: string) => void;

class Act {
  fails = 0;
  constructor(readonly s: Sys, readonly dryRun: boolean, readonly say: Say) {}

  /** Outcome line; a dry run already said "would …". */
  done(line: string) { if (!this.dryRun) this.say(line); }

  fail(line: string) { this.fails++; this.say(`  FAIL  ${line}`); }

  /**
   * Atomic write; backs up the previous file. The first backup (`.bak`, the pre-aibroker original)
   * is never overwritten; later ones go to `.bak.<ISO-timestamp>`. Existing files keep their mode.
   */
  write(path: string, data: string, backup = false): void {
    if (this.dryRun) { this.say(`  would write ${path} (${data.length} bytes)`); return; }
    mkdirSync(dirname(path), { recursive: true });
    let mode = 0o600;
    if (existsSync(path)) {
      mode = statSync(path).mode & 0o777;
      if (backup) {
        const first = `${path}.bak`;
        const dest = existsSync(first) ? `${first}.${new Date().toISOString()}` : first;
        copyFileSync(path, dest);
        chmodSync(dest, 0o600);
      }
    }
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, data, { mode });
    renameSync(tmp, path);
  }

  remove(path: string, recursive = false): void {
    if (this.dryRun) { this.say(`  would remove ${path}`); return; }
    rmSync(path, { force: true, recursive });
  }

  /** A state-changing command. Dry-run prints it instead of running it. */
  run(cmd: string, args: string[]): { ok: boolean; out: string } {
    const line = [cmd, ...args].join(" ");
    if (this.dryRun) { this.say(`  would run: ${line}`); return { ok: true, out: "" }; }
    const r = this.s.run(cmd, args);
    if (!r.ok) this.say(`  command failed: ${line}${r.out.trim() ? `: ${r.out.trim()}` : ""}`);
    return r;
  }
}

const readIf = (p: string): string | null => (existsSync(p) ? readFileSync(p, "utf8") : null);

/** The `<string>` values of a plist, in order: what it runs and where it logs. The environment block is left out: it can hold secrets. */
const plistValues = (x: string) => [...x.replace(/<key>EnvironmentVariables<\/key>\s*<dict>[\s\S]*?<\/dict>/, "").matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);

function plistDiff(oldText: string, newText: string): string[] {
  const o = new Set(plistValues(oldText)), n = new Set(plistValues(newText));
  return [
    ...plistValues(oldText).filter((v) => !n.has(v)).map((v) => `      - ${v}`),
    ...plistValues(newText).filter((v) => !o.has(v)).map((v) => `      + ${v}`),
  ].slice(0, 20);
}

// ── service ───────────────────────────────────────────────────────────────

function serviceLinux(a: Act, opts: Opts): void {
  const s = a.s;
  if (!existsSync(join(s.pkgRoot, "dist", "daemon", "cli.js")) && !a.dryRun) return a.fail(`${cliJs(s)} not found; run npm run build`);
  const unit = renderUnit(s);
  const path = unitPath(s);
  const old = readIf(path);
  if (old === unit) a.say(`  unit unchanged: ${path}`);
  else { a.write(path, unit); a.done(`  ${old === null ? "wrote" : "updated"} unit: ${path}`); }
  if (opts.dryRun) a.say(`  unit content:\n${unit.split("\n").map((l) => `    | ${l}`).join("\n")}`);
  if (!s.which("systemctl")) {
    a.say(`  systemctl not found: no service started. Run it yourself: ${s.execPath} ${cliJs(s)} start`);
    return;
  }
  a.run("systemctl", ["--user", "daemon-reload"]);
  const enabled = a.run("systemctl", ["--user", "enable", "--now", UNIT_NAME]);
  if (!enabled.ok) a.fails++;
  else if (old !== null && old !== unit) a.run("systemctl", ["--user", "restart", UNIT_NAME]);
  if (!s.which("loginctl")) return;
  const lingerOn = () => /Linger=yes/.test(s.run("loginctl", ["show-user", s.user, "-p", "Linger"]).out);
  // polkit lets a user enable linger for their own account; never sudo, never prompt
  if (!lingerOn()) a.run("loginctl", ["--no-ask-password", "enable-linger", s.user]);
  if (lingerOn()) a.say("  linger: on (service survives logout)");
  else a.say(`  linger: OFF, the service stops at logout. Run once: sudo loginctl enable-linger ${s.user}`);
}

function serviceMac(a: Act, opts: Opts): void {
  const s = a.s;
  const plist = renderPlist(s);
  const path = plistPath(s);
  const old = readIf(path);
  if (old !== null && !opts.force) {
    if (old === plist) a.say(`  plist unchanged: ${path}`);
    else a.say(`  plist exists, left alone (use --force to replace): ${path}\n${plistDiff(old, plist).join("\n")}`);
    return;
  }
  if (!existsSync(cliJs(s)) && !a.dryRun) return a.fail(`${cliJs(s)} not found; run npm run build`);
  if (!existsSync(daemonLogPath(s))) a.write(daemonLogPath(s), "");
  a.write(path, plist);
  const target = `gui/${s.uid}`;
  a.run("launchctl", ["bootout", `${target}/${PLIST_LABEL}`]);
  const r = a.run("launchctl", ["bootstrap", target, path]);
  if (!r.ok) a.fails++;
  else a.done(`  ${old === null ? "wrote" : "replaced"} and loaded ${PLIST_LABEL}`);
}

// ── mcp ───────────────────────────────────────────────────────────────────

function mcpAdd(a: Act): void {
  const s = a.s;
  const entry = readMcpEntry(s);
  if (entry.found && entry.command === s.execPath && entry.target === mcpJs(s) && existsSync(entry.target)) {
    return a.say(`  aibroker entry already registered -> ${entry.target}; left alone`);
  }
  if (entry.found && entry.command !== s.execPath) a.say(`  aibroker entry uses node ${entry.command ?? "?"}; updating to ${s.execPath}`);
  if (!existsSync(mcpJs(s)) && !a.dryRun) return a.fail(`${mcpJs(s)} not found; run npm run build`);
  const claude = s.which("claude");
  if (claude) {
    if (entry.found) a.run(claude, ["mcp", "remove", "--scope", "user", "aibroker"]);
    const r = a.run(claude, ["mcp", "add", "--scope", "user", "aibroker", "--", s.execPath, mcpJs(s)]);
    // Exit 0 is not proof: verify the artifact the same way doctor reads it.
    if (r.ok && (a.dryRun || readMcpEntry(s).target === mcpJs(s))) return a.done(`  registered via claude CLI -> ${mcpJs(s)}`);
    a.say(r.ok ? "  claude CLI did not register it; wrote ~/.claude.json directly" : "  claude CLI failed; falling back to editing ~/.claude.json");
  }
  const path = claudeJsonPath(s);
  const cfg = existsSync(path) ? readJson(path) : {};
  if (cfg === null) return a.fail(`${path} is not valid JSON; not touching it`);
  const next = { ...cfg, mcpServers: { ...(cfg.mcpServers ?? {}), aibroker: { type: "stdio", command: s.execPath, args: [mcpJs(s)] } } };
  a.write(path, `${JSON.stringify(next, null, 2)}\n`, true);
  a.done(`  merged aibroker into ${path} (other servers untouched, backup ${path}.bak)`);
}

function mcpRemove(a: Act): void {
  const s = a.s;
  const entry = readMcpEntry(s);
  if (!entry.found) return a.say("  no aibroker entry");
  if (entry.target !== mcpJs(s)) return a.say(`  aibroker entry points elsewhere (${entry.target ?? "?"}); left alone`);
  const claude = s.which("claude");
  if (claude && a.run(claude, ["mcp", "remove", "--scope", "user", "aibroker"]).ok) return a.done("  removed via claude CLI");
  const path = claudeJsonPath(s);
  const cfg = readJson(path);
  if (!cfg) return a.fail(`${path} unreadable; not touching it`);
  const { aibroker: _gone, ...others } = cfg.mcpServers;
  a.write(path, `${JSON.stringify({ ...cfg, mcpServers: others }, null, 2)}\n`, true);
  a.done(`  removed aibroker from ${path}`);
}

// ── hooks ─────────────────────────────────────────────────────────────────

function hooksEdit(a: Act, remove: boolean): void {
  const s = a.s;
  const path = settingsPath(s);
  const cur = existsSync(path) ? readJson(path) : {};
  if (cur === null) return a.fail(`${path} is not valid JSON; not touching it`);
  if (remove) {
    const { settings, removed } = unmergeHooks(cur, s);
    if (!removed) return a.say("  no hooks of this install found");
    a.write(path, `${JSON.stringify(settings, null, 2)}\n`, true);
    return a.done(`  removed ${removed} hook entr(ies) from ${path}`);
  }
  const { settings, added, present, updated } = mergeHooks(cur, s);
  for (const f of present) a.say(`  already wired: ${f}`);
  if (!added.length && !updated.length) return;
  a.write(path, `${JSON.stringify(settings, null, 2)}\n`, true);
  for (const h of added) a.say(`  ${a.dryRun ? "would add" : "added"}: ${h}`);
  for (const h of updated) a.say(`  ${a.dryRun ? "would update" : "updated"}: ${h}`);
}

// ── skills ────────────────────────────────────────────────────────────────

/** Skills shipped in skills/<name>/SKILL.md, installed to ~/.claude/skills/<name>/. */
const SKILLS = ["handover"];

function skillsInstall(a: Act): void {
  for (const name of SKILLS) {
    const src = join(a.s.pkgRoot, "skills", name, "SKILL.md");
    const dest = join(a.s.home, ".claude", "skills", name, "SKILL.md");
    const body = readIf(src);
    if (body === null) { a.say(`  skill ${name}: ${src} missing; skipped`); continue; }
    if (readIf(dest) === body) { a.say(`  skill ${name}: already installed`); continue; }
    a.write(dest, body);
    a.done(`  skill ${name}: installed to ${dest}`);
  }
}

// ── env file ──────────────────────────────────────────────────────────────

function envFile(a: Act): void {
  const path = envFilePath(a.s);
  if (existsSync(path)) return a.say(`  ${path} exists; left alone`);
  a.write(path, ENV_TEMPLATE);
  a.done(`  created ${path} (0600)`);
}

// ── entry points ──────────────────────────────────────────────────────────

/** Returns the number of failed steps. */
export function setup(s: Sys, opts: Opts, say: Say = console.log): number {
  const a = new Act(s, opts.dryRun, say);
  say(`aibroker setup${opts.dryRun ? " (dry run, nothing is written)" : ""}: ${s.platform}, ${s.pkgRoot}`);
  say("env:");
  envFile(a);
  if (opts.service) {
    say("service:");
    if (s.platform === "linux") serviceLinux(a, opts);
    else if (s.platform === "darwin") serviceMac(a, opts);
    else say(`  no service support on ${s.platform}; run: ${s.execPath} ${cliJs(s)} start`);
  }
  if (opts.mcp) { say("mcp:"); mcpAdd(a); }
  if (opts.hooks) { say("hooks:"); hooksEdit(a, false); }
  if (opts.hooks) { say("skills:"); skillsInstall(a); }
  say(a.fails ? `setup finished with ${a.fails} failure(s)` : "setup done. Next: aibroker doctor");
  return a.fails;
}

export function uninstall(s: Sys, opts: Opts, say: Say = console.log): number {
  const a = new Act(s, opts.dryRun, say);
  say(`aibroker uninstall${opts.dryRun ? " (dry run, nothing is changed)" : ""}`);
  if (opts.service) {
    say("service:");
    if (s.platform === "linux") {
      if (s.which("systemctl")) a.run("systemctl", ["--user", "disable", "--now", UNIT_NAME]);
      if (existsSync(unitPath(s))) { a.remove(unitPath(s)); a.done(`  removed ${unitPath(s)}`); } else say("  no unit installed");
      if (s.which("systemctl")) a.run("systemctl", ["--user", "daemon-reload"]);
    } else if (s.platform === "darwin") {
      if (existsSync(plistPath(s))) {
        a.run("launchctl", ["bootout", `gui/${s.uid}/${PLIST_LABEL}`]);
        a.remove(plistPath(s));
        a.done(`  removed ${plistPath(s)}`);
      } else say("  no plist installed");
    }
  }
  if (opts.mcp) { say("mcp:"); mcpRemove(a); }
  if (opts.hooks) { say("hooks:"); hooksEdit(a, true); }
  const data = join(s.home, ".aibroker");
  if (opts.purge) { a.remove(data, true); a.done(`  purged ${data}`); } else say(`kept ${data} (add --purge to delete it)`);
  return a.fails;
}

/** Flags that take a value: the token after them is the value, not an option. */
const isValueFlag = (a: string) => a === "--tts-langs" || /^--tts-voice-[a-z]{2}$/.test(a);
/** `--tts-langs=de,fr` / `--tts-voice-de=kerstin-low` single-token forms. */
const isInlineValueFlag = (a: string) => /^--tts-langs=./.test(a) || /^--tts-voice-[a-z]{2}=./.test(a);

const FLAGS = {
  setup: ["--no-service", "--no-mcp", "--no-hooks", "--no-tts", "--yes", "--dry-run", "--force", "--tts-langs <list>", "--tts-voice-<lang> <name>"],
  uninstall: ["--no-service", "--no-mcp", "--no-hooks", "--dry-run", "--purge"],
};

export const usage = (cmd: keyof typeof FLAGS) => `usage: aibroker ${cmd} [${FLAGS[cmd].join("] [")}] [--help]`;

/** Help or a bad flag ends the command before anything is touched; returns the exit code, or null to proceed. */
export function checkArgs(cmd: keyof typeof FLAGS, argv: string[], say: Say = console.log): number | null {
  if (argv.includes("--help") || argv.includes("-h")) { say(usage(cmd)); return 0; }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (isInlineValueFlag(a) && cmd === "setup") continue;
    if (isValueFlag(a) && cmd === "setup") {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("-")) { say(`missing value for ${a}`); say(usage(cmd)); return 1; }
      i++; // the value is not an option
      continue;
    }
    if (!FLAGS[cmd].includes(a)) { say(`unknown option: ${a}`); say(usage(cmd)); return 1; }
  }
  return null;
}

import { buildRegistry, refreshPiperCatalog } from "../adapters/kokoro/voice-registry.js";
import { downloadPiperVoices } from "../adapters/kokoro/backend-select.js";
import { defaultLanguages, ensureEnglish, parseLangsFlag, parseVoiceFlags, pickVoice, piperVoicesToDownload, withLanguages, type LanguageSelection } from "../adapters/kokoro/tts-languages.js";

export interface TtsStepDeps extends InstallDeps {
  /** Ask a yes/no question; true = yes. */
  confirm(question: string): Promise<boolean>;
  /** Ask an open question; "" means "use the default". */
  ask(question: string): Promise<string>;
  /** Speak a short sample through the local playback queue (setup preview). */
  speak?(text: string, voice: string): Promise<void>;
  /** Fetch one file from Hugging Face (Piper voices); injectable for tests. */
  fetch?(url: string): Promise<ArrayBuffer>;
  /** System locale (LANG/LC_ALL), e.g. "de_DE.UTF-8". */
  locale?: string;
  interactive: boolean;
}

/**
 * TTS step: detect the backend, install it, then ask which languages to speak
 * and understand and which voice speaks each one (with an optional local audio
 * sample before choosing). Downloads only the Piper voices actually chosen.
 * Everything lands in ~/.aibroker/tts.json; env keys still override at runtime.
 * Skipped by --no-tts; --dry-run prints the plan and choices, writes nothing;
 * --yes (or a non-interactive shell) takes defaults; --tts-langs / --tts-voice-<lang>
 * answer non-interactively. Never fails setup: a bad install falls back to cpu.
 */
export async function ttsStep(s: Sys, argv: string[], deps: TtsStepDeps, say: Say = console.log): Promise<void> {
  say("tts:");
  if (argv.includes("--no-tts")) return say("  skipped (--no-tts)");
  const dry = argv.includes("--dry-run");
  const yes = argv.includes("--yes");
  const backend = detectBackend({ platform: s.platform, arch: process.arch, env: s.env, hasCmd: (c) => s.which(c) !== null });
  const plan = installPlan(backend, s.home);

  if (plan.steps.length) {
    say(`  backend ${backend}: ~${plan.approxDownloadMB} MB download into ${plan.venvDir}`);
    if (dry) { for (const x of plan.steps) say(`  would run (${x.label}): ${[x.cmd, ...x.args].join(" ")}`); }
    else {
      const stored = loadTtsConfig(s.home);
      if (stored?.backend === backend && !argv.includes("--force")) {
        say(`  already installed (first audio ${stored.firstAudioMs ?? "?"} ms)`);
      } else {
        if (!yes && !deps.interactive) { say("  skipped (not interactive; rerun with --yes)"); return; }
        if (!yes && !(await deps.confirm(`  Install the ${backend} voice backend (~${plan.approxDownloadMB} MB)? [y/N] `))) { say("  skipped"); return; }
        const r = await runInstall(plan, deps);
        saveTtsConfig(s.home, { ...loadTtsConfig(s.home), backend: r.backend, firstAudioMs: r.firstAudioMs, installedAt: r.installedAt });
        if (r.error) say(`  install failed, using cpu: ${r.error}`);
        else say(`  ${r.backend} ready, first audio ${r.firstAudioMs} ms`);
      }
    }
  } else {
    if (!dry) saveTtsConfig(s.home, { ...loadTtsConfig(s.home), backend, firstAudioMs: null, installedAt: new Date().toISOString() });
    say(`  backend ${backend}: bundled kokoro-js, nothing to install`);
  }

  await languagesStep(s, argv, deps, say, backend);
}

/**
 * Languages + voices: ask (or take flags/defaults), download chosen Piper voices,
 * store in tts.json. Shared by `aibroker setup` and `aibroker tts languages`.
 */
export async function languagesStep(s: Sys, argv: string[], deps: TtsStepDeps, say: Say = console.log, backendHint?: TtsBackend): Promise<void> {
  const dry = argv.includes("--dry-run");
  const yes = argv.includes("--yes");
  if (!dry && deps.fetch) await refreshPiperCatalog(s.home, deps.fetch);
  const reg = buildRegistry(s.home);
  const stored = loadTtsConfig(s.home);
  const langsFromFlags = parseLangsFlag(argv);
  const voiceFlags = parseVoiceFlags(argv);
  let langs: string[];
  if (langsFromFlags) {
    langs = langsFromFlags;
    say(`  languages: ${langs.join(", ")} (--tts-langs)`);
  } else if (stored?.languages?.length) {
    const def = stored.languages.join(", ");
    const ans = yes || !deps.interactive ? "" : await deps.ask(`  Speak/understand which languages? [${def}] (comma list, Enter keeps) `);
    langs = ensureEnglish(ans.trim() ? ans.split(",").map((x) => x.trim().toLowerCase()) : stored.languages);
  } else {
    const def = defaultLanguages(deps.locale ?? process.env.LC_ALL ?? process.env.LANG).join(", ");
    const ans = yes || !deps.interactive ? "" : await deps.ask(`  Speak/understand which languages? [${def}] (comma list, Enter keeps) `);
    langs = ensureEnglish(ans.trim() ? ans.split(",").map((x) => x.trim().toLowerCase()) : defaultLanguages(deps.locale ?? process.env.LC_ALL ?? process.env.LANG));
  }
  const unknown = langs.filter((l) => !reg[l]);
  if (unknown.length) say(`  note: no voices known for ${unknown.join(", ")} — dropped`);
  langs = langs.filter((l) => reg[l]);

  const voices: Record<string, string> = {};
  for (const lang of langs) {
    const entry = reg[lang];
    const current = stored?.voices?.[lang] ?? entry.defaultVoice;
    let voice = current;
    if (voiceFlags[lang]) {
      voice = pickVoice(reg, lang, voiceFlags[lang]) ?? current;
      say(`  ${lang}: voice ${voice} (--tts-voice-${lang})`);
    } else if (yes || !deps.interactive) {
      voice = pickVoice(reg, lang, stored?.voices?.[lang] ?? undefined) ?? entry.defaultVoice;
    } else {
      const list = entry.voices.map((v) => v.name).join(", ");
      const ans = await deps.ask(`  Voice for ${entry.label} [${current}] (${list}; Enter keeps) `);
      voice = pickVoice(reg, lang, ans.trim() || current) ?? entry.defaultVoice;
    }
    voices[lang] = voice;
    if (!yes && deps.interactive && deps.speak) {
      const hear = await deps.confirm(`  Hear a sample of ${entry.label} with "${voice}"? [y/N] `);
      if (hear) { try { await deps.speak(SAMPLE_TEXT[lang] ?? SAMPLE_TEXT.en, voice); } catch (err) { say(`  sample failed: ${err instanceof Error ? err.message : String(err)}`); } }
    }
  }

  const sel: LanguageSelection = { languages: langs, voices };
  if (dry) {
    say(`  would store: languages=${langs.join(",")} voices=${Object.entries(voices).map(([k, v]) => `${k}=${v}`).join(",")}`);
    for (const p of piperVoicesToDownload(sel)) say(`  would download piper voice ${p}`);
    return;
  }

  const pipers = piperVoicesToDownload(sel);
  if (pipers.length && deps.fetch) {
    const lines = await downloadPiperVoices(pipers, s.home, { fetch: deps.fetch });
    for (const l of lines) say(l);
  } else if (pipers.length) {
    say(`  piper voices not downloaded (${pipers.join(", ")}): no fetch available`);
  }

  const cfg = loadTtsConfig(s.home) ?? { backend: backendHint ?? "cpu", firstAudioMs: null, installedAt: new Date().toISOString() };
  saveTtsConfig(s.home, withLanguages(cfg, sel));
  say(`  stored: languages=${langs.join(",")} voices=${Object.entries(voices).map(([k, v]) => `${k}=${v}`).join(",")}`);
  say(`  stt will transcribe: ${langs.join(", ")}`);
}

/** One short sentence per language for the setup sample. */
const SAMPLE_TEXT: Record<string, string> = {
  en: "Hello! This is how I sound.",
  de: "Hallo! So klinge ich.",
  fr: "Bonjour ! Voici comment je sonne.",
  pl: "Cześć! Tak brzmię.",
};

async function realTtsDeps(): Promise<TtsStepDeps> {
  const { realExec, realMeasure } = await import("../adapters/kokoro/backend-real.js");
  const interactive = Boolean(process.stdin.isTTY);
  const rl = async () => (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
  return {
    exec: realExec,
    measure: (b) => realMeasure(b),
    interactive,
    locale: process.env.LC_ALL ?? process.env.LANG,
    confirm: async (q) => {
      const r = await rl();
      try { return /^y/i.test((await r.question(q)).trim()); } finally { r.close(); }
    },
    ask: async (q) => {
      const r = await rl();
      try { return (await r.question(q)).trim(); } finally { r.close(); }
    },
    speak: async (text, voice) => {
      const { speakLocally } = await import("../adapters/kokoro/tts.js");
      await speakLocally(text, voice);
    },
    fetch: async (url) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
      return await r.arrayBuffer();
    },
  };
}

export async function runSetup(argv: string[], s?: Sys, say: Say = console.log, tts?: TtsStepDeps): Promise<void> {
  const early = checkArgs("setup", argv, say);
  if (early !== null) { process.exitCode = early; return; }
  const sys = s ?? realSys();
  const failed = setup(sys, parseOpts(argv), say);
  try { await ttsStep(sys, argv, tts ?? await realTtsDeps(), say); } catch (err) { say(`  tts step error: ${err instanceof Error ? err.message : String(err)}`); }
  process.exitCode = failed ? 1 : 0;
}

export async function runUninstall(argv: string[], s?: Sys, say: Say = console.log): Promise<void> {
  const early = checkArgs("uninstall", argv, say);
  process.exitCode = early ?? (uninstall(s ?? realSys(), parseOpts(argv), say) ? 1 : 0);
}

/** Current choices as printable lines (`aibroker tts languages`). */
export function showTtsLanguages(s: Sys, say: Say = console.log): void {
  const cfg = loadTtsConfig(s.home);
  const reg = buildRegistry(s.home);
  if (!cfg?.languages?.length) return say("no languages stored yet (defaults apply: de,en,fr,pl); run `aibroker tts languages --ask` or `aibroker setup`");
  say(`languages: ${cfg.languages.join(", ")}`);
  for (const l of cfg.languages) {
    const env = s.env[`AIBROKER_TTS_VOICE_${l.toUpperCase()}`]?.trim();
    const v = env || cfg.voices?.[l] || reg[l]?.defaultVoice || "?";
    say(`  ${l} (${reg[l]?.label ?? l}): ${v}${env ? " (env override)" : ""}`);
  }
  if (s.env.AIBROKER_STT_LANGS?.trim()) say(`  note: AIBROKER_STT_LANGS=${s.env.AIBROKER_STT_LANGS} overrides the STT languages`);
}

/**
 * `aibroker tts languages [--tts-langs a,b] [--tts-voice-<lang> name] [--ask] [--dry-run]`:
 * no arguments shows the stored choices; flags change them without the full
 * setup (no backend install); --ask walks the questions with current values as defaults.
 */
export async function runTtsLanguages(argv: string[], s?: Sys, say: Say = console.log, tts?: TtsStepDeps): Promise<void> {
  const sys = s ?? realSys();
  const changing = argv.some((a) => a === "--ask" || a === "--tts-langs" || a.startsWith("--tts-langs=") || /^--tts-voice-[a-z]{2}/.test(a));
  if (!changing) return showTtsLanguages(sys, say);
  const deps = tts ?? await realTtsDeps();
  await languagesStep(sys, argv.includes("--ask") ? argv : [...argv, "--yes"], deps, say);
}
