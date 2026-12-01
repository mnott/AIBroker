/**
 * obsidian ingress route — prefix format, chat append, vault lookup, ask flow.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { obsidianPrefix, appendChat, loadVaults, vaultPath, obsidianAsk } from "../src/daemon/obsidian-chat.js";

const tmp = () => mkdtempSync(join(tmpdir(), "acme-vault-"));
const NOW = new Date(2026, 11, 1, 9, 5);

test("prefix format", () => {
  assert.equal(obsidianPrefix("Acme"), "[Obsidian:Acme]");
});

test("appendChat names the day file and accumulates", () => {
  const dir = tmp();
  const file = appendChat(dir, "you", "hello\n\n", NOW);
  assert.equal(file, join(dir, "_chat", "2026-12-01.md"));
  assert.equal(readFileSync(file, "utf-8"), "### 09:05 you\n\nhello\n\n");
  appendChat(dir, "session", "hi back", NOW);
  assert.equal(readFileSync(file, "utf-8"), "### 09:05 you\n\nhello\n\n### 09:05 session\n\nhi back\n\n");
});

test("unknown vault errors, known resolves", () => {
  assert.throws(() => vaultPath("x", { Acme: "/a" }), /Unknown Obsidian vault "x".*known: Acme/);
  assert.throws(() => vaultPath("toString", {}), /Unknown Obsidian vault/);
  assert.equal(vaultPath("Acme", { Acme: "/a" }), "/a");
});

test("loadVaults reads config, ignores bad entries and missing file", () => {
  const dir = tmp();
  const cfg = join(dir, "config.json");
  assert.deepEqual(loadVaults(cfg), {});
  writeFileSync(cfg, JSON.stringify({ obsidian: { vaults: { Acme: "/abs/acme", rel: "rel/p", num: 3 } } }));
  assert.deepEqual(loadVaults(cfg), { Acme: "/abs/acme" });
});

test("obsidianAsk logs the you entry and types the prefixed text", async () => {
  const dir = tmp();
  const sent: string[][] = [];
  const out: string[] = [];
  const code = await obsidianAsk(["--vault", "Acme", "--session", "dev"], {
    vaults: { Acme: dir },
    call: async () => ({}),
    readStdin: async () => "hello\n",
    out: (l) => out.push(l),
    now: () => NOW,
    send: async (a) => { sent.push(a); return 0; },
  });
  assert.equal(code, 0);
  assert.deepEqual(sent, [["dev", "[Obsidian:Acme] hello"]]);
  assert.deepEqual(out, ["[Obsidian:Acme] hello"]);
  assert.equal(readFileSync(join(dir, "_chat", "2026-12-01.md"), "utf-8"), "### 09:05 you\n\nhello\n\n");
});
