/**
 * claude-trust.ts — pre-accept Claude Code's folder trust dialog for a project
 * the operator registered (registering = trusting). Without it a launch dies on
 * "Is this a project you created or one you trust?".
 *
 * Only projects[<abs path>].hasTrustDialogAccepted is set; every other key and
 * project is preserved. Atomic (temp + rename). An unparseable file is never
 * written: the launch proceeds untrusted.
 */
import { existsSync, readFileSync, renameSync, writeFileSync, statSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { log } from "./log.js";

export function ensureProjectTrusted(
  projectPath: string,
  file = join(homedir(), ".claude.json"),
): boolean {
  try {
    if (!existsSync(file)) return false;
    const data = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not an object");
    const key = resolve(projectPath);
    const projects = (data.projects && typeof data.projects === "object" ? data.projects : {}) as Record<string, Record<string, unknown>>;
    const entry = projects[key] && typeof projects[key] === "object" ? projects[key] : {};
    if (entry.hasTrustDialogAccepted === true) return true;
    projects[key] = { ...entry, hasTrustDialogAccepted: true };
    data.projects = projects;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    try { chmodSync(tmp, statSync(file).mode & 0o777); } catch { /* keep default */ }
    renameSync(tmp, file);
    log(`claude-trust: trusted ${key}`);
    return true;
  } catch (err) {
    log(`claude-trust: not writing ${file} (${err instanceof Error ? err.message : String(err)}); launching anyway`);
    return false;
  }
}
