import "./home-guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";

import { loadMailConfig, gmailRoutes, type MailboxConfig } from "../src/daemon/mail-core.js";
import {
  matchSender, matchSubject, dkimAligned, decide, deliveryLine, fromAddress, pruneDelivered,
  processNew, processHistory, resync, ensureWatch, pushConfigured, startGmailIngress,
  gmailAccessToken, pubsubAccessToken, __resetTokenCache,
  type GmailDeps, type GmailState, type GmailMeta,
} from "../src/daemon/mail-gmail.js";

// --- fixtures ----------------------------------------------------------------

const oauthDir = mkdtempSync(join(tmpdir(), "gmail-fixture-"));
const tokenFile = join(oauthDir, "token.json");
writeFileSync(tokenFile, JSON.stringify({ refresh_token: "rt", client_id: "cid", client_secret: "csec", token_uri: "https://oauth.example.org/token" }));

const mb: MailboxConfig = {
  name: "site", kind: "gmail", owner: "Site Owner",
  oauth: { tokenFile },
  match: { senderDomains: ["example.org"], senders: ["vip@other.org"] },
};

/** A fetch that answers the OAuth refresh then delegates to the given routes. */
function authed(routes: Array<{ match: RegExp; handler: (url: string, init?: RequestInit) => Response | Promise<Response> }>): GmailDeps["fetch"] {
  return fakeFetch([
    { match: /oauth\.example\.org\/token/, handler: () => json({ access_token: "tok", expires_in: 3600 }) },
    ...routes,
  ]);
}

const meta = (o: Partial<GmailMeta> & { id: string }): GmailMeta => ({
  from: "n@example.org", subject: "s", date: "d", authResults: "", ...o,
});

/** In-memory state + captured deliveries + captured log lines. */
function harness(initial: Partial<GmailState> = {}) {
  let state: GmailState = { delivered: {}, ...initial };
  const delivered: string[] = [];
  const logs: string[] = [];
  const deps: GmailDeps = {
    loadState: () => state,
    saveState: (s) => { state = s; },
    deliver: async (_mb, _route, body) => { delivered.push(body); return { ok: true, detail: "ok" }; },
    log: (l) => logs.push(l),
  };
  return { deps, delivered, logs, getState: () => state };
}

/** A fake fetch that routes by URL substring; handlers return a Response. */
function fakeFetch(routes: Array<{ match: RegExp; handler: (url: string, init?: RequestInit) => Response | Promise<Response> }>): GmailDeps["fetch"] {
  return async (url, init) => {
    for (const r of routes) {
      if (r.match.test(url)) return r.handler(url, init);
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const msgMeta = (id: string, from: string, extra: Partial<GmailMeta> = {}) =>
  json({ payload: { headers: [
    { name: "From", value: from },
    { name: "Subject", value: extra.subject ?? "subj" },
    { name: "Date", value: extra.date ?? "Mon, 01 Jan 2026 00:00:00 +0000" },
    { name: "Authentication-Results", value: extra.authResults ?? "" },
  ] } });

// --- pure decisions -----------------------------------------------------------

test("matchSender: domain, subdomain, exact address, non-match", () => {
  assert.equal(matchSender(mb, "a@example.org").match, true);
  assert.equal(matchSender(mb, "a@sub.example.org").match, true); // subdomain
  assert.equal(matchSender(mb, "a@EXAMPLE.ORG").match, true); // case-insensitive
  assert.equal(matchSender(mb, "vip@other.org").match, true); // exact address
  assert.equal(matchSender(mb, "x@evil.com").match, false);
  assert.equal(matchSender(mb, "x@notexample.org").match, false); // suffix, not subdomain
});

test("dkimAligned: pass aligned, fail absent, fail misaligned", () => {
  assert.equal(dkimAligned("dkim=pass header.d=example.org", "example.org"), true);
  assert.equal(dkimAligned("dkim=pass header.d=sub.example.org", "example.org"), true); // subdomain relation
  assert.equal(dkimAligned("dkim=fail header.d=example.org", "example.org"), false);
  assert.equal(dkimAligned("dkim=pass header.d=evil.com", "example.org"), false); // misaligned
  assert.equal(dkimAligned("", "example.org"), false);
});

test("dkimAligned: Gmail header.i= form, every dkim=pass entry checked", () => {
  // Gmail-style Authentication-Results with header.i= and two dkim=pass entries
  const gmailHeader = [
    "mx.google.com;",
    "       dkim=pass header.i=@alerts.example.com header.s=sel1 header.b=abc123;",
    "       dkim=pass header.i=@mailer.example.net header.s=sel1 header.b=abc123;",
  ].join("\n");
  assert.equal(dkimAligned(gmailHeader, "alerts.example.com"), true); // first entry aligns
  assert.equal(dkimAligned(gmailHeader, "example.org"), false); // neither entry aligns
  assert.equal(dkimAligned("dkim=pass header.i=noreply@sub.example.com", "example.com"), true); // user@domain form
  assert.equal(dkimAligned("dkim=fail header.i=@example.com", "example.com"), false); // fail never counts
  assert.equal(dkimAligned("dkim=neutral header.i=@example.com", "example.com"), false);
  assert.equal(dkimAligned("dkim=none header.i=@example.com", "example.com"), false);
  // a non-aligned first pass entry does not block an aligned later entry
  assert.equal(
    dkimAligned("dkim=pass header.i=@mailer.example.net; dkim=pass header.d=example.org", "example.org"),
    true,
  );
  // bare d= still works alongside header.i=
  assert.equal(dkimAligned("dkim=pass d=example.org", "example.org"), true);
});

test("decide: deliver / ignore / duplicate / dkim-reject", () => {
  const noDkim: MailboxConfig = { ...mb, requireDkimPass: true };
  const m = meta({ id: "1", from: "a@example.org" });
  assert.equal(decide(mb, m, new Set()).action, "deliver");
  assert.equal(decide(mb, meta({ id: "2", from: "a@evil.com" }), new Set()).action, "ignore");
  assert.equal(decide(mb, m, new Set(["1"])).action, "duplicate");
  assert.equal(decide(noDkim, m, new Set()).action, "dkim-reject"); // no auth-results
  assert.equal(decide(noDkim, meta({ id: "3", from: "a@example.org", authResults: "dkim=pass header.d=example.org" }), new Set()).action, "deliver");
});

test("fromAddress + deliveryLine shape", () => {
  assert.equal(fromAddress("Name <A@X.org>"), "a@x.org");
  const line = deliveryLine(mb, meta({ id: "9", from: "N <a@example.org>", subject: "Hi", date: "D" }));
  assert.equal(line, "[Mail:site] id=9 from=a@example.org subject=Hi date=D");
});

test("pruneDelivered drops ids older than 30 days", () => {
  const now = 100 * 24 * 3600_000;
  const s: GmailState = { delivered: { old: now - 31 * 24 * 3600_000, fresh: now - 1 * 24 * 3600_000 } };
  const pruned = pruneDelivered(s, now);
  assert.deepEqual(Object.keys(pruned.delivered), ["fresh"]);
});

// --- processNew ---------------------------------------------------------------

test("processNew: delivers a match, ignores a non-match, never logs bodies", async () => {
  const h = harness();
  const fetch = authed([
    { match: /messages\/m1\?/, handler: () => msgMeta("m1", "a@example.org", { subject: "SECRET BODY SUBJECT" }) },
    { match: /messages\/m2\?/, handler: () => msgMeta("m2", "x@evil.com") },
  ]);
  const r = await processNew(mb, ["m1", "m2"], { ...h.deps, fetch });
  assert.equal(r.delivered, 1);
  assert.equal(r.ignored, 1);
  assert.equal(h.delivered.length, 1);
  assert.match(h.delivered[0], /^\[Mail:site\] id=m1 /);
  // no body content leaked into log lines (subject is metadata, not the body)
  assert.ok(h.logs.every((l) => !l.includes("SECRET")));
  assert.ok(h.getState().delivered.m1 > 0); // marked delivered
});

test("processNew: dedup across cycles (push then poll)", async () => {
  const h = harness();
  const fetch = authed([
    { match: /messages\/m1\?/, handler: () => msgMeta("m1", "a@example.org") },
  ]);
  const d = { ...h.deps, fetch };
  const first = await processNew(mb, ["m1"], d);
  assert.equal(first.delivered, 1);
  const second = await processNew(mb, ["m1"], d); // same id again
  assert.equal(second.delivered, 0);
  assert.equal(h.delivered.length, 1); // delivered only once
});

test("processNew: dry-run delivers nothing and changes no state", async () => {
  const h = harness();
  const fetch = authed([
    { match: /messages\/m1\?/, handler: () => msgMeta("m1", "a@example.org") },
  ]);
  const r = await processNew(mb, ["m1"], { ...h.deps, fetch }, true);
  assert.equal(r.delivered, 1); // would deliver
  assert.equal(h.delivered.length, 0); // delivered nothing
  assert.equal(Object.keys(h.getState().delivered).length, 0); // state unchanged
  assert.ok(r.lines.some((l) => l.startsWith("would deliver")));
});

test("processNew: failed deliver is not marked, retried next cycle", async () => {
  let state: GmailState = { delivered: {} };
  let attempt = 0;
  const fetch = authed([
    { match: /messages\/m1\?/, handler: () => msgMeta("m1", "a@example.org") },
  ]);
  const deps: GmailDeps = {
    fetch, loadState: () => state, saveState: (s) => { state = s; }, log: () => {},
    deliver: async () => { attempt++; return attempt === 1 ? { ok: false, detail: "boom" } : { ok: true, detail: "ok" }; },
  };
  const first = await processNew(mb, ["m1"], deps);
  assert.equal(first.delivered, 0); // failed
  assert.equal(Object.keys(state.delivered).length, 0); // not marked
  const second = await processNew(mb, ["m1"], deps);
  assert.equal(second.delivered, 1); // retried and ok
  assert.ok(state.delivered.m1 > 0);
});

test("processNew: dkim-reject logs one line and does not deliver", async () => {
  const h = harness();
  const noDkim: MailboxConfig = { ...mb, requireDkimPass: true };
  const fetch = authed([
    { match: /messages\/m1\?/, handler: () => msgMeta("m1", "a@example.org", { authResults: "dkim=fail" }) },
  ]);
  const r = await processNew(noDkim, ["m1"], { ...h.deps, fetch });
  assert.equal(r.dkimRejected, 1);
  assert.equal(r.delivered, 0);
  assert.equal(h.delivered.length, 0);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /rejected id=m1/);
});

// --- history + 404 resync ------------------------------------------------------

test("processHistory: follows history, delivers new inbox ids, advances historyId", async () => {
  const h = harness({ lastHistoryId: "100" });
  const fetch = authed([
    { match: /\/history\?/, handler: () => json({ historyId: "200", history: [{ messagesAdded: [{ message: { id: "m1" } }] }] }) },
    { match: /messages\/m1\?/, handler: () => msgMeta("m1", "a@example.org") },
  ]);
  const r = await processHistory(mb, { ...h.deps, fetch });
  assert.equal(r?.delivered, 1);
  assert.equal(h.getState().lastHistoryId, "200"); // advanced
  assert.equal(h.delivered.length, 1);
});

test("processHistory: HTTP 404 triggers resync from messages.list + profile reset", async () => {
  const h = harness({ lastHistoryId: "100" });
  const fetch = authed([
    { match: /\/history\?/, handler: () => json({ error: "gone" }, 404) },
    { match: /\/messages\?q=in%3Ainbox/, handler: () => json({ messages: [{ id: "m9" }] }) },
    { match: /messages\/m9\?/, handler: () => msgMeta("m9", "a@example.org") },
    { match: /\/profile/, handler: () => json({ historyId: "999" }) },
  ]);
  const r = await processHistory(mb, { ...h.deps, fetch });
  assert.equal(r, null); // resync path returns null
  assert.equal(h.getState().lastHistoryId, "999"); // reset from profile
  assert.equal(h.delivered.length, 1); // resync delivered the recent inbox mail
});

test("processHistory: no stored historyId is a no-op", async () => {
  const h = harness({});
  const r = await processHistory(mb, { ...h.deps, fetch: async () => { throw new Error("should not fetch"); } });
  assert.equal(r, null);
  assert.equal(h.delivered.length, 0);
});

// --- watch renewal -------------------------------------------------------------

test("ensureWatch: POSTs watch when topic set and stale, stores historyId + expiration", async () => {
  let now = 1000;
  const h = harness({});
  let watchBody: unknown;
  const fetch = authed([
    { match: /\/users\/me\/watch/, handler: (_u, init) => { watchBody = JSON.parse(String(init?.body)); return json({ historyId: "50", expiration: "7000" }); } },
  ]);
  const topicMb: MailboxConfig = { ...mb, pubsub: { topic: "projects/p/topics/inbox" } };
  await ensureWatch(topicMb, { ...h.deps, fetch, now: () => now });
  assert.equal(watchBody && (watchBody as { topicName?: string }).topicName !== undefined, true);
  assert.equal((watchBody as { labelIds?: string[] }).labelIds?.[0], "INBOX");
  assert.equal((watchBody as { labelFilterBehavior?: string }).labelFilterBehavior, "include");
  assert.equal(h.getState().lastHistoryId, "50");
  assert.equal(h.getState().watchExpiration, 7000);
  assert.equal(h.getState().lastWatchAt, 1000);
});

test("ensureWatch: skips watch when fresh (<24h), bootstraps historyId from profile when no topic", async () => {
  const now = 100 * 3600_000; // well within 24h of lastWatchAt
  const h = harness({ lastWatchAt: now - 1000 });
  let watchCalled = false;
  const pollMb: MailboxConfig = { ...mb, pubsub: { topic: undefined } }; // no topic -> poll-only bootstrap
  const fetch = authed([
    { match: /\/users\/me\/watch/, handler: () => { watchCalled = true; return json({}); } },
    { match: /\/users\/me\/profile/, handler: () => json({ historyId: "777" }) },
  ]);
  await ensureWatch(pollMb, { ...h.deps, fetch, now: () => now });
  assert.equal(watchCalled, false); // no watch POST without a topic
  assert.equal(h.getState().lastHistoryId, "777"); // bootstrapped from profile
});

// --- poll-only mode ------------------------------------------------------------

test("pushConfigured: true only with subscription + service-account key", () => {
  assert.equal(pushConfigured({ ...mb, pubsub: { subscription: "s", serviceAccountKeyFile: "k" } }), true);
  assert.equal(pushConfigured({ ...mb, pubsub: { subscription: "s" } }), false);
  assert.equal(pushConfigured({ ...mb, pubsub: { serviceAccountKeyFile: "k" } }), false);
  assert.equal(pushConfigured(mb), false);
});

// --- OAuth tokens (never written, cached) --------------------------------------

test("gmailAccessToken: refreshes, caches until expiry-60s, never writes the token", async () => {
  __resetTokenCache();
  const dir = mkdtempSync(join(tmpdir(), "gmail-oauth-"));
  const tokenFile = join(dir, "token.json");
  writeFileSync(tokenFile, JSON.stringify({ refresh_token: "rt", client_id: "cid", client_secret: "csec", token_uri: "https://oauth.example.org/token" }));
  let refreshes = 0;
  let now = 0;
  const fetch = fakeFetch([
    { match: /oauth\.example\.org\/token/, handler: () => { refreshes++; return json({ access_token: `tok${refreshes}`, expires_in: 3600 }); } },
  ]);
  const oauthMb: MailboxConfig = { ...mb, oauth: { tokenFile } };
  const d = { fetch, now: () => now };
  const t1 = await gmailAccessToken(oauthMb, d);
  const t2 = await gmailAccessToken(oauthMb, d); // cached, no second refresh
  assert.equal(t1, "tok1");
  assert.equal(t2, "tok1");
  assert.equal(refreshes, 1);
  now = 3600_000 - 60_001; // just outside the 60s guard window -> still cached
  await gmailAccessToken(oauthMb, d);
  assert.equal(refreshes, 1);
  now = 3600_000 - 30_000; // inside the 60s guard window -> refresh
  const t3 = await gmailAccessToken(oauthMb, d);
  assert.equal(refreshes, 2);
  assert.equal(t3, "tok2");
  // token file is unchanged (no token written back)
  const onDisk = JSON.parse(readFileSync(tokenFile, "utf-8"));
  assert.equal(onDisk.access_token, undefined);
  __resetTokenCache();
});

test("pubsubAccessToken: signs a JWT and exchanges it for a token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gmail-pubsub-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyFile = join(dir, "sa.json");
  writeFileSync(keyFile, JSON.stringify({
    client_email: "sa@example.org",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: "https://oauth.example.org/token",
  }));
  let assertion: string | undefined;
  const fetch = fakeFetch([
    { match: /oauth\.example\.org\/token/, handler: (_u, init) => {
      const body = new URLSearchParams(String(init?.body));
      assertion = body.get("assertion") ?? undefined;
      return json({ access_token: "pubsub-tok" });
    } },
  ]);
  const tok = await pubsubAccessToken(keyFile, { fetch, now: () => 0 });
  assert.equal(tok, "pubsub-tok");
  assert.ok(assertion && assertion.split(".").length === 3); // a JWT
});

// --- routes --------------------------------------------------------------------

const routed: MailboxConfig = {
  name: "site", kind: "gmail", owner: "Default Owner", oauth: { tokenFile },
  routes: [
    { name: "jobs", match: { senderDomains: ["jobs.example.org"] }, owner: "Jobs Owner", tag: "jobs", requireDkimPass: true },
    { name: "general", match: { senderDomains: ["example.org"], subjectRegex: "invoice" }, owner: "General Owner" },
  ],
};

test("gmailRoutes: legacy top-level match/owner/requireDkimPass normalises into one route named after the mailbox", () => {
  const routes = gmailRoutes(mb); // mb has top-level match, no routes
  assert.equal(routes.length, 1);
  assert.equal(routes[0].name, "site");
  assert.deepEqual(routes[0].match, mb.match);
  assert.equal(routes[0].owner, "Site Owner");
  assert.equal(routes[0].requireDkimPass, undefined);
  const strict: MailboxConfig = { ...mb, requireDkimPass: true };
  assert.equal(gmailRoutes(strict)[0].requireDkimPass, true);
  const withRoutes = gmailRoutes(routed);
  assert.deepEqual(withRoutes.map((r) => r.name), ["jobs", "general"]);
});

test("decide: two routes, first match wins; per-route owner and [Mail:<tag>] prefix", () => {
  const jobsMail = meta({ id: "j1", from: "hr@sub.jobs.example.org", authResults: "dkim=pass header.d=jobs.example.org" });
  const d = decide(routed, jobsMail, new Set());
  assert.equal(d.action, "deliver");
  assert.equal(d.action === "deliver" && d.route.name, "jobs");
  assert.match(deliveryLine(routed, jobsMail, d.action === "deliver" ? d.route : undefined), /^\[Mail:jobs\] id=j1 /);
  // a jobs.example.org sender that fails DKIM on route "jobs" falls through:
  // route "general" does not match its domain -> dkim-reject logged once
  const badDkim = meta({ id: "j2", from: "hr@jobs.example.org", authResults: "dkim=fail" });
  const d2 = decide(routed, badDkim, new Set());
  assert.equal(d2.action, "dkim-reject");
  // general route: sender domain + subjectRegex both hit, no tag -> prefix = route name
  const gen = meta({ id: "g1", from: "a@example.org", subject: "Your INVOICE" });
  const d3 = decide(routed, gen, new Set());
  assert.equal(d3.action, "deliver");
  assert.equal(d3.action === "deliver" && d3.route.name, "general");
  assert.match(deliveryLine(routed, gen, d3.action === "deliver" ? d3.route : undefined), /^\[Mail:general\] id=g1 /);
});

test("decide: no route matches -> ignore (untouched); subjectRegex alone matches on subject", () => {
  const d = decide(routed, meta({ id: "n1", from: "x@evil.com", subject: "nothing" }), new Set());
  assert.equal(d.action, "ignore");
  const subjectOnly: MailboxConfig = {
    name: "s", kind: "gmail", owner: "O", oauth: { tokenFile },
    routes: [{ name: "alerts", match: { subjectRegex: "^ALERT" }, owner: "Ops" }],
  };
  const hit = decide(subjectOnly, meta({ id: "s1", from: "anyone@anywhere.com", subject: "Alert: disk full" }), new Set());
  assert.equal(hit.action, "deliver");
  assert.equal(hit.action === "deliver" && hit.route.name, "alerts");
  const miss = decide(subjectOnly, meta({ id: "s2", from: "anyone@anywhere.com", subject: "quiet" }), new Set());
  assert.equal(miss.action, "ignore");
});

test("matchSubject: case-insensitive, invalid regex never matches", () => {
  assert.equal(matchSubject("Hi", "say hi there").match, true);
  assert.equal(matchSubject(undefined, "x").match, true);
  assert.equal(matchSubject("(", "x").match, false);
});

test("processNew: per-route owner delivered, route name in log; no-match untouched and unlogged", async () => {
  const h = harness();
  const seenOwners: string[] = [];
  const fetch = authed([
    { match: /messages\/j1\?/, handler: () => msgMeta("j1", "hr@jobs.example.org", { authResults: "dkim=pass header.d=jobs.example.org" }) },
    { match: /messages\/n1\?/, handler: () => msgMeta("n1", "x@evil.com") },
  ]);
  const deps: GmailDeps = {
    ...h.deps, fetch,
    deliver: async (_mb, route, body) => { seenOwners.push(route.owner ?? _mb.owner); h.delivered.push(body); return { ok: true, detail: "ok" }; },
  };
  const r = await processNew(routed, ["j1", "n1"], deps);
  assert.equal(r.delivered, 1);
  assert.equal(r.ignored, 1);
  assert.equal(seenOwners[0], "Jobs Owner"); // route owner, not mailbox owner
  assert.match(h.delivered[0], /^\[Mail:jobs\] id=j1 /);
  assert.match(h.logs[0], /delivered id=j1 route=jobs/);
  assert.equal(h.logs.filter((l) => l.includes("n1")).length, 0); // no-match: no log
});

test("processNew: gmailQuery restricts a route to the ids returned by messages.list", async () => {
  const h = harness();
  const queryMb: MailboxConfig = {
    name: "q", kind: "gmail", owner: "O", oauth: { tokenFile },
    routes: [{ name: "starred", match: { senderDomains: ["example.org"], gmailQuery: "is:starred" }, owner: "Star Owner" }],
  };
  let listed = false;
  const fetch = authed([
    { match: /messages\/q1\?/, handler: () => msgMeta("q1", "a@example.org") },
    { match: /messages\/q2\?/, handler: () => msgMeta("q2", "b@example.org") },
    { match: /\/messages\?q=in%3Ainbox/, handler: () => { listed = true; return json({ messages: [{ id: "q1" }] }); } },
  ]);
  const r = await processNew(queryMb, ["q1", "q2"], { ...h.deps, fetch });
  assert.equal(listed, true); // one messages.list per cycle for the route
  assert.equal(r.delivered, 1); // q1 in the query set, q2 not
  assert.equal(r.ignored, 1);
  assert.match(h.delivered[0], /^\[Mail:starred\] id=q1 /);
});

// --- IMAP config unaffected ----------------------------------------------------

test("loadMailConfig: gmail entry (no credentialsFile) and IMAP entry both load; unusable ones dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "gmail-cfg-"));
  mkdirSync(dir, { recursive: true });
  const cfgPath = join(dir, "mail-ingress.json");
  writeFileSync(cfgPath, JSON.stringify({ mailboxes: [
    { name: "imap-box", owner: "O", credentialsFile: "/x/creds.json" }, // kind absent -> imap
    { name: "gmail-box", kind: "gmail", owner: "O", oauth: { tokenFile: "/x/tok.json" } }, // no credentialsFile
    { name: "broken", owner: "O" }, // neither creds nor token -> dropped
    { name: "no-owner", kind: "gmail", oauth: { tokenFile: "/x/t.json" } }, // no owner -> dropped
  ] }));
  const boxes = loadMailConfig(cfgPath);
  const names = boxes.map((b) => b.name).sort();
  assert.deepEqual(names, ["gmail-box", "imap-box"]);
  const gmail = boxes.find((b) => b.name === "gmail-box")!;
  assert.equal(gmail.kind, "gmail");
  assert.equal(gmail.credentialsFile, undefined);
  const imap = boxes.find((b) => b.name === "imap-box")!;
  assert.equal(imap.kind, undefined);
  assert.equal(imap.credentialsFile, "/x/creds.json");
});
// --- start-up watch / first-start resync -----------------------------------------

const settle = () => new Promise((r) => setTimeout(r, 50));

test("startGmailIngress: fresh start with pubsub watches at once, stores historyId, resyncs once; dedup on next poll", async () => {
  const h = harness({});
  const calls: string[] = [];
  const fetch = authed([
    { match: /\/users\/me\/watch/, handler: () => { calls.push("watch"); return json({ historyId: "50", expiration: String(Date.now() + 7 * 86400_000) }); } },
    { match: /\/users\/me\/messages\?/, handler: () => { calls.push("list"); return json({ messages: [{ id: "m1" }] }); } },
    { match: /\/users\/me\/messages\/m1/, handler: () => msgMeta("m1", "n@example.org", { authResults: "dkim=pass header.d=example.org" }) },
    { match: /\/users\/me\/history/, handler: () => json({ historyId: "51", history: [{ messagesAdded: [{ message: { id: "m1" } }] }] }) },
  ]);
  const topicMb: MailboxConfig = { ...mb, pubsub: { topic: "projects/p/topics/inbox" } };
  const stop = startGmailIngress(topicMb, { ...h.deps, fetch });
  await settle();
  assert.deepEqual(calls, ["watch", "list"]);
  assert.equal(h.getState().lastHistoryId, "50");
  assert.ok(h.getState().watchExpiration);
  assert.equal(h.delivered.length, 1);
  assert.ok(h.logs.some((l) => /mail-gmail: site watch active until \d{4}-.*, historyId 50/.test(l)));
  await processHistory(topicMb, { ...h.deps, fetch });
  assert.equal(h.delivered.length, 1); // dedup
  stop();
});

test("startGmailIngress: fresh start without pubsub seeds historyId from profile and resyncs", async () => {
  const h = harness({});
  let watchCalled = false;
  const fetch = authed([
    { match: /\/users\/me\/watch/, handler: () => { watchCalled = true; return json({}); } },
    { match: /\/users\/me\/profile/, handler: () => json({ historyId: "900" }) },
    { match: /\/users\/me\/messages\?/, handler: () => json({ messages: [] }) },
  ]);
  const stop = startGmailIngress(mb, { ...h.deps, fetch });
  await settle();
  assert.equal(watchCalled, false);
  assert.equal(h.getState().lastHistoryId, "900");
  assert.ok(h.logs.some((l) => /site poll-only, historyId 900/.test(l)));
  stop();
});

test("ensureWatch: renews when stored watch expires within 24h", async () => {
  const now = 100 * 3600_000;
  const h = harness({ lastHistoryId: "5", lastWatchAt: now - 1000, watchExpiration: now + 3600_000 });
  let watched = false;
  const fetch = authed([
    { match: /\/users\/me\/watch/, handler: () => { watched = true; return json({ historyId: "6", expiration: String(now + 7 * 86400_000) }); } },
  ]);
  await ensureWatch({ ...mb, pubsub: { topic: "projects/p/topics/inbox" } }, { ...h.deps, fetch, now: () => now });
  assert.equal(watched, true);
  assert.equal(h.getState().watchExpiration, now + 7 * 86400_000);
});
