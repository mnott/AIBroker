import "./home-guard.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectLanguage } from "../src/adapters/kokoro/lang-detect.js";

describe("detectLanguage — majority language of voice-reply text", () => {
  it("German sentence → de", () => {
    const t = "Ich habe das Auto nicht gesehen, aber die Straße war sehr breit und der Wind wehte stark.";
    assert.equal(detectLanguage(t), "de");
  });

  it("French sentence → fr", () => {
    const t = "Je ne peux pas venir aujourd'hui parce que le temps est très mauvais et la pluie tombe sur les rues.";
    assert.equal(detectLanguage(t), "fr");
  });

  it("Polish sentence → pl", () => {
    const t = "Nie mogę przyjść dzisiaj, ponieważ pogoda jest bardzo zła i deszcz pada na ulicach miasta.";
    assert.equal(detectLanguage(t), "pl");
  });

  it("English sentence → en", () => {
    const t = "The weather is bad today and we cannot come to the meeting because the rain falls on the streets.";
    assert.equal(detectLanguage(t), "en");
  });

  it("mostly German with a few English words → de (majority wins)", () => {
    const t = "Ich habe das Auto nicht gesehen, aber die Straße war sehr breit und der Wind wehte stark. The meeting is tomorrow.";
    assert.equal(detectLanguage(t), "de");
  });

  it("very short text with no distinctive chars → default en", () => {
    assert.equal(detectLanguage("OK"), "en");
    assert.equal(detectLanguage("hi there"), "en");
  });

  it("short text with a distinctive char wins over default", () => {
    assert.equal(detectLanguage("Straße"), "de");
    assert.equal(detectLanguage("Łódź"), "pl");
  });

  it("neutral / tie-ish text → default", () => {
    assert.equal(detectLanguage("Hello my name is John Smith and I live here now."), "en");
    assert.equal(detectLanguage("bonjour"), "en"); // no evidence at all → default
    assert.equal(detectLanguage("bonjour bonjour bonjour"), "en"); // repeated greeting, no signal
  });

  it("respects defaultLang param when ambiguous", () => {
    assert.equal(detectLanguage("OK", "de"), "de");
    assert.equal(detectLanguage("", "pl"), "pl");
    assert.equal(detectLanguage("bonjour", "fr"), "fr"); // no evidence at all → defaultLang wins
  });

  it("stopword evidence overrides an ambiguous default", () => {
    assert.equal(detectLanguage("the weather is bad today and we cannot come to the meeting", "fr"), "en"); // 6 en stopword hits ≥ MIN_SCORE
  });

  it("detects majority across a long mixed paragraph", () => {
    const t =
      "Der Hund läuft schnell durch den Park und die Kinder spielen dort. Die Sonne scheint hell und warm. " +
      "Le chat mange la souris dans le jardin et les oiseaux chantent. " +
      "Das Wetter ist gut heute und wir gehen spazieren im Wald mit unseren Freunden.";
    assert.equal(detectLanguage(t), "de");
  });
});
