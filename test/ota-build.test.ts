import "./home-guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { otaCurlArgs } from "../src/mcp/ota-args.js";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitVersion, resolveOtaInput, deriveBuild, publishOta, ensureHubOta, type ExecFn, type ExecResult } from "../src/ota/publish.js";

const base = { slug: "a", name: "A", bundleId: "b.c", version: "1.0", platform: "ios", filePath: "/nonexistent.ipa" };

test("otaCurlArgs sends build when given", () => {
  const a = otaCurlArgs(1, { ...base, build: "40" });
  assert.ok(a.includes("build=40"));
  assert.equal(a[a.indexOf("build=40") - 1], "--form-string");
});

test("otaCurlArgs omits build when absent", () => {
  assert.ok(!otaCurlArgs(1, base).some((x) => x.startsWith("build=")));
});

test("splitVersion splits 'V (B)'", () => {
  assert.deepEqual(splitVersion("1.1.23 (40)"), { version: "1.1.23", build: "40" });
  assert.deepEqual(splitVersion("1.1.23"), { version: "1.1.23" });
});

test("resolveOtaInput: split version, explicit build wins, underivable build skipped", () => {
  const r = resolveOtaInput({ ...base, version: "1.1.23 (40)" });
  assert.equal(r.version, "1.1.23");
  assert.equal(r.build, "40");
  assert.equal(resolveOtaInput({ ...base, version: "1.1.23 (40)", build: "7" }).build, "7");
  assert.equal(resolveOtaInput(base).build, undefined);
});

test("deriveBuild finds aapt in ANDROID_HOME build-tools when not on PATH", () => {
  const sdk = mkdtempSync(join(tmpdir(), "fake-sdk-"));
  for (const v of ["9.0.0", "35.0.0"]) {
    mkdirSync(join(sdk, "build-tools", v), { recursive: true });
    const code = v === "35.0.0" ? "40" : "1";
    const f = join(sdk, "build-tools", v, "aapt");
    writeFileSync(f, `#!/bin/sh\necho "package: name='x' versionCode='${code}' versionName='1.1.23'"\n`);
    chmodSync(f, 0o755);
  }
  const apk = join(sdk, "a.apk");
  writeFileSync(apk, "x");
  assert.equal(deriveBuild(apk, "android", { ...process.env, ANDROID_HOME: sdk }), "40");
});

// ── On-demand hub start + tailnet install URL ──

const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" });
const bad = (stderr = "boom"): ExecResult => ({ status: 1, stdout: "", stderr });

/**
 * Stub exec: hub down until `docker start` flips it up; tailscale serve
 * answers with the given JSON (or fails).
 */
function stubExec(opts: { containerExists?: boolean; serveJson?: string; startFails?: boolean } = {}): {
  exec: ExecFn; calls: string[][];
} {
  const calls: string[][] = [];
  let up = false;
  const exec: ExecFn = (cmd, args) => {
    calls.push([cmd, ...args]);
    const key = [cmd, ...args].join(" ");
    if (key === "docker info") return ok();
    if (key === "docker inspect aibroker-ota") return opts.containerExists === false ? bad("no such container") : ok();
    if (key === "docker start aibroker-ota") {
      if (opts.startFails) return bad("permission denied");
      up = true;
      return ok();
    }
    if (cmd === "curl" && args.includes("http://127.0.0.1:8767/healthz")) return up ? ok("{}") : bad("connection refused");
    if (cmd === "curl") return ok(JSON.stringify({ ok: true, installUrl: "http://127.0.0.1:8767/install/a/" }));
    if (key === "tailscale serve status --json") {
      return opts.serveJson === undefined ? bad("not running") : ok(opts.serveJson);
    }
    return bad(`unexpected ${key}`);
  };
  return { exec, calls };
}

// Real `tailscale serve status --json` shape (sampled from a live host):
// Web keys are "<host>:<port>", Handlers map path -> proxy target.
const serveJson = JSON.stringify({
  TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
  Web: {
    "host.tailnet-1234.ts.net:443": {
      Handlers: { "/todoist": { Proxy: "http://127.0.0.1:8766/todoist" } },
    },
    "host.tailnet-1234.ts.net:8443": {
      Handlers: {
        "/api/": { Proxy: "http://127.0.0.1:8767/api/" },
        "/install/": { Proxy: "http://127.0.0.1:8767/install/" },
      },
    },
  },
  AllowFunnel: { "host.tailnet-1234.ts.net:443": true },
});

test("hub down + container present: docker start invoked, then publish", () => {
  const dir = mkdtempSync(join(tmpdir(), "ota-pub-"));
  const ipa = join(dir, "a.ipa");
  writeFileSync(ipa, "x");
  const { exec, calls } = stubExec();
  const r = publishOta({ ...base, filePath: ipa, version: "1.0 (3)" }, 8767, {
    exec, waitForHealthy: () => true,
  });
  assert.ok(calls.some((c) => c.join(" ") === "docker start aibroker-ota"));
  assert.ok(calls.some((c) => c[0] === "curl" && c.includes("-X") && c.includes("POST")));
  assert.ok(r.installUrl?.startsWith("http://127.0.0.1:8767/install/a/"));
});

test("hub down, container missing: clear error, no docker start", () => {
  const dir = mkdtempSync(join(tmpdir(), "ota-pub-"));
  const ipa = join(dir, "a.ipa");
  writeFileSync(ipa, "x");
  const { exec, calls } = stubExec({ containerExists: false });
  assert.throws(
    () => publishOta({ ...base, filePath: ipa }, 8767, { exec }),
    /OTA hub container missing: run `aibroker ota up` once/,
  );
  assert.ok(!calls.some((c) => c.join(" ") === "docker start aibroker-ota"));
});

test("docker not running: one clear error, no start attempted", () => {
  const dir = mkdtempSync(join(tmpdir(), "ota-pub-"));
  const ipa = join(dir, "a.ipa");
  writeFileSync(ipa, "x");
  const exec: ExecFn = (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    if (cmd === "curl") return key.includes("healthz") ? bad("refused") : ok("{}");
    if (key === "docker info") return bad("Cannot connect to the Docker daemon");
    return bad(`unexpected ${key}`);
  };
  assert.throws(
    () => publishOta({ ...base, filePath: ipa }, 8767, { exec }),
    /Docker is not running/,
  );
});

test("docker start fails: error names the cause", () => {
  const dir = mkdtempSync(join(tmpdir(), "ota-pub-"));
  const ipa = join(dir, "a.ipa");
  writeFileSync(ipa, "x");
  const { exec } = stubExec({ startFails: true });
  assert.throws(
    () => ensureHubOta({ exec }),
    /docker start aibroker-ota.*permission denied/,
  );
});

test("serve route present: tailnet install URL returned", () => {
  const dir = mkdtempSync(join(tmpdir(), "ota-pub-"));
  const ipa = join(dir, "a.ipa");
  writeFileSync(ipa, "x");
  const { exec } = stubExec({ serveJson });
  const r = publishOta({ ...base, filePath: ipa }, 8767, { exec, waitForHealthy: () => true });
  assert.equal(r.installUrl, "https://host.tailnet-1234.ts.net:8443/install/a/");
});

test("no serve route: local URL with a note", () => {
  const dir = mkdtempSync(join(tmpdir(), "ota-pub-"));
  const ipa = join(dir, "a.ipa");
  writeFileSync(ipa, "x");
  // 8443 served, but only /api/ — no /install/ route.
  const { exec } = stubExec({
    serveJson: JSON.stringify({
      TCP: { "8443": { HTTPS: true } },
      Web: { "h.ts.net:8443": { Handlers: { "/api/": { Proxy: "http://127.0.0.1:8767/api/" } } } },
    }),
  });
  const r = publishOta({ ...base, filePath: ipa }, 8767, { exec, waitForHealthy: () => true });
  assert.equal(r.installUrl, "http://127.0.0.1:8767/install/a/ (local only — tailscale serve not configured)");
});
