/**
 * daemon/mail-gmail.ts — Gmail inbox ingress via REST (kind "gmail").
 *
 * No dependency: global fetch, injected in tests. Push (Pub/Sub pull) and a
 * poll every pollSeconds (default 180) both funnel into the same history
 * processing; a 404 on history triggers a resync from messages.list.
 * Per new INBOX message the sender gate is mail-core-style: From domain (with
 * subdomains, case-insensitive) in match.senderDomains or the exact address in
 * match.senders; optionally requireDkimPass (Authentication-Results must carry
 * dkim=pass with a d=/header.d= domain aligned to the From domain). Matches are
 * delivered as one [Mail:<name>] line; nothing is ever archived, relabelled or
 * modified, and bodies and tokens are never logged or written anywhere.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { log as defaultLog } from "../core/log.js";
import { loadJson, saveJson } from "../core/json-store.js";
import { stateDir } from "./owner-rename.js";
import { expandHome, findMailbox, gmailRoutes, type GmailMatch, type GmailRoute, type MailboxConfig } from "./mail-core.js";

const GMAIL = "https://gmail.googleapis.com/gmail/v1";
const PUBSUB = "https://pubsub.googleapis.com/v1";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const PUBSUB_SCOPE = "https://www.googleapis.com/auth/pubsub";
const WATCH_REFRESH_MS = 24 * 3600_000;
const DELIVERED_TTL_MS = 30 * 24 * 3600_000;
const DEFAULT_POLL_S = 180;
const PULL_BACKOFF_MIN = 5_000;
const PULL_BACKOFF_MAX = 5 * 60_000;

// --- deps ---------------------------------------------------------------------

export type GmailFetch = (url: string, init?: RequestInit) => Promise<Response>;
export type DeliverFn = (mb: MailboxConfig, route: GmailRoute, body: string) => Promise<{ ok: boolean; detail: string }>;

export interface GmailDeps {
  fetch?: GmailFetch;
  now?: () => number;
  deliver?: DeliverFn;
  loadState?: () => GmailState;
  saveState?: (s: GmailState) => void;
  log?: (line: string) => void;
}

const doFetch: GmailFetch = (url, init) => fetch(url, init);
const doLog = (line: string) => defaultLog(line);

/** Deposit into the route owner's session mailbox (same path as the IMAP ingress). */
export const deliverToOwner: DeliverFn = async (mb, route, body) => {
  const { deliverMachineMessage } = await import("./inbound.js");
  return deliverMachineMessage(`mail-${mb.name}`, route.owner ?? mb.owner, body);
};

// --- state ----------------------------------------------------------------------

export interface GmailState {
  lastHistoryId?: string;
  watchExpiration?: number;
  lastWatchAt?: number;
  /** delivered gmail message id -> delivery timestamp (ms). */
  delivered: Record<string, number>;
}

export function gmailStateFile(): string {
  return join(stateDir(), "mail-gmail-state.json");
}

export function loadGmailState(path = gmailStateFile()): GmailState {
  const r = loadJson<GmailState>(path);
  if (r.status === "ok" && r.data && typeof r.data === "object") {
    return { ...r.data, delivered: r.data.delivered ?? {} };
  }
  return { delivered: {} };
}

/** Never overwrite a file that could not be read (json-store contract). */
export function saveGmailState(s: GmailState, path = gmailStateFile()): void {
  const r = loadJson<unknown>(path);
  if (r.status === "unreadable") return;
  saveJson(path, s);
}

export function pruneDelivered(s: GmailState, nowMs: number): GmailState {
  const kept: Record<string, number> = {};
  for (const [id, ts] of Object.entries(s.delivered)) {
    if (nowMs - ts <= DELIVERED_TTL_MS) kept[id] = ts;
  }
  return { ...s, delivered: kept };
}

// --- pure decisions ---------------------------------------------------------------

const norm = (a: string) => a.trim().toLowerCase();

/** The bare address out of a From header ("Name <addr@x>" or "addr@x"). */
export function fromAddress(header: string): string {
  const m = /<([^>]+)>/.exec(header);
  return norm(m ? m[1] : header);
}

function domainOf(addr: string): string {
  const at = addr.lastIndexOf("@");
  return at < 0 ? "" : addr.slice(at + 1).trim().toLowerCase();
}

/** Sender gate: exact address in match.senders, or From domain (subdomains included) in match.senderDomains. */
export function matchSender(src: MailboxConfig | GmailMatch, fromHeader: string): { match: boolean; reason: string } {
  const match: GmailMatch | undefined = isMatchLiteral(src) ? src : src.match;
  const addr = fromAddress(fromHeader);
  const senders = (match?.senders ?? []).map(norm).filter(Boolean);
  if (addr && senders.includes(addr)) return { match: true, reason: `sender ${addr}` };
  const domain = domainOf(addr);
  for (const d of (match?.senderDomains ?? []).map((x) => norm(x).replace(/^@/, "")).filter(Boolean)) {
    if (domain && (domain === d || domain.endsWith("." + d))) return { match: true, reason: `domain ${domain} in ${d}` };
  }
  return { match: false, reason: "sender not matched" };
}

/** A GmailMatch literal carries its own criteria keys; a MailboxConfig carries `match`. */
function isMatchLiteral(src: MailboxConfig | GmailMatch): src is GmailMatch {
  const o = src as Record<string, unknown>;
  return "senderDomains" in o || "senders" in o || "subjectRegex" in o || "gmailQuery" in o;
}

/** Case-insensitive subject gate; a route without subjectRegex passes. */
export function matchSubject(subjectRegex: string | undefined, subject: string): { match: boolean; reason: string } {
  if (!subjectRegex) return { match: true, reason: "" };
  let re: RegExp;
  try { re = new RegExp(subjectRegex, "i"); } catch { return { match: false, reason: "subjectRegex invalid" }; }
  return re.test(subject ?? "") ? { match: true, reason: `subject ~/${subjectRegex}/i` } : { match: false, reason: "subject not matched" };
}

/**
 * Authentication-Results is split into ";"-separated entries; every entry
 * starting with dkim=pass is considered (dkim=fail/neutral/none never count).
 * The signing domain of an entry comes from header.d=, d=, or header.i= —
 * Gmail emits header.i=@domain or header.i=user@domain, so the domain is the
 * part after the last "@". True when any such domain is aligned with the From
 * domain (equal, or one is a subdomain of the other).
 */
export function dkimAligned(authResults: string, fromDomain: string): boolean {
  const ar = (authResults ?? "").toLowerCase();
  if (!ar || !fromDomain) return false;
  const aligned = (d: string) =>
    Boolean(d) && (d === fromDomain || fromDomain.endsWith("." + d) || d.endsWith("." + fromDomain));
  for (const raw of ar.split(";")) {
    const entry = raw.trim();
    if (!entry.startsWith("dkim=pass")) continue;
    const m = /header\.d=([\w.-]+)|\bd=([\w.-]+)/.exec(entry);
    if (m && aligned(m[1] ?? m[2] ?? "")) return true;
    const i = /header\.i=(\S+)/.exec(entry);
    if (i) {
      const v = i[1];
      const at = v.lastIndexOf("@");
      if (aligned(at < 0 ? v : v.slice(at + 1))) return true;
    }
  }
  return false;
}

export interface GmailMeta { id: string; from: string; subject: string; date: string; authResults: string }

export type GmailDecision =
  | { action: "deliver"; reason: string; route: GmailRoute }
  | { action: "ignore"; reason: string }
  | { action: "duplicate"; reason: string }
  | { action: "dkim-reject"; reason: string; route: GmailRoute };

/**
 * First matching route wins. A route matches when its sender criteria (exact
 * address or domain incl. subdomains) AND its optional subjectRegex both hit
 * (a route with only subjectRegex matches on subject alone); when its
 * gmailQuery is present the message id must be in the route's query id set.
 * requireDkimPass is per route: a route whose sender criteria match but whose
 * DKIM fails is rejected for that route and evaluation continues with the
 * following routes.
 */
export function decide(
  mb: MailboxConfig, meta: GmailMeta, deliveredIds: Set<string>,
  queryIds?: Map<string, Set<string>>,
): GmailDecision {
  if (deliveredIds.has(meta.id)) return { action: "duplicate", reason: "already delivered" };
  const addr = fromAddress(meta.from);
  const fromDomain = domainOf(addr);
  const hasSenderCriteria = (r: GmailRoute) =>
    Boolean((r.match.senders ?? []).length || (r.match.senderDomains ?? []).length);
  let dkimRejected: GmailRoute | undefined;
  for (const route of gmailRoutes(mb)) {
    const sender = matchSender(route.match, meta.from);
    const subject = matchSubject(route.match.subjectRegex, meta.subject);
    const senderCriteria = hasSenderCriteria(route);
    const senderOk = senderCriteria ? sender.match : true; // no sender criteria: subject (or everything) decides
    const subjectOk = route.match.subjectRegex ? subject.match : true;
    if (!senderOk || !subjectOk) continue;
    if (route.match.gmailQuery && !queryIds?.get(route.name)?.has(meta.id)) continue;
    if (route.requireDkimPass && !dkimAligned(meta.authResults, fromDomain)) {
      dkimRejected = dkimRejected ?? route; // rejected for this route; try the next
      continue;
    }
    const reasons = [senderCriteria ? sender.reason : null, subjectOk && route.match.subjectRegex ? subject.reason : null]
      .filter(Boolean).join("; ");
    return { action: "deliver", reason: reasons || "route matched", route };
  }
  if (dkimRejected) return { action: "dkim-reject", reason: "dkim=pass missing or d= not aligned", route: dkimRejected };
  return { action: "ignore", reason: "no route matched" };
}

export function deliveryLine(mb: MailboxConfig, meta: GmailMeta, route?: GmailRoute): string {
  const tag = route?.tag || route?.name || mb.name;
  return `[Mail:${tag}] id=${meta.id} from=${fromAddress(meta.from)} subject=${meta.subject} date=${meta.date}`;
}

// --- OAuth (gmail refresh token; never logged, never written) ---------------------

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
/** For tests. */
export function __resetTokenCache(): void { tokenCache.clear(); }

interface TokenFile { client_id?: string; client_secret?: string; refresh_token?: string; token_uri?: string }

export async function gmailAccessToken(mb: MailboxConfig, deps: GmailDeps = {}): Promise<string> {
  if (!mb.oauth?.tokenFile) throw new Error(`mailbox "${mb.name}" has no oauth.tokenFile`);
  const tf = expandHome(mb.oauth.tokenFile);
  const now = (deps.now ?? Date.now)();
  const cached = tokenCache.get(tf);
  if (cached && cached.expiresAt - 60_000 > now) return cached.token;
  const raw = JSON.parse(readFileSync(tf, "utf-8")) as TokenFile;
  let clientId = raw.client_id;
  let clientSecret = raw.client_secret;
  if ((!clientId || !clientSecret) && mb.oauth.coogleConfig) {
    try {
      const cc = JSON.parse(readFileSync(expandHome(mb.oauth.coogleConfig), "utf-8")) as
        { credentials?: { clientId?: string; clientSecret?: string } };
      clientId = clientId ?? cc.credentials?.clientId;
      clientSecret = clientSecret ?? cc.credentials?.clientSecret;
    } catch { /* coogle config optional */ }
  }
  if (!raw.refresh_token || !clientId || !clientSecret) throw new Error(`token file ${tf} lacks refresh_token/client credentials`);
  const body = new URLSearchParams({
    client_id: clientId, client_secret: clientSecret, refresh_token: raw.refresh_token, grant_type: "refresh_token",
  });
  const res = await (deps.fetch ?? doFetch)(raw.token_uri ?? DEFAULT_TOKEN_URI, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
  });
  if (!res.ok) throw new Error(`gmail token refresh failed: HTTP ${res.status}`);
  const j = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new Error("gmail token refresh returned no access_token");
  tokenCache.set(tf, { token: j.access_token, expiresAt: now + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

/** Service-account JSON key -> RS256-signed JWT -> Pub/Sub access token. */
export async function pubsubAccessToken(keyFile: string, deps: GmailDeps = {}): Promise<string> {
  const key = JSON.parse(readFileSync(expandHome(keyFile), "utf-8")) as
    { client_email?: string; private_key?: string; token_uri?: string };
  if (!key.client_email || !key.private_key) throw new Error(`service-account key ${keyFile} lacks client_email/private_key`);
  const { createSign } = await import("node:crypto");
  const now = Math.floor((deps.now ?? Date.now)() / 1000);
  const tokenUri = key.token_uri ?? DEFAULT_TOKEN_URI;
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(JSON.stringify({
    iss: key.client_email, scope: PUBSUB_SCOPE, aud: tokenUri, exp: now + 3600, iat: now,
  }));
  const sign = createSign("RSA-SHA256");
  sign.update(`${head}.${claim}`);
  const jwt = `${head}.${claim}.${b64url(sign.sign(key.private_key))}`;
  const res = await (deps.fetch ?? doFetch)(tokenUri, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  if (!res.ok) throw new Error(`pubsub token exchange failed: HTTP ${res.status}`);
  const j = (await res.json()) as { access_token?: string };
  if (!j.access_token) throw new Error("pubsub token exchange returned no access_token");
  return j.access_token;
}

// --- Gmail REST ---------------------------------------------------------------------

async function gmailFetch(mb: MailboxConfig, deps: GmailDeps, path: string, init?: RequestInit): Promise<Response> {
  const token = await gmailAccessToken(mb, deps);
  return (deps.fetch ?? doFetch)(`${GMAIL}${path}`, {
    ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${token}` },
  });
}

export async function fetchMeta(mb: MailboxConfig, id: string, deps: GmailDeps): Promise<GmailMeta> {
  const q = new URLSearchParams({ format: "metadata" });
  for (const h of ["From", "Subject", "Date", "Authentication-Results"]) q.append("metadataHeaders", h);
  const res = await gmailFetch(mb, deps, `/users/me/messages/${encodeURIComponent(id)}?${q}`);
  if (!res.ok) throw new Error(`gmail messages.get ${id} failed: HTTP ${res.status}`);
  const j = (await res.json()) as { payload?: { headers?: { name?: string; value?: string }[] } };
  const hdr = (name: string) =>
    (j.payload?.headers ?? []).find((h) => (h.name ?? "").toLowerCase() === name.toLowerCase())?.value ?? "";
  return { id, from: hdr("From"), subject: hdr("Subject"), date: hdr("Date"), authResults: hdr("Authentication-Results") };
}

export interface ProcessResult { delivered: number; ignored: number; dkimRejected: number; lines: string[] }

/**
 * Per-route gmailQuery id sets: one messages.list per route that has a
 * gmailQuery, q="in:inbox newer_than:2d (<query>)", returned ids as the
 * route's id set. Route name -> matching message ids.
 */
export async function fetchRouteQueryIds(
  mb: MailboxConfig, deps: GmailDeps,
): Promise<Map<string, Set<string>>> {
  const result = new Map<string, Set<string>>();
  for (const route of gmailRoutes(mb)) {
    const q = route.match.gmailQuery;
    if (!q) continue;
    const params = new URLSearchParams({ q: `in:inbox newer_than:2d (${q})`, maxResults: "500" });
    const res = await gmailFetch(mb, deps, `/users/me/messages?${params}`);
    const ids = new Set<string>();
    if (res.ok) {
      const j = (await res.json()) as { messages?: { id?: string }[] };
      for (const m of j.messages ?? []) if (m.id) ids.add(m.id);
    } else {
      (deps.log ?? doLog)(`mail-gmail: ${mb.name} route ${route.name} gmailQuery list failed: HTTP ${res.status}`);
    }
    result.set(route.name, ids);
  }
  return result;
}

/**
 * Process candidate message ids: fetch metadata, decide, deliver matches.
 * Marks delivered only on an ok deliver result (failed ones retry next cycle).
 * dryRun: report what would be delivered, deliver nothing, change no state.
 * Never logs bodies; one line per delivered / dkim-rejected message.
 */
export async function processNew(
  mb: MailboxConfig, ids: string[], deps: GmailDeps = {}, dryRun = false,
): Promise<ProcessResult> {
  const logf = deps.log ?? doLog;
  const load = deps.loadState ?? loadGmailState;
  const save = deps.saveState ?? saveGmailState;
  const deliver = deps.deliver ?? deliverToOwner;
  const now = (deps.now ?? Date.now)();
  const state = load();
  const deliveredIds = new Set(Object.keys(state.delivered));
  const queryIds = await fetchRouteQueryIds(mb, deps);
  const out: ProcessResult = { delivered: 0, ignored: 0, dkimRejected: 0, lines: [] };
  let stateDirty = false;
  for (const id of ids) {
    if (deliveredIds.has(id)) continue;
    const meta = await fetchMeta(mb, id, deps);
    const d = decide(mb, meta, deliveredIds, queryIds);
    if (d.action === "ignore") { out.ignored++; continue; } // no route matched: untouched, no log
    if (d.action === "duplicate") continue; // unreachable here (skipped above); narrows the union
    if (d.action === "dkim-reject") {
      out.dkimRejected++;
      out.lines.push(`mail-gmail: ${mb.name} rejected id=${id} route=${d.route.name} from=${domainOf(fromAddress(meta.from)) || "?"} reason=${d.reason}`);
      logf(out.lines[out.lines.length - 1]);
      continue;
    }
    if (dryRun) {
      out.delivered++;
      out.lines.push(`would deliver id=${id} route=${d.route.name} reason=${d.reason} :: ${deliveryLine(mb, meta, d.route)}`);
      continue;
    }
    const r = await deliver(mb, d.route, deliveryLine(mb, meta, d.route));
    if (!r.ok) continue; // not marked: retried next cycle
    out.delivered++;
    deliveredIds.add(id);
    state.delivered[id] = now;
    stateDirty = true;
    out.lines.push(`mail-gmail: ${mb.name} delivered id=${id} route=${d.route.name} from=${domainOf(fromAddress(meta.from)) || "?"} reason=${d.reason}`);
    logf(out.lines[out.lines.length - 1]);
  }
  if (stateDirty && !dryRun) save(pruneDelivered(state, now));
  return out;
}

/** Resync after a 404 on history: scan the recent inbox, reset historyId from the profile. */
export async function resync(mb: MailboxConfig, deps: GmailDeps = {}): Promise<void> {
  const logf = deps.log ?? doLog;
  logf(`mail-gmail: ${mb.name} history expired (404) — resyncing from the last 2 days of INBOX`);
  await scanRecentInbox(mb, deps);
  const p = await gmailFetch(mb, deps, "/users/me/profile");
  if (p.ok) {
    const j = (await p.json()) as { historyId?: string };
    if (j.historyId) {
      const save = deps.saveState ?? saveGmailState;
      const s = (deps.loadState ?? loadGmailState)();
      s.lastHistoryId = j.historyId;
      save(s);
    }
  }
}

/** messages.list q="in:inbox newer_than:2d" through the normal route matching and dedup. */
export async function scanRecentInbox(mb: MailboxConfig, deps: GmailDeps = {}): Promise<void> {
  const logf = deps.log ?? doLog;
  const q = new URLSearchParams({ q: "in:inbox newer_than:2d", maxResults: "500" });
  const res = await gmailFetch(mb, deps, `/users/me/messages?${q}`);
  if (res.ok) {
    const j = (await res.json()) as { messages?: { id?: string }[] };
    const ids = (j.messages ?? []).map((m) => m.id).filter((x): x is string => Boolean(x));
    await processNew(mb, ids, deps);
  } else {
    logf(`mail-gmail: ${mb.name} resync messages.list failed: HTTP ${res.status}`);
  }
}

/**
 * One history pass: users.history.list from the stored historyId (messageAdded,
 * INBOX, following nextPageToken), then process the new ids and advance the
 * stored historyId. HTTP 404 -> resync.
 */
export async function processHistory(mb: MailboxConfig, deps: GmailDeps = {}): Promise<ProcessResult | null> {
  const state = (deps.loadState ?? loadGmailState)();
  if (!state.lastHistoryId) {
    (deps.log ?? doLog)(`mail-gmail: ${mb.name} no historyId stored — waiting for the start-up watch/profile seed`);
    return null;
  }
  const ids: string[] = [];
  let newHistoryId = state.lastHistoryId;
  let pageToken: string | undefined;
  do {
    const q = new URLSearchParams({
      startHistoryId: state.lastHistoryId, historyTypes: "messageAdded", labelId: "INBOX", maxResults: "100",
      ...(pageToken ? { pageToken } : {}),
    });
    const res = await gmailFetch(mb, deps, `/users/me/history?${q}`);
    if (res.status === 404) { await resync(mb, deps); return null; }
    if (!res.ok) throw new Error(`gmail history failed: HTTP ${res.status}`);
    const j = (await res.json()) as {
      historyId?: string; nextPageToken?: string;
      history?: { messagesAdded?: { message?: { id?: string } }[] }[];
    };
    for (const h of j.history ?? []) {
      for (const a of h.messagesAdded ?? []) if (a.message?.id) ids.push(a.message.id);
    }
    if (j.historyId) newHistoryId = j.historyId;
    pageToken = j.nextPageToken;
  } while (pageToken);
  const r = await processNew(mb, ids, deps);
  const save = deps.saveState ?? saveGmailState;
  const s = (deps.loadState ?? loadGmailState)();
  s.lastHistoryId = newHistoryId;
  save(pruneDelivered(s, (deps.now ?? Date.now)()));
  return r;
}

/**
 * Watch renewal: POST users/me/watch when no topic is unset, the watch is
 * missing or older than 24 h; store historyId + expiration. Without a topic
 * (poll-only) the historyId is bootstrapped from users/me/profile instead.
 */
export async function ensureWatch(mb: MailboxConfig, deps: GmailDeps = {}): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const load = deps.loadState ?? loadGmailState;
  const save = deps.saveState ?? saveGmailState;
  const state = load();
  const topic = mb.pubsub?.topic;
  const stale = !state.lastWatchAt || now - state.lastWatchAt >= WATCH_REFRESH_MS
    || !state.lastHistoryId
    || (state.watchExpiration !== undefined && state.watchExpiration - now < WATCH_REFRESH_MS);
  if (topic && stale) {
    const res = await gmailFetch(mb, deps, "/users/me/watch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topicName: topic, labelIds: ["INBOX"], labelFilterBehavior: "include" }),
    });
    if (!res.ok) throw new Error(`gmail watch failed: HTTP ${res.status}`);
    const j = (await res.json()) as { historyId?: string; expiration?: string };
    const s = load();
    s.lastWatchAt = now;
    s.watchExpiration = j.expiration ? Number(j.expiration) : now + WATCH_REFRESH_MS;
    if (j.historyId) s.lastHistoryId = j.historyId;
    save(s);
    return;
  }
  if (!state.lastHistoryId) {
    const p = await gmailFetch(mb, deps, "/users/me/profile");
    if (p.ok) {
      const j = (await p.json()) as { historyId?: string };
      if (j.historyId) {
        const s = load();
        s.lastHistoryId = j.historyId;
        save(s);
      }
    }
  }
}

/** True when push (Pub/Sub pull) is configured; otherwise poll-only. */
export function pushConfigured(mb: MailboxConfig): boolean {
  return Boolean(mb.pubsub?.subscription && mb.pubsub?.serviceAccountKeyFile);
}

// --- runner -------------------------------------------------------------------------

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms).unref?.());

async function pullLoop(mb: MailboxConfig, signal: { stopped: boolean }, deps: GmailDeps): Promise<void> {
  const logf = deps.log ?? doLog;
  let backoff = PULL_BACKOFF_MIN;
  let enoentLogged = false;
  while (!signal.stopped) {
    try {
      const token = await pubsubAccessToken(mb.pubsub!.serviceAccountKeyFile!, deps);
      const res = await (deps.fetch ?? doFetch)(`${PUBSUB}/${mb.pubsub!.subscription}:pull`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ returnImmediately: false, maxMessages: 10 }),
      });
      if (!res.ok) throw new Error(`pubsub pull failed: HTTP ${res.status}`);
      const j = (await res.json()) as {
        receivedMessages?: { ackId?: string; message?: { data?: string } }[];
      };
      for (const m of j.receivedMessages ?? []) {
        if (signal.stopped) return;
        if (m.ackId) {
          await (deps.fetch ?? doFetch)(`${PUBSUB}/${mb.pubsub!.subscription}:acknowledge`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ ackId: m.ackId }),
          }).catch(() => {});
        }
        // data is base64 JSON {emailAddress, historyId}; process from the stored historyId
        if (m.message?.data) {
          try { JSON.parse(Buffer.from(m.message.data, "base64").toString("utf-8")); } catch { /* ignore malformed */ }
        }
        await processHistory(mb, deps);
      }
      backoff = PULL_BACKOFF_MIN;
    } catch (e) {
      const missingKey = (e as NodeJS.ErrnoException)?.code === "ENOENT";
      if (missingKey) backoff = PULL_BACKOFF_MAX; // recheck every 300 s, log once per start
      if (!missingKey || !enoentLogged) {
        logf(`mail-gmail: ${mb.name} pull error: ${e instanceof Error ? e.message : String(e)} — retry in ${Math.round(backoff / 1000)}s`);
      }
      if (missingKey) enoentLogged = true;
    }
    if (signal.stopped) return;
    await delay(backoff);
    backoff = Math.min(backoff * 2, PULL_BACKOFF_MAX);
  }
}

async function pollCycle(mb: MailboxConfig, deps: GmailDeps): Promise<void> {
  try {
    await processHistory(mb, deps);
  } catch (e) {
    (deps.log ?? doLog)(`mail-gmail: ${mb.name} poll failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Start the gmail runner for one mailbox: watch on start and every 24 h, push
 * pull loop when configured (else poll-only, logged once per start), poll every
 * pollSeconds (default 180). All timers unref'd. Returns a stop function.
 */
export function startGmailIngress(mb: MailboxConfig, deps: GmailDeps = {}): () => void {
  const signal = { stopped: false };
  const logf = deps.log ?? doLog;
  const timers: NodeJS.Timeout[] = [];

  void (async () => {
    try {
      const fresh = !(deps.loadState ?? loadGmailState)().lastHistoryId;
      await ensureWatch(mb, deps);
      const st = (deps.loadState ?? loadGmailState)();
      logf(st.watchExpiration && mb.pubsub?.topic
        ? `mail-gmail: ${mb.name} watch active until ${new Date(st.watchExpiration).toISOString()}, historyId ${st.lastHistoryId ?? "?"}`
        : `mail-gmail: ${mb.name} poll-only, historyId ${st.lastHistoryId ?? "?"}`);
      if (fresh && st.lastHistoryId) {
        logf(`mail-gmail: ${mb.name} first start — scanning the last 2 days of INBOX`);
        await scanRecentInbox(mb, deps);
      }
    } catch (e) {
      logf(`mail-gmail: ${mb.name} watch failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (signal.stopped) return;
    if (pushConfigured(mb)) void pullLoop(mb, signal, deps);
    else logf(`mail-gmail: ${mb.name} no Pub/Sub key file — poll-only mode`);
  })();

  const pollMs = (mb.pollSeconds ?? DEFAULT_POLL_S) * 1000;
  timers.push(setInterval(() => { if (!signal.stopped) void pollCycle(mb, deps); }, pollMs));
  timers.push(setInterval(() => {
    if (signal.stopped) return;
    ensureWatch(mb, deps).catch((e) => logf(`mail-gmail: ${mb.name} watch renewal failed: ${e instanceof Error ? e.message : String(e)}`));
  }, WATCH_REFRESH_MS));
  for (const t of timers) t.unref?.();

  return () => { signal.stopped = true; for (const t of timers) clearInterval(t); };
}

// --- CLI support ------------------------------------------------------------------------

/** `mail gmail-check --mailbox <n> [--since 1d] [--dry-run]` backing function. */
export async function gmailCheck(
  name: string, opts: { since?: string; dryRun?: boolean } = {}, deps: GmailDeps = {},
): Promise<ProcessResult> {
  const mb = findMailbox(name);
  if (!mb) throw new Error(`unknown mailbox "${name}"`);
  if (mb.kind !== "gmail") throw new Error(`mailbox "${name}" is not kind gmail`);
  if (opts.since) {
    const q = new URLSearchParams({ q: `in:inbox newer_than:${opts.since}`, maxResults: "500" });
    const res = await gmailFetch(mb, deps, `/users/me/messages?${q}`);
    if (!res.ok) throw new Error(`gmail messages.list failed: HTTP ${res.status}`);
    const j = (await res.json()) as { messages?: { id?: string }[] };
    const ids = (j.messages ?? []).map((m) => m.id).filter((x): x is string => Boolean(x));
    return processNew(mb, ids, deps, opts.dryRun);
  }
  const r = await processHistory(mb, deps);
  return r ?? { delivered: 0, ignored: 0, dkimRejected: 0, lines: [] };
}