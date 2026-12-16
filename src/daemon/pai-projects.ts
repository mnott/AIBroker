/**
 * daemon/pai-projects.ts — PAI named session integration.
 *
 * Shells out to the `pai` CLI to list and launch named Claude project sessions.
 * Results are cached for 30 seconds to avoid hammering the CLI on every request.
 *
 * Usage:
 *   const projects = await listPaiProjects();
 *   const project = await findPaiProject("whazaa");
 *   const { pid, sessionId } = await launchPaiProject("whazaa");
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "../core/log.js";
import { withChannelFlag } from "../core/claude-launch.js";
import { ensureProjectTrusted } from "../core/claude-trust.js";
import { loadJson, saveJson } from "../core/json-store.js";
import { getPersistentNameForDir } from "../core/persistence.js";
import { createClaudeSession } from "../adapters/iterm/sessions.js";

const execFileAsync = promisify(execFile);

/**
 * The restore manifest, read directly rather than through daemon/sessions.ts.
 *
 * sessions.ts owns this file and is the only writer; it is imported here by
 * path instead of by module because sessions.ts pulls in daemon/index.js, and
 * daemon/index → core-handlers → pai-projects closes an import cycle. A
 * six-line read is the cheaper of the two couplings.
 */
const RESTORE_MANIFEST = join(homedir(), ".aibroker", "session-restore.json");

// ── Types ──

export interface PaiProject {
  name: string;
  names: string[];
  slug: string;
  displayName: string;
  rootPath: string;
  sessionCount: number;
  lastActive: string;
  sessionConfig?: {
    permission?: string;
    flags?: string;
    env?: Record<string, string>;
    autoStart?: boolean;
  };
}

// ── Cache ──

interface Cache {
  projects: PaiProject[];
  fetchedAt: number;
}

const CACHE_TTL_MS = 30_000;
let _cache: Cache | null = null;       // curated shortlist
let _cacheAll: Cache | null = null;    // all active projects (--all)

let _curatedEmpty = false;

/**
 * Did the last curated lookup come back empty (registry unavailable or aliases
 * lost)? Lets a caller report that as the cause instead of a missing alias.
 */
export function curatedRegistryEmpty(): boolean { return _curatedEmpty; }

const LAST_GOOD_FILE = join(homedir(), ".aibroker", "pai-projects-last-good.json");

/** Survives a daemon restart that happens while the registry is down. */
function saveLastGoodCurated(projects: PaiProject[]): void {
  try { saveJson(LAST_GOOD_FILE, { projects }); } catch { /* best effort */ }
}

function loadLastGoodCurated(): PaiProject[] {
  const r = loadJson<{ projects: PaiProject[] }>(LAST_GOOD_FILE);
  return r.status === "ok" && Array.isArray(r.data?.projects) ? r.data.projects : [];
}

/**
 * Injectable registry source, for tests. `pai project names --json` cannot be
 * stubbed with `mock.module`: a module's own internal calls bind to its local
 * declarations, so only this seam lets a test serve a fixed curated list — and
 * keeping the seam here (not in the test) means production behaviour is the
 * default unless something replaces it.
 */
export type PaiProjectFetcher = (all: boolean) => Promise<PaiProject[] | null>;
let fetchProjects: PaiProjectFetcher = fetchFromCli;

/** Test-only: replace the `pai` CLI call. Returns the previous fetcher. */
export function __setPaiProjectFetcher(f: PaiProjectFetcher): PaiProjectFetcher {
  const prev = fetchProjects;
  fetchProjects = f;
  return prev;
}

/** Invalidate the project list cache (e.g. after launching a project). */
export function invalidatePaiProjectCache(): void {
  _cache = null;
  _cacheAll = null;
}

// ── Raw CLI call ──

/**
 * Call `pai project names --json` and parse the JSON output.
 * Returns null on any failure so the caller never mistakes it for an empty list.
 */
async function fetchFromCli(all: boolean): Promise<PaiProject[] | null> {
  const started = Date.now();
  try {
    const args = all ? ["project", "names", "--json", "--all"] : ["project", "names", "--json"];
    const { stdout } = await execFileAsync("pai", args, {
      timeout: 5_000,
      env: { ...process.env },
    });

    const raw = JSON.parse(stdout.trim());
    if (!Array.isArray(raw)) {
      log("pai-projects: unexpected output shape (not array)");
      return null;
    }

    return raw.map((item: Record<string, unknown>) => ({
      name: String(item.name ?? ""),
      names: Array.isArray(item.names) ? item.names.map(String) : [String(item.name ?? "")],
      slug: String(item.slug ?? ""),
      displayName: String(item.display_name ?? item.name ?? ""),
      rootPath: String(item.root_path ?? ""),
      sessionCount: typeof item.session_count === "number" ? item.session_count : 0,
      lastActive: String(item.last_active ?? ""),
      sessionConfig: item.session_config
        ? {
            permission: typeof (item.session_config as Record<string, unknown>).permission === "string"
              ? (item.session_config as Record<string, unknown>).permission as string
              : undefined,
            flags: typeof (item.session_config as Record<string, unknown>).flags === "string"
              ? (item.session_config as Record<string, unknown>).flags as string
              : undefined,
            env:
              (item.session_config as Record<string, unknown>).env != null &&
              typeof (item.session_config as Record<string, unknown>).env === "object"
                ? ((item.session_config as Record<string, unknown>).env as Record<string, string>)
                : undefined,
            autoStart:
              typeof (item.session_config as Record<string, unknown>).autoStart === "boolean"
                ? ((item.session_config as Record<string, unknown>).autoStart as boolean)
                : undefined,
          }
        : undefined,
    }));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const e = err as { killed?: boolean; signal?: string };
    const elapsed = Date.now() - started;
    // pai not installed or failing — non-fatal, the caller falls back to the last good list
    if (msg.includes("ENOENT")) {
      log("pai-projects: `pai` binary not found");
    } else if (e.killed || e.signal || msg.includes("ETIMEDOUT") || msg.includes("timed out")) {
      log(`pai-projects: \`pai project names --json\` timed out after ${elapsed}ms`);
    } else {
      log(`pai-projects: CLI error after ${elapsed}ms — ${msg}`);
    }
    return null;
  }
}

// ── Public API ──

/**
 * Return all named PAI projects.
 * Results are cached for 30 seconds.
 */
export async function listPaiProjects(all = false): Promise<PaiProject[]> {
  const cache = all ? _cacheAll : _cache;
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.projects;
  }

  let fetched = await fetchProjects(all);
  // The curated list is never legitimately empty once it has had entries: `pai`
  // exits 0 with `[]` while its registry (Postgres) is down or restarting, and
  // taking that at face value made every alias unresolvable — a dispatch then
  // failed as "unlaunchable" although nothing about the alias had changed.
  if (fetched && fetched.length === 0 && !all) {
    log("pai-projects: `pai project names --json` returned 0 curated projects — treating the registry as unavailable");
    fetched = null;
    // Only "no aliases at all" is a registry fault; with a last good list to
    // serve, a failed lookup of one name is an ordinary missing alias.
    _curatedEmpty = !(cache?.projects.length || loadLastGoodCurated().length);
  } else if (fetched && !all) {
    _curatedEmpty = false;
  }
  if (!fetched) {
    // A failed call must never replace or be cached over a good list.
    const lastGood = cache?.projects ?? (all ? [] : loadLastGoodCurated());
    if (lastGood.length) log(`pai-projects: CLI failed, serving last good list (${lastGood.length})`);
    return lastGood;
  }
  const projects = fetched;
  const entry = { projects, fetchedAt: Date.now() };
  if (all) _cacheAll = entry; else { _cache = entry; saveLastGoodCurated(projects); }
  log(`pai-projects: loaded ${projects.length} project(s)${all ? " (all)" : ""}`);
  return projects;
}

/** Case-insensitive match of a needle against a project's name, aliases or slug. */
function matchProject(projects: PaiProject[], name: string): PaiProject | undefined {
  const needle = name.trim().toLowerCase();
  if (!needle) return undefined;
  return projects.find(
    (p) =>
      p.name.toLowerCase() === needle ||
      p.names.some((n) => n.toLowerCase() === needle) ||
      p.slug.toLowerCase() === needle,
  );
}

/**
 * A curated project addressed by its DISPLAY NAME or slug, not an alias.
 *
 * Curated matching is names+slug only — deliberately, so a display name shared
 * by three registry rows never resolves to the wrong one. But an owner can be
 * written as the display name: `~/.aibroker/mail-ingress.json` names the owner
 * "MDF - Webseiten", which is exactly the displayName of curated project
 * `mdf-webseiten`, and the resolver then reports "No curated alias" while the
 * manual launch by slug works fine. Its advice was impossible too:
 * `pai project name mdf-webseiten "MDF - Webseiten"` is rejected by PAI
 * ("Use letters, digits, hyphens, underscores") — a display name is not a
 * legal alias.
 *
 * So when no curated row matches the needle as an alias, a UNIQUE curated row
 * whose displayName or slug equals it (case-insensitive, exact) is used, and
 * its first curated name becomes the launch handle. Ambiguity — two rows share
 * the display name — is not resolved: that is the Glidr case curated matching
 * exists to refuse, and guessing dispatches work into the wrong directory.
 */
function matchCuratedByDisplayNameOrSlug(projects: PaiProject[], name: string): PaiProject | undefined {
  const needle = name.trim().toLowerCase();
  if (!needle) return undefined;
  const hits = projects.filter(
    (p) => p.displayName.toLowerCase() === needle || p.slug.toLowerCase() === needle,
  );
  if (hits.length !== 1) return undefined;
  const hit = hits[0];
  // The FIRST curated name is the launch handle (`pai project config <name>`,
  // the session's `--name`); a row with none cannot be launched by it.
  const handle = hit.name || hit.names.find((n) => n) || "";
  if (!handle) return undefined;
  return { ...hit, name: handle, names: [handle, ...hit.names.filter((n) => n && n !== handle)] };
}

/**
 * Find a project by any of its names or aliases, among CURATED projects only.
 *
 * Deliberately narrower than findPaiProject(). The `--all` set is ~118 entries
 * with empty `names` and genuine ambiguity — three separate registry rows share
 * the display name "Glidr" at different paths — so resolving a task against it
 * silently dispatches work to the wrong directory. Bus participation therefore
 * stays opt-in: a project joins by being given an alias
 * (`pai project name <identifier> <shortname>`), and anything without one is
 * reported as unlaunchable rather than guessed at.
 *
 * Matching is case-insensitive. A project with no alias hit is still found
 * when the needle equals its displayName or slug and only ONE curated row says
 * so — see matchCuratedByDisplayNameOrSlug for why that fallback is allowed and
 * what it refuses.
 */
export async function findCuratedPaiProject(name: string): Promise<PaiProject | undefined> {
  const projects = await listPaiProjects(false);
  return matchProject(projects, name) ?? matchCuratedByDisplayNameOrSlug(projects, name);
}

/**
 * Find a project by any of its names or aliases.
 * Matching is case-insensitive.
 */
export async function findPaiProject(name: string): Promise<PaiProject | undefined> {
  // Resolve against ALL registered projects, not just the curated shortlist —
  // the picker now offers every project (listPaiProjects(true)), so a launch of a
  // non-shortlisted project (e.g. glidr) must resolve here too, or it fails with
  // "project not found".
  return matchProject(await listPaiProjects(true), name);
}

/**
 * Get the effective (merged) config for a PAI project.
 *
 * Calls `pai project config <name> --json` which returns project config,
 * global defaults, and the merged effective config. We use `effective`
 * because it respects the resolution order: project overrides globals.
 */
export async function getEffectiveConfig(name: string): Promise<{
  permission?: string;
  flags?: string;
  env?: Record<string, string>;
  autoStart?: boolean;
} | undefined> {
  try {
    const { stdout } = await execFileAsync("pai", ["project", "config", name, "--json"], {
      timeout: 5_000,
      env: { ...process.env },
    });
    const data = JSON.parse(stdout.trim());
    return data.effective ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Launch Claude in the named project's directory as a visual iTerm2 tab.
 *
 * Uses `pai project config <name> --json` to get the effective (merged)
 * config, then builds a shell command that:
 * 1. cd's to the project directory
 * 2. Exports any env vars from the config
 * 3. Runs `claude` with the configured flags
 *
 * Opens a new iTerm2 tab via AppleScript and types the command into it.
 * Returns the iTerm2 session ID for registration with HybridSessionManager.
 */
export async function launchPaiProject(
  name: string,
): Promise<{ itermSessionId: string; sessionId: string }> {
  const project = await findPaiProject(name);
  if (!project) {
    throw new Error(`PAI project "${name}" not found`);
  }
  return launchResolvedPaiProject(project);
}

/**
 * Launch an ALREADY-RESOLVED project.
 *
 * Callers that resolved against a narrower set than findPaiProject() must use
 * this. Passing a name back into launchPaiProject() launders it through the
 * `--all` set a second time, so a careful curated resolve can still end up
 * opening a different project that happens to share the display name — there
 * are three "Glidr" rows at three different paths. Once resolution has picked
 * a row, that row is what gets launched.
 */
/**
 * Where a session of this name was last actually seen running, if it still exists.
 *
 * PAI's project registry records where a project was DECLARED to live; the
 * restore manifest records where its sessions were OBSERVED to live. Renaming a
 * directory goes unnoticed by the first and is picked up within five minutes by
 * the second, so when the declared path is gone the manifest is the natural
 * place to look for what it became.
 */
function lastSeenCwdForName(name: string): string | null {
  try {
    if (!existsSync(RESTORE_MANIFEST)) return null;
    const raw = JSON.parse(readFileSync(RESTORE_MANIFEST, "utf-8")) as unknown;
    const entries = (Array.isArray(raw) ? raw : (raw as { entries?: unknown }).entries) as
      | Array<{ name?: string; cwd?: string }>
      | undefined;
    if (!Array.isArray(entries)) return null;
    const hit = entries.find(
      (e) => e?.name === name && typeof e.cwd === "string" && existsSync(e.cwd),
    );
    return hit?.cwd ?? null;
  } catch {
    // The manifest is a hint, not a dependency. A bad one must not turn a
    // clear "directory is gone" error into an unrelated parse failure.
    return null;
  }
}

/**
 * A launch that cannot succeed no matter how often it is retried.
 *
 * Carries `permanent` so the caller — and PAI's task poller across the IPC
 * boundary — can tell "this will never work" from "this did not work yet" and
 * park the task instead of re-dispatching it every fifteen minutes forever.
 */
export class ProjectRootMissingError extends Error {
  readonly code = "project_root_missing";
  readonly permanent = true;
  constructor(
    readonly projectName: string,
    readonly rootPath: string,
  ) {
    super(
      `PAI project "${projectName}" points at "${rootPath}", which does not exist, ` +
        `and no session of that name has been seen in a directory that does. ` +
        `Run \`pai project health\` to find where it went, then ` +
        `\`pai project move <slug> <new-path>\` to make the registry agree.`,
    );
    this.name = "ProjectRootMissingError";
  }
}

/**
 * The name a launched session carries: `--name` and `PAI_SESSION_NAME` must be
 * the same value. The configured env wins (it is what PAI itself exports); else
 * the curated name — `display_name` is often just the slug (`i052341`), so a
 * different-cased alias ("Home") beats it.
 */
export function sessionLabel(
  project: PaiProject,
  env: Record<string, string> = {},
): string {
  if (env.PAI_SESSION_NAME) return env.PAI_SESSION_NAME;
  // A human has already named a session in this directory — "Jobs Matthias"
  // for the folder "09 - Job Search". That name is what `pai <name>` resolves
  // against and what the operator expects the new tab to answer to, so it wins
  // over anything the registry derived (a folder basename like "09 - Job
  // Search", or a short alias like "broker" for AIBroker). The store pairs
  // names with the cwd each was renamed in, so matching is by directory.
  if (project.rootPath) {
    const named = persistentNameForDir(project.rootPath);
    if (named) return named;
  }
  if (project.displayName && project.displayName !== project.slug) return project.displayName;
  const alias = project.names.find((n) => n !== project.name && n.toLowerCase() === project.name.toLowerCase());
  return alias || project.name || project.displayName;
}

/**
 * The persistent name a human gave a session in this directory, if any.
 *
 * Read from `session-dir-names.json` (cwd → last human-given name), which is
 * seeded once from the legacy id-keyed stores and their backups and never
 * pruned. The old lookup joined `session-names.json` (id → name) with
 * `session-names-projects.json` (id → cwd); that died with the sessions: when
 * the last "Jobs Matthias" session ended its id was pruned, the folder fell
 * back to its basename, and a launch typed the fallback back into the store as
 * if it were a chosen name. Keying by directory decouples the name from any
 * session's life. Reads are best-effort — an unreadable store falls back to the
 * registry label rather than failing the launch.
 */
function persistentNameForDir(dir: string): string | null {
  try {
    return getPersistentNameForDir(dir) ?? null;
  } catch {
    return null;
  }
}

/**
 * The `claude …` part of a launch command; the one place a launch builds its
 * first input.
 *
 * With a work order the initial prompt is EXACTLY that single line. No `/Name`
 * line: `--name` already names the session, and Claude Code parses a prompt
 * starting with `/Name` as one slash command whose argument swallows the order,
 * so the order never ran. Without an order (plain open) `/Name` alone keeps the
 * tab + /resume label. Single line only: newlines split queued prompts.
 */
export function buildClaudeInvocation(
  project: PaiProject,
  effective: { flags?: string; env?: Record<string, string> },
  initialPrompt?: string,
): string {
  // `--name` must equal PAI_SESSION_NAME; buildClaudeInvocation reads the label
  // back out of env, so a caller-chosen name is written there before this runs.
  const label = sessionLabel(project, effective.env);
  const flags = effective.flags ?? "";
  const claudeFlags = flags.includes("--dangerously-skip-permissions")
    ? flags
    : `--dangerously-skip-permissions ${flags}`.trim();
  const order = initialPrompt?.replace(/[\r\n]+/g, " ").replace(/'/g, "").trim();
  const prompt = order
    ? shellEscape(order)
    : `$'/Name ${label.replace(/'/g, "")}'`;
  return withChannelFlag(`claude ${claudeFlags} --name ${shellEscape(label)} ${prompt}`);
}

export async function launchResolvedPaiProject(
  project: PaiProject,
  opts: {
    /**
     * What the session should do instead of resuming.
     *
     * Passed as the whole initial prompt (no `/Name` line), so it runs first. MUST be a single
     * line: Claude Code splits the initial-prompt argument on newlines and
     * treats each as a separate queued prompt, so an embedded newline silently
     * fragments the instruction into several.
     */
    initialPrompt?: string;
    /**
     * Name the launched session carries, instead of the project's own label —
     * what `aibroker launch webseiten --name "MDF - Webseiten"` does. The mail
     * ingress auto-launch uses it so the tab answers to the owner name its
     * delivery matching looks for, not to the curated alias.
     */
    sessionName?: string;
  } = {},
): Promise<{ itermSessionId: string; sessionId: string }> {
  const name = project.name;

  // Never type a `cd` into a terminal without knowing it can succeed.
  //
  // The command below is handed to a fresh iTerm2 tab as one `cd … && claude …`
  // string. If the `cd` fails the tab stays open on a bare shell, `claude` never
  // runs, and the readiness probe waits out its full 90s before reporting the
  // session "unreachable" — indistinguishable, from the outside, from a slow
  // start. On 2026-08-04 a renamed directory turned that into a terminal window
  // every fifteen minutes for nine hours.
  //
  // When the declared path is gone, the restore manifest is asked where the
  // session actually ran. That is not a guess: the 5-minute snapshot writes it
  // from observation, so it is the one record that follows a directory when it
  // is renamed. Launching from it recovers automatically, which is the whole
  // point — but the registry stays stale until somebody fixes it, so the log
  // says exactly what to run. Silent divergence is what produced this bug.
  let rootPath = project.rootPath;
  if (!rootPath || !existsSync(rootPath)) {
    const observed = lastSeenCwdForName(project.displayName || name);
    if (!observed) {
      const err = new ProjectRootMissingError(name, rootPath);
      log(`pai-projects: refusing to launch "${name}" — ${err.message}`);
      throw err;
    }
    log(
      `pai-projects: "${name}" is registered at "${rootPath}", which is gone; ` +
        `launching from the last observed directory "${observed}" instead. ` +
        `Make it permanent with: pai project move ${project.slug} ${JSON.stringify(observed)}`,
    );
    rootPath = observed;
  }

  // Registered = trusted: skip Claude's folder trust dialog (a dialog that
  // takes Enter as "No, exit").
  ensureProjectTrusted(rootPath);

  // Get effective config (project overrides global defaults)
  const effective = await getEffectiveConfig(name) ?? project.sessionConfig ?? {};

  const env = { ...(effective.env ?? {}) };
  // An explicit session name outranks the configured one too: it is what the
  // caller will look the session up by afterwards.
  if (opts.sessionName) env.PAI_SESSION_NAME = opts.sessionName;
  else env.PAI_SESSION_NAME ||= sessionLabel(project);

  // Build the shell command: export envs, cd, run claude
  const parts: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    parts.push(`export ${key}=${shellEscape(value)}`);
  }
  parts.push(`cd ${shellEscape(rootPath)}`);
  parts.push(buildClaudeInvocation(project, { ...effective, env }, opts.initialPrompt));

  const command = parts.join(" && ");
  const sessionId = `pai-${project.slug}-${Date.now()}`;

  log(
    `pai-projects: launching visual session for "${project.name}" ` +
    `in "${rootPath}" (command: ${command})`,
  );

  // Open new iTerm2 tab and run the command
  const itermSessionId = await createClaudeSession(command);
  if (!itermSessionId) {
    throw new Error(`Failed to create iTerm2 tab for project "${name}" (iTerm would not open one, or the new tab was not at a shell prompt and was closed untouched)`);
  }

  log(`pai-projects: opened iTerm2 session ${itermSessionId} for project "${project.name}"`);

  return { itermSessionId, sessionId };
}

/** Escape a string for safe use in a shell command. */
function shellEscape(s: string): string {
  if (/^[a-zA-Z0-9_./:=-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}
