#!/usr/bin/env node
/**
 * operator-manage-token.mjs — UserPromptSubmit hook. Records that a HUMAN just
 * spoke to this session: ~/.aibroker/operator-prompts/<id>.json {at}, one file
 * per identity the daemon can see the session by (Claude session uuid, iTerm
 * pane uuid). No phrase matching: the agent understands what the operator
 * means, the daemon only needs proof that the operator said something to the
 * calling session in the last 10 minutes before it lets that session end,
 * pause or shorten a goal (see refuseAgentManage in src/daemon/manage.ts).
 *
 * Only `payload.prompt` is read, never tool output. A prompt that starts with
 * "[" ("[Session:X] …", "[Task…") or "<" (task notifications) came from an
 * agent or the machine and never counts; the operator channels ([PAILot],
 * [Whazaa], [Telex], each also ":voice") are stripped once and the rest is
 * checked. Multi-line prompts count. Prints nothing; the prompt goes through untouched.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", run);
setTimeout(run, 2_000).unref();

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

let done = false;
function run() {
  if (done) return;
  done = true;
  let payload = {};
  try { payload = JSON.parse(raw) ?? {}; } catch { /* not a hook payload */ }
  let prompt = String(payload.prompt ?? "");
  // The operator's own channels are typed into the input line as "[PAILot] …";
  // strip exactly one such prefix. Any other "[" prefix is agent/machine traffic.
  prompt = prompt.replace(/^\s*\[(?:PAILot|Whazaa|Telex)(?::(?:voice|meeting))?\]\s*/i, "");
  if (!prompt.trim() || /^\s*[[<]/.test(prompt)) process.exit(0);

  const iterm = (process.env.ITERM_SESSION_ID || process.env.TERM_SESSION_ID || "").split(":").pop();
  const ids = [payload.session_id, iterm].map((x) => slug(x ?? "")).filter(Boolean);
  if (!ids.length) process.exit(0);
  const dir = join(homedir(), ".aibroker", "operator-prompts");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const id of new Set(ids)) writeFileSync(join(dir, `${id}.json`), JSON.stringify({ at: Date.now() }), { mode: 0o600 });
  process.exit(0);
}
