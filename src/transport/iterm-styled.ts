/**
 * Attribute-aware read of an iTerm2 session via the iTerm2 Python API (the
 * JXA/AppleScript `text` is plain). Emits ANSI SGR (faint, bold, fg colour)
 * so inputLineIsGhost can tell Claude Code's dim ghost suggestion from typed
 * text. Needs the `iterm2` Python package and iTerm's Python API enabled;
 * interpreter from AIBROKER_ITERM_PYTHON, else `python3` on PATH. Any failure
 * resolves null ("cannot tell").
 */
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "../core/log.js";

export const ITERM_STYLED_PY = `
import sys
import iterm2

def sgr(st):
    codes = ["0"]
    if st.faint: codes.append("2")
    if st.bold: codes.append("1")
    if st.italic: codes.append("3")
    if st.underline: codes.append("4")
    if st.inverse: codes.append("7")
    c = st.fg_color
    if c.is_rgb:
        r = c.rgb
        codes.append("38;2;%d;%d;%d" % (int(r.red), int(r.green), int(r.blue)))
    elif c.is_standard:
        n = c.standard
        if n < 8: codes.append(str(30 + n))
        elif n < 16: codes.append(str(90 + n - 8))
        else: codes.append("38;5;%d" % n)
    return "\\x1b[" + ";".join(codes) + "m"

async def main(connection):
    sid = sys.argv[1]
    want = int(sys.argv[2])
    app = await iterm2.async_get_app(connection)
    session = app.get_session_by_id(sid)
    if session is None:
        sys.exit(2)
    info = await session.async_get_line_info()
    last = info.overflow + info.scrollback_buffer_height + info.mutable_area_height
    first = max(info.overflow, last - want)
    out = []
    for ln in await session.async_get_contents(first, last - first):
        line = ""
        cur = None
        for i, ch in enumerate(ln.string):
            st = ln.style_at(i)
            if st is None:
                continue
            key = sgr(st)
            if key != cur:
                line += key
                cur = key
            line += ch
        out.append(line.rstrip() + "\\x1b[0m")
    sys.stdout.write("\\n".join(out))

iterm2.run_until_complete(main, retry=False)
`;

export const ITERM_PY_MISSING =
  "iTerm styled read unavailable: no python3 with the iterm2 package (pip install iterm2 or set AIBROKER_ITERM_PYTHON)";

/** Probes the resolver needs; stubbed in tests. */
export interface PyProbes {
  env: Record<string, string | undefined>;
  loginShellPython: () => string | null;
  globDirs: () => string[];
  hasIterm2: (py: string) => boolean;
}

function realPyProbes(): PyProbes {
  return {
    env: process.env,
    loginShellPython: () => {
      const r = spawnSync("/bin/zsh", ["-lc", "command -v python3"], { encoding: "utf8", timeout: 5000 });
      const p = (r.stdout || "").trim().split("\n").pop() || "";
      return r.status === 0 && p.startsWith("/") ? p : null;
    },
    globDirs: () => {
      const home = homedir();
      const out: string[] = [join(home, ".pyenv", "shims", "python3")];
      const venvs = join(home, ".local", "share", "virtualenvs");
      try { for (const d of readdirSync(venvs)) out.push(join(venvs, d, "bin", "python3")); } catch { /* none */ }
      out.push("/opt/homebrew/bin/python3", "/usr/local/bin/python3");
      return out.filter((c) => existsSync(c));
    },
    hasIterm2: (py) => spawnSync(py, ["-c", "import iterm2"], { timeout: 8000, stdio: "ignore" }).status === 0,
  };
}

/** First interpreter that can import iterm2, or null. Explicit env wins unchecked. */
export function resolveItermPython(pr: PyProbes = realPyProbes()): string | null {
  const forced = pr.env.AIBROKER_ITERM_PYTHON;
  if (forced) return forced;
  const cands: string[] = [];
  const login = pr.loginShellPython();
  if (login) cands.push(login);
  for (const c of pr.globDirs()) if (!cands.includes(c)) cands.push(c);
  for (const c of cands) if (pr.hasIterm2(c)) return c;
  return null;
}

let cachedPy: string | null | undefined;
export function itermPython(): string | null {
  if (cachedPy === undefined) {
    cachedPy = resolveItermPython();
    if (!cachedPy) log(ITERM_PY_MISSING);
  }
  return cachedPy;
}
export function resetItermPythonCache(): void { cachedPy = undefined; }

const loggedErrors = new Set<string>();
/** Log the last non-empty stderr line once per distinct text. */
export function logItermStderr(err: string, say: (t: string) => void = log): void {
  const last = err.split("\n").map((l) => l.trim()).filter(Boolean).pop();
  if (!last || loggedErrors.has(last)) return;
  loggedErrors.add(last);
  say(`iTerm styled read failed: ${last}`);
}
export function resetItermErrorLog(): void { loggedErrors.clear(); }

export function captureItermStyled(id: string, lines = 60, timeoutMs = 8000): Promise<string | null> {
  return new Promise((resolve) => {
    const py = itermPython();
    if (!py) return resolve(null);
    let out = "";
    let err = "";
    let done = false;
    const finish = (v: string | null) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(py, ["-c", ITERM_STYLED_PY, id, String(lines)], { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { logItermStderr(String(e)); return finish(null); }
    const t = setTimeout(() => { child.kill(); finish(null); }, timeoutMs);
    child.stdout.on("data", (b) => { out += b; });
    child.stderr.on("data", (b) => { err += b; });
    child.on("error", (e) => { clearTimeout(t); logItermStderr(String(e)); finish(null); });
    child.on("close", (code) => {
      clearTimeout(t);
      if (code !== 0) logItermStderr(err);
      finish(code === 0 && out ? out : null);
    });
  });
}
