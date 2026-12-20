/**
 * Attribute-aware read of an iTerm2 session via the iTerm2 Python API (the
 * JXA/AppleScript `text` is plain). Emits ANSI SGR (faint, bold, fg colour)
 * so inputLineIsGhost can tell Claude Code's dim ghost suggestion from typed
 * text. Needs the `iterm2` Python package and iTerm's Python API enabled;
 * interpreter from AIBROKER_ITERM_PYTHON, else `python3` on PATH. Any failure
 * resolves null ("cannot tell").
 */
import { spawn } from "node:child_process";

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

export function captureItermStyled(id: string, lines = 60, timeoutMs = 8000): Promise<string | null> {
  return new Promise((resolve) => {
    const py = process.env.AIBROKER_ITERM_PYTHON || "python3";
    let out = "";
    let done = false;
    const finish = (v: string | null) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(py, ["-c", ITERM_STYLED_PY, id, String(lines)], { stdio: ["ignore", "pipe", "ignore"] });
    } catch { return finish(null); }
    const t = setTimeout(() => { child.kill(); finish(null); }, timeoutMs);
    child.stdout.on("data", (b) => { out += b; });
    child.on("error", () => { clearTimeout(t); finish(null); });
    child.on("close", (code) => { clearTimeout(t); finish(code === 0 && out ? out : null); });
  });
}
