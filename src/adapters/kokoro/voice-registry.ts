/**
 * adapters/kokoro/voice-registry.ts — the world of languages AIBroker can speak.
 *
 * Languages are data, not a hard-coded four: a curated list ships in code (real
 * labels, plausible voices), and the official rhasspy/piper-voices catalog is
 * cached on disk and merged in so every Piper language becomes selectable without
 * a code change. Pure module: nothing here touches the network at import; the
 * catalog is read from a file path the caller supplies.
 */

import { join } from "node:path";
import { loadJson, saveJson } from "../../core/json-store.js";

export type VoiceEngine = "kokoro" | "piper";

export interface VoiceEntry { name: string; engine: VoiceEngine }

export interface LanguageEntry {
  code: string;
  label: string;
  engine: VoiceEngine;
  voices: VoiceEntry[];
  defaultVoice: string;
}

export type VoiceRegistry = Record<string, LanguageEntry>;

/** Languages shipped in code, in stable order. Real labels, curated voices. */
export const CURATED_LANGUAGES: LanguageEntry[] = [
  {
    code: "en", label: "English", engine: "kokoro", defaultVoice: "bm_fable",
    voices: [
      { name: "bm_fable", engine: "kokoro" }, { name: "af_heart", engine: "kokoro" },
      { name: "af_bella", engine: "kokoro" }, { name: "am_adam", engine: "kokoro" },
    ],
  },
  {
    code: "de", label: "German", engine: "piper", defaultVoice: "thorsten-high",
    voices: [
      { name: "thorsten-high", engine: "piper" }, { name: "thorsten-medium", engine: "piper" },
      { name: "thorsten_emotional-medium", engine: "piper" }, { name: "kerstin-low", engine: "piper" },
      { name: "ramona-low", engine: "piper" }, { name: "eva_k-x_low", engine: "piper" },
      { name: "karlsson-low", engine: "piper" }, { name: "pavoque-low", engine: "piper" },
    ],
  },
  {
    code: "fr", label: "French", engine: "kokoro", defaultVoice: "ff_siwis",
    voices: [
      { name: "ff_siwis", engine: "kokoro" },
      { name: "fr_FR-siwis-medium", engine: "piper" },
      { name: "fr_FR-tom-medium", engine: "piper" },
      { name: "fr_FR-gilles-low", engine: "piper" },
      { name: "fr_FR-upmc-medium", engine: "piper" },
    ],
  },
  {
    code: "pl", label: "Polish", engine: "piper", defaultVoice: "darkman-medium",
    voices: [
      { name: "darkman-medium", engine: "piper" }, { name: "gosia-medium", engine: "piper" },
      { name: "mc_speech-medium", engine: "piper" },
    ],
  },
  // Kokoro's other languages: one plausible voice each (the sidecar speaks them).
  { code: "es", label: "Spanish", engine: "kokoro", defaultVoice: "ef_dora", voices: [{ name: "ef_dora", engine: "kokoro" }, { name: "em_alex", engine: "kokoro" }] },
  { code: "it", label: "Italian", engine: "kokoro", defaultVoice: "if_sara", voices: [{ name: "if_sara", engine: "kokoro" }, { name: "im_nicola", engine: "kokoro" }] },
  { code: "pt", label: "Portuguese", engine: "kokoro", defaultVoice: "pf_dora", voices: [{ name: "pf_dora", engine: "kokoro" }, { name: "pm_anto", engine: "kokoro" }] },
  { code: "hi", label: "Hindi", engine: "kokoro", defaultVoice: "hf_nova", voices: [{ name: "hf_nova", engine: "kokoro" }] },
  { code: "ja", label: "Japanese", engine: "kokoro", defaultVoice: "jf_nezumi", voices: [{ name: "jf_nezumi", engine: "kokoro" }, { name: "jn_tomi", engine: "kokoro" }] },
  { code: "zh", label: "Chinese", engine: "kokoro", defaultVoice: "zf_xiaobei", voices: [{ name: "zf_xiaobei", engine: "kokoro" }, { name: "zm_yunjian", engine: "kokoro" }] },
];

/** Cache file for the official Piper voice catalog (rhasspy/piper-voices voices.json). */
export const piperCatalogPath = (home: string) => join(home, ".cache", "aibroker-tts", "piper-voices.json");

const PIPER_ID_RE = /^([a-z]{2})_[A-Z]{2}-[a-z0-9_]+-[a-z_]+$/;

/**
 * Parse the official voices.json shape ({voiceId: {lang, ...}}). Keep only entries
 * whose lang is a 2-letter code and whose id matches <lang>_<REGION>-<speaker>-<quality>;
 * group by language. Junk input yields {} (never throws).
 */
export function parsePiperCatalog(raw: unknown): Record<string, VoiceEntry[]> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, VoiceEntry[]> = {};
  for (const [id, meta] of Object.entries(raw as Record<string, unknown>)) {
    const lang = (meta as { lang?: unknown })?.lang;
    if (typeof lang !== "string" || !/^[a-z]{2}$/.test(lang)) continue;
    const m = PIPER_ID_RE.exec(id);
    if (!m || m[1] !== lang) continue;
    (out[lang] ??= []).push({ name: id, engine: "piper" });
  }
  return out;
}

/** Read the cached catalog; null when missing or unreadable. */
export function loadPiperCatalog(home: string): Record<string, VoiceEntry[]> | null {
  const r = loadJson<unknown>(piperCatalogPath(home));
  if (r.status !== "ok") return null;
  return parsePiperCatalog(r.data);
}

/**
 * Curated languages first (stable order), then catalog languages not already
 * present (label = code), and catalog voices merged into existing languages
 * without displacing the default.
 */
export function buildRegistry(home: string): VoiceRegistry {
  const reg: VoiceRegistry = {};
  for (const l of CURATED_LANGUAGES) {
    reg[l.code] = { ...l, voices: [...l.voices] };
  }
  const catalog = loadPiperCatalog(home);
  if (!catalog) return reg;
  for (const [code, voices] of Object.entries(catalog)) {
    const existing = reg[code];
    if (existing) {
      const seen = new Set(existing.voices.map((v) => v.name));
      for (const v of voices) if (!seen.has(v.name)) existing.voices.push(v);
      continue;
    }
    reg[code] = { code, label: code, engine: "piper", defaultVoice: voices[0]?.name ?? "", voices: [...voices] };
  }
  return reg;
}

/**
 * Is `voice` selectable for `lang`? Exact registry name, or a short Piper suffix
 * ("kerstin" matches "kerstin-low"): the stored form is what callers get back.
 */
export function knownVoice(reg: VoiceRegistry, lang: string, voice: string): boolean {
  const entry = reg[lang];
  if (!entry) return false;
  const want = voice.trim();
  return entry.voices.some((v) => v.name === want || v.name.endsWith(`-${want}`));
}

/** The stored default voice for a language, or null when the registry does not know it. */
export function defaultVoiceFor(reg: VoiceRegistry, lang: string): string | null {
  return reg[lang]?.defaultVoice ?? null;
}

export const PIPER_CATALOG_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/main/voices.json";

/**
 * Fetch the official catalog into the cache so every Piper language becomes
 * selectable. Never throws: returns true when a parseable catalog was stored.
 * A present cache is kept unless `force`.
 */
export async function refreshPiperCatalog(home: string, fetchFn: (url: string) => Promise<ArrayBuffer>, force = false): Promise<boolean> {
  if (!force && loadPiperCatalog(home)) return true;
  try {
    const raw = JSON.parse(Buffer.from(await fetchFn(PIPER_CATALOG_URL)).toString("utf8")) as unknown;
    if (!Object.keys(parsePiperCatalog(raw)).length) return false;
    saveJson(piperCatalogPath(home), raw);
    return true;
  } catch {
    return false;
  }
}
