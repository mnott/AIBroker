/**
 * core/stt-debug.ts — voice-note forensics for language detection.
 *
 * Real voice notes were detected as English while the operator spoke German,
 * and the input files are deleted after transcription, so the failing audio is
 * gone. This keeps the last 20 incoming notes (original + the 16 kHz WAV that
 * was actually sent to whisper-server) under ~/.aibroker/stt-debug/ with a
 * sidecar JSON per note: detect response (top-3 language_probabilities,
 * detected_language, chosen lang), avg_logprob and no_speech_prob per decoded
 * language. Pruned to 20 on every write. Disabled with AIBROKER_STT_DEBUG=0.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const STT_DEBUG_DIRNAME = "stt-debug";
export const STT_DEBUG_KEEP = 20;

export interface DebugLangProb { code: string; prob: number }
export interface DebugDecode { lang: string; avgLogprob: number; noSpeechProb?: number }
export interface DebugNoteInput {
  /** Raw audio as received (m4a etc.), or null when unavailable. */
  source: Buffer | null;
  /** The decoded 16 kHz mono WAV that whisper-server actually saw. */
  wav: Buffer | null;
  /** Top-3 language probabilities from the detect pass. */
  probs: DebugLangProb[];
  detectedLanguage: string;
  detectedProbability: number | null;
  /** Language used for decoding (detected when in set, else best-of-set). */
  chosenLang: string;
  /** One entry per decode attempt (forced languages only). */
  decodes: DebugDecode[];
}

/** ~/.aibroker/stt-debug, overridable via AIBROKER_STT_DEBUG_DIR. */
export function sttDebugDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AIBROKER_STT_DEBUG_DIR ?? join(homedir(), ".aibroker", STT_DEBUG_DIRNAME);
}

/** Debugging is on unless AIBROKER_STT_DEBUG=0. */
export function sttDebugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AIBROKER_STT_DEBUG !== "0";
}

/** Top-n language probabilities from a whisper-server verbose_json detect response, best first. */
export function topLanguageProbs(j: Record<string, unknown>, n = 3): DebugLangProb[] {
  const probs = (j.language_probabilities ?? {}) as Record<string, number>;
  return Object.entries(probs)
    .map(([code, p]) => ({ code, prob: Number(p) }))
    .filter((x) => Number.isFinite(x.prob))
    .sort((a, b) => b.prob - a.prob)
    .slice(0, n);
}

/** Keep only the newest `keep` notes (mtime), removing directory + sidecar. */
export function pruneDebugDir(dir: string, keep = STT_DEBUG_KEEP): void {
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".m4a")); } catch { return; }
  if (names.length <= keep) return;
  // Directory entries come back unsorted and same-millisecond writes tie on the
  // sidecar timestamp; order by (ts, name) so ties keep insertion order newest-first.
  const withTime = names.map((n) => {
    let t = 0;
    try { t = Number(JSON.parse(readFileSync(join(dir, `${n}.json`), "utf-8")).ts ?? 0); } catch { /* no sidecar */ }
    return { n, t };
  }).sort((a, b) => b.t - a.t || (a.n < b.n ? 1 : -1));
  for (const { n } of withTime.slice(keep)) {
    try { unlinkSync(join(dir, n)); } catch { /* gone */ }
    try { unlinkSync(join(dir, `${n}.json`)); } catch { /* gone */ }
  }
}

/** Write one debug note (source audio + sent WAV + detect/decode evidence), then prune. */
export function writeDebugNote(dir: string, base: string, input: DebugNoteInput): void {
  try { mkdirSync(dir, { recursive: true }); } catch { /* exists */ }
  // Same timestamped id twice within a millisecond would overwrite the newest
  // note before pruning sees it; make the name unique.
  let b = base;
  for (let i = 0; existsSync(join(dir, `${b}.json`)); i++) b = `${base}-${i}`;
  const tmp = join(dir, `${b}.tmp`);
  const final = join(dir, `${b}.m4a`);
  if (input.source) {
    writeFileSync(tmp, input.source);
    renameSync(tmp, final);
  }
  if (input.wav) writeFileSync(join(dir, `${b}.wav`), input.wav);
  const sidecar = {
    ts: Date.now(),
    audioBytes: input.source?.length ?? null,
    wavBytes: input.wav?.length ?? null,
    detected_language: input.detectedLanguage,
    detected_language_probability: input.detectedProbability,
    top3: input.probs,
    chosen_lang: input.chosenLang,
    decodes: input.decodes,
  };
  writeFileSync(join(dir, `${b}.json`), JSON.stringify(sidecar));
  pruneDebugDir(dir);
}

/** Read a sidecar back (tests / CLI inspection). */
export function readDebugSidecar(dir: string, base: string): Record<string, unknown> | null {
  try { return JSON.parse(readFileSync(join(dir, `${base}.json`), "utf-8")) as Record<string, unknown>; } catch { return null; }
}
