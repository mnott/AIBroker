/**
 * core/session-match.ts — one place that decides which session a name means.
 *
 * There were three. `dispatch` compared PAI project names against session
 * labels exactly; `send_to_session` did a ranked substring search; PAILot was
 * handed an id and never resolved anything. Different rules, different edge
 * cases, each fixed on its own — so `task-bus` failed to match a session
 * named `Task Bus` in the first while the second would have found it, and
 * the miss did not fail, it spawned a duplicate tab with none of the context.
 *
 * Matching is ranked rather than first-past-the-post, and two properties are
 * load-bearing:
 *
 * SEPARATORS ARE NOT SIGNIFICANT. Aliases are written machine-style and
 * sessions are named by a human; hyphen, underscore and whitespace all fold.
 *
 * A CALLER'S PREFERENCE OUTRANKS EXACTNESS. `send_to_session` prefers a live
 * Claude session over a shell, and must: every ended session leaves a shell tab
 * behind, and addressing "Clickr" after that session ended once matched the
 * leftover shell sitting in ~/dev/ai/clickr — where the message was executed
 * rather than read. An exact match against a shell must lose to a fuzzy match
 * against something that can actually receive.
 */

export interface SessionCandidate {
  id: string;
  name: string;
  paiName?: string | null;
  /**
   * Measured "a Claude process owns this tty" (ps scan), undefined when the
   * measurement could not be made. `prefer` rankings use it to keep a live
   * holder of a name ahead of a same-name shell tab.
   */
  isClaude?: boolean;
  /**
   * The name `sessions`/`aibroker_sessions` displays for this row: the chosen
   * name decorated with its cwd project ("Archiware (Chenarlier)"), else the
   * tab title. Matching it lets a target typed exactly as the list shows it
   * resolve; without it the parenthetical is no part of any name the matcher
   * knows, and a copy-paste from the list reports "not found" (live 2026-10-26).
   */
  displayLabel?: string | null;
  /** Working directory, for cwdMatches-style preference. */
  cwd?: string | null;
}

/** How a name was matched, weakest last. Reported so a fuzzy hit is visible. */
export type MatchKind = "exact" | "normalised" | "substring";

const KIND_RANK: Record<MatchKind, number> = { exact: 3, normalised: 2, substring: 1 };

/**
 * Which session a caller is really in, given what it claims and where it is.
 *
 * A caller announces itself with `ITERM_SESSION_ID`, which is an environment
 * variable and therefore inherited, copied and outlived. When it names a pane
 * that no longer exists, acting on it is worse than failing: a name written
 * against a dead id lands in the store, matches no enumeration ever again, and
 * leaves the real pane anonymous — so the operator renames, sees nothing
 * change, and renames again.
 *
 * The tty is the corrective. It says where the process is attached now, iTerm
 * reports it per session, and the two can therefore be reconciled. A live claim
 * still wins, because a caller that knows its own id is the best evidence there
 * is; the tty only decides when the claim has already been proved false.
 */
export function resolveCallerSession(
  claimedId: string | undefined,
  callerTty: string | undefined,
  live: { id: string; tty?: string | null }[],
): string | undefined {
  if (claimedId && live.some((s) => s.id === claimedId)) return claimedId;
  const byTty = callerTty ? live.find((s) => s.tty === callerTty)?.id : undefined;
  return byTty ?? claimedId;
}

/** The name a human would call this session. */
export function labelOf(s: SessionCandidate): string {
  return s.paiName ?? s.name;
}

/**
 * Fold the written forms of one name onto common ground.
 *
 * A terminal title is decorated by whoever drew it — a spinner glyph while the
 * session is busy, the process in brackets after it — and none of that is part
 * of the name. Leaving it in matters only when the label IS the title, which is
 * exactly the case that goes wrong: an unregistered session falls back to its
 * title, `✳ Example Project (node)` fails to equal `Example Project`, and the
 * caller concludes nothing is running and opens a second one.
 *
 * Stripping is confined to those two decorations. Anything more eager would
 * start folding real names together, and a wrong match here does not spawn a
 * duplicate — it delivers work to the wrong session.
 */
export function normaliseLabel(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s*\((?:node|claude|-?[a-z]*sh|python\d*|bash)\)\s*$/i, "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[\s_-]+/g, " ")
    .trim();
}

export interface MatchOptions {
  /** Which strategies to try. Default: exact and normalised, never substring. */
  kinds?: MatchKind[];
  /**
   * Extra score per session, dominating match quality.
   *
   * Use for "this one can actually receive a message". Returning 1 for a live
   * Claude session and 0 for a shell reproduces the ranking send_to_session
   * needs, where a substring hit on a live session beats an exact hit on a
   * dead tab.
   */
  prefer?: (s: SessionCandidate) => number | Promise<number>;
}

export interface MatchHit {
  session: SessionCandidate;
  label: string;
  kind: MatchKind;
  score: number;
  /** True when the reference matched this row's display label rather than its plain name. */
  viaDisplay?: boolean;
}

/**
 * EVERY session the references resolve to, best first.
 *
 * A name is not a promise only one tab ever carries it. On 2026-09-26 a second
 * tab registered a name a live session already held, and the single-hit
 * resolver handed back the newcomer — which later sat at a shell while the real
 * session was never asked. Callers that are about to deliver probe the whole
 * list and take the first one that answers; matchSession() below remains the
 * "just give me one" read.
 */
/** How `label` matches any of `refs`, best kind found; null when none does. */
function matchKind(label: string, refs: { raw: string; norm: string }[], kinds: MatchKind[]): MatchKind | null {
  const lower = label.toLowerCase();
  const norm = normaliseLabel(label);
  let kind: MatchKind | null = null;
  for (const ref of refs) {
    if (kinds.includes("exact") && lower === ref.raw) return "exact";
    if (kinds.includes("normalised") && norm === ref.norm) kind = kind ?? "normalised";
    if (kinds.includes("substring") && (lower.includes(ref.raw) || norm.includes(ref.norm))) {
      kind = kind ?? "substring";
    }
  }
  return kind;
}

export async function matchAllSessions(
  references: string[],
  sessions: SessionCandidate[],
  opts: MatchOptions = {},
): Promise<MatchHit[]> {
  const kinds = opts.kinds ?? ["exact", "normalised"];
  const prefer = opts.prefer ?? (() => 0);

  const refs = references.filter(Boolean).map((r) => ({ raw: r.toLowerCase(), norm: normaliseLabel(r) }));
  if (refs.length === 0) return [];

  const hits: MatchHit[] = [];

  for (const s of sessions) {
    const pref = await prefer(s);
    const label = labelOf(s);
    // The display label is a second label for the same row, tried only when the
    // plain name did not match: a session named "Archiware" shown as
    // "Archiware (Chenarlier)" must still resolve by its plain name first, and
    // a reference matching only the display form is a hit worth reporting as
    // such (viaDisplay) so a caller can see it was the list's form that matched.
    const plain = matchKind(label, refs, kinds);
    const viaDisplay = plain === null && Boolean(s.displayLabel) && s.displayLabel !== label;
    const kind = plain ?? (viaDisplay ? matchKind(s.displayLabel!, refs, kinds) : null);
    if (!kind) continue;

    // Preference dominates: 100 leaves room for every match kind beneath it.
    hits.push({ session: s, label, kind, score: pref * 100 + KIND_RANK[kind], viaDisplay });
  }

  // Stable descending: equal scores keep enumeration order, which is what the
  // single-hit resolver did before this existed.
  return hits.sort((a, b) => b.score - a.score);
}

/**
 * Resolve any of `references` to a session.
 *
 * Substring is opt-in for a reason: a project called `sl` would otherwise match
 * every session whose title happens to contain those letters, and for dispatch
 * a wrong match spawns nothing and delivers to the wrong place instead.
 */
export async function matchSession(
  references: string[],
  sessions: SessionCandidate[],
  opts: MatchOptions = {},
): Promise<MatchHit | null> {
  const best = (await matchAllSessions(references, sessions, opts))[0];
  return best ?? null;
}

/** Last path segment of a working directory — the project a session is in. */
export function cwdProject(cwd: string | null | undefined): string | null {
  if (!cwd) return null;
  const seg = cwd.replace(/\/+$/, "").split("/").pop();
  return seg || null;
}

/**
 * The name to show for a session: its chosen name, plus the project of its
 * working directory when that is a different thing. A session named "PAI" that
 * runs in a CaseLeaf checkout reads "PAI (CaseLeaf)", so the disagreement is
 * visible instead of being resolved silently in someone's favour.
 */
/**
 * A directory's project name as a human titles it: `chenarlier` → `Chenarlier`.
 *
 * The parenthetical is a title, not a path: lowercase, hyphen- and
 * underscore-separated directory names read as shouty inside the name
 * ("Archiware (chenarlier)"), and a caller copying the list verbatim then
 * targets a name no matcher recognises case-insensitively against the session
 * it came from.
 */
export function projectTitle(project: string): string {
  return project
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function displayName(name: string, cwd: string | null | undefined): string {
  const project = cwdProject(cwd);
  if (!project || normaliseLabel(project) === normaliseLabel(name)) return name;
  return `${name} (${projectTitle(project)})`;
}

/** True when a reference names the project the session's cwd is in. */
export function cwdMatches(reference: string, cwd: string | null | undefined): boolean {
  const project = cwdProject(cwd);
  return !!project && normaliseLabel(project) === normaliseLabel(reference);
}

/**
 * A session must never be its own recipient: the message would come back into
 * the sender's own mailbox and read as a reply from someone else.
 */
export function selfSendError(senderId: string | undefined, targetId: string, senderName: string, targetName: string): string | null {
  if (!senderId || senderId !== targetId) return null;
  return `Refused: sender "${senderName}" and target "${targetName}" are the same session (${targetId.slice(0, 8)}). A session cannot send to itself.`;
}

/** The one live session whose cwd equals `cwd` exactly (trailing slashes ignored); undefined when none or several. */
export function sessionByCwd(cwd: string | undefined, live: { id: string; cwd?: string | null }[]): string | undefined {
  const norm = (c: string) => c.replace(/\/+$/, "");
  if (!cwd) return undefined;
  const hits = live.filter((s) => s.cwd && norm(s.cwd) === norm(cwd));
  return hits.length === 1 ? hits[0].id : undefined;
}
