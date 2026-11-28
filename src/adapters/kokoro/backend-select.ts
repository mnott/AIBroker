/**
 * adapters/kokoro/backend-select.ts — which TTS backend this host uses, what it
 * takes to install it, and where the choice is stored. Pure and injectable:
 * nothing here spawns a process or touches the network unless the caller hands
 * in an executor.
 *
 *   darwin+arm64 -> mlx (Metal), linux+nvidia -> torch (CUDA), other linux -> onnx,
 *   anything else -> cpu (bundled kokoro-js, no Python).
 */

import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadJson, saveJson } from "../../core/json-store.js";

export type TtsBackend = "mlx" | "torch" | "onnx" | "cpu";
export const TTS_BACKENDS: readonly TtsBackend[] = ["mlx", "torch", "onnx", "cpu"];

export interface DetectProbe {
  platform: NodeJS.Platform;
  arch: string;
  /** True when the command is on PATH (and, for nvidia-smi, answers). */
  hasCmd(cmd: string): boolean;
  env: NodeJS.ProcessEnv;
}

export function parseBackend(v: string | undefined): TtsBackend | null {
  const s = (v ?? "").toLowerCase().trim();
  return (TTS_BACKENDS as readonly string[]).includes(s) ? (s as TtsBackend) : null;
}

export function detectBackend(p: DetectProbe): TtsBackend {
  const forced = parseBackend(p.env.AIBROKER_TTS_BACKEND);
  if (forced) return forced;
  if (p.platform === "darwin" && p.arch === "arm64") return "mlx";
  if (p.platform === "linux") return p.hasCmd("nvidia-smi") ? "torch" : "onnx";
  return "cpu";
}

// ── install plan ──────────────────────────────────────────────────────────

export interface InstallStep { label: string; cmd: string; args: string[] }
export interface InstallPlan {
  backend: TtsBackend;
  venvDir: string;
  packages: string[];
  approxDownloadMB: number;
  steps: InstallStep[];
}

export const TTS_CACHE_ROOT = (home: string) => join(home, ".cache", "aibroker-tts");
export const venvDirFor = (home: string, b: TtsBackend) => join(TTS_CACHE_ROOT(home), `${b}-venv`);
export const venvPythonFor = (home: string, b: TtsBackend) => join(venvDirFor(home, b), "bin", "python");

/**
 * Multilingual (de/pl) speech runs Piper inside the sidecar and resamples with
 * scipy; both are declared explicitly so a fresh install gets them instead of
 * silently falling back to English. mb adds ~120 MB for piper-tts + scipy.
 */
const MULTILINGUAL_PKGS = ["piper-tts", "scipy"];

const PACKAGES: Record<Exclude<TtsBackend, "cpu">, { pkgs: string[]; mb: number }> = {
  mlx: { pkgs: ["mlx-audio", "misaki[en]", ...MULTILINGUAL_PKGS], mb: 570 },
  torch: { pkgs: ["torch", "kokoro", "misaki[en]", "soundfile", ...MULTILINGUAL_PKGS], mb: 2720 },
  onnx: { pkgs: ["kokoro-onnx", "onnxruntime", "misaki[en]", "soundfile", ...MULTILINGUAL_PKGS], mb: 470 },
};

/** The steps to install a backend, as data. cpu needs nothing (bundled kokoro-js). */
export function installPlan(backend: TtsBackend, home: string): InstallPlan {
  const venvDir = venvDirFor(home, backend);
  if (backend === "cpu") return { backend, venvDir, packages: [], approxDownloadMB: 0, steps: [] };
  const { pkgs, mb } = PACKAGES[backend];
  const py = venvPythonFor(home, backend);
  const steps: InstallStep[] = [
    { label: "create venv", cmd: "uv", args: ["venv", venvDir] },
    { label: "install packages", cmd: "uv", args: ["pip", "install", "--python", py, ...pkgs] },
    { label: "download weights", cmd: py, args: ["-I", "-c", WEIGHTS_SNIPPET[backend]] },
  ];
  return { backend, venvDir, packages: pkgs, approxDownloadMB: mb, steps };
}

const WEIGHTS_SNIPPET: Record<Exclude<TtsBackend, "cpu">, string> = {
  mlx: "from huggingface_hub import snapshot_download as d; d('mlx-community/Kokoro-82M-bf16')",
  torch: "from huggingface_hub import snapshot_download as d; d('hexgrad/Kokoro-82M')",
  onnx: "from huggingface_hub import snapshot_download as d; d('onnx-community/Kokoro-82M-v1.0-ONNX')",
};

export interface InstallResult {
  backend: TtsBackend;
  firstAudioMs: number | null;
  installedAt: string;
  error?: string;
}

export interface InstallDeps {
  /** Run one step; resolves ok:false (or rejects) on failure. */
  exec(step: InstallStep): Promise<{ ok: boolean; out?: string }>;
  /** Warm the backend up and return the measured ms to first audio. */
  measure(backend: TtsBackend): Promise<number>;
  now?: () => Date;
}

/** Run the plan, then measure. Any failure yields backend "cpu" with the error; never throws. */
export async function runInstall(plan: InstallPlan, deps: InstallDeps): Promise<InstallResult> {
  const now = () => (deps.now ?? (() => new Date()))().toISOString();
  try {
    for (const step of plan.steps) {
      const r = await deps.exec(step);
      if (!r.ok) throw new Error(`${step.label} failed${r.out ? `: ${r.out.trim().slice(-300)}` : ""}`);
    }
    const firstAudioMs = await deps.measure(plan.backend);
    return { backend: plan.backend, firstAudioMs, installedAt: now() };
  } catch (err) {
    return { backend: "cpu", firstAudioMs: null, installedAt: now(), error: err instanceof Error ? err.message : String(err) };
  }
}

// ── stored choice ─────────────────────────────────────────────────────────

export interface TtsConfig {
  backend: TtsBackend;
  firstAudioMs: number | null;
  installedAt: string;
  /** Languages to speak and understand (2-letter codes; English always kept). */
  languages?: string[];
  /** Per-language voice, as stored ("thorsten-high" or "de_DE-thorsten-high"). */
  voices?: Record<string, string>;
}
export const ttsConfigPath = (home: string) => join(home, ".aibroker", "tts.json");

/** Defensive parse: array of 2-letter codes; junk entries dropped. */
function parseLanguages(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = [...new Set(v.filter((x) => typeof x === "string" && /^[a-z]{2}$/.test(x.trim().toLowerCase())).map((x) => x.trim().toLowerCase()))];
  return out.length ? out : undefined;
}

/** Defensive parse: map of strings; junk entries dropped. */
function parseVoices(v: unknown): Record<string, string> | undefined {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (/^[a-z]{2}$/.test(k) && typeof val === "string" && val.trim()) out[k] = val.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

export function loadTtsConfig(home: string): TtsConfig | null {
  const r = loadJson<Partial<TtsConfig>>(ttsConfigPath(home));
  if (r.status !== "ok") return null;
  const backend = parseBackend(r.data.backend);
  if (!backend) return null;
  const cfg: TtsConfig = {
    backend,
    firstAudioMs: typeof r.data.firstAudioMs === "number" ? r.data.firstAudioMs : null,
    installedAt: String(r.data.installedAt ?? ""),
  };
  const languages = parseLanguages(r.data.languages);
  if (languages) cfg.languages = languages;
  const voices = parseVoices(r.data.voices);
  if (voices) cfg.voices = voices;
  return cfg;
}

/** Atomic write (temp + rename via json-store). */
export function saveTtsConfig(home: string, cfg: TtsConfig): void {
  saveJson(ttsConfigPath(home), cfg);
}

// ── Piper voice download (setup-time, additive to the sidecar's runtime path) ─

/** Speaker prefixes for short names, mirroring tts-sidecar/server.py piper_voice. */
const PIPER_SHORT_PREFIX: Record<string, string> = {
  thorsten: "de_DE-",
  thorsten_emotional: "de_DE-",
  kerstin: "de_DE-",
  ramona: "de_DE-",
  eva_k: "de_DE-",
  karlsson: "de_DE-",
  pavoque: "de_DE-",
  darkman: "pl_PL-",
  gosia: "pl_PL-",
  mc_speech: "pl_PL-",
};

/** Resolve a short name ("thorsten-high") to its full form ("de_DE-thorsten-high"); full names pass through. */
export function resolvePiperFullName(name: string): string | null {
  const full = name.trim();
  if (/^[a-z]{2}_[A-Z]{2}-/.test(full)) return full;
  const speaker = full.split("-")[0];
  const prefix = PIPER_SHORT_PREFIX[speaker];
  const cand = prefix ? `${prefix}${full}` : full;
  return /^[a-z]{2}_[A-Z]{2}-[a-z0-9_]+-[a-z_]+$/.test(cand) ? cand : null;
}

/** https://huggingface.co/rhasspy/piper-voices/resolve/main/<lang>/<lang>_<REGION>/<speaker>/<quality>/<name><suffix> */
export function piperVoiceUrl(full: string, suffix: string): string {
  const m = /^([a-z]{2})_([A-Z]{2})-([a-z0-9_]+)-([a-z_]+)$/.exec(full);
  if (!m) throw new Error(`bad piper voice name ${full}`);
  const [, lang, region, speaker, quality] = m;
  return `https://huggingface.co/rhasspy/piper-voices/resolve/main/${lang}/${lang}_${region}/${speaker}/${quality}/${full}${suffix}`;
}

export interface DownloadDeps {
  fetch(url: string): Promise<ArrayBuffer>;
  now?: () => Date;
}

/**
 * Download `<name>.onnx` and `<name>.onnx.json` for each name into
 * ~/.cache/aibroker-tts/piper/ (the same dir the sidecar uses). Existing
 * non-empty files are left alone; a bad name or failed download is reported,
 * never thrown. Returns one line per action taken.
 */
export async function downloadPiperVoices(names: string[], home: string, deps: DownloadDeps): Promise<string[]> {
  const dir = join(TTS_CACHE_ROOT(home), "piper");
  const lines: string[] = [];
  for (const name of names) {
    const full = resolvePiperFullName(name);
    if (!full) { lines.push(`  piper: bad voice name "${name}"`); continue; }
    mkdirSync(dir, { recursive: true });
    for (const suffix of [".onnx", ".onnx.json"]) {
      const dest = join(dir, full + suffix);
      if (existsSync(dest) && statSync(dest).size > 0) continue;
      try {
        const buf = await deps.fetch(piperVoiceUrl(full, suffix));
        writeFileSync(dest, Buffer.from(buf));
        if (!existsSync(dest) || statSync(dest).size === 0) { lines.push(`  piper: ${full}${suffix} downloaded but empty`); continue; }
        lines.push(`  piper: downloaded ${full}${suffix}`);
      } catch (err) {
        lines.push(`  piper: download failed for ${full}${suffix}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return lines;
}
