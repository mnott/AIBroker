/**
 * daemon/obsidian-chat.ts — Obsidian side pane as an ingress route.
 *
 * A question typed in the pane reaches a session as `[Obsidian:<vault>] <text>`;
 * the session answers with the `obsidian_send` MCP tool, which appends to the
 * same file the pane renders: `<vaultPath>/_chat/<YYYY-MM-DD>.md`, one
 * `### HH:MM <who>` heading per entry. The file is the thread.
 *
 * Vault paths come from `obsidian.vaults: {<name>: <absolute path>}` in
 * ~/.aibroker/config.json.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";

export const DEFAULT_CONFIG_PATH = join(homedir(), ".aibroker", "config.json");

export function obsidianPrefix(vault: string): string {
  return `[Obsidian:${vault}]`;
}

export function loadVaults(path: string = DEFAULT_CONFIG_PATH): Record<string, string> {
  try {
    const cfg = JSON.parse(readFileSync(path, "utf8")) as { obsidian?: { vaults?: Record<string, unknown> } };
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(cfg.obsidian?.vaults ?? {})) {
      if (typeof v === "string" && isAbsolute(v)) out[k] = v;
    }
    return out;
  } catch { return {}; }
}

export function vaultPath(vault: string, vaults: Record<string, string> = loadVaults()): string {
  const p = Object.hasOwn(vaults, vault) ? vaults[vault] : undefined;
  if (!p) {
    const known = Object.keys(vaults);
    throw new Error(`Unknown Obsidian vault "${vault}". Configure obsidian.vaults in ~/.aibroker/config.json (known: ${known.join(", ") || "none"}).`);
  }
  return p;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Append one entry to the vault's chat file of the day; returns the file path. */
export function appendChat(vaultDir: string, who: string, text: string, now: Date = new Date()): string {
  const dir = join(vaultDir, "_chat");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.md`);
  const entry = `### ${pad(now.getHours())}:${pad(now.getMinutes())} ${who}\n\n${text.replace(/\n+$/, "")}\n\n`;
  // one appendFileSync call = one O_APPEND write, so concurrent entries do not interleave
  appendFileSync(file, entry, { flag: "a" });
  return file;
}

export interface AskDeps {
  vaults: () => Record<string, string>;
  /** typed into the session: the `send` CLI path */
  send: (session: string, message: string) => Promise<number>;
  readFile: (p: string) => string;
  readStdin: () => Promise<string>;
  out: (line: string) => void;
  now: () => Date;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** `aibroker obsidian ask --vault V --session S (--text-file F | stdin)`. Returns the exit code. */
export async function obsidianAsk(args: string[], deps: AskDeps): Promise<number> {
  const vault = flag(args, "--vault");
  const session = flag(args, "--session");
  const file = flag(args, "--text-file");
  if (!vault || !session) {
    console.error("Usage: aibroker obsidian ask --vault <name> --session <session> [--text-file <file>]   (or text on stdin)");
    return 1;
  }
  let dir: string;
  try { dir = vaultPath(vault, deps.vaults()); } catch (e) { console.error((e as Error).message); return 1; }
  const text = (file ? deps.readFile(file) : await deps.readStdin()).replace(/\n+$/, "");
  if (!text.trim()) { console.error("Nothing to send: empty text."); return 1; }
  const typed = `${obsidianPrefix(vault)} ${text}`;
  appendChat(dir, "you", text, deps.now());
  const code = await deps.send(session, typed);
  if (code === 0) deps.out(typed);
  return code;
}

export async function runObsidian(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub !== "ask") {
    console.error("Usage: aibroker obsidian ask --vault <name> --session <session> [--text-file <file>]");
    process.exit(1);
  }
  const { send } = await import("./send-cli.js");
  const { WatcherClient } = await import("../ipc/client.js");
  const { DAEMON_SOCKET_PATH } = await import("./index.js");
  const stdin = async () => {
    if (process.stdin.isTTY) return "";
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks).toString("utf-8");
  };
  const code = await obsidianAsk(rest, {
    vaults: () => loadVaults(),
    send: (session, message) => send([session, message], {
      call: (m, p) => new WatcherClient(DAEMON_SOCKET_PATH).call_raw(m, p) as Promise<Record<string, unknown>>,
      readStdin: stdin,
      out: () => {},
    }),
    readFile: (p) => readFileSync(p, "utf8"),
    readStdin: stdin,
    out: (l) => console.log(l),
    now: () => new Date(),
  });
  if (code !== 0) process.exit(code);
}
