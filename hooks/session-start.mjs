#!/usr/bin/env node
/**
 * session-start.mjs — SessionStart: tell the daemon which terminal this Claude
 * session now runs in, so the session registry (listing, session=self) drops
 * the pane's previous occupant. The terminal is found by the tty of the Claude
 * process (our parent), never by a title. Silent and bounded: a failure here
 * must not hold up the session.
 */
import net from "node:net";
import { execFileSync } from "node:child_process";

const SOCKET = "/tmp/aibroker.sock";

const raw = await new Promise((resolve) => {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (buf += d));
  process.stdin.on("end", () => resolve(buf));
  setTimeout(() => resolve(buf), 2_000);
});
let payload = {};
try { payload = JSON.parse(raw); } catch { process.exit(0); }
const claudeSessionId = payload.session_id;
if (!claudeSessionId) process.exit(0);

let tty = "";
try { tty = execFileSync("ps", ["-o", "tty=", "-p", String(process.ppid)], { encoding: "utf8" }).trim(); } catch { process.exit(0); }
if (!tty || tty === "??") process.exit(0);

const sock = net.connect(SOCKET);
sock.on("connect", () => sock.write(JSON.stringify({ method: "session_start", params: { claudeSessionId, cwd: payload.cwd, tty } }) + "\n"));
sock.on("data", () => { try { sock.end(); } catch {} process.exit(0); });
sock.on("error", () => process.exit(0));
setTimeout(() => process.exit(0), 4_000);
