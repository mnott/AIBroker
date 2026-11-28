import "./home-guard.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { topLanguageProbs, pruneDebugDir, writeDebugNote, readDebugSidecar, sttDebugEnabled, STT_DEBUG_KEEP } from "../src/core/stt-debug.js";
import { transcribeFile, pickDetectedLanguage, type SttDeps } from "../src/core/stt.js";

function mkDir(): string { return mkdtempSync(join(tmpdir(), "stt-debug-test-")); }

describe("stt-debug", () => {
  it("topLanguageProbs: sorted top-3 from server response", () => {
    const j = { language_probabilities: { en: 0.98, de: 0.999, fr: 0.5, pl: 0.1, es: 0.2 } };
    assert.deepEqual(topLanguageProbs(j), [{ code: "de", prob: 0.999 }, { code: "en", prob: 0.98 }, { code: "fr", prob: 0.5 }]);
    assert.deepEqual(topLanguageProbs({}), []);
  });

  it("enabled unless AIBROKER_STT_DEBUG=0", () => {
    assert.equal(sttDebugEnabled({}), true);
    assert.equal(sttDebugEnabled({ AIBROKER_STT_DEBUG: "0" }), false);
  });

  it("writeDebugNote stores source, wav and sidecar; prunes to 20 newest", () => {
    const dir = mkDir();
    for (let i = 0; i < STT_DEBUG_KEEP + 5; i++) {
      writeDebugNote(dir, `note-${String(i).padStart(3, "0")}`, {
        source: Buffer.from(`m4a-${i}`), wav: Buffer.from(`wav-${i}`),
        probs: [{ code: "de", prob: 0.99 }, { code: "en", prob: 0.01 }],
        detectedLanguage: "de", detectedProbability: 0.99, chosenLang: "de",
        decodes: [{ lang: "de", avgLogprob: -0.2 }],
      });
    }
    const newest = `note-${String(STT_DEBUG_KEEP + 4).padStart(3, "0")}`;
    assert.ok(existsSync(join(dir, `${newest}.m4a`)));
    assert.ok(!existsSync(join(dir, "note-000.m4a")), "oldest pruned");
    assert.equal(readFileSync(join(dir, `${newest}.wav`), "utf-8"), `wav-${STT_DEBUG_KEEP + 4}`);
    const s = readDebugSidecar(dir, "note-019")!;
    assert.equal(s.detected_language, "de");
    assert.deepEqual(s.top3, [{ code: "de", prob: 0.99 }, { code: "en", prob: 0.01 }]);
  });

  it("pruneDebugDir tolerates missing dir; writeDebugNote handles null audio", () => {
    pruneDebugDir(join(mkDir(), "nope"));
    const dir = mkDir();
    writeDebugNote(dir, "a", { source: null, wav: null, probs: [], detectedLanguage: "", detectedProbability: null, chosenLang: "en", decodes: [] });
    assert.ok(existsSync(join(dir, "a.json")));
    assert.ok(!existsSync(join(dir, "a.m4a")));
  });

  it("transcribeFile writes a debug note with detect evidence and top3 in the log line", async () => {
    const dir = mkDir();
    const lines: string[] = [];
    const files = new Set<string>(["/in.m4a", "/m.bin"]);
    writeFileSync(join(dir, "stale.json"), "{}"); // leftover file must not be read as our sidecar (writeDebugNote writes .m4a + .json)
    const d: SttDeps = {
      exists: (p) => files.has(p),
      run: async (_bin, args) => {
        if (args[0] === "-v") return JSON.stringify({ streams: [{ codec_name: "aac" }], format: { duration: "4.2" } });
        if (args.includes("-ar")) { files.add(args[args.length - 1]); return ""; }
        return "";
      },
      readText: () => "",
      remove: () => {},
      serverDetect: async () => ({ lang: "en", prob: 0.98, probs: [{ code: "en", prob: 0.98 }, { code: "de", prob: 0.97 }, { code: "fr", prob: 0.01 }] }),
      serverDecode: async () => ({ text: "I'll answer again in German.", avgLogprob: -0.3, noSpeechProb: 0.1 }),
      ensureServer: async () => "http://x",
      env: { AIBROKER_STT_DEBUG_DIR: dir, AIBROKER_WHISPER_CPP_MODEL: "/m.bin" },
      home: "/h",
    };
    const orig = process.stderr.write;
    (process.stderr as any).write = (s: string) => { lines.push(s); return true; };
    try { await transcribeFile("/in.m4a", d); } finally { (process.stderr as any).write = orig; }
    // home-guard redirects HOME, so the default debug dir must not be touched;
    // set it explicitly to a temp dir.
    assert.ok(lines.some((l) => l.includes("top3=en:0.980,de:0.970,fr:0.010")), "log line carries top-3 probabilities");
    // our sidecar is the one paired with a .m4a; ignore leftovers like stale.json
    const jsonName = readdirSync(dir).filter((n) => n.endsWith(".json") && existsSync(join(dir, n.replace(/\.json$/, ".m4a")))).find((n) => n !== "stale.json");
    assert.ok(jsonName);
    const sidecar = JSON.parse(readFileSync(join(dir, jsonName), "utf-8"));
    assert.equal(sidecar.detected_language, "en");
    assert.deepEqual(sidecar.top3, [{ code: "en", prob: 0.98 }, { code: "de", prob: 0.97 }, { code: "fr", prob: 0.01 }]);
    assert.equal(sidecar.chosen_lang, "en");
    assert.deepEqual(sidecar.decodes, [{ lang: "en", avgLogprob: -0.3, noSpeechProb: 0.1 }]);
  });

  it("pickDetectedLanguage: highest probability wins, not first key (2026-11-28 German-as-English bug)", () => {
    // Real captured voice note response: en inserted first with low prob.
    const j = { language_probabilities: { en: 0.054, de: 0.939 }, detected_language: "German", detected_language_probability: 0.939 };
    const r = pickDetectedLanguage(j);
    assert.equal(r.lang, "de");
    assert.equal(r.prob, 0.939);
    // first-key order would have returned en
    assert.deepEqual(Object.keys(j.language_probabilities), ["en", "de"]);
    assert.deepEqual(r.probs, [{ code: "de", prob: 0.939 }, { code: "en", prob: 0.054 }]);
  });

  it("pickDetectedLanguage: empty map falls back to detected_language name -> ISO", () => {
    assert.deepEqual(pickDetectedLanguage({ detected_language: "German", detected_language_probability: 0.9 }), { lang: "de", prob: 0.9 });
    assert.deepEqual(pickDetectedLanguage({ detected_language: "English", detected_language_probability: 0.8 }), { lang: "en", prob: 0.8 });
    assert.equal(pickDetectedLanguage({}).lang, "");
  });

  it("AIBROKER_STT_DEBUG=0 writes nothing", async () => {
    const dir = mkDir();
    const files = new Set<string>(["/in.m4a", "/m.bin"]);
    const d: SttDeps = {
      exists: (p) => files.has(p), run: async (_bin, args) => { if (args[0] === "-v") return JSON.stringify({ streams: [{ codec_name: "aac" }], format: { duration: "4.2" } }); if (args.includes("-ar")) { files.add(args[args.length - 1]); return ""; } return ""; }, readText: () => "", remove: () => {},
      serverDetect: async () => ({ lang: "de", prob: 0.9 }), serverDecode: async () => ({ text: "Ja.", avgLogprob: -0.1 }),
      // env model points at an existing file so the whisper-server path runs
      ensureServer: async () => "http://x", env: { AIBROKER_STT_DEBUG_DIR: dir, AIBROKER_STT_DEBUG: "0", AIBROKER_WHISPER_CPP_MODEL: "/m.bin" }, home: "/h",
    };
    const orig = process.stderr.write;
    (process.stderr as any).write = () => true;
    try { await transcribeFile("/in.m4a", d); } finally { (process.stderr as any).write = orig; }
    assert.equal(readdirSync(dir).length, 0);
  });
});
