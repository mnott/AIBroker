/**
 * daemon/obsidian-chat.ts — Obsidian as an ingress route.
 *
 * A vault side pane asks a session via `aibroker obsidian ask`; the question is
 * logged to `<vault>/_chat/<date>.md` and typed into the session as
 * `[Obsidian:<vault>] <text>`. The session answers with the `obsidian_send`
 * MCP tool, which appends its reply to the same file.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { WatcherClient } from "../ipc/client.js";
import { DAEMON_SOCKET_PATH } from "./index.js";
import { send, type SendDeps } from "./send-cli.js";

export function obsidianPrefix(vault: string): string {
  return `[Obsidian:${vault}]`;
}

export function loadVaults(path = join(homedir(), ".aibroker", "config.json")): Record<string, string> {
  if (!existsSync(path)) return {};
  let raw: any;
  try { raw = JSON.parse(readFileSync(path, "utf-8")); } catch { return {}; }
  const vaults = raw?.obsidian?.vaults;
  const out: Record<string, string> = {};
  if (!vaults || typeof vaults !== "object") return out;
  for (const [name, p] of Object.entries(vaults)) {
    if (typeof p === "string" && isAbsolute(p)) out[name] = p;
  }
  return out;
}

export function vaultPath(vault: string, vaults: Record<string, string>): string {
  if (!Object.hasOwn(vaults, vault)) {
    const known = Object.keys(vaults);
    throw new Error(
      `Unknown Obsidian vault "${vault}" — add it under obsidian.vaults in ~/.aibroker/config.json (known: ${known.length ? known.join(", ") : "none"})`,
    );
  }
  return vaults[vault];
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Append one chat entry in a single write; returns the day file. */
export function appendChat(vaultDir: string, who: string, text: string, now = new Date()): string {
  const dir = join(vaultDir, "_chat");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.md`);
  appendFileSync(file, `### ${pad(now.getHours())}:${pad(now.getMinutes())} ${who}\n\n${text.replace(/\n+$/, "")}\n\n`);
  return file;
}

export interface ObsidianDeps extends SendDeps {
  vaults: Record<string, string>;
  send: (args: string[], deps: SendDeps) => Promise<number>;
  now?: () => Date;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** `aibroker obsidian ask --vault V --session S [--text-file F]`. Returns the exit code. */
export async function obsidianAsk(args: string[], deps: ObsidianDeps): Promise<number> {
  const vault = flag(args, "--vault");
  const session = flag(args, "--session");
  if (!vault || !session) {
    console.error("Usage: aibroker obsidian ask --vault <name> --session <name> [--text-file <file>]   (text on stdin otherwise)");
    return 1;
  }
  let dir: string;
  try { dir = vaultPath(vault, deps.vaults); } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const file = flag(args, "--text-file");
  const text = (file ? readFileSync(file, "utf-8") : await deps.readStdin()).replace(/\n+$/, "");
  if (!text.trim()) {
    console.error("Nothing to ask: the text is empty.");
    return 1;
  }
  appendChat(dir, "you", text, deps.now?.());
  const typed = `${obsidianPrefix(vault)} ${text}`;
  const quiet: SendDeps = { ...deps, out: () => {} };
  const code = await deps.send([session, typed], quiet);
  if (code === 0) deps.out(typed);
  return code;
}

export async function runObsidian(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub !== "ask") {
    console.error("Usage: aibroker obsidian ask --vault <name> --session <name> [--text-file <file>]");
    process.exit(1);
  }
  const code = await obsidianAsk(rest, {
    vaults: loadVaults(),
    send,
    call: (method, params) => new WatcherClient(DAEMON_SOCKET_PATH).call_raw(method, params) as Promise<Record<string, unknown>>,
    readStdin: async () => {
      if (process.stdin.isTTY) return "";
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(Buffer.from(c));
      return Buffer.concat(chunks).toString("utf-8");
    },
    out: (l) => console.log(l),
  });
  if (code !== 0) process.exit(code);
}
