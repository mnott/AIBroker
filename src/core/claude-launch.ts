/**
 * The one place an interactive `claude` command line gets the AIBroker channel
 * flag, so the MCP server can push mail into the session as channel events.
 *
 * The flag is variadic in claude: it has to come after every positional (the
 * initial prompt) and be followed by nothing but another --flag, so it always
 * goes at the very END of the argv / command line. Headless runs (-p/--print)
 * never get it, and it is never added twice.
 *
 * Claude Code answers the flag with a startup dialog ("WARNING: Loading
 * development channels" — "I am using this for local development" / "Exit").
 * The default (first) option is the confirm one, so a single Enter accepts it;
 * `acceptDevChannelsDialog` does that deterministically by watching the screen.
 */

export const CHANNEL_FLAG = "--dangerously-load-development-channels";
export const CHANNEL_ARGS = [CHANNEL_FLAG, "server:aibroker"];

const HEADLESS = /(^|\s)(-p|--print)(\s|$)/;

/** argv after the claude binary, plus the channel flag — unless headless or already present. */
export function withChannelArgs(args: string[]): string[] {
  if (args.some((a) => a === "-p" || a === "--print" || a === CHANNEL_FLAG || a.startsWith(`${CHANNEL_FLAG}=`))) return args;
  return [...args, ...CHANNEL_ARGS];
}

/**
 * A shell command line whose LAST command is an interactive `claude …` start
 * (`cd x && claude --name y $'/Name y'`), plus the channel flag at the end.
 * Lines that are not a claude start, headless, or already flagged pass through.
 */
export function withChannelFlag(commandLine: string): string {
  const line = commandLine.trimEnd();
  const last = line.split("&&").pop() ?? "";
  if (!/^\s*claude(\s|$)/.test(last)) return commandLine;
  if (/^\s*claude\s+attach(\s|$)/.test(last)) return commandLine;
  if (HEADLESS.test(last) || last.includes(CHANNEL_FLAG)) return commandLine;
  return `${line} ${CHANNEL_ARGS.join(" ")}`;
}

/** True when the frame shows the development-channels confirmation dialog. */
export function hasDevChannelsDialog(frame: string): boolean {
  return /Loading development channels/.test(frame) && /I am using this for local development/.test(frame);
}

/**
 * Poll the pane for the dev-channels dialog and confirm it with Enter. Returns
 * true when it was answered, false when it never appeared (or Claude reached
 * its prompt first) within `timeoutMs`.
 */
export async function acceptDevChannelsDialog(
  io: { read: () => Promise<string | null>; enter: () => Promise<unknown>; sleep?: (ms: number) => Promise<void> },
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const { timeoutMs = 30_000, intervalMs = 500 } = opts;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref?.(); }));
  for (let waited = 0; waited <= timeoutMs; waited += intervalMs) {
    const frame = await io.read();
    if (frame && hasDevChannelsDialog(frame)) {
      await io.enter();
      return true;
    }
    await sleep(intervalMs);
  }
  return false;
}
