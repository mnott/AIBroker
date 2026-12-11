/**
 * daemon/todoist-reply.ts — answering on the task you were asked from.
 *
 * A task arriving here is often a question, not a work order, and until now the
 * answer went to a terminal the asker was not looking at. Filing from a watch
 * and reading the reply at a desk is not a channel; it is two half channels.
 *
 * So a session answers on the task itself. The comment carries the agent mark,
 * which `route()` already drops before anything else, so our own writes cannot
 * come back as instructions.
 *
 * Deliberately does NOT complete the task. Completion is the human saying done
 * — the same rule the receiver enforces on the way in — and a question whose
 * answer you have not read yet is not done. Left open, the task keeps its place
 * in the list with a comment indicator; completed, it vanishes from view and
 * the answer with it.
 */

import { AGENT_MARK } from "./todoist-webhook.js";
import { getAccessToken } from "./todoist-oauth.js";
import { log } from "../core/log.js";
import { audit } from "./audit.js";

export interface ReplyResult {
  commentId: string;
  taskId: string;
}

/** What a comment event needs from its parent task to be routable at all. */
export interface ParentTask {
  content: string;
  projectId: string;
  labels: string[];
  /**
   * The task's current due, when it has one. A resolved `reminder:fired` needs
   * `is_recurring` for the trigger test and the date for the claim record —
   * without them a reminder-dispatched run cannot be claimed, and its own
   * completion later reads as a fresh human tick.
   */
  due?: { date?: string; is_recurring?: boolean };
  /** True when the task (occurrence) has been completed. */
  checked?: boolean;
}

/**
 * Fetch the task a comment belongs to.
 *
 * A `note:added` payload carries `item_id` and the comment text and nothing
 * else — no project, no labels. Without them the security boundary cannot be
 * evaluated, so a comment is unroutable until its parent is resolved. This is
 * the lookup that makes replying-by-comment possible at all.
 */
export async function fetchParentTask(
  taskId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ParentTask> {
  const token = await getAccessToken();
  if (!token) throw new Error("no Todoist authorisation on file — run `aibroker todoist auth`");

  const res = await fetchImpl(`https://api.todoist.com/api/v1/tasks/${encodeURIComponent(taskId)}`, {
    headers: { authorization: `${token.token_type} ${token.access_token}` },
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`task lookup failed with ${res.status}: ${raw.slice(0, 200)}`);

  let t: { content?: string; project_id?: string; labels?: unknown[]; due?: ParentTask["due"]; checked?: boolean; completed_at?: string | null };
  try {
    t = JSON.parse(raw) as typeof t;
  } catch {
    throw new Error(`task lookup returned unparseable body: ${raw.slice(0, 200)}`);
  }
  return {
    content: t.content ?? "",
    projectId: t.project_id ?? "",
    labels: Array.isArray(t.labels) ? t.labels.map(String) : [],
    due: t.due,
    checked: t.checked === true || Boolean(t.completed_at),
  };
}

/**
 * Post a comment on a task as the agent.
 *
 * The mark is added here rather than trusted to callers: every path that can
 * write to Todoist has to be echo-safe, and "remember the prefix" is not a
 * safety mechanism.
 */
export async function replyToTask(
  taskId: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
  attempt = 1,
): Promise<ReplyResult> {
  const token = await getAccessToken();
  if (!token) {
    throw new Error("no Todoist authorisation on file — run `aibroker todoist auth`");
  }
  const body = text.trimStart().startsWith(AGENT_MARK) ? text : `${AGENT_MARK} ${text}`;

  // Same unified API v1 and the same OAuth token as every other path — reads
  // included. There is no second credential here, and a comment endpoint that
  // answers 401 error_code 477 therefore never means "the writer's token is a
  // different one": it means the account's grant is invalid or revoked.
  const res = await fetchImpl("https://api.todoist.com/api/v1/comments", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `${token.token_type} ${token.access_token}`,
    },
    body: JSON.stringify({ task_id: taskId, content: body }),
  });

  const raw = await res.text();
  if (res.status === 401) {
    // getAccessToken() already tried what it could — a token the server still
    // refuses after that is a dead grant, and reading "comment failed with
    // 401" sent two debugging sessions hunting for an endpoint or token-source
    // difference that did not exist (2026-11-19: three 477s on todoist_reply
    // while the audit showed refresh failing all morning with `invalid_grant
    // … reuse detected; tokens … revoked`). Name the cause and the remedy.
    const { forceRefreshAccessToken, loadToken } = await import("./todoist-oauth.js");
    const current = loadToken();
    const refreshed = await forceRefreshAccessToken(fetchImpl);
    // One retry only, same rule as setTaskLabel: a second 401 is the dead
    // grant speaking, and looping on it just hammers a revoked client.
    if (refreshed && attempt === 1) return replyToTask(taskId, text, fetchImpl, 2);
    throw new Error(
      `comment failed with 401 — the Todoist token is invalid or expired and ` +
      `${current?.refresh_token ? "could not be refreshed" : "cannot be refreshed (no refresh token on file)"}. ` +
      "Run `aibroker todoist auth`.",
    );
  }
  if (!res.ok) throw new Error(`comment failed with ${res.status}: ${raw.slice(0, 200)}`);

  let parsed: { id?: string };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    throw new Error(`comment returned unparseable body: ${raw.slice(0, 200)}`);
  }

  const result = { commentId: parsed.id ?? "?", taskId };
  audit({
    action: "todoist-reply", actor: "aibroker", target: `todoist:task:${taskId}`,
    outcome: "posted", body,
  });
  log(`todoist-reply: commented on ${taskId}`);
  return result;
}

/** Normalise a title the way a human comparing two list rows would. */
function sameTitle(a: string, b: string): boolean {
  const n = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  return n(a) === n(b);
}

/**
 * How many OPEN tasks in this project share a title.
 *
 * Two tasks called the same thing are indistinguishable in a list, so a reply
 * posted on one looks — to whoever is watching the other — exactly like being
 * ignored. That cost two full rounds today: comment routing was working
 * perfectly and the answers were landing on a sibling nobody was looking at.
 * Being ignored and being answered elsewhere must not look the same.
 *
 * Returns 1 in the ordinary case (this task alone) and 0 when it cannot tell —
 * a lookup failure must not invent a duplicate warning.
 */
export async function countTasksWithTitle(
  projectId: string,
  title: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const token = await getAccessToken();
  if (!token || !projectId || !title.trim()) return 0;

  const res = await fetchImpl(
    `https://api.todoist.com/api/v1/tasks?project_id=${encodeURIComponent(projectId)}`,
    { headers: { authorization: `${token.token_type} ${token.access_token}` } },
  );
  if (!res.ok) return 0;

  let body: unknown;
  try {
    body = JSON.parse(await res.text());
  } catch {
    return 0;
  }
  // This endpoint has returned both a bare array and a {results:[…]} envelope
  // across versions; accept either rather than silently counting zero.
  const list: unknown[] = Array.isArray(body)
    ? body
    : Array.isArray((body as { results?: unknown[] })?.results)
      ? (body as { results: unknown[] }).results
      : [];

  return list.filter((t) => {
    const c = (t as { content?: string })?.content;
    return typeof c === "string" && sameTitle(c, title);
  }).length;
}

/**
 * Create a task as the agent.
 *
 * A session that files a task into an ingress project is writing into its own
 * inbox: `item:added` fires, routing sends it straight back, and the session
 * receives its own note as a work order. That happened on 2026-08-01 — a
 * session probing due-date parsing created a dozen test tasks and was handed
 * every one of them back within seconds.
 *
 * The mark is applied here rather than trusted to the caller, for the same
 * reason it is on replies: "remember the prefix" is not a safety mechanism.
 * `route()` drops marked content before anything else, so a task created this
 * way cannot come back as an instruction.
 */
export async function createTask(
  content: string,
  opts: { projectId?: string; description?: string; dueString?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ taskId: string }> {
  const token = await getAccessToken();
  if (!token) throw new Error("no Todoist authorisation on file — run `aibroker todoist auth`");

  const marked = content.trimStart().startsWith(AGENT_MARK) ? content : `${AGENT_MARK} ${content}`;
  const res = await fetchImpl("https://api.todoist.com/api/v1/tasks", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `${token.token_type} ${token.access_token}`,
    },
    body: JSON.stringify({
      content: marked,
      project_id: opts.projectId,
      description: opts.description,
      due_string: opts.dueString,
    }),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`task create failed with ${res.status}: ${raw.slice(0, 200)}`);

  let parsed: { id?: string };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    throw new Error(`task create returned unparseable body: ${raw.slice(0, 200)}`);
  }
  audit({
    action: "todoist-task", actor: "aibroker", target: `todoist:project:${opts.projectId ?? "inbox"}`,
    outcome: "created", body: marked,
  });
  log(`todoist: created task ${parsed.id ?? "?"}`);
  return { taskId: parsed.id ?? "?" };
}

/**
 * Add or remove a label on a task.
 *
 * Used to CLAIM a trigger before dispatching it. Honouring another runner's
 * claim is only half an interlock: a path that dispatches and leaves the task
 * unclaimed lets the next poller see an advanced due date with no claim on it,
 * conclude the box was ticked, and dispatch the same work again.
 */
export async function setTaskLabel(
  taskId: string,
  label: string,
  present: boolean,
  fetchImpl: typeof fetch = fetch,
  attempt = 1,
): Promise<string[]> {
  const token = await getAccessToken();
  if (!token) throw new Error("no Todoist authorisation on file — run `aibroker todoist auth`");
  const auth = { authorization: `${token.token_type} ${token.access_token}` };

  const got = await fetchImpl(`https://api.todoist.com/api/v1/tasks/${encodeURIComponent(taskId)}`, { headers: auth });
  if (!got.ok) {
    const body = await got.text();
    // 401 with error_code 477 means the TOKEN is invalid or expired — it is not
    // throttling, whatever the retry_after suggests. Todoist's own guidance is
    // explicit: "do not wait and retry the same invalid or expired token."
    //
    // An earlier version of this did exactly that: slept for retry_after and
    // presented the same dead token again. It could only ever fail twice and
    // call it a flap. What actually helps is refreshing first — and where there
    // is no refresh token, nothing helps and the user must re-authorise, which
    // the error should say rather than leave to be inferred.
    if (got.status === 401 && attempt === 1) {
      // Force a refresh rather than going through getAccessToken(), which only
      // refreshes an EXPIRED token. A 401 says the token is invalid now, and a
      // token can be invalid well before its stated expiry — trusting the
      // stored expiry here would decline to refresh precisely when the server
      // has just told us it must.
      //
      // This MUST go through forceRefreshAccessToken(), not refreshAccessToken()
      // directly: a direct call skips the single-flight guard, and a forced
      // refresh racing the keeper presents the same rotating refresh token
      // twice. Todoist reads that as reuse and revokes the whole grant — which
      // is exactly how the 2026-10-26 15:51 outage started.
      const { forceRefreshAccessToken, loadToken } = await import("./todoist-oauth.js");
      const current = loadToken();
      const refreshed = await forceRefreshAccessToken(fetchImpl);
      if (refreshed) {
        return setTaskLabel(taskId, label, present, fetchImpl, 2);
      }
      throw new Error(
        `task lookup failed with 401 — the Todoist token is invalid or expired and ` +
        `${current?.refresh_token ? "could not be refreshed" : "cannot be refreshed (no refresh token on file)"}. ` +
        "Run `aibroker todoist auth`.",
      );
    }
    throw new Error(`task lookup failed with ${got.status}: ${body.slice(0, 120)}`);
  }
  const current = JSON.parse(await got.text()) as { labels?: unknown[] };
  const labels = Array.isArray(current.labels) ? current.labels.map(String) : [];

  const has = labels.some((l) => l.toLowerCase() === label.toLowerCase());
  if (has === present) return labels;
  const next = present
    ? [...labels, label]
    : labels.filter((l) => l.toLowerCase() !== label.toLowerCase());

  const res = await fetchImpl(`https://api.todoist.com/api/v1/tasks/${encodeURIComponent(taskId)}`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ labels: next }),
  });
  if (!res.ok) throw new Error(`label update failed with ${res.status}: ${(await res.text()).slice(0, 120)}`);
  return next;
}

/** The task's current due date, or undefined when it has none or cannot be read. */
export async function fetchTaskDue(
  taskId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  try {
    const token = await getAccessToken();
    if (!token) return undefined;
    const res = await fetchImpl(`https://api.todoist.com/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      headers: { authorization: `${token.token_type} ${token.access_token}` },
    });
    if (!res.ok) return undefined;
    const t = JSON.parse(await res.text()) as { due?: { date?: string } };
    return t.due?.date;
  } catch {
    // Unreadable is not "not completed" — the caller treats undefined as
    // "cannot tell" and allows the release rather than stranding a finished run.
    return undefined;
  }
}

/**
 * The task's title and web link, for a notification that identifies itself.
 *
 * A push saying "a reply was posted" is only marginally better than silence
 * when the tree holds hundreds of tasks: knowing something happened without
 * knowing where still means hunting. The url is what Todoist's own clients
 * open, so the notification is one tap from the conversation it announces.
 *
 * Never throws — a notification that cannot name its task still beats none.
 */
export async function fetchTaskBrief(
  taskId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ title?: string; url?: string; projectId?: string }> {
  try {
    const token = await getAccessToken();
    if (!token) return {};
    const res = await fetchImpl(`https://api.todoist.com/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      headers: { authorization: `${token.token_type} ${token.access_token}` },
    });
    if (!res.ok) return {};
    const t = JSON.parse(await res.text()) as { content?: string; url?: string; project_id?: string };
    return {
      title: t.content,
      url: t.url ?? `https://app.todoist.com/app/task/${taskId}`,
      projectId: t.project_id,
    };
  } catch {
    return {};
  }
}
