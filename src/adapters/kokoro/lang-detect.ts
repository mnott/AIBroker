/**
 * adapters/kokoro/lang-detect.ts — majority-language detection for voice replies.
 *
 * Voice replies (pailot_tts, whatsapp_tts, telegram_tts) must speak German,
 * French, Polish and English. The language is chosen from the text itself: a
 * score per language built from stopword hits plus distinctive-character hits,
 * majority wins. Ambiguous or very short text falls back to a caller-supplied
 * default so replies never mis-route to a foreign voice.
 *
 * Pure module: no dependencies, no I/O.
 */

export type SpeakLang = "en" | "de" | "fr" | "pl";

/** Neutral, high-frequency words per language (lowercase, punctuation-stripped). */
const STOPWORDS: Record<SpeakLang, Set<string>> = {
  en: new Set(["the", "and", "is", "of", "to", "in", "for", "with", "that", "this", "you", "it", "we", "on", "are", "was"]),
  de: new Set(["und", "der", "die", "ich", "nicht", "mit", "auf", "als", "für", "von", "ist", "sie", "aber"]),
  fr: new Set(["le", "la", "les", "et", "de", "à", "est", "pour", "avec", "que", "je", "ne", "mais", "vous"]),
  pl: new Set(["i", "nie", "jest", "na", "z", "dla", "ale", "to", "ja", "tę", "w", "czy", "oraz"]),
};

/** Diacritics that are characteristic of each language. Each occurrence counts. */
const DISTINCTIVE: Record<SpeakLang, string[]> = {
  en: [],
  de: ["ä", "ö", "ü", "ß"],
  fr: ["é", "è", "ê", "à", "ç", "ô", "û"],
  pl: ["ą", "ć", "ę", "ł", "ń", "ó", "ś", "ź", "ż"],
};

/** Weight of a distinctive character relative to one stopword hit. */
const CHAR_WEIGHT = 3;

/** Minimum total score for a language to beat the default on ≥4-word text. */
const MIN_SCORE = 2;

/** Words below this count are too little evidence; default wins unless a distinctive char is present. */
const SHORT_WORD_COUNT = 4;

/**
 * Detect the majority language of `text`. Returns `defaultLang` when the text is
 * too short or too ambiguous to tell (tie, or every score below MIN_SCORE).
 * A single distinctive character (e.g. "ß", "ł") is enough evidence on very
 * short text to override the default.
 */
export function detectLanguage(text: string, defaultLang: SpeakLang = "en"): SpeakLang {
  const lower = text.toLowerCase();
  const words = lower
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}']/gu, ""))
    .filter(Boolean);

  // Count stopword hits per language (case-insensitive whole words).
  const scores: Record<SpeakLang, number> = { en: 0, de: 0, fr: 0, pl: 0 };
  for (const w of words) {
    for (const lang of Object.keys(scores) as SpeakLang[]) {
      if (STOPWORDS[lang].has(w)) scores[lang] += 1;
    }
  }

  // Distinctive characters: each occurrence counts, weighted.
  const charCounts: Record<SpeakLang, number> = { en: 0, de: 0, fr: 0, pl: 0 };
  for (const ch of lower) {
    for (const lang of Object.keys(charCounts) as SpeakLang[]) {
      if (DISTINCTIVE[lang].includes(ch)) charCounts[lang] += 1;
    }
  }
  for (const lang of Object.keys(scores) as SpeakLang[]) {
    scores[lang] += CHAR_WEIGHT * charCounts[lang];
  }

  const totalDistinctive = Object.values(charCounts).reduce((a, b) => a + b, 0);

  // Very short text: only a distinctive character is strong enough evidence.
  if (words.length < SHORT_WORD_COUNT) {
    if (totalDistinctive === 0) return defaultLang;
    let best: SpeakLang = defaultLang;
    let bestScore = -1;
    for (const lang of Object.keys(scores) as SpeakLang[]) {
      if (charCounts[lang] > 0 && scores[lang] > bestScore) {
        bestScore = scores[lang];
        best = lang;
      }
    }
    return best;
  }

  // Majority by score; ties and weak signals fall back to the default.
  let best: SpeakLang = defaultLang;
  let bestScore = -1;
  let tie = false;
  for (const lang of Object.keys(scores) as SpeakLang[]) {
    if (scores[lang] > bestScore) {
      bestScore = scores[lang];
      best = lang;
      tie = false;
    } else if (scores[lang] === bestScore && bestScore >= MIN_SCORE) {
      tie = true;
    }
  }

  if (tie || bestScore < MIN_SCORE) return defaultLang;
  return best;
}
