import { test } from "node:test";
import assert from "node:assert/strict";
import { lookupMime, extForMime } from "../src/core/mime.js";

// Live bug 2026-11-29: a 22 KB Markdown report sent via pailot_send_file rendered
// as "OCTET-STREAM - 22 KB" because MIME_MAP had no .md entry.

test("lookupMime resolves text/document types instead of octet-stream", () => {
  assert.equal(lookupMime(".md"), "text/markdown");
  assert.equal(lookupMime(".markdown"), "text/markdown");
  assert.equal(lookupMime("MD"), "text/markdown"); // case-insensitive, no dot
  assert.equal(lookupMime(".csv"), "text/csv");
  assert.equal(lookupMime(".json"), "application/json");
  assert.equal(lookupMime(".yaml"), "application/yaml");
  assert.equal(lookupMime(".yml"), "application/yaml");
  assert.equal(lookupMime(".log"), "text/plain");
  assert.equal(lookupMime(".html"), "text/html");
  assert.equal(lookupMime(".txt"), "text/plain");
  assert.equal(lookupMime(".pdf"), "application/pdf");
  assert.equal(lookupMime(".zip"), "application/zip");
});

test("lookupMime still falls back to octet-stream for unknown extensions", () => {
  assert.equal(lookupMime(".weirdext"), "application/octet-stream");
});

test("extForMime round-trips the types lookupMime knows", () => {
  assert.equal(extForMime("text/markdown"), "md");
  assert.equal(extForMime("application/yaml"), "yaml");
  assert.equal(extForMime("text/html"), "html");
});
