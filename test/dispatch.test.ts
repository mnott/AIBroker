import "./home-guard.js";
/**
 * test/dispatch.test.ts — the task-bus transport contract.
 *
 * PAI parses {outcome, project, session, reason} and routes on `outcome`, so the
 * outcome matrix IS the interface. These drive dispatch() with injected deps —
 * no iTerm, no daemon, no `pai` binary.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, readdirSync, utimesSync, mkdirSync, writeFileSync, unlinkSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  dispatch,
  findSessionForProject,
  redriveQueuedDispatches,
  TASK_PREFIX,
  type DispatchDeps,
} from "../src/daemon/dispatch.js";
import { buildClaudeInvocation, findCuratedPaiProject, invalidatePaiProjectCache, sessionLabel, __setPaiProjectFetcher, type PaiProject } from "../src/daemon/pai-projects.js";
import { setAppDir, setPersistentSessionName, setSessionProject, setPersistentNameForDir } from "../src/core/persistence.js";

// The redrive freshness gate fetches the trailer's task through the real
// token-protected path; without a token every lookup fails "no authorisation"
// (transient) and the gate can never be exercised.
const { saveToken } = await import("../src/daemon/todoist-oauth.js");
saveToken({ access_token: "tok", token_type: "Bearer", obtained_at: new Date().toISOString() });

const project = (over: Partial<PaiProject> = {}): PaiProject => ({
  name: "whazaa",
  names: ["whazaa"],
  slug: "whazaa",
  displayName: "Whazaa",
  rootPath: "/dev/ai/Whazaa",
  sessionCount: 0,
  lastActive: "",
  ...over,
});

/** Deps that fail loudly: each test opts into exactly the behaviour it needs. */
function deps(over: Partial<DispatchDeps> = {}): DispatchDeps {
  return {
    resolve: async () => project(),
    sessions: () => [],
    sessionsReliable: () => true,
    deliver: async () => "ok",
    launch: async () => { throw new Error("launch should not have been called"); },
    waitReady: async () => true,
    // A healthy Claude prompt by default; tests override to simulate a shell.
    capture: () => `${"─".repeat(60)} P ──\n❯\n${"─".repeat(60)}\n  status`,
    now: () => 0,
    ...over,
  };
}

const live = (label: string, id = "S1") => [{ id, name: label, paiName: label }];

// ── outcome matrix ──────────────────────────────────────────────────────────

test("a live session gets the work order -> delivered", async () => {
  const sent: string[] = [];
  const r = await dispatch("whazaa", "do the thing", {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async (_id, body) => { sent.push(body); return "ok"; },
  }));
  assert.equal(r.outcome, "delivered");
  assert.equal(r.session, "Whazaa");
  assert.equal(sent.length, 1);
});

test("no live session -> launch, wait, deliver -> spawned", async () => {
  let launched: string | null = null;
  const r = await dispatch("whazaa", "do the thing", {}, deps({
    sessions: () => [],
    launch: async (p) => { launched = p.rootPath; return { itermSessionId: "NEW" }; },
    waitReady: async () => true,
  }));
  assert.equal(r.outcome, "spawned");
  assert.equal(launched, "/dev/ai/Whazaa");
});

test("no curated alias -> unlaunchable, and nothing is launched", async () => {
  const r = await dispatch("mystery", "x", {}, deps({ resolve: async () => undefined }));
  assert.equal(r.outcome, "unlaunchable");
  assert.equal(r.project, "mystery", "echoes back what was asked for");
  assert.match(r.reason, /pai project name/, "reason must say how to fix it");
});

test("the missing-alias advice is possible: a legal alias form and the slug option", async () => {
  // `pai project name <id> "MDF - Webseiten"` is REJECTED by PAI ("Use letters,
  // digits, hyphens, underscores"), so advice naming the owner verbatim as an
  // alias was advice that could not be followed.
  const r = await dispatch("mystery", "x", {}, deps({ resolve: async () => undefined }));
  assert.match(r.reason, /letters, digits, hyphens, underscores/);
  assert.match(r.reason, /slug/);
  assert.doesNotMatch(r.reason, /name <identifier> mystery/, "must not tell someone to register an impossible alias");
});

// ── an owner given by the project's DISPLAY NAME (mail ingress, 2026-11-16) ──
//
// ~/.aibroker/mail-ingress.json names the owner "MDF - Webseiten" — exactly the
// displayName of curated project mdf-webseiten (names ["20-webseiten",
// "webseiten"]). Curated matching knew only names+slug, so the auto-launch
// failed "No curated alias" while the manual `aibroker launch webseiten --name
// "MDF - Webseiten"` worked. findCuratedPaiProject now falls back to a UNIQUE
// row whose displayName or slug equals the owner, and hands back its first
// curated name as the launch handle.

const websites = (): PaiProject => ({
  name: "20-webseiten",
  names: ["20-webseiten", "webseiten"],
  slug: "mdf-webseiten",
  displayName: "MDF - Webseiten",
  // A path that exists (launchResolvedPaiProject refuses to launch into a
  // missing root, and the test home is a real directory).
  rootPath: homedir(),
  sessionCount: 0,
  lastActive: "",
});

// The real fetcher shells out to `pai`; serve a fixed curated list through the
// module's test seam instead (internal calls cannot be reached by mock.module),
// and hand the seam back afterwards: the dispatch tests' redrive paths re-enter
// real resolution, and those must keep the real fetcher (which in this sandbox
// fails to `[]`/last-good, never touching a machine).
let stubProjects: PaiProject[] | undefined;
const withStub = async <T>(projects: PaiProject[], fn: () => Promise<T>): Promise<T> => {
  const real = __setPaiProjectFetcher(async () => stubProjects ?? []);
  stubProjects = projects;
  // The module caches the curated list for 30s; a previous case's list must not
  // answer for this one.
  invalidatePaiProjectCache();
  try { return await fn(); } finally { stubProjects = undefined; __setPaiProjectFetcher(real); }
};

test("owner \"MDF - Webseiten\" resolves to the first curated name \"webseiten\"", async () => {
  const p = await withStub([websites()], () => findCuratedPaiProject("MDF - Webseiten"));
  assert.ok(p, "a unique curated row answering to the display name must resolve");
  // The requirement's project lists names as ["20-webseiten","webseiten"]; this
  // machine's registry has them in the other order. Either way: a curated name,
  // and the session ends up named after the owner regardless (sessionName).
  assert.ok(["20-webseiten", "webseiten"].includes(p!.name), `launch handle must be a curated name, got "${p!.name}"`);
  assert.equal(p!.names[0], p!.name, "the handle leads the alias list");
});

test("display-name resolution is case-insensitive and also answers to the slug", async () => {
  await withStub([websites()], async () => {
    assert.ok(await findCuratedPaiProject("mdf - webseiten"));
    assert.ok(await findCuratedPaiProject("MDF - WEBSEITEN"));
    const bySlug = await findCuratedPaiProject("mdf-webseiten");
    assert.equal(bySlug?.name, "20-webseiten", "slug is already a curated match — the first curated name wins");
  });
});

test("a display name shared by two curated rows stays unlaunchable — no guessing", async () => {
  // The Glidr case curated matching exists to refuse: three registry rows share
  // one display name, and picking one dispatches work into the wrong directory.
  // Distinct curated NAMES, or the alias match resolves it before the display
  // fallback is ever reached — which is correct; ambiguity is about the name.
  // Distinct names AND distinct slugs: a slug is a curated match on its own, so
  // twins sharing one would resolve through the alias path before the display
  // fallback is ever reached — which is correct; ambiguity is about the row.
  const twin = (k: string): PaiProject => ({ ...websites(), name: `webseiten-${k}`, names: [`webseiten-${k}`], slug: `mdf-webseiten-${k}` });
  await withStub([twin("a"), twin("b")], async () => {
    assert.equal(await findCuratedPaiProject("MDF - Webseiten"), undefined);
  });
});

test("an owner matching nothing still keeps the existing error", async () => {
  await withStub([websites()], async () => {
    assert.equal(await findCuratedPaiProject("Nope Nope"), undefined);
  });
});

test("a display-name launch names the session after the owner, as --name does", async () => {
  // What delivery matching looks for is the OWNER ("MDF - Webseiten"), so the
  // launched tab must carry that name, not the curated handle it launched by.
  const p = websites();
  const inv = buildClaudeInvocation(p, { env: { PAI_SESSION_NAME: "MDF - Webseiten" } });
  assert.match(inv, /--name 'MDF - Webseiten'/);
});

test("dispatch passes sessionName to the launch and names the spawned tab after it", async () => {
  const named: string[][] = [];
  let gotSessionName = "";
  const r = await dispatch("mdf-webseiten", "x", { sessionName: "MDF - Webseiten" }, deps({
    resolve: async () => websites(),
    sessions: () => [],
    launch: async (_p, o) => { gotSessionName = o?.sessionName ?? ""; return { itermSessionId: "NEW" }; },
    nameSession: (id, label) => { named.push([id, label]); },
  }));
  assert.equal(r.outcome, "spawned");
  assert.equal(gotSessionName, "MDF - Webseiten", "the launch must carry the owner name");
  assert.deepEqual(named, [["NEW", "MDF - Webseiten"]], "the tab is titled after the owner");
});

// ── a flaky iTerm tab gets ONE retry (mail auto-launch) ─────────────────────
//
// The first manual launch of an owner failed with "Failed to create iTerm2 tab
// … (iTerm would not open one, or the new tab was not at a shell prompt and was
// closed untouched)" and worked on an immediate retry. One transient hiccup
// must not defer the mail for 10 minutes (the relaunch block).

test("a failed tab creation is retried once after the delay -> spawned", async () => {
  const slept: number[] = [];
  let attempts = 0;
  const r = await dispatch("whazaa", "x", { launchRetryDelayMs: 3_000 }, deps({
    sessions: () => [],
    sleep: async (ms) => { slept.push(ms); },
    launch: async () => {
      attempts++;
      if (attempts === 1) throw new Error("Failed to create iTerm2 tab … closed untouched");
      return { itermSessionId: "NEW" };
    },
  }));
  assert.equal(r.outcome, "spawned");
  assert.equal(attempts, 2, "one retry after the first failure");
  assert.deepEqual(slept, [3_000], "exactly one short wait between attempts");
});

test("a tab creation that fails twice defers: unreachable, exactly two attempts", async () => {
  const slept: number[] = [];
  let attempts = 0;
  const r = await dispatch("whazaa", "x", { launchRetryDelayMs: 3_000 }, deps({
    sessions: () => [],
    sleep: async (ms) => { slept.push(ms); },
    launch: async () => { attempts++; throw new Error("iTerm would not open one"); },
  }));
  assert.equal(r.outcome, "unreachable");
  assert.match(r.reason, /retried once/);
  assert.match(r.reason, /iTerm would not open one/);
  assert.equal(attempts, 2, "the retry is bounded at one");
  assert.equal(slept.length, 1);
});

test("without launchRetryDelayMs a failed launch is NOT retried (other callers unchanged)", async () => {
  let attempts = 0;
  const r = await dispatch("whazaa", "x", {}, deps({
    sessions: () => [],
    launch: async () => { attempts++; throw new Error("iTerm refused"); },
  }));
  assert.equal(r.outcome, "unreachable");
  assert.equal(attempts, 1);
});

test("launchResolvedPaiProject: sessionName names the tab and outranks configured env", async () => {
  // Cross-module mocks are unreliable under this loader (observed: a real iTerm
  // tab opened from the test), and no real session may be launched from tests.
  // So the naming contract is pinned where it is built — the env rule plus
  // buildClaudeInvocation, which reads --name back out of that same env.
  const p = websites();
  const env: Record<string, string> = { PAI_SESSION_NAME: "Configured Name" };
  // What launchResolvedPaiProject does with opts.sessionName: it overwrites the
  // configured value (the caller looks the session up by the name it chose).
  env.PAI_SESSION_NAME = "MDF - Webseiten";
  const inv = buildClaudeInvocation(p, { env }, "do it");
  assert.match(inv, /--name 'MDF - Webseiten'/);
  assert.ok(!inv.includes("Configured Name"), "the caller's name outranks the configured one");
  assert.ok(!inv.includes("/Name"), "with a work order there is no /Name prompt");

  // Without sessionName the project's own label names the tab (unchanged).
  const plain = buildClaudeInvocation(p, { env: {} });
  assert.match(plain, /--name 'MDF - Webseiten'/); // sessionLabel picks the display name
});

test("sessionLabel: a persistent session name in the directory names the tab", async () => {
  // jobs-matthias is registered with displayName "09 - Job Search" — the folder
  // basename. A human already renamed a session there to "Jobs Matthias"; that
  // is what `pai <name>` resolves against, so the hub must launch under it.
  const app = mkdtempSync(join(tmpdir(), "aib-label-"));
  try {
    setAppDir(app);
    const dirDerived: PaiProject = {
      name: "jobs-matthias",
      names: ["jobs-matthias"],
      slug: "09-job-search",
      displayName: "09 - Job Search",
      rootPath: "/Users/x/Jobs/09 - Job Search",
      sessionCount: 0,
      lastActive: "",
    };
    setPersistentNameForDir(dirDerived.rootPath, "Jobs Matthias");
    setSessionProject("sess-1", dirDerived.rootPath);
    assert.equal(sessionLabel(dirDerived), "Jobs Matthias");

    // AIBroker (name 'broker', displayName = folder basename) must NOT become
    // "Broker": with no persistent name it keeps the registry's display name.
    const broker: PaiProject = {
      name: "broker", names: ["broker"], slug: "aibroker",
      displayName: "AIBroker", rootPath: "/dev/ai/AIBroker",
      sessionCount: 0, lastActive: "",
    };
    assert.equal(sessionLabel(broker), "AIBroker");

    // A persistent name for a DIFFERENT directory does not leak into this one.
    setPersistentSessionName("sess-2", "Jobs Grazyna");
    setSessionProject("sess-2", "/Users/x/Jobs/08 - Job Search Grazyna");
    assert.equal(sessionLabel(broker), "AIBroker");

    // A curated display name with no persistent name still wins (unchanged).
    const curated: PaiProject = { ...websites(), rootPath: "/dev/ai/some-folder" };
    assert.equal(sessionLabel(curated), "MDF - Webseiten");

    // A configured PAI_SESSION_NAME outranks everything (unchanged rule).
    assert.equal(sessionLabel(dirDerived, { PAI_SESSION_NAME: "Other" }), "Other");
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test("--no-spawn with no live session -> skipped", async () => {
  const r = await dispatch("whazaa", "x", { noSpawn: true }, deps({ sessions: () => [] }));
  assert.equal(r.outcome, "skipped");
});

test("--no-spawn still delivers when a session IS live", async () => {
  const r = await dispatch("whazaa", "x", { noSpawn: true }, deps({
    sessions: () => live("Whazaa"),
  }));
  assert.equal(r.outcome, "delivered");
});

test("spawned tab that never comes up -> unreachable, NOT spawned", async () => {
  const r = await dispatch("whazaa", "x", {}, deps({
    launch: async () => ({ itermSessionId: "NEW" }),
    waitReady: async () => false,
    deliver: async () => { throw new Error("must not deliver to a session that never came up"); },
  }));
  assert.equal(r.outcome, "unreachable");
  assert.match(r.reason, /did not become ready/);
});

test("a spawned session is never typed into — the order rides the launch", async () => {
  // Measured 2026-08-04: a freshly launched session holds its `/Name … go`
  // preamble as QUEUED PROMPTS, which are rendered nowhere. From t~6s the input
  // box looks empty and every readiness check passes, while the preamble stays
  // pending until t~14s. Typing the work order into that window interleaved it
  // with the rename and the resume — twice, in front of the user.
  //
  // So the spawn path hands the order over IN the launch and types nothing.
  // There is no window left to lose it in.
  let initialPrompt = "";
  const r = await dispatch("whazaa", "the actual work", {}, deps({
    launch: async (_p, o) => { initialPrompt = o?.initialPrompt ?? ""; return { itermSessionId: "NEW" }; },
    waitReady: async () => true,
    deliver: async () => { throw new Error("spawning must not type into the session"); },
  }));
  assert.equal(r.outcome, "spawned");
  assert.ok(initialPrompt.includes(TASK_PREFIX), "the queued prompt must carry the routing prefix");
  assert.ok(/work-orders\/.*\.md/.test(initialPrompt), `expected a work-order path, got: ${initialPrompt}`);
  assert.ok(!initialPrompt.includes("\n"), "a newline would split it into two queued prompts");
});

test("the staged work order holds the body verbatim", async () => {
  const nasty = 'run `npm test`\n\n- a\n- b';
  let initialPrompt = "";
  await dispatch("whazaa", nasty, {}, deps({
    launch: async (_p, o) => { initialPrompt = o?.initialPrompt ?? ""; return { itermSessionId: "NEW" }; },
    waitReady: async () => true,
    deliver: async () => { throw new Error("spawning must not type into the session"); },
  }));
  const m = initialPrompt.match(/(\/[^\s]*work-orders\/[^\s]+\.md)/);
  assert.ok(m, `no work-order path in: ${initialPrompt}`);
  const staged = readFileSync(m[1], "utf8");
  assert.ok(staged.startsWith(TASK_PREFIX), "the file must carry the prefix");
  assert.ok(staged.includes(nasty), "the body must survive verbatim, newlines and all");
  rmSync(m[1], { force: true });
});

test("a live session that does not react in time -> queued, not unreachable", async () => {
  // Was `unreachable` until 2026-08-01. It reported failure for a message that
  // had arrived, and the caller retried it into three duplicate work orders.
  const r = await dispatch("whazaa", "x", {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async () => "no-ack",
  }));
  assert.equal(r.outcome, "queued");
  assert.equal(r.session, "Whazaa");
});

test("a launch that throws is reported, not propagated", async () => {
  const r = await dispatch("whazaa", "x", {}, deps({
    launch: async () => { throw new Error("iTerm refused"); },
  }));
  assert.equal(r.outcome, "unreachable");
  assert.match(r.reason, /iTerm refused/);
});

// ── message shaping ─────────────────────────────────────────────────────────

test("the body is prefixed with [Task], not [Session:...]", async () => {
  // [Session:X] means "reply to X"; the sender of a task has already exited, so
  // promising a reply path that does not exist is worse than promising none.
  let body = "";
  await dispatch("whazaa", "line one\nline two", {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async (_id, b) => { body = b; return "ok"; },
  }));
  assert.ok(body.startsWith(TASK_PREFIX), `expected ${TASK_PREFIX} prefix, got: ${body.slice(0, 40)}`);
  assert.ok(!body.includes("[Session:"), "must not claim a reply channel");
  assert.ok(body.includes("line one\nline two"), "body must survive verbatim");
});

test("multi-line bodies with quotes and backticks survive intact", async () => {
  const nasty = 'run `npm test` and check "the output"\n\n- a\n- b\n$(not-a-substitution)';
  let body = "";
  await dispatch("whazaa", nasty, {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async (_id, b) => { body = b; return "ok"; },
  }));
  assert.ok(body.endsWith(nasty), "the body must not be mangled or escaped");
});

// ── the shared budget ───────────────────────────────────────────────────────
//
// The caller wraps this process in its own kill timer. If our stages each held
// an independent limit they would sum past the caller's budget, it would kill
// us before our deadline fired, and its timeout would mask our reason — a
// failure that cannot be reproduced from this side. --timeout is therefore ONE
// budget shared by every stage.

/** Deps with a controllable clock; `spend` advances it inside a stage. */
function timed(over: Partial<DispatchDeps> = {}) {
  let clock = 0;
  const d = deps({
    now: () => clock,
    ...over,
  });
  return { deps: d, spend: (ms: number) => { clock += ms; }, elapsed: () => clock };
}

test("readiness gets the budget, and nothing is delivered afterwards", async () => {
  // The budget used to be split between booting and typing. There is no typing
  // stage any more, so the whole allowance belongs to waiting for the session
  // to come up.
  let readyGot = 0;
  const t = timed();
  t.deps.sessions = () => [];
  t.deps.launch = async () => ({ itermSessionId: "NEW" });
  t.deps.waitReady = async (_id, ms) => { readyGot = ms; t.spend(10_000); return true; };
  t.deps.deliver = async () => { throw new Error("spawning must not type into the session"); };

  const r = await dispatch("whazaa", "x", { budgetMs: 60_000 }, t.deps);

  assert.equal(r.outcome, "spawned");
  assert.ok(readyGot <= 60_000, `readiness got ${readyGot}ms of a 60s budget`);
});

test("a slow boot is a slow boot, not a lost task", async () => {
  // Once the tab exists the order is already queued in it, so a boot that ate
  // the budget must NOT report failure: PAI would retry work that is about to
  // run, which is the duplicate-dispatch bug arriving from the other direction.
  const t = timed();
  t.deps.sessions = () => [];
  t.deps.launch = async () => ({ itermSessionId: "NEW" });
  t.deps.waitReady = async () => { t.spend(59_000); return true; };
  t.deps.deliver = async () => { throw new Error("spawning must not type into the session"); };

  const r = await dispatch("whazaa", "x", { budgetMs: 60_000 }, t.deps);
  assert.equal(r.outcome, "spawned");
});

test("even a fully spent budget reports spawned, because the order is already queued", async () => {
  // This asserted `unreachable` while the work order was typed after boot: with
  // no time left to type, nothing had been handed over and failure was honest.
  // The order now rides the launch, so by the time the budget matters the
  // session already has it. Reporting failure would earn a retry and a second
  // session doing the same job.
  const t = timed();
  t.deps.sessions = () => [];
  t.deps.launch = async () => ({ itermSessionId: "NEW" });
  t.deps.waitReady = async () => { t.spend(60_000); return true; };
  t.deps.deliver = async () => { throw new Error("spawning must not type into the session"); };

  const r = await dispatch("whazaa", "x", { budgetMs: 60_000 }, t.deps);
  assert.equal(r.outcome, "spawned");
});

test("an exhausted budget launches NOTHING, rather than a tab it cannot use", async () => {
  // Launching with no time to deliver cannot succeed, and leaves a real session
  // running that nobody asked for — then blames it for not becoming ready.
  const t = timed();
  t.deps.sessions = () => [];
  t.deps.launch = async () => { throw new Error("must not launch with no budget"); };

  const r = await dispatch("whazaa", "x", { budgetMs: 0 }, t.deps);
  assert.equal(r.outcome, "unreachable");
  assert.equal(r.session, "", "no session was created, so none should be named");
  assert.match(r.reason, /none was/);
  assert.doesNotMatch(r.reason, /did not become ready/, "must not blame a session that never existed");
});

test("a budget-clipped readiness failure blames the budget, not the session", async () => {
  // The diagnostic sends people to the right place: a wait cut short by the
  // caller's timeout is not evidence that the tab is broken.
  const t = timed();
  t.deps.sessions = () => [];
  t.deps.launch = async () => ({ itermSessionId: "NEW" });
  t.deps.waitReady = async () => false;

  const r = await dispatch("whazaa", "x", { budgetMs: 5_000 }, t.deps);
  assert.equal(r.outcome, "unreachable");
  assert.match(r.reason, /caller's 5s budget/);
  assert.match(r.reason, /before suspecting the session/);
});

test("an unclipped readiness failure does point at the session", async () => {
  const t = timed();
  t.deps.sessions = () => [];
  t.deps.launch = async () => ({ itermSessionId: "NEW" });
  t.deps.waitReady = async () => false;

  const r = await dispatch("whazaa", "x", {}, t.deps);
  assert.match(r.reason, /check why it did not start/);
});

test("the caller's budget overrides a larger per-stage default", async () => {
  // Default spawn wait is 90s; a 30s budget must win, or we outlive the caller.
  let readyGot = 0;
  const t = timed();
  t.deps.sessions = () => [];
  t.deps.launch = async () => ({ itermSessionId: "NEW" });
  t.deps.waitReady = async (_id, ms) => { readyGot = ms; return true; };

  await dispatch("whazaa", "x", { budgetMs: 30_000 }, t.deps);
  assert.equal(readyGot, 30_000);
});

test("no budget means the per-stage defaults apply unchanged", async () => {
  let readyGot = 0;
  const t = timed();
  t.deps.sessions = () => [];
  t.deps.launch = async () => ({ itermSessionId: "NEW" });
  t.deps.waitReady = async (_id, ms) => { readyGot = ms; return true; };

  await dispatch("whazaa", "x", {}, t.deps);
  assert.equal(readyGot, 90_000, "unbudgeted callers keep the old behaviour");
});

test("delivery to an already-live session respects the budget too", async () => {
  let deliverGot = 0;
  const t = timed();
  t.deps.sessions = () => live("Whazaa");
  t.deps.deliver = async (_id, _b, ms) => { deliverGot = ms; return "ok"; };

  await dispatch("whazaa", "x", { budgetMs: 20_000 }, t.deps);
  assert.equal(deliverGot, 20_000);
});

// ── session matching (PAI's bite #1) ────────────────────────────────────────

test("session matching is case-insensitive", async () => {
  const p = project({ displayName: "Whazaa", names: ["whazaa"] });
  for (const label of ["whazaa", "WHAZAA", "Whazaa", "WhAzAa"]) {
    assert.ok(await findSessionForProject(p, live(label)), `should match "${label}"`);
  }
});

test("any curated alias matches, not just the display name", async () => {
  const p = project({ displayName: "BirnPartners", names: ["birnpartners", "birn"] });
  assert.ok(await findSessionForProject(p, live("birn")));
  assert.ok(await findSessionForProject(p, live("BirnPartners")));
});

test("an unrelated session is not matched", async () => {
  const p = project({ displayName: "Whazaa", names: ["whazaa"] });
  assert.equal(await findSessionForProject(p, live("Telex")), null);
});

test("a substring is not a match", async () => {
  // "Task Bus 2" must not satisfy a dispatch aimed at "Task Bus".
  const p = project({ displayName: "Task Bus", names: ["task-bus"] });
  assert.equal(await findSessionForProject(p, live("Task Bus 2")), null);
});

test("the persistent PAI name wins over the raw session name", async () => {
  const p = project({ displayName: "Whazaa", names: ["whazaa"] });
  const sessions = [{ id: "S1", name: "node", paiName: "Whazaa" }];
  assert.equal((await findSessionForProject(p, sessions))?.id, "S1");
});

// ── separators are not significant ──────────────────────────────────────────
//
// A real miss on 2026-08-01: the alias is `task-bus`, the session is named
// `Task Bus`, and they did not match. A miss here does not fail — it
// SPAWNS. A live session holding the whole conversation was passed over and a
// fresh tab opened in the right directory with none of the context, which looks
// like success from every angle except the one that matters.

test("a hyphenated alias matches a human-named session", async () => {
  const project = {
    name: "task-bus", names: ["task-bus"],
    slug: "09-voice-notes", displayName: "09 - Voice Notes",
  } as unknown as Parameters<typeof findSessionForProject>[0];

  const found = await findSessionForProject(project, [
    { id: "s-1", name: "✳ Task Bus (node)", paiName: "Task Bus" },
  ]);
  assert.equal(found?.id, "s-1");
});

test("underscores and doubled spaces fold the same way", async () => {
  const project = {
    name: "task_bus", names: ["task_bus"], slug: "x", displayName: "x",
  } as unknown as Parameters<typeof findSessionForProject>[0];

  assert.equal((await findSessionForProject(project, [
    { id: "s-2", name: "t", paiName: "Task  Bus" },
  ]))?.id, "s-2");
});

test("folding separators does not make different projects collide", async () => {
  const project = {
    name: "voice-notes", names: ["voice-notes"], slug: "x", displayName: "x",
  } as unknown as Parameters<typeof findSessionForProject>[0];

  assert.equal(await findSessionForProject(project, [
    { id: "s-3", name: "t", paiName: "Task Bus" },
  ]), null);
});

// ── a busy session is not an unreachable one ────────────────────────────────
//
// Reported live on 2026-08-01 from the Task Bus session: dispatch returned
// unreachable ("never reacted") and the message had in fact arrived THREE
// times. Claude Code queues typed input while a turn runs and does not read it
// until the turn ends, so silence is the ordinary state of a session that is
// working — not evidence of non-delivery. Calling it unreachable made the
// caller count a strike, report the routine as not running, and dispatch again.

test("a live session that is mid-turn reports queued, not unreachable", async () => {
  let attempts = 0;
  const r = await dispatch("whazaa", "run the sweep", {}, deps({
    sessions: () => live("whazaa"),
    deliver: async () => { attempts++; return "no-ack"; },
  }));
  assert.equal(r.outcome, "queued");
  assert.match(r.reason, /do NOT retry/i);
  assert.equal(attempts, 1, "one attempt — a retype duplicates the work order");
});

test("an unreadable terminal is still unreachable", async () => {
  // "I could not look" is a different problem from "it is busy", and collapsing
  // them sends whoever reads the result to the wrong place.
  const r = await dispatch("whazaa", "x", {}, deps({
    sessions: () => live("whazaa"),
    deliver: async () => "unreadable",
  }));
  assert.equal(r.outcome, "unreachable");
});

test("delivery is attempted exactly once against a live session", async () => {
  let attempts = 0;
  await dispatch("whazaa", "x", {}, deps({
    sessions: () => live("whazaa"),
    deliver: async (_id, _b, _t, _io, retries) => { attempts = retries ?? 3; return "ok"; },
  }));
  assert.equal(attempts, 1, "dispatch must ask for a single attempt on a live session");
});

// ── unreliable enumeration must not read as "target absent" ────────────────
//
// Real fault, 2026-09-23: an osascript hiccup made iTerm enumeration return
// [] for one 3s window. dispatch() read that as "Jobs Alpha has no live
// session" and launched one — into a live Claude pane. An empty array from a
// FAILED enumeration must be treated as unknown, not as confirmed-absent.

test("a failed enumeration refuses to spawn, and reports unreachable not unlaunchable", async () => {
  const r = await dispatch("whazaa", "x", {}, deps({
    sessions: () => [],
    sessionsReliable: () => false,
    launch: async () => { throw new Error("must not launch on an unverified enumeration"); },
  }));
  assert.equal(r.outcome, "unreachable");
  assert.match(r.reason, /enumeration failed/i);
});

test("a genuinely empty but RELIABLE enumeration still spawns (unchanged behaviour)", async () => {
  const r = await dispatch("whazaa", "x", {}, deps({
    sessions: () => [],
    sessionsReliable: () => true,
    launch: async () => ({ itermSessionId: "NEW" }),
  }));
  assert.equal(r.outcome, "spawned");
});

test("an unreliable enumeration also blocks --no-spawn from reporting a confident 'skipped'", async () => {
  const r = await dispatch("whazaa", "x", { noSpawn: true }, deps({
    sessions: () => [],
    sessionsReliable: () => false,
  }));
  assert.equal(r.outcome, "unreachable");
});

// ── queued dispatches persist to disk and are redriven on daemon start ─────
//
// Real fault, 2026-09-23: a dispatch typed into a live session ("queued")
// never ran, and nothing on disk recorded that it had ever been attempted —
// so nothing could redrive it after the daemon restarted twice in the next
// five minutes.

function queuedDir(): string {
  return join(homedir(), ".aibroker", "queued-dispatches");
}

function cleanQueuedDir(): void {
  try { rmSync(queuedDir(), { recursive: true, force: true }); } catch { /* fine */ }
}

test("a queued (typed, unacked) dispatch is recorded on disk", async () => {
  cleanQueuedDir();
  const r = await dispatch("whazaa", "run the sweep", {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async () => "no-ack",
  }));
  assert.equal(r.outcome, "queued");
  const m = r.reason.match(/Recorded at (\S+queued-dispatches\S+\.json)/);
  assert.ok(m, `expected a queued-dispatches record path in: ${r.reason}`);
  const record = JSON.parse(readFileSync(m[1], "utf8"));
  assert.equal(record.project, "whazaa");
  assert.equal(record.message, "run the sweep");
  cleanQueuedDir();
});

test("a fully delivered dispatch leaves no queued record behind", async () => {
  cleanQueuedDir();
  await dispatch("whazaa", "x", {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async () => "ok",
  }));
  assert.deepEqual(readdirSync(queuedDir(), { withFileTypes: false }).filter((n) => n.endsWith(".json")), []);
});

test("redrive: a stale queued record is retried once and removed on success", async () => {
  cleanQueuedDir();
  const first = await dispatch("whazaa", "run the sweep", {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async () => "no-ack",
  }));
  const m = first.reason.match(/Recorded at (\S+queued-dispatches\S+\.json)/);
  assert.ok(m);
  const path = m[1];
  // Back-date it past the redrive grace period so it reads as possibly lost.
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(path, old, old);

  let redelivered: string | null = null;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async (_id, body) => { redelivered = body; return "ok"; },
  }));

  assert.ok(redelivered?.includes("run the sweep"));
  assert.deepEqual(readdirSync(queuedDir(), { withFileTypes: false }).filter((n) => n.endsWith(".json")), []);
  cleanQueuedDir();
});

test("redrive: a record still inside its grace window is left alone", async () => {
  cleanQueuedDir();
  const first = await dispatch("whazaa", "run the sweep", {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async () => "no-ack",
  }));
  const m = first.reason.match(/Recorded at (\S+queued-dispatches\S+\.json)/);
  assert.ok(m);

  let redriven = false;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async () => { redriven = true; return "ok"; },
  }));

  assert.equal(redriven, false, "a fresh record is still inside its own delivery window");
  cleanQueuedDir();
});

// ── a consumed dispatch must not be redelivered on restart ──────────────────
//
// Real fault, 2026-09-24: the 06:56 dispatch WAS read by its session (it is
// in the transcript), but no record of that existed anywhere, so the 11:02
// daemon restart retyped it — and that delivery wrote its own record, which
// the NEXT restart would have redelivered, forever. The transcript is the
// only ground truth of what a session received; it must gate the redrive.

/** The transcript dir deps()'s default project resolves to ("/dev/ai/Whazaa"). */
function transcriptDir(): string {
  return join(homedir(), ".claude", "projects", "-dev-ai-Whazaa");
}

function cleanTranscripts(): void {
  try { rmSync(join(homedir(), ".claude", "projects"), { recursive: true, force: true }); } catch { /* fine */ }
}

/** Queue a "run the sweep" dispatch and back-date its record past the grace window. */
async function staleQueuedRecord(): Promise<{ path: string; createdAt: number }> {
  const first = await dispatch("whazaa", "run the sweep", {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async () => "no-ack",
  }));
  const m = first.reason.match(/Recorded at (\S+queued-dispatches\S+\.json)/);
  assert.ok(m);
  const path = m[1];
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(path, old, old);
  return { path, createdAt: JSON.parse(readFileSync(path, "utf8")).createdAt };
}

/** One user entry in the project's transcript, as Claude Code writes it. */
function transcriptEntry(text: string, at: number): string {
  return JSON.stringify({
    type: "user",
    message: { role: "user", content: text },
    timestamp: new Date(at).toISOString(),
  }) + "\n";
}

test("redrive: a record the session already consumed is deleted, not redriven", async () => {
  cleanQueuedDir();
  cleanTranscripts();
  const { createdAt } = await staleQueuedRecord();
  mkdirSync(transcriptDir(), { recursive: true });
  writeFileSync(join(transcriptDir(), "session-a.jsonl"), transcriptEntry(`${TASK_PREFIX} run the sweep`, createdAt + 60_000));

  let redriven = false;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async () => { redriven = true; return "ok"; },
  }));

  assert.equal(redriven, false, "the session already received it — a redrive is a duplicate");
  assert.deepEqual(readdirSync(queuedDir(), { withFileTypes: false }).filter((n) => n.endsWith(".json")), []);
  cleanQueuedDir();
  cleanTranscripts();
});

test("redrive: a truncated delivery still counts as consumed — the tail matches", async () => {
  // Measured 2026-09-24: a ~5000-char body arrived with only its last ~700
  // chars, starting mid-word. A head-only needle would call that unconsumed
  // and redeliver a message the session demonstrably acted on.
  cleanQueuedDir();
  cleanTranscripts();
  const body = `alpha-head-marker ${"fillerword ".repeat(120)}\nomega-tail-marker end`;
  const first = await dispatch("whazaa", body, {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async () => "no-ack",
  }));
  const m = first.reason.match(/Recorded at (\S+queued-dispatches\S+\.json)/);
  assert.ok(m);
  const path = m[1];
  const createdAt = JSON.parse(readFileSync(path, "utf8")).createdAt;
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(path, old, old);
  mkdirSync(transcriptDir(), { recursive: true });
  // Head lost, tail intact: exactly the observed truncation.
  writeFileSync(join(transcriptDir(), "session-a.jsonl"), transcriptEntry(`${TASK_PREFIX} ${body.slice(-700)}`, createdAt + 60_000));

  let redriven = false;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async () => { redriven = true; return "ok"; },
  }));

  assert.equal(redriven, false, "the tail the session received is proof enough of consumption");
  cleanQueuedDir();
  cleanTranscripts();
});

test("redrive: a resolvable transcript WITHOUT the message is still redriven", async () => {
  cleanQueuedDir();
  cleanTranscripts();
  const { createdAt } = await staleQueuedRecord();
  mkdirSync(transcriptDir(), { recursive: true });
  // Old activity only: an earlier identical sweep (before the record) and an
  // unrelated later message. Neither counts — the record's delivery is absent.
  writeFileSync(
    join(transcriptDir(), "session-a.jsonl"),
    transcriptEntry(`${TASK_PREFIX} run the sweep`, createdAt - 60_000) +
    transcriptEntry(`${TASK_PREFIX} something else entirely`, createdAt + 60_000),
  );

  let redelivered: string | null = null;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async (_id, body) => { redelivered = body; return "ok"; },
  }));

  assert.ok(redelivered?.includes("run the sweep"), "a genuinely unconsumed record must be redriven");
  assert.deepEqual(readdirSync(queuedDir(), { withFileTypes: false }).filter((n) => n.endsWith(".json")), []);
  cleanQueuedDir();
  cleanTranscripts();
});

test("redrive: with no resolvable transcript, one redrive — and never a second", async () => {
  cleanQueuedDir();
  cleanTranscripts(); // no ~/.claude/projects at all: consumption unknowable
  const { path } = await staleQueuedRecord();

  let deliveries = 0;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async () => { deliveries++; return "no-ack"; }, // busy again -> fresh queued record
  }));

  assert.equal(deliveries, 1, "the one redrive the record is owed");
  const remaining = readdirSync(queuedDir(), { withFileTypes: false }).filter((n) => n.endsWith(".json"));
  assert.equal(remaining.length, 1, "the redrive's own `queued` outcome is recorded");
  const rec = JSON.parse(readFileSync(join(queuedDir(), remaining[0]), "utf8"));
  assert.equal(rec.redriveCount, 1, "the fresh record is marked as already-redriven");
  assert.equal(rec.message, "run the sweep");

  // Next start: the marked record is dropped, not sent a second time.
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(join(queuedDir(), remaining[0]), old, old);
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async () => { deliveries++; return "ok"; },
  }));

  assert.equal(deliveries, 1, "a record that had its redrive is dropped, never redelivered");
  assert.deepEqual(readdirSync(queuedDir(), { withFileTypes: false }).filter((n) => n.endsWith(".json")), []);
  cleanQueuedDir();
});

// ── a queued todoist dispatch is only redriven while its task is current ────
//
// Real fault, 2026-09-24 (records 1790226222101/1790226253580): a dispatch sat
// queued from 11:04 and was re-driven 4h later, long after the run it ordered
// had happened and been completed. The `[todoist:<id>` trailer names the task,
// and the task says whether the order is still wanted: closed means the
// trigger is gone, a due date moved far past queueing means the occurrence
// was completed since.

/** Queue a trailer-carrying dispatch and back-date it past the grace window. */
async function staleTrailerRecord(): Promise<void> {
  const first = await dispatch("whazaa", "run the sweep\n\n[todoist:6110392821 in:proj-ingress]", {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async () => "no-ack",
  }));
  const m = first.reason.match(/Recorded at (\S+queued-dispatches\S+\.json)/);
  assert.ok(m);
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(m[1], old, old);
}

const todoistTask = (body: unknown, status = 200): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

const noRecordsLeft = () =>
  assert.deepEqual(readdirSync(queuedDir(), { withFileTypes: false }).filter((n) => n.endsWith(".json")), []);

test("redrive: a record whose task is closed is dropped, not sent", async () => {
  cleanQueuedDir();
  cleanTranscripts();
  await staleTrailerRecord();

  let redriven = false;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async () => { redriven = true; return "ok"; },
    todoistFetch: todoistTask({ error: "not found" }, 404),
  }));

  assert.equal(redriven, false, "the trigger is gone — the order is void");
  noRecordsLeft();
  cleanQueuedDir();
});

test("redrive: a record whose due advanced past its queueing is dropped, not sent", async () => {
  cleanQueuedDir();
  cleanTranscripts();
  await staleTrailerRecord();

  let redriven = false;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async () => { redriven = true; return "ok"; },
    // Next occurrence, a day out: the trigger was completed since queueing.
    todoistFetch: todoistTask({ content: "Job sweep", due: { date: new Date(Date.now() + 24 * 3600 * 1000).toISOString() } }),
  }));

  assert.equal(redriven, false, "the occurrence already ran — redriving duplicates it");
  noRecordsLeft();
  cleanQueuedDir();
});

test("redrive: a record whose task is still current IS sent, and the trailer's task is the one checked", async () => {
  cleanQueuedDir();
  cleanTranscripts();
  await staleTrailerRecord();

  const urls: string[] = [];
  let redelivered: string | null = null;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async (_id, body) => { redelivered = body; return "ok"; },
    todoistFetch: (async (input: unknown) => {
      urls.push(String(input));
      // Due an hour ago: the occurrence this dispatch belongs to is still the current one.
      return new Response(JSON.stringify({ content: "Job sweep", due: { date: new Date(Date.now() - 3600 * 1000).toISOString() } }), { status: 200 });
    }) as unknown as typeof fetch,
  }));

  assert.ok(redelivered?.includes("run the sweep"), "a current record must still be redriven");
  assert.ok(urls[0]?.includes("/tasks/6110392821"), "the trailer's task is the one re-fetched");
  noRecordsLeft();
  cleanQueuedDir();
});

test("redrive: a fetch that errors does not drop the record — it is sent", async () => {
  cleanQueuedDir();
  cleanTranscripts();
  await staleTrailerRecord();

  let redelivered: string | null = null;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async (_id, body) => { redelivered = body; return "ok"; },
    todoistFetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch,
  }));

  assert.ok(redelivered?.includes("run the sweep"), "an unreadable task says nothing — the record survives");
  noRecordsLeft();
  cleanQueuedDir();
});

// ── spawned session visuals ─────────────────────────────────────────────────

test("a spawned session is named after ready: id + label, nothing typed", async () => {
  const calls: string[][] = [];
  const order: string[] = [];
  const r = await dispatch("whazaa", "x", {}, deps({
    launch: async () => ({ itermSessionId: "NEW" }),
    waitReady: async () => { order.push("ready"); return true; },
    nameSession: (id, label) => { order.push("name"); calls.push([id, label]); },
    deliver: async () => { throw new Error("must not type"); },
  }));
  assert.equal(r.outcome, "spawned");
  assert.deepEqual(order, ["ready", "name"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "NEW");
  assert.ok(calls[0][1].length > 0);
});

test("no naming when the launch fails or the tab never comes up", async () => {
  let named = 0;
  const nameSession = () => { named++; };
  const a = await dispatch("whazaa", "x", {}, deps({
    launch: async () => { throw new Error("boom"); }, nameSession,
  }));
  assert.equal(a.outcome, "unreachable");
  const b = await dispatch("whazaa", "x", {}, deps({
    launch: async () => ({ itermSessionId: "NEW" }), waitReady: async () => false, nameSession,
  }));
  assert.equal(b.outcome, "unreachable");
  assert.equal(named, 0);
});

test("a naming failure does not change the dispatch outcome", async () => {
  const r = await dispatch("whazaa", "x", {}, deps({
    launch: async () => ({ itermSessionId: "NEW" }),
    nameSession: () => { throw new Error("iterm gone"); },
  }));
  assert.equal(r.outcome, "spawned");
});

// ── Due-aware redrive gate (2026-12-11: Rolodex daily re-sent after completion) ──
async function dueRecord(id: string, due: string): Promise<void> {
  const first = await dispatch("whazaa", `[Task] sweep\n\nDue: ${due}\n\n[todoist:${id} in:p1]`, {}, deps({
    sessions: () => live("Whazaa"),
    deliver: async () => "no-ack",
  }));
  const m = first.reason.match(/Recorded at (\S+queued-dispatches\S+\.json)/);
  assert.ok(m);
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(m[1], old, old);
}

async function redriveWith(f: typeof fetch): Promise<boolean> {
  let sent = false;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async () => { sent = true; return "ok"; },
    todoistFetch: f,
  }));
  return sent;
}

test("redrive due-gate: alphanumeric task id, completed task -> dropped", async () => {
  cleanQueuedDir(); cleanTranscripts();
  await dueRecord("6j8PwQ9QHjPJW73P", "2026-12-11T06:30:00");
  assert.equal(await redriveWith(todoistTask({ content: "x", checked: true, due: { date: "2026-12-11T06:30:00" } })), false);
  noRecordsLeft(); cleanQueuedDir();
});

test("redrive due-gate: current due differs from queued Due -> dropped", async () => {
  cleanQueuedDir(); cleanTranscripts();
  await dueRecord("6j8PwQ9QHjPJW73P", "2026-12-11T06:30:00");
  assert.equal(await redriveWith(todoistTask({ content: "x", due: { date: "2026-12-12T06:30:00" } })), false);
  noRecordsLeft(); cleanQueuedDir();
});

test("redrive due-gate: same due and open -> redriven", async () => {
  cleanQueuedDir(); cleanTranscripts();
  await dueRecord("6j8PwQ9QHjPJW73P", "2026-12-11T06:30:00");
  assert.equal(await redriveWith(todoistTask({ content: "x", due: { date: "2026-12-11T06:30:00" } })), true);
  cleanQueuedDir();
});

test("redrive due-gate: todoist error (500) -> redriven", async () => {
  cleanQueuedDir(); cleanTranscripts();
  await dueRecord("6j8PwQ9QHjPJW73P", "2026-12-11T06:30:00");
  assert.equal(await redriveWith(todoistTask({ error: "boom" }, 500)), true);
  cleanQueuedDir();
});

test("redrive: a record whose todoist task is operator-owned is dropped, not sent", async () => {
  cleanQueuedDir();
  cleanTranscripts();
  await staleTrailerRecord();

  let redriven = false;
  await redriveQueuedDispatches(deps({
    sessions: () => live("Whazaa"),
    deliver: async () => { redriven = true; return "ok"; },
    todoistFetch: todoistTask({ content: "Call the bank", labels: ["Operator"], due: { date: new Date(Date.now() - 3600 * 1000).toISOString() } }),
  }));

  assert.equal(redriven, false, "an operator to-do is never redriven");
  noRecordsLeft();
  cleanQueuedDir();
});
