/**
 * adapters/iterm/pane-open.ts — the `pane_open` IPC verb.
 *
 * A daemon-hosted Claude session cannot reach iTerm with its own osascript, so
 * PAI asks the daemon to open a worker pane (split or tab) next to the
 * session that hosts it. JXA ported from PAI's WORKER_SPLIT_SCRIPT: find the
 * session by uuid, split (or create a tab) with the command as the session's
 * start command, mark and name it, restore the operator's active selection.
 *
 * The osascript call is injectable (PaneRunner) so tests use a fake.
 */
import { execFile } from "node:child_process";
import { cleanChildEnv, stripItermPrefix } from "./core.js";

export interface PaneOpenParams {
  hostSession?: string;
  label?: string;
  cwd?: string;
  command?: string;
  split?: string;
  profile?: string;
  targetSession?: string;
  dir?: string;
}

export interface PaneRunResult { ok: boolean; stdout: string; stderr: string }
/** Runs a JXA script with argv (osascript -l JavaScript -e script ...argv). */
export type PaneRunner = (script: string, argv: string[]) => Promise<PaneRunResult>;

export type PaneOpenResult =
  | { ok: true; sessionId: string; tty: string }
  | { ok: false; error: string };

const FIND_SESSION = `function findSession(app, id) {
    function arr(f) { try { return f() || []; } catch (e) { return []; } }
    var ws = arr(function () { return app.windows(); });
    for (var i = 0; i < ws.length; i++) {
        if (!ws[i]) continue;
        var ts = arr(function () { return ws[i].tabs(); });
        for (var j = 0; j < ts.length; j++) {
            if (!ts[j]) continue;
            var ss = arr(function () { return ts[j].sessions(); });
            for (var k = 0; k < ss.length; k++) {
                try { if (ss[k] && ss[k].id() === id) return { w: ws[i], t: ts[j], s: ss[k], all: ss }; } catch (e) {}
            }
        }
    }
    return null;
}`;

/** argv: [targetId, command, profile, mode ("v"|"h"|"tab"), title]. Output: "<uuid>\t<tty>" | "notrunning" | "notfound". */
export const PANE_OPEN_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var targetID = argv[0], cmd = argv[1], profileName = argv[2], mode = argv[3], title = argv[4] || "";
    var app = Application("iTerm2");
    if (!app.running()) return "notrunning";
    var f = findSession(app, targetID);
    if (!f) return "notfound";
    var prevTab = null, prevSess = null;
    try { prevTab = f.w.currentTab(); prevSess = prevTab.currentSession(); } catch (e) {}
    var newS;
    if (mode === "tab") {
        var tab = profileName === ""
            ? f.w.createTabWithDefaultProfile({ command: cmd })
            : f.w.createTabWithProfile(profileName, { command: cmd });
        newS = tab.currentSession();
    } else if (mode === "h") {
        newS = profileName === ""
            ? f.s.splitHorizontallyWithDefaultProfile({ command: cmd })
            : f.s.splitHorizontally({ withProfile: profileName, command: cmd });
    } else {
        newS = profileName === ""
            ? f.s.splitVerticallyWithDefaultProfile({ command: cmd })
            : f.s.splitVertically({ withProfile: profileName, command: cmd });
    }
    try { newS.setVariable({ named: "user.paiWorkerPane", to: "1" }); } catch (e) {}
    if (title) { try { newS.name = title; } catch (e) {} }
    try {
        if (prevTab && f.w.currentTab().id() !== prevTab.id()) prevTab.select();
        if (prevSess && prevTab.currentSession().id() !== prevSess.id()) prevSess.select();
    } catch (e) {}
    var tty = "";
    try { tty = newS.tty(); } catch (e) {}
    return newS.id() + "\\t" + tty;
}`;

const defaultRunner: PaneRunner = (script, argv) =>
  new Promise((resolve) => {
    if (process.platform !== "darwin") {
      resolve({ ok: false, stdout: "", stderr: "iTerm2 is only available on macOS" });
      return;
    }
    execFile(
      "osascript",
      ["-l", "JavaScript", "-e", script, ...argv],
      { env: cleanChildEnv(), timeout: 20_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout ?? "").trim(),
          stderr: String(stderr || (err ? err.message : "")).trim(),
        });
      },
    );
  });

/** Swappable for tests. */
export const _paneInternal: { runner: PaneRunner } = { runner: defaultRunner };

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export async function paneOpen(p: PaneOpenParams, runner: PaneRunner = _paneInternal.runner): Promise<PaneOpenResult> {
  const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const host = stripItermPrefix(str(p.hostSession));
  const command = str(p.command);
  if (!host) return { ok: false, error: "pane_open: hostSession is required" };
  if (!command) return { ok: false, error: "pane_open: command is required" };
  const split = str(p.split);
  if (split !== "vertical" && split !== "tab") {
    return { ok: false, error: `pane_open: split must be "vertical" or "tab" (got ${JSON.stringify(p.split ?? null)})` };
  }
  const dir = str(p.dir);
  if (dir && dir !== "v" && dir !== "h") return { ok: false, error: `pane_open: dir must be "v" or "h"` };
  const target = stripItermPrefix(str(p.targetSession)) || host;
  const cwd = str(p.cwd);
  const line = cwd ? `cd ${shq(cwd)} && ${command}` : command;
  const mode = split === "tab" ? "tab" : dir === "h" ? "h" : "v";

  const r = await runner(PANE_OPEN_SCRIPT, [target, line, str(p.profile), mode, str(p.label)]);
  if (!r.ok) return { ok: false, error: r.stderr || "osascript failed" };
  if (r.stdout === "notrunning") return { ok: false, error: "iTerm2 is not running" };
  if (r.stdout === "notfound") return { ok: false, error: `iTerm2 session ${target} not found` };
  const [sessionId, tty = ""] = r.stdout.split("\t");
  if (!sessionId) return { ok: false, error: `pane_open: unexpected osascript output: ${r.stdout.slice(0, 200)}` };
  return { ok: true, sessionId, tty };
}
