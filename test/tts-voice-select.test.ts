import "./home-guard.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { selectSidecarVoice, voiceFitsLanguage } from "../src/adapters/kokoro/voice-select.js";

/** Fake sidecar that records the request JSON it received, then answers like "ok". */
const servers: net.Server[] = [];
function startRecordingSidecar(recorded: unknown[]): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer((sock) => {
      let reqLine = "";
      sock.on("data", (d) => {
        reqLine += d.toString();
        if (!reqLine.includes("\n")) return;
        recorded.push(JSON.parse(reqLine.trim()));
        const pcm = new Int16Array(480).fill(1000);
        sock.write(JSON.stringify({ ok: true, sample_rate: 24000 }) + "\n");
        sock.write(JSON.stringify({ chunk_b64: Buffer.from(pcm.buffer).toString("base64") }) + "\n");
        sock.write(JSON.stringify({ done: true }) + "\n");
        sock.end();
      });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

after(() => {
  for (const s of servers) s.close();
});

const GERMAN = "Ich habe das Auto nicht gesehen, aber die Straße war sehr breit und der Wind wehte stark.";

describe("voiceFitsLanguage", () => {
  it("de text accepts de_DE-* and short thorsten, rejects English Kokoro", () => {
    assert.ok(voiceFitsLanguage("de_DE-kerstin-low", "de"));
    assert.ok(voiceFitsLanguage("thorsten-medium", "de"));
    assert.ok(!voiceFitsLanguage("af_heart", "de"));
    assert.equal(voiceFitsLanguage("fr_FR-tom-medium", "de"), false);
  });
  it("fr text accepts fr_FR-* and Kokoro f*, rejects English", () => {
    assert.ok(voiceFitsLanguage("fr_FR-tom-medium", "fr"));
    assert.ok(voiceFitsLanguage("ff_siwis", "fr"));
    assert.ok(!voiceFitsLanguage("af_heart", "fr"));
  });
  it("en text accepts anything (Kokoro speaks English, Piper downloads by name)", () => {
    assert.ok(voiceFitsLanguage("de_DE-kerstin-low", "en"));
    assert.ok(voiceFitsLanguage("bm_fable", "en"));
  });
  it("pl accepts pl_PL-* and darkman/gosia, rejects fr/de", () => {
    assert.ok(voiceFitsLanguage("pl_PL-darkman-medium", "pl"));
    assert.ok(voiceFitsLanguage("gosia-medium", "pl"));
    assert.ok(!voiceFitsLanguage("thorsten-medium", "pl"));
  });
});

describe("selectSidecarVoice", () => {
  it("explicit fitting voice wins over the per-language default", () => {
    assert.equal(selectSidecarVoice("de", "de_DE-kerstin-low", "thorsten-medium"), "de_DE-kerstin-low");
    assert.equal(selectSidecarVoice("fr", "fr_FR-tom-medium", "ff_siwis"), "fr_FR-tom-medium");
  });
  it("explicit voice that does not fit keeps the per-language default", () => {
    assert.equal(selectSidecarVoice("de", "af_heart", "thorsten-medium"), "thorsten-medium");
    assert.equal(selectSidecarVoice("fr", "ff_siwis", "ff_siwis"), "ff_siwis"); // Kokoro fr stays
  });
  it("no explicit voice keeps the default", () => {
    assert.equal(selectSidecarVoice("de", undefined, "thorsten-medium"), "thorsten-medium");
    assert.equal(selectSidecarVoice("de", "   ", "thorsten-medium"), "thorsten-medium");
  });
});

// ── entry-point passthrough (live bug 2026-11-28) ─────────────────────────
// textToVoiceNote/speakLocally used to run resolveVoice() before the router, so
// every sidecar-only name ("de_DE-kerstin-low", "thorsten-medium") became
// DEFAULT_VOICE ("bm_fable") before selectSidecarVoice ever saw it: a German
// reply asked for voice "de_DE-thorsten-high" spoke thorsten-medium.

describe("textToVoiceNote passes the raw voice to the sidecar", () => {
  it("German text with a German Piper voice reaches the sidecar unchanged", async () => {
    const { writePortFile } = await import("../src/adapters/kokoro/sidecar.js");
    const { textToVoiceNote } = await import("../src/adapters/kokoro/tts.js");
    const requests: unknown[] = [];
    const port = await startRecordingSidecar(requests);
    writePortFile(port);
    process.env.AIBROKER_TTS_BACKEND = "mlx";
    try {
      await textToVoiceNote(GERMAN, "de_DE-kerstin-low");
    } finally {
      delete process.env.AIBROKER_TTS_BACKEND;
    }
    assert.equal(requests.length, 1);
    const req = requests[0] as { lang?: string; voice?: string };
    assert.equal(req.lang, "de");
    // The bug: this used to be "thorsten-medium" (DEFAULT_VOICE reset).
    assert.equal(req.voice, "de_DE-kerstin-low");
  });

  it("English text with an English Kokoro voice still uses that voice", async () => {
    const { writePortFile } = await import("../src/adapters/kokoro/sidecar.js");
    const { textToVoiceNote } = await import("../src/adapters/kokoro/tts.js");
    const requests: unknown[] = [];
    const port = await startRecordingSidecar(requests);
    writePortFile(port);
    process.env.AIBROKER_TTS_BACKEND = "mlx";
    try {
      await textToVoiceNote("Hello there. Fine.", "af_heart");
    } finally {
      delete process.env.AIBROKER_TTS_BACKEND;
    }
    assert.equal(requests.length, 1);
    const req = requests[0] as { lang?: string; voice?: string };
    assert.equal(req.lang, "en");
    assert.equal(req.voice, "af_heart");
  });

  it("a voice that does not fit the language keeps the per-language default", async () => {
    const { writePortFile } = await import("../src/adapters/kokoro/sidecar.js");
    const { textToVoiceNote } = await import("../src/adapters/kokoro/tts.js");
    const requests: unknown[] = [];
    const port = await startRecordingSidecar(requests);
    writePortFile(port);
    process.env.AIBROKER_TTS_BACKEND = "mlx";
    try {
      await textToVoiceNote(GERMAN, "af_heart");
    } finally {
      delete process.env.AIBROKER_TTS_BACKEND;
    }
    assert.equal(requests.length, 1);
    const req = requests[0] as { lang?: string; voice?: string };
    assert.equal(req.lang, "de");
    assert.equal(req.voice, "thorsten-medium"); // mismatch → language default, not bm_fable
  });
});

describe("CPU path still validates against known Kokoro voices", () => {
  it("injected tts resolves a sidecar-only name to DEFAULT_VOICE", async () => {
    const { synthesizeSentences } = await import("../src/adapters/kokoro/tts.js");
    const voices: string[] = [];
    const fake = {
      generate: async (_s: string, o: { voice: string }) => {
        voices.push(o.voice);
        return { audio: new Float32Array(40).fill(0.1), sampling_rate: 24000 };
      },
    };
    for await (const _ of synthesizeSentences(GERMAN, "de_DE-kerstin-low", 1, undefined, fake)) void _;
    assert.ok(voices.length > 0);
    // kokoro-js can only speak English: the sidecar-only name must resolve away.
    assert.ok(voices.every((v) => v === "bm_fable"), `CPU voices: ${voices.join(",")}`);
  });

  it("injected tts keeps a known voice", async () => {
    const { synthesizeSentences } = await import("../src/adapters/kokoro/tts.js");
    const voices: string[] = [];
    const fake = {
      generate: async (_s: string, o: { voice: string }) => {
        voices.push(o.voice);
        return { audio: new Float32Array(40).fill(0.1), sampling_rate: 24000 };
      },
    };
    for await (const _ of synthesizeSentences("Hello there. Fine.", "af_heart", 1, undefined, fake)) void _;
    assert.ok(voices.length > 0);
    assert.ok(voices.every((v) => v === "af_heart"), `CPU voices: ${voices.join(",")}`);
  });
});
