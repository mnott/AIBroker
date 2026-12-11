import "./home-guard.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  transcribeFile, resolveCppModel, wavConvertArgs, cliArgs, SttAudioError, VOICEINK_MODEL_REL,
  sttTranscribeVerb, isHallucination, noSpeechReply, wavStats, syncWhisperServerModel, keepWarmTick, type SttDeps,
} from "../src/core/stt.js";

const PROBE_OK = JSON.stringify({ streams: [{ codec_name: "aac" }], format: { duration: "4.2" } });

function fake(over: Partial<SttDeps> & { calls?: string[]; files?: Set<string>; probe?: string; failBins?: string[] } = {}): SttDeps {
  const calls = over.calls ?? [];
  const files = over.files ?? new Set<string>();
  const failBins = over.failBins ?? [];
  const home = "/h";
  files.add("/in.m4a");
  files.add(`${home}/${VOICEINK_MODEL_REL}`);
  return {
    exists: (p) => files.has(p) || [...files].some((f) => f === p),
    run: async (bin, args) => {
      const name = bin.split("/").pop()!;
      calls.push(name);
      if (failBins.includes(name)) throw new Error(`${name} boom`);
      if (name === "ffprobe") return over.probe ?? PROBE_OK;
      if (name === "ffmpeg") { files.add(args[args.length - 1]); return ""; }
      if (name === "whisper-cli") { files.add(`${args[args.indexOf("-of") + 1]}.txt`); return ""; }
      if (name === "whisper") { files.add(`${args[args.indexOf("--output_dir") + 1]}/in.txt`); return ""; }
      return "";
    },
    readText: (p) => (p.endsWith("in.txt") ? " python text " : " cli text "),
    remove: (p) => { files.delete(p); },
    serverDetect: async () => ({ lang: "de", prob: 0.99 }),
    serverDecode: async () => ({ text: " server text [BLANK_AUDIO]", avgLogprob: -0.1 }),
    ensureServer: async () => "http://127.0.0.1:1",
    env: {},
    home,
    ...over,
  };
}

describe("stt", () => {
  it("model: env wins, then VoiceInk, then cache, else null", () => {
    const files = new Set(["/e.bin"]);
    assert.equal(resolveCppModel({ exists: (p) => files.has(p), env: { AIBROKER_WHISPER_CPP_MODEL: "/e.bin" }, home: "/h" }), "/e.bin");
    assert.equal(resolveCppModel({ exists: () => false, env: { AIBROKER_WHISPER_CPP_MODEL: "/missing" }, home: "/h" }), null);
    assert.equal(resolveCppModel({ exists: () => false, env: {}, home: "/nonexistent-h" }), null);
    const vi = `/h/${VOICEINK_MODEL_REL}`;
    assert.equal(resolveCppModel({ exists: (p) => p === vi, env: {}, home: "/h" }), vi);
  });

  it("model: dictation.json modelId picks ggml-<id>.bin, env wins, falls back when missing", () => {
    const vi = `/h/${VOICEINK_MODEL_REL}`;
    const medium = "/h/.pai/models/whisper/ggml-medium.bin";
    const files = new Set([vi, medium, "/h/.pai/dictation.json"]);
    const readText = () => JSON.stringify({ modelId: "medium" });
    const exists = (p: string) => files.has(p);
    assert.equal(resolveCppModel({ exists, env: {}, home: "/h", readText }), medium);
    assert.equal(resolveCppModel({ exists, env: { AIBROKER_WHISPER_CPP_MODEL: vi }, home: "/h", readText }), vi);
    assert.equal(resolveCppModel({ exists, env: {}, home: "/h", readText: () => JSON.stringify({ modelId: "small" }) }), vi);
    assert.equal(resolveCppModel({ exists, env: {}, home: "/h", readText: () => "{bad" }), vi);
    const cache = "/h/.cache/aibroker-stt/ggml-base.bin";
    files.add(cache);
    assert.equal(resolveCppModel({ exists, env: {}, home: "/h", readText: () => JSON.stringify({ modelId: "base" }) }), cache);
  });

  it("syncWhisperServerModel is a no-op without a running server", async () => {
    let called = 0;
    const r = await syncWhisperServerModel({}, { exists: () => true, home: "/h", readText: () => JSON.stringify({ modelId: "medium" }) }, async () => { called++; return null; });
    assert.equal(r, false);
    assert.equal(called, 0);
  });

  it("transcribeFile re-resolves the model per call", async () => {
    const seen: string[] = [];
    const files = new Set<string>();
    let id = "medium";
    const base = fake({ files });
    files.add("/h/.pai/dictation.json");
    files.add("/h/.pai/models/whisper/ggml-medium.bin");
    files.add("/h/.pai/models/whisper/ggml-small.bin");
    const d: SttDeps = { ...base, readText: (p) => (p.endsWith("dictation.json") ? JSON.stringify({ modelId: id }) : base.readText(p)), ensureServer: async (m) => { seen.push(m); return null; } };
    await transcribeFile("/in.m4a", d);
    id = "small";
    await transcribeFile("/in.m4a", d);
    assert.deepEqual(seen, ["/h/.pai/models/whisper/ggml-medium.bin", "/h/.pai/models/whisper/ggml-small.bin"]);
  });

  it("wav args: 16k mono pcm; cli args auto language", () => {
    const a = wavConvertArgs("/in.m4a", "/o.wav");
    assert.deepEqual(a.slice(a.indexOf("-ar"), a.indexOf("-ar") + 4), ["-ar", "16000", "-ac", "1"]);
    assert.equal(a[a.length - 1], "/o.wav");
    const c = cliArgs("/m.bin", "/o.wav", "/out");
    assert.ok(c.includes("-otxt") && c.join(" ").includes("-l auto"));
  });

  it("prefers whisper-server and cleans blank tokens", async () => {
    const calls: string[] = [];
    const r = await transcribeFile("/in.m4a", fake({ calls }));
    assert.equal(r.backend, "whisper-server");
    assert.equal(r.text, "server text");
    assert.equal(r.audioSec, 4.2);
    assert.deepEqual(calls, ["ffprobe", "ffmpeg"]);
  });

  it("no-speech: hallucination + low confidence + low RMS is dropped", async () => {
    const r = await transcribeFile("/in.m4a", fake({
      serverDetect: async () => ({ lang: "en", prob: 0.4 }),
      serverDecode: async () => ({ text: "Thank you.", avgLogprob: -0.9, noSpeechProb: 0.5 }),
      wavStats: () => ({ rms: 0.002, speechRatio: 0 }),
    }));
    assert.equal(r.noSpeech, true);
    assert.equal(r.text, "");
    assert.equal(r.lang, "en");
  });

  it("no-speech: short real utterance with normal RMS is delivered", async () => {
    const r = await transcribeFile("/in.m4a", fake({
      serverDecode: async () => ({ text: "Ja.", avgLogprob: -0.7, noSpeechProb: 0.4 }),
      wavStats: () => ({ rms: 0.05, speechRatio: 0.6 }),
    }));
    assert.equal(r.text, "Ja.");
    assert.ok(!r.noSpeech);
  });

  it("no-speech: low signal but confident model keeps the text", async () => {
    const r = await transcribeFile("/in.m4a", fake({
      serverDecode: async () => ({ text: "Okay.", avgLogprob: -0.1, noSpeechProb: 0.01 }),
      wavStats: () => ({ rms: 0.008, speechRatio: 0.1 }),
    }));
    assert.equal(r.text, "Okay.");
  });

  it("no-speech: long speech is delivered", async () => {
    const text = "Das ist ein langer Satz mit vielen Wörtern, der klar gesprochen wurde.";
    const r = await transcribeFile("/in.m4a", fake({
      serverDecode: async () => ({ text, avgLogprob: -0.2, noSpeechProb: 0.02 }),
      wavStats: () => ({ rms: 0.06, speechRatio: 0.7 }),
    }));
    assert.equal(r.text, text);
  });

  it("no-speech: helpers", () => {
    assert.ok(isHallucination("-") && isHallucination("Untertitel der Amara.org-Community") && isHallucination("Sous-titres par ..."));
    assert.ok(!isHallucination("Ja."));
    assert.equal(noSpeechReply("de"), "Nichts erkannt – bitte nochmal");
    assert.equal(noSpeechReply("xx"), "Nothing recognised – please try again");
    const silent = Buffer.alloc(44 + 32000);
    assert.equal(wavStats(silent)!.rms, 0);
  });

  it("falls back server -> cli -> python", async () => {
    const calls: string[] = [];
    const noServer = fake({ calls, ensureServer: async () => null });
    assert.equal((await transcribeFile("/in.m4a", noServer)).backend, "whisper-cli");
    const failing = fake({ calls, serverDetect: async () => { throw new Error("x"); }, failBins: ["whisper-cli"] });
    const r = await transcribeFile("/in.m4a", failing);
    assert.equal(r.backend, "python-whisper");
    assert.equal(r.text, "python text");
  });

  it("no model -> python only, no ffmpeg", async () => {
    const calls: string[] = [];
    const files = new Set<string>();
    const d = fake({ calls, files });
    files.delete(`/h/${VOICEINK_MODEL_REL}`);
    const r = await transcribeFile("/in.m4a", d);
    assert.equal(r.backend, "python-whisper");
    assert.ok(!calls.includes("ffmpeg"));
  });

  it("invalid audio is rejected before any backend runs", async () => {
    for (const probe of [JSON.stringify({ streams: [], format: {} }), JSON.stringify({ streams: [{ codec_name: "aac" }], format: { duration: "0.1" } }), "garbage"]) {
      const calls: string[] = [];
      await assert.rejects(transcribeFile("/in.m4a", fake({ calls, probe })), SttAudioError);
      assert.deepEqual(calls, ["ffprobe"]);
    }
    await assert.rejects(transcribeFile("/nope.m4a", fake()), SttAudioError);
  });

  it("empty transcript is returned as empty text with metadata", async () => {
    const r = await transcribeFile("/in.m4a", fake({ serverDecode: async () => ({ text: "[BLANK_AUDIO]", avgLogprob: -1 }) }));
    assert.equal(r.text, "");
    assert.equal(r.backend, "whisper-server");
  });
});

// --- voice batch window ---
import { mock, test } from "node:test";
import { createVoiceBatcher, voiceBatchWindowMs } from "../src/adapters/pailot/voice-batch.js";

test("voice batch window defaults to 800ms and honours AIBROKER_VOICE_BATCH_MS", () => {
  assert.equal(voiceBatchWindowMs({}), 800);
  assert.equal(voiceBatchWindowMs({ AIBROKER_VOICE_BATCH_MS: "250" }), 250);
  assert.equal(voiceBatchWindowMs({ AIBROKER_VOICE_BATCH_MS: "x" }), 800);
});

test("voice batch: single note flushes after the window", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const out: string[][] = [];
  const b = createVoiceBatcher((t) => out.push(t), () => 800);
  b.add("hello");
  mock.timers.tick(799);
  assert.equal(out.length, 0);
  mock.timers.tick(1);
  assert.deepEqual(out, [["hello"]]);
  mock.timers.reset();
});

test("voice batch: two notes within the window are joined", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const out: string[][] = [];
  const b = createVoiceBatcher((t) => out.push(t), () => 800);
  b.add("one");
  mock.timers.tick(500);
  b.add("two");
  mock.timers.tick(799);
  assert.equal(out.length, 0);
  mock.timers.tick(1);
  assert.deepEqual(out, [["one", "two"]]);
  mock.timers.reset();
});

describe("keepWarmTick", () => {
  const mkDeps = (healthy: boolean, calls: string[]) => ({
    isStarting: () => false, syncModel: async () => false, healthy: async () => healthy,
    stop: () => { calls.push("stop"); }, ensure: async (m: string) => { calls.push(`ensure:${m}`); return null; }, resolveModel: () => "/m/new.bin",
  });
  it("healthy server: no restart", async () => {
    const calls: string[] = [];
    await keepWarmTick({}, "/m/old.bin", mkDeps(true, calls));
    assert.deepEqual(calls, []);
  });
  it("unhealthy: stop then ensure with injected deps only", async () => {
    const calls: string[] = [];
    await keepWarmTick({}, "/m/old.bin", mkDeps(false, calls));
    assert.deepEqual(calls, ["stop", "ensure:/m/new.bin"]);
  });
});

describe("sttTranscribeVerb", () => {
  const res = (o: object) => ({ text: "hallo", backend: "whisper-cli" as const, model: "m", audioSec: 1, elapsedMs: 5, ...o });
  const mk = (o: object) => ({ transcribeFile: async () => res(o), allowedLangs: () => ["de", "en"] });
  it("returns transcribeFile output", async () => {
    const r = await sttTranscribeVerb({ path: "/a.m4a" }, mk({ lang: "de", langProb: 0.9 }));
    assert.deepEqual(r, { ok: true, result: { text: "hallo", lang: "de", langProb: 0.9, noSpeech: false, allowed: ["de", "en"], backend: "whisper-cli", elapsedMs: 5 } });
  });
  it("errors on missing path and audio errors", async () => {
    assert.equal((await sttTranscribeVerb({}, mk({}))).ok, false);
    const r = await sttTranscribeVerb({ path: "/x" }, { transcribeFile: async () => { throw new SttAudioError("audio file missing: /x"); }, allowedLangs: () => [] });
    assert.deepEqual(r, { ok: false, error: "audio file missing: /x" });
  });
  it("empties out-of-set lang", async () => {
    const r = await sttTranscribeVerb({ path: "/a" }, mk({ lang: "ru", langProb: 0.8 }));
    assert.equal(r.ok && r.result.text, "");
    assert.equal(r.ok && r.result.noSpeech, true);
  });
});
