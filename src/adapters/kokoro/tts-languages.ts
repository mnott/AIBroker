/**
 * adapters/kokoro/tts-languages.ts — the language/voice choices a user makes at
 * setup, as pure data.
 *
 * The registry (voice-registry.ts) says what this host can speak; this module
 * turns answers into a stored selection and back into the questions again:
 * defaults from the system locale plus an existing tts.json, parsing of
 * --tts-langs / --tts-voice-<lang> flags, and the Piper voices that must be
 * downloaded for the chosen set. Pure module: no network, no fs writes.
 */

import type { SpeakLang } from "./lang-detect.js";
import type { VoiceRegistry } from "./voice-registry.js";
import { defaultVoiceFor } from "./voice-registry.js";
import { resolvePiperFullName } from "./backend-select.js";
import type { TtsConfig } from "./backend-select.js";

/** The selection stored in tts.json: languages + one voice per language. */
export interface LanguageSelection {
  languages: string[];
  voices: Record<string, string>;
}

/** Languages the runtime can detect and route (lang-detect's SpeakLang set). */
export const DETECTABLE_LANGS: readonly SpeakLang[] = ["en", "de", "fr", "pl"];

/** English is always spoken and understood; it cannot be deselected. */
export function ensureEnglish(langs: string[]): string[] {
  return [...new Set(["en", ...langs.map((l) => l.trim().toLowerCase()).filter((l) => /^[a-z]{2}$/.test(l))])];
}

/** Locale (e.g. "de-DE", "en_US") → 2-letter code, or null. */
export function localeLang(locale: string | undefined): string | null {
  const m = /^([a-z]{2})(?=[-_])/i.exec((locale ?? "").trim());
  return m ? m[1].toLowerCase() : null;
}

/** Default languages: English plus the system locale when it is one we detect. */
export function defaultLanguages(locale: string | undefined): string[] {
  const loc = localeLang(locale);
  return ensureEnglish(loc && (DETECTABLE_LANGS as readonly string[]).includes(loc) ? [loc] : []);
}

/** Parse "--tts-langs en,de" / "--tts-langs=en,de"; null when the flag is absent. */
export function parseLangsFlag(argv: string[]): string[] | null {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tts-langs") raw = argv[i + 1];
    else if (argv[i].startsWith("--tts-langs=")) raw = argv[i].slice("--tts-langs=".length);
  }
  if (raw === undefined) return null;
  const langs = raw.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return ensureEnglish(langs);
}

/** Parse "--tts-voice-de thorsten-high" / "--tts-voice-de=thorsten-high"; map of lang→name. */
export function parseVoiceFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--tts-voice-([a-z]{2})(?:=(.*))?$/.exec(argv[i]);
    if (!m) continue;
    let val = m[2];
    if (val === undefined) val = argv[i + 1];
    if (val?.trim()) out[m[1].toLowerCase()] = val.trim();
  }
  return out;
}

/** The voice to store for `lang`: explicit wins when the registry knows it, else the default. */
export function pickVoice(reg: VoiceRegistry, lang: string, explicit?: string): string | null {
  const entry = reg[lang];
  if (!entry) return null;
  const want = explicit?.trim();
  if (!want) return entry.defaultVoice;
  // Exact, "<region>-name" suffix ("de_DE-kerstin-low" for "kerstin-low"), or speaker prefix ("kerstin").
  const hit = entry.voices.find((v) => v.name === want)
    ?? entry.voices.find((v) => v.name.endsWith(`-${want}`))
    ?? entry.voices.find((v) => v.name.replace(/^[a-z]{2}_[A-Z]{2}-/, "").startsWith(`${want}-`));
  return hit ? hit.name : entry.defaultVoice;
}

/** The default voice per language for a chosen set (registry defaults). */
export function defaultVoices(reg: VoiceRegistry, langs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of langs) {
    const v = defaultVoiceFor(reg, l);
    if (v) out[l] = v;
  }
  return out;
}

/** Merge stored voices with flag/answer overrides; unknown languages dropped. */
export function mergeVoices(base: Record<string, string>, over: Record<string, string>): Record<string, string> {
  return { ...base, ...over };
}

/**
 * The Piper voices that must exist on disk for the selection: every stored voice
 * whose name resolves to a full Piper id. Kokoro names are skipped (the sidecar
 * ships them). Full ids are returned so downloadPiperVoices gets canonical names.
 */
export function piperVoicesToDownload(sel: LanguageSelection): string[] {
  const out = new Set<string>();
  for (const v of Object.values(sel.voices)) {
    const full = resolvePiperFullName(v);
    if (full) out.add(full);
  }
  return [...out];
}

/** Fold a selection into the stored TTS config. */
export function withLanguages(cfg: TtsConfig, sel: LanguageSelection): TtsConfig {
  return { ...cfg, languages: sel.languages, voices: sel.voices };
}

/** The selection currently stored (empty default when no config). */
export function selectionFromConfig(cfg: TtsConfig | null): LanguageSelection {
  return { languages: cfg?.languages ?? [], voices: cfg?.voices ?? {} };
}
