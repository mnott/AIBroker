/**
 * adapters/kokoro/voice-select.ts — pure voice choice for the sidecar path.
 *
 * The caller's explicit `voice` (MCP pailot_tts / whatsapp_tts / telegram_tts)
 * must win when it fits the detected language; otherwise the per-language
 * default is kept, so a mismatched name never mis-speaks the reply.
 *
 * Fitting rules:
 *  - English text: any voice fits (Kokoro speaks English; Piper names are
 *    accepted by the sidecar too).
 *  - Piper names "<ll>_<RR>-<speaker>-<quality>" fit their own language prefix.
 *  - Kokoro names whose first letter is the Kokoro language code fit:
 *    a/b = en, f = fr (de/pl have no Kokoro voices).
 *  - Short Piper forms already accepted by the sidecar (e.g. "thorsten-medium")
 *    fit via the speaker→language map the sidecar uses to prefix them.
 */

import type { SpeakLang } from "./lang-detect.js";

/** Speaker names the sidecar prefixes for a language when given in short form. */
const SHORT_PIPER_LANG: Record<string, SpeakLang> = {
  thorsten: "de",
  thorsten_emotional: "de",
  kerstin: "de",
  ramona: "de",
  eva_k: "de",
  karlsson: "de",
  pavoque: "de",
  darkman: "pl",
  gosia: "pl",
  mc_speech: "pl",
};

/** Kokoro language codes: first letter of the voice name. */
const KOKORO_LANG: Record<string, SpeakLang> = { a: "en", b: "en", f: "fr" };

/**
 * Does `voice` belong to `lang`? English accepts everything (Kokoro speaks
 * English and Piper names download by full name). Otherwise the voice must be
 * a Piper name for that language, or a Kokoro name whose first letter is that
 * language's code.
 */
export function voiceFitsLanguage(voice: string, lang: SpeakLang): boolean {
  // Piper names are case-sensitive on disk (de_DE-…); match them exactly.
  const full = voice.trim();
  if (lang === "en") return true;

  const m = /^([a-z]{2})_[A-Z]{2}-/.exec(full);
  if (m) return m[1] === lang;

  const v = full.toLowerCase();
  const shortLang = SHORT_PIPER_LANG[v.split("-")[0]];
  if (shortLang) return shortLang === lang;

  return KOKORO_LANG[v[0]] === lang;
}

/**
 * Pick the voice to send to the sidecar for `lang`. An explicit caller voice
 * wins when it fits; otherwise `fallback` (the per-language default) is kept.
 */
export function selectSidecarVoice(lang: SpeakLang, explicit?: string, fallback = ""): string {
  const v = explicit?.trim();
  if (v && voiceFitsLanguage(v, lang)) return v;
  return fallback;
}
