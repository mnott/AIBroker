/**
 * daemon/todoist-webhook.ts — Todoist as an inbound channel.
 *
 * File a task from a phone or a watch and it reaches the session that owns the
 * project, without a poller. Todoist pushes; the daemon routes it to `dispatch`.
 *
 * ── Why webhooks rather than polling ────────────────────────────────────────
 *
 * Polling forces a choice between latency and cost, and gets both wrong. The
 * decisive detail is that `reminder:fired` is a webhook event: a task with a
 * reminder pushes AT the reminder time. Due dates do NOT push — a task merely
 * becoming due fires nothing — so scheduling is expressed as a reminder, and
 * "run the sweep at 09:00" needs no timer anywhere in this system.
 *
 * ── This is an execution ingress, so it is deliberately narrow ──────────────
 *
 * A task arriving here becomes an instruction a session acts on with the
 * user's full rights. Todoist's own payload documents that `initiator` "may be
 * the same user indicated in user_id OR A COLLABORATOR FROM A SHARED PROJECT",
 * which is precisely the exposure: without a boundary, anyone on any shared
 * project has a path to this machine. Hence:
 *
 *   - Only tasks under a configured ingress project (or its children) are
 *     considered. Everything else is acknowledged and dropped.
 *   - Every request must carry a valid HMAC signature.
 *   - Everything — accepted, ignored, refused — goes through the audit trail.
 *
 * ── Echo loops ──────────────────────────────────────────────────────────────
 *
 * `note:added` is an event, so an agent commenting on a task triggers a webhook
 * that could route back to an agent that comments again. `initiator` cannot
 * break the cycle: when agents act as the user, the initiator IS the user. Our
 * own writes are therefore marked, and marked content is ignored on the way in.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../core/log.js";
import { audit } from "./audit.js";
import { handleOAuthCallback } from "./todoist-oauth.js";
import { handleA2A, a2aConfigured, type A2AContext } from "../a2a/server.js";
import { funnelHostname } from "./funnel-watchdog.js";
import {
  queuePendingEvent, removePendingEvent, bumpPendingEvent, listPendingEvents,
  PENDING_MAX_AGE_MS, type PendingEvent,
} from "./todoist-pending.js";
import { isPaused } from "./todoist-pause.js";
import { OPERATOR_LABEL, isOperatorOwned } from "./todoist-labels.js";

const __a2a_dirname = dirname(fileURLToPath(import.meta.url));
function a2aPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(__a2a_dirname, "..", "..", "package.json"), "utf-8"));
    return pkg.version ?? "unknown";
  } catch { return "unknown"; }
}

/**
 * Deliver framed A2A text to a session's mailbox — the same two-hop pattern
 * deliverBatch() below uses for message-mode inbound routes, written again
 * here rather than imported because that function is not exported and this
 * module's public surface should not grow to accommodate it.
 */
async function deliverA2A(session: string, text: string): Promise<{ delivered: boolean; detail?: string }> {
  try {
    const { matchSession } = await import("../core/session-match.js");
    const { snapshotAllSessions, isClaudeSession } = await import("../transport/sync-facade.js");
    const { getAllPersistentSessionNames, lookupPersistentName } = await import("../core/persistence.js");
    const { depositToSessionMailbox } = await import("../core/state.js");

    const snapshots = await snapshotAllSessions();
    const names = getAllPersistentSessionNames();
    const candidates = snapshots.map((s) => ({ id: s.id, name: lookupPersistentName(names, s.id, s.aibrokerId) ?? s.name }));
    // A name can be answered by a stale shell tab next to its live holder —
    // prefer the one actually running Claude (same ranking as send_to_session).
    const hit = await matchSession([session], candidates, { prefer: async (s) => ((await isClaudeSession(s.id)) ? 1 : 0) });
    if (!hit) return { delivered: false, detail: `no live session matches "${session}"` };
    if (!await isClaudeSession(hit.session.id)) return { delivered: false, detail: `session "${hit.session.name}" is at a shell prompt` };

    depositToSessionMailbox(hit.session.id, "a2a", text);
    // Not into a line the operator is mid-sentence in — pointer-guard.ts.
    const { deliveryFor } = await import("./ingress.js");
    const { hasActiveWaiter, mailboxKeys, claudeSessionOfId } = await import("../core/state.js");
    if (deliveryFor("a2a", hasActiveWaiter(mailboxKeys(hit.session.id, claudeSessionOfId(hit.session.id)))) === "mailboxOnly") return { delivered: true, detail: "queued (mailbox, nothing typed)" };
    // Shared wake + confirm path (deliver.ts): delivered only on confirmation
    // (transcript gained the pointer or the mailbox drained), never on the write.
    const { wakeAndConfirm } = await import("./deliver.js");
    const wc = await wakeAndConfirm(hit.session.id, "[a2a] new message — drain your mailbox (aibroker_receive) for the full text", { deposit: true });
    if (wc.delivered) return { delivered: true, detail: wc.via === "channel" ? "delivered via channel" : "delivered" };
    return { delivered: false, detail: `queued in the mailbox (not confirmed: ${wc.reason})` };
  } catch (e) {
    return { delivered: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/** AIBROKER_A2A_URL wins whole; else https://<public host>/a2a. Mirrors the
 *  fallback core-handlers.ts already uses for other public-URL fields. */
function buildA2AContext(): A2AContext {
  return {
    version: a2aPackageVersion(),
    publicUrl: () => {
      if (process.env.AIBROKER_A2A_URL) return process.env.AIBROKER_A2A_URL.replace(/\/+$/, "");
      const host = process.env.AIBROKER_PUBLIC_HOST ?? funnelHostname().hostname ?? "unknown-host";
      return `https://${host}/a2a`;
    },
    token: process.env.AIBROKER_A2A_TOKEN,
    deliver: deliverA2A,
  };
}

/** Prefix on anything an agent writes back to Todoist, so we ignore our own echo. */
export const AGENT_MARK = "🤖";

/**
 * Label a runner puts on a task it has claimed.
 *
 * PAI's poller sets it before doing anything else, so a crash leaves the task
 * visibly in flight rather than silently dispatched twice. The webhook path
 * honours the same label: two mechanisms watching the same checkbox must not
 * both fire for one tick.
 */
export const RUNNING_LABEL = "pai-running";

export { OPERATOR_LABEL, isOperatorOwned };

/** Drop a stray pai-running claim from an operator task. Best effort. */
export async function releaseOperatorClaim(taskId: string, labels: readonly unknown[] | undefined): Promise<boolean> {
  if (!Array.isArray(labels) || !labels.some((l) => String(l).toLowerCase() === RUNNING_LABEL)) return false;
  try {
    const { setTaskLabel } = await import("./todoist-reply.js");
    await setTaskLabel(taskId, RUNNING_LABEL, false);
    log(`todoist-webhook: released ${RUNNING_LABEL} on operator task ${taskId}`);
    return true;
  } catch (err) {
    log(`todoist-webhook: could not release ${RUNNING_LABEL} on operator task ${taskId} — ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/**
 * Is this task a click-to-run trigger rather than a piece of work?
 *
 * Two conditions, and both matter. It RECURS, so ticking it reschedules rather
 * than ends it — that is what makes a checkbox usable as a button. And it
 * carries an explicit routing label, so it was built to be dispatched: without
 * that, a recurring shopping list in an allowed project becomes a work order
 * the first time someone ticks it.
 */
export function isTrigger(data: Record<string, unknown>): boolean {
  const labels = Array.isArray(data.labels) ? (data.labels as unknown[]).map(String) : [];
  const due = data.due as { is_recurring?: boolean } | undefined;
  return Boolean(due?.is_recurring) && labels.some((l) => l.toLowerCase().startsWith("pai:"));
}

/**
 * Did this update turn an unroutable task into a routable one?
 *
 * Routable means both halves of the boundary are satisfied: the task sits in an
 * ingress project AND names an owner. Either alone is not enough — the project
 * is the security boundary, the label or project mapping is the address.
 *
 * Needs `event_data_extra.old_item`, which Todoist includes for updates a user
 * made directly. Without it there is no transition to observe and the update is
 * ignored, which is the safe direction: acting would mean dispatching on an
 * edit we cannot characterise.
 */
export function routabilityTransition(
  e: TodoistEvent,
  cfg: WebhookConfig,
): { becameRoutable: boolean; reason: string } {
  const old = e.event_data_extra?.old_item as Record<string, unknown> | undefined;
  if (!old) {
    return { becameRoutable: false, reason: "event item:updated is not actionable (no previous state to compare)" };
  }
  // A completion arrives as its own event; an update that merely reports one
  // must not be read as a routing change.
  const intent = e.event_data_extra?.update_intent;
  if (intent === "item_completed" || intent === "item_uncompleted") {
    return { becameRoutable: false, reason: `event item:updated is not actionable (${String(intent)})` };
  }

  const routable = (d: Record<string, unknown> | undefined): boolean => {
    if (!d) return false;
    const projectId = typeof d.project_id === "string" ? d.project_id : "";
    if (!cfg.ingressProjectIds.has(projectId)) return false;
    const labels = Array.isArray(d.labels) ? (d.labels as unknown[]).map(String) : [];
    const hasOwner =
      labels.some((l) => l.toLowerCase().startsWith("pai:")) ||
      cfg.projectOwners.has(projectId) ||
      Boolean(cfg.defaultOwner);
    return hasOwner;
  };

  const before = routable(old);
  const after = routable(e.event_data);
  if (before || !after) {
    return {
      becameRoutable: false,
      reason: before
        ? "event item:updated is not actionable (task was already routable)"
        : "event item:updated is not actionable (task is still not routable)",
    };
  }
  return { becameRoutable: true, reason: "" };
}

export interface TodoistEvent {
  event_name: string;
  user_id?: string;
  event_data?: Record<string, unknown>;
  event_data_extra?: Record<string, unknown>;
  initiator?: { email?: string; full_name?: string; id?: string };
  triggered_at?: string;
  version?: string;
}

export interface WebhookConfig {
  /** Client secret from the App Management Console — signs every request. */
  secret: string;
  port: number;
  /**
   * Interface to bind. Loopback by default.
   *
   * Todoist calls from the public internet, so SOMETHING must expose this —
   * but that something should terminate TLS and forward to loopback, not have
   * this process on a public interface. Tailscale Funnel, Cloudflare Tunnel and
   * a Caddy/nginx reverse proxy all work that way. Note Funnel specifically,
   * not Serve: Serve is reachable only from inside the tailnet, and Todoist's
   * servers are not in it.
   */
  bind: string;
  /** Path the receiver answers on. Anything else 404s. */
  path: string;
  /**
   * Client id from the App Management Console.
   *
   * Only needed for the OAuth landing below — the webhook path itself is
   * verified by HMAC and never uses it.
   */
  clientId?: string;
  /**
   * Path the OAuth redirect lands on.
   *
   * Todoist rejects a redirect URL carrying a port, so this one cannot be
   * reached over the same Funnel as the webhook. Put a tailnet-only Serve on
   * 443 in front of it — see docs/todoist.md.
   */
  oauthPath: string;
  /**
   * Project ids allowed to reach a session. An explicit allowlist, not a
   * subtree resolved at runtime, and deliberately so: a project added later
   * does not silently become an execution ingress. It has to be granted.
   */
  ingressProjectIds: Set<string>;
  /** project id -> session that owns it, for tasks filed straight into a project. */
  projectOwners: Map<string, string>;
  /**
   * Where a task with no owner goes — the watch case, where everything lands
   * in the Inbox with no project and no label. Unset means such tasks are
   * recorded and dropped rather than guessed at.
   */
  defaultOwner?: string;
}

/** Which rule chose the owner. Recorded, so a wrong guess is visible. */
export type OwnerRule = "label" | "address" | "held" | "project" | "bare-label" | "default";

export type RouteDecision =
  | { act: true; project: string; body: string; taskId: string; rule: OwnerRule; nearMiss?: string }
  | { act: false; reason: string; nearMiss?: string };

/**
 * Something that looked like an address but was not one.
 *
 * A task saying `PAI do the thing` or labelled `pai` reads, to a human, as an
 * instruction about where it should go. Neither parses, and the silent outcome
 * is that it lands on the default owner as though nothing had been asked for.
 * That is the failure this project keeps having to fix: a suppression nobody
 * counts is indistinguishable from an event that never happened. So we say it.
 */
function detectNearMiss(labels: string[], firstToken: string | null, addressed: boolean, known: Set<string>): string | undefined {
  const labelAttempt = labels.find((l) => {
    const low = l.toLowerCase();
    // A label that already routes is not a near miss, whichever form it took.
    if (low.startsWith("pai:") || known.has(low)) return false;
    return low.startsWith("pai");
  });
  if (labelAttempt) return `label "${labelAttempt}" names nobody — use a session name, or pai:<name>`;
  if (addressed && firstToken && !known.has(firstToken.toLowerCase())) {
    return `"${firstToken}" reads as an address but no session by that name is known`;
  }
  return undefined;
}

/**
 * Owner named by a label, in either accepted form.
 *
 * `pai:<name>` is explicit and works even for a name we have never heard of.
 * A bare `<name>` label is the cheap form — one tap in Todoist's picker — and
 * is accepted only when it matches something dispatch can actually resolve,
 * so an ordinary label like `urgent` stays an ordinary label.
 */
function ownerFromLabels(labels: string[], known: Set<string>): { prefixed?: string; bare?: string } {
  let prefixed: string | undefined;
  let bare: string | undefined;
  for (const raw of labels.map((l) => l.trim())) {
    const low = raw.toLowerCase();
    if (low.startsWith("pai:")) {
      const name = raw.slice(4).trim();
      if (name && !prefixed) prefixed = name;
      continue;
    }
    if (known.has(low) && !bare) bare = low;
  }
  return { prefixed, bare };
}

/**
 * Pull a leading session name off the content.
 *
 * Typing a label is several taps on a phone and worse on a watch, so the
 * cheapest possible address is the first word: "pai send a whatsapp message".
 * Only names we already know are accepted — otherwise "home improvements"
 * becomes a work order for the Home session — and an explicit `name:` or
 * `name,` counts as addressing even when the name is unknown, so that a typo
 * can be reported instead of silently ignored.
 */
export function parseAddress(
  content: string,
  known: Set<string>,
): { owner?: string; rest: string; firstToken: string | null; addressed: boolean } {
  const m = /^([\p{L}\p{N}_-]+)([:,])?\s+([\s\S]+)$/u.exec(content.trim());
  if (!m) return { rest: content, firstToken: null, addressed: false };
  const [, token, punct, rest] = m;
  const addressed = Boolean(punct);
  if (known.has(token.toLowerCase())) return { owner: token.toLowerCase(), rest, firstToken: token, addressed: true };
  return { rest: content, firstToken: token, addressed };
}

/**
 * Verify Todoist's HMAC over the RAW body.
 *
 * Must run against the exact bytes received: re-serialising parsed JSON changes
 * key order and whitespace and the signature will never match.
 */
export function verifySignature(raw: Buffer, header: string | undefined, secret: string): boolean {
  if (!header || !secret) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  let got: Buffer;
  try { got = Buffer.from(header, "base64"); } catch { return false; }
  if (got.length !== expected.length) return false;
  return timingSafeEqual(got, expected);
}

/** Stable identity for an event, for replay/duplicate suppression. */
export function eventKey(e: TodoistEvent): string {
  const id = (e.event_data?.id as string) ?? "?";
  return `${e.event_name}:${id}:${e.triggered_at ?? ""}`;
}

/**
 * Decide whether an event should reach a session, and as what.
 *
 * Pure, so the routing rules are testable without a socket: this function is
 * the entire security boundary of the ingress.
 */
export function route(
  e: TodoistEvent,
  cfg: WebhookConfig,
  knownOwners: Iterable<string> = [],
  /**
   * The session already holding this task, when we know it.
   *
   * Only meaningful for a comment: a follow-up belongs to whoever did the work,
   * not to whatever the project mapping would pick today.
   */
  heldBy?: string,
): RouteDecision {
  // Names we will accept as an address: every session the hub can see, plus
  // every owner named in config. Config counts even when the session is not
  // running, so "clickr do x" is understood and reported as undeliverable
  // rather than being read as the first word of a shopping list.
  const known = new Set<string>();
  for (const n of knownOwners) if (n) known.add(n.toLowerCase());
  for (const o of cfg.projectOwners.values()) known.add(o.toLowerCase());
  if (cfg.defaultOwner) known.add(cfg.defaultOwner.toLowerCase());

  const data = e.event_data ?? {};
  const content = typeof data.content === "string" ? data.content : "";
  const description = typeof data.description === "string" ? data.description : "";
  const taskId = typeof data.id === "string" ? data.id : String(data.id ?? "");

  // Our own writes come back as events. Drop the ECHO — the event that fires
  // the instant we write — or an agent's own note becomes an instruction to
  // itself, which is how a session probing due-date parsing handed itself a
  // dozen tasks in four minutes.
  //
  // Deliberately NOT applied to reminder:fired. Filing work for yourself to do
  // later is the point of this channel: a click-to-run task with a schedule,
  // "run the sweep at 08:00", a reminder set now for next week. Those are
  // agent-authored on purpose and must fire when their time comes. What must
  // not happen is the write bouncing straight back.
  const isEcho = e.event_name === "item:added" || e.event_name === "note:added";
  if (isEcho && (content.startsWith(AGENT_MARK) || description.startsWith(AGENT_MARK))) {
    return { act: false, reason: "agent-authored content, ignored to avoid an echo loop" };
  }

  // Belt and braces for the task bus's own progress marker.
  //
  // AGENT_MARK is the contract, and PAI's poller now writes it. But the two
  // repos version independently, and on 2026-08-04 an older poller posted
  // "**RUNNING** — started …" WITHOUT the mark: the comment mirror carried the
  // scheduler's own status line back as a work order and spawned a second
  // session for a task already running, 19 seconds after the first.
  //
  // Matched only at the START of a comment, so this cannot swallow a human
  // follow-up that happens to mention the word — mirroring human comments is
  // the feature, and it stays untouched.
  if (isEcho && /^\*\*RUNNING\*\*\s*—/.test(content.trimStart())) {
    return { act: false, reason: "task-bus progress marker, not a work order" };
  }

  if (e.event_name !== "note:added" && isOperatorOwned(data.labels as unknown[] | undefined)) {
    return { act: false, reason: "operator-owned to-do — not dispatched" };
  }

  const ACTIONABLE = new Set(["item:added", "item:completed", "reminder:fired", "note:added"]);

  // The create-then-classify case: a task is filed first and labelled second,
  // so at item:added it is not yet routable and is correctly ignored — and the
  // event that MAKES it routable is an item:updated, which is not actionable.
  // The event that matters is precisely the one nothing subscribes to.
  //
  // Subscribing to item:updated wholesale would be worse than the gap: every
  // edit would dispatch. What is safe is the STATE TRANSITION — unroutable to
  // routable, and only that. Renaming a task, moving it between two allowed
  // projects, or adding any other label all leave routability unchanged and
  // stay ignored.
  if (e.event_name === "item:updated") {
    const t = routabilityTransition(e, cfg);
    if (!t.becameRoutable) return { act: false, reason: t.reason };
    // Falls through to normal routing.
  } else if (!ACTIONABLE.has(e.event_name)) {
    return { act: false, reason: `event ${e.event_name} is not actionable` };
  }

  // Creating a recurring, addressed task DEFINES a trigger; it does not pull
  // it. Adding a crontab line does not run the job. Without this, filing a
  // click-to-run task fires it once on creation and then again on the first
  // tick — one intent, two runs, half a second apart.
  if (e.event_name === "item:added" && isTrigger(data)) {
    return { act: false, reason: "recurring trigger defined — it will run when fired or ticked, not now" };
  }
  // Completion is the human saying "done"; it must never start work.
  //
  // Except for one shape, which is not an ending at all. Ticking a RECURRING
  // task does not close it — Todoist advances the due date and the task stays
  // open. That is the click-to-run pattern: a checkbox used as a Run Now
  // button, which is how "run the sweep" is meant to be triggered by hand.
  //
  // Three conditions, all required, because getting this wrong means ticking
  // something off starts work you thought you were finishing:
  //   - the task recurs, so completing it is a reschedule, not a close
  //   - it carries an explicit routing label, so it was built to be dispatched
  //   - it is not already in flight (`pai-running`), so a poller that has
  //     already claimed this tick is not raced by the webhook
  if (e.event_name === "item:completed") {
    const labels = Array.isArray(data.labels) ? (data.labels as unknown[]).map(String) : [];
    if (labels.some((l) => l.toLowerCase() === RUNNING_LABEL)) {
      return { act: false, reason: `task is already in flight (${RUNNING_LABEL}) — completion ignored` };
    }
    if (!isTrigger(data)) {
      return { act: false, reason: "task completed — recorded, no action taken" };
    }
    // Falls through to normal routing: a trigger goes wherever its label says.
  }

  const projectId = typeof data.project_id === "string" ? data.project_id : "";
  if (!cfg.ingressProjectIds.has(projectId)) {
    // The boundary. Anything outside the allowlist is acknowledged and dropped,
    // so a task filed into a shared project cannot reach a session.
    return { act: false, reason: `project ${projectId || "?"} is not an ingress project` };
  }

  if (!content.trim()) {
    return { act: false, reason: "task has no content" };
  }

  // Owner, most explicit first:
  //   1. a `pai:<name>` label       — say exactly where it goes
  //   2. a leading name in the text — "pai send a whatsapp message"
  //   3. the session already holding it — a comment follows its work
  //   4. the project it was filed in — "put it in the Whazaa list"
  //   5. a BARE <name> label        — one tap, but stale by default
  //   6. the configured default      — the watch case: Inbox, no label, no address
  //
  // A bare label sits BELOW the project mapping, and that ordering was paid for.
  // A task moved from Clickr into the AIBroker project kept its old `clickr`
  // label; the label won, and a comment meant for AIBroker was delivered to
  // Clickr. Nothing reported a conflict — it simply arrived in the wrong
  // terminal. A label survives a move; a project mapping is a standing decision
  // about that project, so when the two disagree the container is the better
  // evidence and the label is most likely a leftover.
  //
  // `pai:<name>` still outranks everything, because typing the prefix is a
  // deliberate act rather than a tap that might be years old.
  //
  // Text beats project: what you wrote is more deliberate than where it landed,
  // and on a watch the project is whatever the quick-capture button chose.
  const labels = Array.isArray(data.labels) ? (data.labels as unknown[]).map(String) : [];
  const { prefixed: labelled, bare: bareLabel } = ownerFromLabels(labels, known);

  const addr = parseAddress(content, known);
  const nearMiss = detectNearMiss(labels, addr.firstToken, addr.addressed, known);

  let owner: string | undefined;
  let rule: OwnerRule;
  const projectOwner = cfg.projectOwners.get(projectId);
  if (labelled) { owner = labelled; rule = "label"; }
  else if (addr.owner) { owner = addr.owner; rule = "address"; }
  else if (heldBy) { owner = heldBy; rule = "held"; }
  else if (projectOwner) { owner = projectOwner; rule = "project"; }
  else if (bareLabel) { owner = bareLabel; rule = "bare-label"; }
  else { owner = cfg.defaultOwner; rule = "default"; }

  // Two signals, two answers, and nothing anywhere saying so. Delivering to
  // either without a record is how a comment reached the wrong terminal and was
  // only found by someone reading it there.
  const conflict = bareLabel && projectOwner && bareLabel !== projectOwner.toLowerCase()
    ? `label "${bareLabel}" and project owner "${projectOwner}" disagree — used "${owner}" (${rule}); ` +
      `a bare label survives a move, so it is probably left over. Use pai:<name> to override deliberately.`
    : undefined;

  if (!owner) {
    return {
      act: false,
      reason: "no pai:<name> label, no name in the text, no owner for this project, and no default owner configured",
      nearMiss,
    };
  }

  // Only the address rule consumed part of the title; every other rule leaves
  // the text exactly as written.
  const title = rule === "address" ? addr.rest : content;
  const body = description.trim() ? `${title}\n\n${description}` : title;
  return { act: true, project: owner, body, taskId, rule, nearMiss: nearMiss ?? conflict };
}

/** Bounded replay guard: Todoist retries, and a retry must not run work twice. */
class SeenSet {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  constructor(private readonly max = 2_000) {}
  has(k: string): boolean { return this.seen.has(k); }
  add(k: string): void {
    if (this.seen.has(k)) return;
    this.seen.add(k);
    this.order.push(k);
    if (this.order.length > this.max) {
      const drop = this.order.shift();
      if (drop) this.seen.delete(drop);
    }
  }
}

export interface WebhookDeps {
  /**
   * Deliver a work order. Returns a short outcome for the audit record.
   *
   * `prefix` distinguishes a correction from a new work order: `[Task]` reads
   * as "start this", and a session that receives a comment under that heading
   * will begin again rather than adjust.
   */
  deliver: (project: string, body: string, opts?: { prefix?: string }) =>
    Promise<{ outcome: string; session: string; reason?: string }>;
  /**
   * Names that may be used as an address in a task's first word.
   *
   * Must be the names DISPATCH can resolve, not merely the ones a human would
   * recognise. Addressing a live session that dispatch has no alias for reads
   * as success and delivers nothing — which is exactly how "paicloud send me a
   * mail" was quietly answered by the wrong session.
   *
   * A function rather than a list: aliases and sessions both change while the
   * daemon runs, and a name that was valid at boot need not be valid now.
   */
  knownOwners?: () => string[] | Promise<string[]>;
  /**
   * Names a sub-project may be matched against, beyond `knownOwners`: every
   * registered PAI project, aliased or not.
   *
   * A folder named "PAI" belongs to the pai project whether or not a tab of
   * that name happens to be open. Matching only live sessions made the owner
   * depend on the moment: a task filed while the tab was busy or renamed fell
   * through to the default owner.
   */
  projectNames?: () => string[] | Promise<string[]>;
}

function readBody(req: IncomingMessage, limit = 1_000_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error("payload too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Serve one generic inbound route.
 *
 * Refusals are deliberately uniform and terse: an unknown route and a wrong
 * secret both answer 404, so the endpoint cannot be used to enumerate which
 * routes exist. Every refusal is audited, because the interesting fact about a
 * probe is that it happened, and nothing else here would record it.
 */
async function handleInbound(
  name: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const {
    findRoute, authorised, rateLimited, deliverInbound, TOKEN_HEADER, SIGNATURE_HEADER, MAX_BODY,
  } = await import("./inbound.js");

  const route = findRoute(name);
  if (!route || route.enabled === false) {
    audit({
      action: "inbound", actor: "external", target: `hook:${name}`,
      outcome: "refused",
      reason: !route ? "no such route" : "route disabled",
    });
    res.writeHead(404).end();
    return;
  }

  if (rateLimited(route.name)) {
    audit({ action: "inbound", actor: "external", target: `hook:${route.name}`, outcome: "refused", reason: "rate limited" });
    res.writeHead(429).end();
    return;
  }

  let raw: Buffer;
  try {
    raw = await readBody(req, MAX_BODY);
  } catch {
    audit({ action: "inbound", actor: "external", target: `hook:${route.name}`, outcome: "refused", reason: "payload too large" });
    res.writeHead(413).end();
    return;
  }

  /*
   * Authenticated AFTER the body is read, because one of the two proofs IS the
   * body: a caller that cannot set a header can still sign what it sends. The
   * read is bounded and rate limited before it happens, so reading first costs
   * a refused caller nothing it could not already spend.
   */
  if (!authorised(
    raw,
    {
      token: req.headers[TOKEN_HEADER] as string | undefined,
      signature: req.headers[SIGNATURE_HEADER] as string | undefined,
    },
    route.secret,
  )) {
    audit({
      action: "inbound", actor: "external", target: `hook:${route.name}`,
      outcome: "refused", reason: "bad or missing token and signature",
    });
    // The same answer as an unknown route, so probing cannot tell a real route
    // with a wrong secret from one that does not exist.
    res.writeHead(404).end();
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf-8"));
  } catch {
    audit({ action: "inbound", actor: "external", target: `hook:${route.name}`, outcome: "refused", reason: "body is not JSON" });
    res.writeHead(400).end();
    return;
  }

  // Acknowledge before delivering. Typing into a session can take fifteen
  // seconds; a sender that times out and retries would deliver the same event
  // twice, and nothing downstream could tell the copies apart.
  res.writeHead(202, { "content-type": "application/json" }).end('{"accepted":true}');

  // A closed issue gives its claim back. Authenticated and acknowledged above;
  // releaseOnClose never throws, so delivery below is unaffected.
  void import("./forge-release.js").then((m) => m.releaseOnClose(route.repo, payload));

  const result = await deliverInbound(route, payload);
  audit({
    action: "inbound", actor: `hook:${route.name}`, target: `session:${route.owner}`,
    outcome: result.outcome ?? (result.ok ? "delivered" : "failed"),
    reason: result.detail,
  });
  log(`inbound: /hook/${route.name} → ${route.owner}: ${result.detail}`);
}

/** Mirrors inbound.ts — kept local so this module has no load-time dependency on it. */
const HOOK_PREFIX = "/hook/";

/**
 * Transient (network blip, timeout, 5xx, 429) vs permanent (404, 401/403 —
 * the task or the grant is actually gone). `fetchParentTask` encodes an HTTP
 * status in its message for anything that reached Todoist; anything without
 * one — "fetch failed", a timeout, DNS — never got an answer at all, so it
 * cannot mean "no such task" and is treated as transient.
 */
export function isTransientTodoistError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = /task lookup failed with (\d+)/.exec(msg)?.[1];
  if (!status) return true;
  const code = Number(status);
  return code === 429 || code >= 500;
}

type ResolveOutcome = { ok: true } | { ok: false; transient: boolean; reason: string };

/** One attempt at resolving the parent, mutating `event.event_data` in place on success. */
async function resolveParentOnce(
  event: TodoistEvent, kind: "reminder" | "comment", parentId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolveOutcome> {
  try {
    const { fetchParentTask } = await import("./todoist-reply.js");
    const parent = await fetchParentTask(parentId, fetchImpl);
    event.event_data = {
      ...event.event_data,
      id: parentId,
      project_id: parent.projectId,
      labels: parent.labels,
      // A reminder has no text of its own, and routing needs some: the
      // task IS the instruction here, so its title is the content. A
      // comment brings its own text and keeps it — the title is only the
      // context that text makes sense in.
      //
      // The reminder branch also carries `due`: a reminder on a recurring
      // trigger must be claimable as one, and isTrigger() reads due.is_recurring
      // off the merged event data.
      ...(kind === "reminder"
        ? { content: parent.content, due: parent.due }
        : { description: parent.content ? `(comment on "${parent.content}")` : "" }),
    };
    return { ok: true };
  } catch (err) {
    const reason = `could not resolve the task a ${kind} belongs to — ${err instanceof Error ? err.message : String(err)}`;
    return { ok: false, transient: isTransientTodoistError(err), reason };
  }
}

/** Spread over ~1 minute: enough to ride out a blocked event loop or a short outage. */
const INLINE_RETRY_DELAYS_MS = [5_000, 15_000, 40_000];

/**
 * The inline attempts a live request gets before its event is handed to the
 * disk queue. A permanent error (or the last attempt) returns immediately;
 * `sleep` is injected so tests do not wait a minute for it.
 */
export async function resolveParentWithRetry(
  event: TodoistEvent, kind: "reminder" | "comment", parentId: string,
  delaysMs: number[] = INLINE_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  fetchImpl: typeof fetch = fetch,
): Promise<ResolveOutcome> {
  for (let attempt = 0; ; attempt++) {
    const result = await resolveParentOnce(event, kind, parentId, fetchImpl);
    if (result.ok || !result.transient || attempt >= delaysMs.length) return result;
    await sleep(delaysMs[attempt]);
  }
}

/**
 * Drain the disk queue: one resolve attempt per pending event, no inline
 * backoff — the interval between sweeps already spaces attempts out. Runs
 * once shortly after the listener starts (covers a daemon restart) and again
 * on every tick after that (covers an outage longer than the inline retries).
 */
export async function sweepPendingEvents(
  cfg: WebhookConfig, deps: WebhookDeps, fetchImpl: typeof fetch = fetch,
): Promise<void> {
  for (const p of listPendingEvents()) {
    const ageMs = Date.now() - Date.parse(p.firstSeenAt);
    if (ageMs > PENDING_MAX_AGE_MS) {
      removePendingEvent(p.key);
      audit({
        action: "webhook", actor: "todoist", target: "aibroker", outcome: "ignored",
        reason: `${p.lastError} — still unresolved after ${Math.round(ageMs / 3600_000)}h, giving up`,
        meta: { event: p.event.event_name, taskId: p.parentId },
      });
      log(`todoist-webhook: giving up on a ${p.kind} for ${p.parentId}, unresolved after ${Math.round(ageMs / 3600_000)}h`);
      continue;
    }
    const result = await resolveParentOnce(p.event, p.kind, p.parentId, fetchImpl);
    if (result.ok) {
      removePendingEvent(p.key);
      await processResolvedEvent(p.event, cfg, deps);
    } else if (!result.transient) {
      removePendingEvent(p.key);
      audit({
        action: "webhook", actor: "todoist", target: "aibroker", outcome: "ignored",
        reason: result.reason, meta: { event: p.event.event_name, taskId: p.parentId },
      });
      log(`todoist-webhook: ${result.reason}`);
    } else {
      bumpPendingEvent(p.key, result.reason);
    }
  }
}

/**
 * `cfg` is null when Todoist itself is not configured (or was refused —
 * see the empty-ingress case in `startTodoistWebhook`). The listener still
 * comes up whenever A2A needs it; every Todoist-shaped path below falls
 * through to the same 404 an unknown route gets, so the two surfaces read
 * as independent from the outside — a prober cannot tell "Todoist is off"
 * from "no such route" any more than it already could tell a wrong secret
 * from a nonexistent one.
 */
export function createWebhookServer(cfg: WebhookConfig | null, deps: WebhookDeps): Server {
  const seen = new SeenSet();

  return createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      // Ignore query strings on the webhook path; a proxy may append them. The
      // OAuth landing is the one place here where the query IS the payload.
      const reqPath = (req.url ?? "/").split("?")[0];

      if (cfg && req.method === "GET" && reqPath === cfg.oauthPath) {
        const url = new URL(req.url ?? "/", "http://localhost");
        const { status, html } = await handleOAuthCallback(url, {
          clientId: cfg.clientId,
          clientSecret: cfg.secret,
        });
        res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(html);
        return;
      }

      // A2A shares this listener for the same reason /hook/* does: a public
      // HTTPS endpoint is the hard part to arrange, and this daemon already
      // has one. Handled before the Todoist-specific checks so it can never
      // be mistaken for a webhook and fail HMAC verification instead of
      // authenticating on its own terms — handleA2A 404s anything that is
      // not exactly one of its two routes, so nothing else here is shadowed.
      if ((req.method === "GET" && reqPath === "/.well-known/agent-card.json") ||
          (req.method === "POST" && reqPath === "/a2a")) {
        await handleA2A(req, res, buildA2AContext());
        return;
      }

      if (req.method !== "POST") { res.writeHead(405).end(); return; }

      // Generic inbound routes share this listener because they share the one
      // thing that is hard to get: a public HTTPS endpoint. Handled before the
      // Todoist path check so a route can never be mistaken for a webhook and
      // fail HMAC verification instead of authenticating on its own terms.
      if (reqPath.startsWith(HOOK_PREFIX)) {
        await handleInbound(reqPath.slice(HOOK_PREFIX.length), req, res);
        return;
      }

      // No Todoist config at all (A2A-only listener) is the same 404 as a
      // path Todoist itself does not recognise.
      if (!cfg || reqPath !== cfg.path) { res.writeHead(404).end(); return; }

      let raw: Buffer;
      try {
        raw = await readBody(req);
      } catch {
        res.writeHead(413).end();
        return;
      }

      if (!verifySignature(raw, req.headers["x-todoist-hmac-sha256"] as string | undefined, cfg.secret)) {
        // Unsigned or wrongly signed: someone found the endpoint. Worth a record.
        audit({
          action: "webhook", actor: "todoist:unsigned", target: "aibroker",
          outcome: "rejected", reason: "invalid or missing HMAC signature",
        });
        log("todoist-webhook: rejected a request with an invalid signature");
        res.writeHead(401).end();
        return;
      }

      let event: TodoistEvent;
      try {
        event = JSON.parse(raw.toString("utf-8")) as TodoistEvent;
      } catch {
        res.writeHead(400).end();
        return;
      }

      // Acknowledge immediately, then work. Todoist retries on a slow or failed
      // response, and a dispatch can take a minute — without this, every slow
      // delivery is retried and the work runs more than once.
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');

      const key = eventKey(event);

      // Paused (`aibroker todoist pause`): the event is acknowledged and
      // recorded, but nothing is delivered and nothing is queued — a clean-up
      // burst must not reach a session later either. Not replayed on resume.
      // Before the dedupe set: the dedupe is a retry guard for deliveries, and
      // recording a drop as "seen" would let the same event slip past the
      // dedupe once the pause ends.
      if (isPaused()) {
        audit({
          action: "webhook", actor: "todoist", target: "aibroker", outcome: "dropped",
          reason: "dropped (paused)",
          meta: { event: event.event_name, taskId: event.event_data?.id },
        });
        log(`todoist-webhook: dropped (paused) ${event.event_name}`);
        return;
      }
      if (seen.has(key)) {
        log(`todoist-webhook: duplicate ${key}, ignored`);
        return;
      }
      seen.add(key);

      // Deleting the project revokes its ingress. A grant outliving the thing
      // it points at is dead weight in a security boundary: it reads as though
      // access is still open, and if the id is ever reused it silently is. The
      // boundary should only ever shrink on its own.
      if (event.event_name === "project:deleted") {
        const gone = String(event.event_data?.id ?? "");
        if (gone) {
          const { revokeIngress } = await import("./todoist-ingress.js");
          if (revokeIngress(gone)) {
            log(`todoist-webhook: project ${gone} was deleted — its ingress grant is revoked`);
          }
        }
        // Still not actionable as work; fall through to be recorded as ignored.
      }

      // A REMINDER carries even less than a comment: it describes the reminder,
      // not the task — item_id, a due date, who to notify. No project, no
      // labels, no content.
      //
      // That is why every reminder this receiver ever saw was refused with
      // "project ? is not an ingress project" — including reminders on tasks
      // squarely inside the allowlist. And since a due date pushes NOTHING and
      // scheduling here is expressed as a reminder, the entire "it also runs on
      // its own when it comes due" path was dead from the start: silent, and
      // indistinguishable from a schedule that simply had not come round yet.
      //
      // The resolution is the one already used for comments, so it is written
      // as one: look the task up by item_id and evaluate the boundary against
      // the real thing.
      const needsParent =
        (event.event_name === "note:added" || event.event_name === "reminder:fired") &&
        !event.event_data?.project_id;
      if (needsParent) {
        const isReminder = event.event_name === "reminder:fired";
        const kind = isReminder ? "reminder" : "comment";
        const parentId = String(event.event_data?.item_id ?? "");
        if (!parentId) {
          audit({
            action: "webhook", actor: "todoist", target: "aibroker", outcome: "ignored",
            reason: `${kind} carries no item_id`, meta: { event: event.event_name },
          });
          return;
        }
        const result = await resolveParentWithRetry(event, kind, parentId);
        if (!result.ok) {
          if (result.transient) {
            // A daemon restart mid-retry must not lose this either, so it goes
            // to disk, not just to another in-process timer.
            queuePendingEvent({ key, event, kind, parentId, lastError: result.reason });
            audit({
              action: "webhook", actor: "todoist", target: "aibroker", outcome: "queued",
              reason: `${result.reason} — queued for retry`, meta: { event: event.event_name, taskId: parentId },
            });
            log(`todoist-webhook: ${result.reason} — queued for retry`);
          } else {
            audit({
              action: "webhook", actor: "todoist", target: "aibroker",
              outcome: "ignored", reason: result.reason, meta: { event: event.event_name, taskId: parentId },
            });
            log(`todoist-webhook: ${result.reason}`);
          }
          return;
        }
      }

      await processResolvedEvent(event, cfg, deps);
    })();
  });
}

/**
 * Everything that happens once an event carries what routing needs — either
 * because it always did (item:added, item:completed, project:deleted), or
 * because `resolveParentWithRetry`/the pending-event sweep just resolved it.
 * The one function both the live request path and the disk-queue retry call,
 * so a fix here covers every event kind that reaches it, not just reminders.
 */
export async function processResolvedEvent(
  event: TodoistEvent, cfg: WebhookConfig, deps: WebhookDeps,
): Promise<string | undefined> {
  // Paused. Checked here as well as in the request path because the due poll
  // and the pending-event sweep call this function directly: while paused,
  // neither may deliver. Not replayed on resume.
  if (isPaused()) {
    audit({
      action: "webhook", actor: "todoist", target: "aibroker", outcome: "dropped",
      reason: "dropped (paused)",
      meta: { event: event.event_name, taskId: event.event_data?.id },
    });
    log(`todoist-webhook: dropped (paused) ${event.event_name}`);
    return "dropped";
  }

  // A comment written on a MIRROR entry is meant for the real task.
  //
  // The mirror is where the reader's attention is, so replying there rather
  // than on the source is the natural mistake — and Todoist has no way to
  // deep-link an individual comment that would make the source easier to
  // reach. Carry it across instead of losing it in a project nothing reads.
  // Checked before routing: the mirror project is deliberately NOT an
  // ingress project, so routing would refuse this and say nothing useful.
  if (event.event_name === "note:added") {
    const { mirrorProjectId, mirrorBack } = await import("./todoist-mirror.js");
    const mirror = mirrorProjectId();
    if (mirror && String(event.event_data?.project_id ?? "") === mirror) {
      const r = await mirrorBack({
        taskId: String(event.event_data?.id ?? ""),
        text: String((event.event_data as { content?: string })?.content ?? ""),
        projectId: mirror,
      });
      audit({
        action: "webhook", actor: "todoist", target: "aibroker",
        outcome: r.carried ? "carried-back" : "ignored",
        reason: r.reason ?? "comment on a mirror entry carried to its source task",
      });
      return r.carried ? "carried-back" : "ignored";
    }
  }

  if (event.event_name !== "note:added" && isOperatorOwned(event.event_data?.labels as unknown[] | undefined)) {
    await releaseOperatorClaim(String(event.event_data?.id ?? ""), event.event_data?.labels as unknown[]);
    return "ignored";
  }

  const isComment = event.event_name === "note:added";
  const parentId = String(event.event_data?.id ?? "");
  const { ownerRecordOf, rememberOwner } = await import("./todoist-owners.js");
  // Grants made since the daemon started take effect now, not at the next
  // restart. A project created and granted while you are using the system
  // has to work immediately, or the grant is indistinguishable from a
  // project that routes nowhere.
  const { applyGrants, expandThroughSubtree } = await import("./todoist-ingress.js");
  let live = applyGrants(cfg);

  // A sub-project is a folder, not a second owner. Before this, organising
  // tasks into "Task Bus / Archive" moved them outside the
  // allowlist and every one was refused — silently, and precisely when
  // someone tidied up. Only ancestors granted WITH a subtree flag apply, so
  // nothing becomes an ingress that nobody granted.
  const eventProject = String(event.event_data?.project_id ?? "");
  if (eventProject && !live.ingressProjectIds.has(eventProject)) {
    try {
      const { projectTree, ancestorsOf } = await import("./todoist-projects.js");
      const tree = await projectTree();
      live = expandThroughSubtree(live, eventProject, ancestorsOf(eventProject, tree), {
        name: tree.get(eventProject)?.name,
        known: [...(await (deps.knownOwners?.() ?? [])), ...(await (deps.projectNames?.() ?? []))],
      });
    } catch (err) {
      log(`todoist-webhook: subtree lookup failed — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // A remembered owner is only trustworthy while the task sits where it was
  // delivered. Moved to another granted project, the move is the newer
  // decision (a missed move event must not strand comments on the old session).
  let heldBy: string | undefined;
  let reRemember = false;
  if (isComment) {
    const rec = ownerRecordOf(parentId);
    if (rec) {
      const grant = eventProject ? live.projectOwners.get(eventProject) : undefined;
      const moved = rec.projectId
        ? rec.projectId !== eventProject
        : Boolean(grant) && grant!.toLowerCase() !== rec.owner.toLowerCase();
      if (moved) reRemember = true;
      else heldBy = rec.owner;
    }
  }
  // A move into a granted project of another owner re-homes the task, even
  // when the update itself is not a routing transition and delivers nothing.
  if (event.event_name === "item:updated") {
    const oldProject = (event.event_data_extra?.old_item as Record<string, unknown> | undefined)?.project_id;
    const grant = eventProject ? live.projectOwners.get(eventProject) : undefined;
    const rec = ownerRecordOf(parentId);
    if (rec && grant && oldProject !== undefined && String(oldProject) !== eventProject
        && grant.toLowerCase() !== rec.owner.toLowerCase()) {
      rememberOwner(parentId, grant, eventProject);
    }
  }
  const decision = route(
    event,
    live,
    await (deps.knownOwners?.() ?? []),
    heldBy,
  );
  const who = event.initiator?.email ?? event.initiator?.full_name ?? "todoist";

  if (decision.nearMiss) {
    // Recorded whether or not the task was delivered: the point is that
    // something was asked for and not honoured.
    log(`todoist-webhook: near miss — ${decision.nearMiss}`);
  }

  // A completion has nothing to dispatch, but it is not nothing. The
  // comment thread on a ticked task leaves every list at that moment, so a
  // configured hook gets its chance before this is recorded as "ignored" —
  // and its exit code decides what the record says.
  let hook: { ran: boolean; ok: boolean; detail?: string } = { ran: false, ok: true };
  if (event.event_name === "item:completed") {
    const { runCompletedHook } = await import("./todoist-completed-hook.js");
    hook = await runCompletedHook(String(event.event_data?.id ?? ""));
  }

  if (!decision.act) {
    audit({
      action: "webhook", actor: `todoist:${who}`, target: "aibroker",
      outcome: hook.ran ? (hook.ok ? "archived" : "hook-failed") : "ignored",
      reason: hook.ran
        ? (hook.ok ? `${decision.reason} — completion hook ran` : `${decision.reason} — completion hook FAILED: ${hook.detail}`)
        : decision.reason,
      meta: {
        event: event.event_name,
        task: (event.event_data?.content as string) ?? undefined,
        nearMiss: decision.nearMiss,
      },
    });
    return "ignored";
  }

  // Claim a trigger before dispatching, and release it if the dispatch
  // does not land. Honouring another runner's claim is only half an
  // interlock: a path that dispatches and leaves the task unclaimed lets
  // the next poller see an advanced due date with nothing on it, conclude
  // the box was ticked, and run the same sweep again.
  //
  // A `reminder:fired` dispatch must claim too (incident 6hccprFMww4pX3M9,
  // 24./25.09): the session it reaches finishes with `pai task done`, and that
  // completion arriving on an UNCLAIMED recurring trigger is indistinguishable
  // from a human tick — route() dispatched the same sweep a second time. With
  // the claim set, route() sees pai-running and ignores the run's own
  // completion, exactly as it already does for the poller path.
  const claiming = (event.event_name === "item:completed" || event.event_name === "reminder:fired")
    && isTrigger(event.event_data ?? {});
  if (claiming) {
    try {
      const { setTaskLabel } = await import("./todoist-reply.js");
      await setTaskLabel(decision.taskId, RUNNING_LABEL, true);
      audit({
        action: "todoist-claim", actor: "aibroker", target: `todoist:task:${decision.taskId}`,
        outcome: "claimed",
      });
      // Remember when, so a claim nobody comes back for can be released.
      const { recordClaim } = await import("./todoist-claims.js");
      recordClaim(
        decision.taskId,
        undefined,
        // Todoist has already advanced the due date by the time a completion
        // reaches us, so this is the NEXT occurrence — the point past which
        // a surviving claim would block the very trigger it guards. A
        // reminder's due is the occurrence being run NOW; claimDeadline's
        // two-hour floor is what keeps that from expiring the claim early.
        (event.event_data?.due as { date?: string } | undefined)?.date,
      );
    } catch (err) {
      // Audited, not just logged. A successful claim and a failed one used
      // to be indistinguishable from outside — the label was simply absent,
      // and the only record was a line in a log file nobody reads until
      // something has already gone wrong downstream. The dispatch still
      // proceeds: the claim is a hint, and refusing to run the sweep
      // because a label write failed would be the worse trade.
      const reason = err instanceof Error ? err.message : String(err);
      audit({
        action: "todoist-claim", actor: "aibroker", target: `todoist:task:${decision.taskId}`,
        outcome: "failed",
        reason: `${reason} — dispatching UNCLAIMED, a poller may read this tick as a fresh request`,
      });
      log(`todoist-webhook: could not claim ${decision.taskId} — ${reason}`);
    }
  }

  try {
    // The id rides along so the session can answer on the task it came
    // from. Without it the reply has nowhere to go but a terminal the
    // asker is not looking at.
    // Warn when the title is not unique in its project. Two tasks with the
    // same name are indistinguishable in a list, so an answer posted on one
    // looks — to whoever is watching the other — exactly like being ignored.
    // The session is told, so it can say which id it answered on.
    let twins = 0;
    if (!isComment && !claiming) {
      try {
        const { countTasksWithTitle } = await import("./todoist-reply.js");
        twins = await countTasksWithTitle(
          String(event.event_data?.project_id ?? ""),
          String(event.event_data?.content ?? ""),
        );
      } catch { /* a lookup failure must not block a delivery */ }
    }
    const twinWarning = twins > 1
      ? `\n\n[note: ${twins} open tasks in this project share this title — say which id you answered on]`
      : "";

    // The project rides along with the task id. A session asked to file a
    // follow-up otherwise has to guess which project is "its own", and a
    // guess from its alias creates a second project the user never sees.
    const fromProject = String(event.event_data?.project_id ?? "");
    // The occurrence's due rides along so the session can pass it to
    // `pai task done --due`, and so a later redrive can tell it went stale.
    const dueDate = (event.event_data?.due as { date?: string } | undefined)?.date;
    const dueLine = dueDate && !/\bDue:/.test(decision.body) ? `\n\nDue: ${dueDate}` : "";
    const delivered = `${decision.body}${dueLine}${twinWarning}\n\n[todoist:${decision.taskId}${fromProject ? ` in:${fromProject}` : ""}]`;
    const r = await deps.deliver(decision.project, delivered,
      isComment ? { prefix: "[Task:comment]" } : undefined);
    // Remember who took it, so a later comment reaches the same session.
    // Recorded on the way out and only on a real delivery: a task nobody
    // accepted has no owner to inherit.
    // Remembered whatever the outcome: the owner is the ROUTING answer, and a
    // task whose first dispatch failed ("unlaunchable", "unreachable") still
    // belongs to that owner. Skipping it let the follow-up comment re-derive
    // the owner from live session names, which had changed by then, and fall
    // through to the default owner.
    if (!isComment) rememberOwner(decision.taskId, decision.project, fromProject || undefined);
    else if (reRemember || (heldBy && fromProject)) rememberOwner(parentId, decision.project, fromProject || undefined);

    // Release a claim the dispatch did not earn. "queued" keeps it — the
    // work IS in flight, the session is simply mid-turn — but a trigger
    // that never reached anyone must go back to being tickable, or the
    // button is dead until someone removes the label by hand.
    if (claiming && r.outcome !== "delivered" && r.outcome !== "queued" && r.outcome !== "spawned") {
      try {
        const { setTaskLabel } = await import("./todoist-reply.js");
        await setTaskLabel(decision.taskId, RUNNING_LABEL, false);
        const { forgetClaim } = await import("./todoist-claims.js");
        forgetClaim(decision.taskId);
        log(`todoist-webhook: released ${RUNNING_LABEL} on ${decision.taskId} — dispatch was ${r.outcome}${r.reason ? ` (${r.reason})` : ""}`);
      } catch { /* the claim is a hint, not a lock; a stuck one is visible */ }
    }
    audit({
      action: "webhook", actor: `todoist:${who}`, target: r.session || decision.project,
      outcome: r.outcome, body: decision.body, reason: r.reason,
      meta: {
        event: event.event_name, taskId: decision.taskId,
        rule: decision.rule, nearMiss: decision.nearMiss,
        duplicateTitles: twins > 1 ? twins : undefined,
      },
    });
    // A due occurrence that landed must not be dispatched again by the due
    // poll; one that did not land stays unrecorded and is retried there.
    if (!isComment && event.event_name === "reminder:fired") {
      const { dueKey, recordDueHandled, outcomeIsFinal } = await import("./todoist-due-poll.js");
      const due = event.event_data?.due as { date?: string; datetime?: string | null } | undefined;
      if (due && outcomeIsFinal(r.outcome)) recordDueHandled(dueKey(decision.taskId, due));
    }
    return r.outcome;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    audit({
      action: "webhook", actor: `todoist:${who}`, target: decision.project,
      outcome: "failed", body: decision.body, reason,
      meta: { event: event.event_name, taskId: decision.taskId },
    });
    log(`todoist-webhook: delivery failed — ${reason}`);
    return "failed";
  }
}

/** Ingress projects the due poll scans: configured, granted, and subtree children. */
export async function duePollProjectIds(cfg: WebhookConfig): Promise<string[]> {
  const { applyGrants, listGrants } = await import("./todoist-ingress.js");
  const ids = new Set(applyGrants(cfg).ingressProjectIds);
  const subtreeRoots = new Set(listGrants().filter((g) => g.subtree).map((g) => g.projectId));
  if (subtreeRoots.size) {
    const { projectTree, ancestorsOf } = await import("./todoist-projects.js");
    const tree = await projectTree();
    for (const id of tree.keys()) {
      if (ancestorsOf(id, tree).some((a) => subtreeRoots.has(a))) ids.add(id);
    }
  }
  return [...ids];
}

/** Start the due-task poll. TODOIST_DUE_POLL_MINUTES=0 disables it. */
export function startDuePoll(cfg: WebhookConfig, deps: WebhookDeps): void {
  const raw = process.env.TODOIST_DUE_POLL_MINUTES;
  const minutes = raw === undefined || raw === "" ? 5 : Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    log("todoist-due-poll: disabled (TODOIST_DUE_POLL_MINUTES=0)");
    return;
  }
  const maxOverdueDays = Number(process.env.TODOIST_DUE_POLL_MAX_OVERDUE_DAYS) || 7;
  const tick = () => {
    void import("./todoist-due-poll.js").then(async (m) => {
      // Paused: skip the tick entirely. Checked here rather than in the timer
      // callback so a test (or any caller) can drive the same tick function
      // directly. Per tick, not at start, so a pause or resume from the CLI
      // takes effect on the next tick without a daemon restart.
      if (isPaused()) {
        log("todoist-due-poll: tick skipped (paused)");
        return;
      }
      const decisions = await m.runDuePoll({
        projectIds: () => duePollProjectIds(cfg),
        listTasks: (id) => m.listProjectTasks(id),
        handle: (task) => processResolvedEvent(
          { event_name: "reminder:fired", event_data: task as unknown as Record<string, unknown> } as TodoistEvent,
          cfg, deps),
        maxOverdueDays,
        runningLabel: RUNNING_LABEL,
        releaseClaim: (task) => releaseOperatorClaim(task.id, task.labels).then(() => undefined),
      });
      const n = decisions.filter((d) => d.action === "dispatch").length;
      if (n) log(`todoist-due-poll: handled ${n} due task(s)`);
    }).catch((e) => log(`todoist-due-poll: tick failed — ${e instanceof Error ? e.message : String(e)}`));
  };
  setTimeout(tick, 45_000).unref();
  setInterval(tick, minutes * 60_000).unref();
  log(`todoist-due-poll: every ${minutes} min, overdue limit ${maxOverdueDays}d`);
}

/** Read config from the environment. Returns null when not configured. */
export function webhookConfigFromEnv(): WebhookConfig | null {
  const secret = process.env.TODOIST_CLIENT_SECRET;
  if (!secret) return null;
  // "id" or "id=owner", comma-separated. The owner half is optional and maps a
  // project to the session that owns work filed there.
  const ids = new Set<string>();
  const owners = new Map<string, string>();
  for (const entry of (process.env.TODOIST_INGRESS_PROJECTS ?? "").split(",")) {
    const [id, owner] = entry.split("=").map((s) => s.trim());
    if (!id) continue;
    ids.add(id);
    if (owner) owners.set(id, owner);
  }

  return {
    secret,
    port: Number(process.env.TODOIST_WEBHOOK_PORT) || 8766,
    bind: process.env.TODOIST_WEBHOOK_BIND ?? "127.0.0.1",
    path: process.env.TODOIST_WEBHOOK_PATH ?? "/todoist",
    clientId: process.env.TODOIST_CLIENT_ID,
    oauthPath: process.env.TODOIST_OAUTH_PATH ?? "/oauth",
    ingressProjectIds: ids,
    projectOwners: owners,
    defaultOwner: process.env.TODOIST_DEFAULT_OWNER,
  };
}

/** Is Todoist itself configured — the client secret its webhooks are signed with? */
export function todoistConfigured(): boolean {
  return Boolean(process.env.TODOIST_CLIENT_SECRET);
}

/**
 * Should the shared HTTP listener bind at all?
 *
 * Todoist and A2A are two independent callers of the one thing that is hard
 * to arrange — a public HTTPS endpoint — sharing this listener the same way
 * `/hook/*` already shares it with both. Neither may gate the other: an A2A
 * agent gated behind an unrelated Todoist secret is not shippable, and
 * Todoist must keep working exactly as before when A2A is untouched.
 *
 * `exposureFile` is a test seam — see `a2aConfigured()`.
 */
export function sharedListenerShouldStart(exposureFile?: string): boolean {
  return todoistConfigured() || a2aConfigured(exposureFile);
}

/** Start the shared listener if either Todoist or A2A is configured. No-op otherwise. */
export function startTodoistWebhook(deps: WebhookDeps): Server | null {
  let cfg = webhookConfigFromEnv();
  if (cfg && cfg.ingressProjectIds.size === 0) {
    // Refusing here is deliberate: with an empty allowlist the ingress would
    // accept work from every project on the account, including shared ones.
    // This refuses Todoist ONLY — A2A, judged independently below, still
    // gets the listener it needs.
    log("todoist-webhook: TODOIST_INGRESS_PROJECTS is empty — refusing to accept every project");
    cfg = null;
  }
  // Same rule as `sharedListenerShouldStart()`, evaluated against `cfg` (not
  // the raw `todoistConfigured()`) so Todoist's own empty-ingress veto above
  // still holds: a secret with nothing it may touch is not "configured"
  // enough to justify starting the listener on its account alone.
  const todoistOn = cfg !== null;
  const a2aOn = a2aConfigured();
  if (!todoistOn && !a2aOn) {
    log("todoist-webhook: not configured (set TODOIST_CLIENT_SECRET to enable) — " +
        "A2A not configured either (AIBROKER_A2A_TOKEN/AIBROKER_A2A_URL unset, nothing exposed) — listener not started");
    return null;
  }

  // Port/bind are read the same way regardless of who asked for the
  // listener: binding a socket is not a Todoist-specific decision, and
  // `aibroker a2a setup` already assumes this exact precedence (a2a-cli.ts)
  // when it tells Tailscale Funnel / a reverse proxy where to forward.
  const port = Number(process.env.AIBROKER_A2A_PORT ?? process.env.TODOIST_WEBHOOK_PORT) || 8766;
  const bind = process.env.TODOIST_WEBHOOK_BIND ?? "127.0.0.1";

  const server = createWebhookServer(cfg, deps);

  // Retries what a live request could not: shortly after start (a daemon
  // restart must not strand what was already queued) and on every tick after
  // that (an outage longer than the inline backoff in resolveParentWithRetry).
  if (cfg) {
    const liveCfg = cfg;
    const sweep = () => {
      void sweepPendingEvents(liveCfg, deps).catch((e) =>
        log(`todoist-webhook: pending-event sweep failed — ${e instanceof Error ? e.message : String(e)}`));
    };
    setTimeout(sweep, 20_000).unref();
    setInterval(sweep, 60_000).unref();
    startDuePoll(liveCfg, deps);
  }

  if (cfg && bind !== "127.0.0.1" && bind !== "localhost") {
    log(`todoist-webhook: WARNING binding ${bind}, not loopback — this puts an execution ingress ` +
        `directly on the network. Prefer loopback with a TLS proxy (Tailscale Funnel, Cloudflare Tunnel, Caddy) in front.`);
  }
  server.listen(port, bind, () => {
    const surfaces = [
      cfg ? `todoist (${cfg.ingressProjectIds.size} ingress project(s), default owner ${cfg.defaultOwner ?? "(none)"})` : null,
      a2aOn ? "a2a" : null,
    ].filter((s): s is string => s !== null).join(", ");
    log(`shared-listener: listening on ${bind}:${port} — ${surfaces}`);
    if (cfg) {
      log(`todoist-webhook: OAuth landing on ${cfg.oauthPath}` +
          (cfg.clientId ? "" : " — inert until TODOIST_CLIENT_ID is set"));
    }
  });
  server.on("error", (err) => log(`shared-listener: server error — ${err.message}`));
  return server;
}
