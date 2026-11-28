import "./home-guard.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { selectSidecarVoice, voiceFitsLanguage } from "../src/adapters/kokoro/voice-select.js";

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
