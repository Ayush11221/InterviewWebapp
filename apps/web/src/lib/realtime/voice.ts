/**
 * Consistent female browser voice selection for `local_tts` and stub fallback.
 * Prevents Windows/Chromium from defaulting to male SAPI5 voices like Microsoft George
 * or Microsoft David whenever cloud Gemini TTS hits Free Tier daily quota.
 */

const PREFERRED_FEMALE_PATTERNS: RegExp[] = [
  // Edge / Windows 11 natural neural female voices
  /\bmicrosoft\s+(neerja|aria|jenny|sonia|ava|libby|clara|emma|michelle|ana)\b.*\bonline\b.*\bnatural\b/i,
  // Chrome built-in neural female voices
  /\bgoogle\s+uk\s+english\s+female\b/i,
  /\bgoogle\s+us\s+english\b/i,
  // macOS / iOS natural female voices
  /\b(samantha|karen|serena|victoria|moira|tessa|veena)\b/i,
  // Windows local female voices
  /\bmicrosoft\s+(heera|zira|hazel|susan|catherine|eva|linda)\b/i,
];

const MALE_VOICE_HINT = /\b(george|david|mark|ravi|guy|ryan|daniel|james|richard|sean|william|liam|christopher|eric|roger|steffan|prabhat|male)\b/i;
const ENGLISH_LANG = /^en([-_]|$)/i;

/** Warm up Chromium's async `speechSynthesis.getVoices()` registry early. */
export function warmSpeechVoices(): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    window.speechSynthesis.getVoices?.();
  } catch {
    // ignore speechSynthesis access errors
  }
}

/** Pick the highest-quality female English voice available, never falling back to known male defaults if any female/neutral voice exists. */
export function pickFemaleVoice(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  if (!voices.length) return null;
  const english = voices.filter((v) => ENGLISH_LANG.test(v.lang));
  const pool = english.length ? english : voices;

  for (const pattern of PREFERRED_FEMALE_PATTERNS) {
    const match = pool.find((v) => pattern.test(v.name));
    if (match) return match;
  }

  return (
    pool.find((v) => /\b(female|woman)\b/i.test(v.name)) ??
    pool.find((v) => !MALE_VOICE_HINT.test(v.name)) ??
    null
  );
}

/** Apply consistent female voice selection and natural warmth to a SpeechSynthesisUtterance. */
export function applyFemaleUtteranceStyle(utterance: SpeechSynthesisUtterance, voice: SpeechSynthesisVoice | null): void {
  if (voice) {
    utterance.voice = voice;
    utterance.lang = voice.lang || "en-US";
  } else {
    utterance.lang = "en-US";
  }
  if (voice?.localService) {
    utterance.pitch = 1.04;
    utterance.rate = 0.99;
  } else {
    utterance.pitch = 1.0;
    utterance.rate = 1.0;
  }
}

/**
 * Split speech into short sentence chunks (<= 180 chars) so Chrome's remote `Google ...`
 * neural voices never hit the ~15s Chromium pause/drop bug on longer replies.
 */
export function splitSpeechChunks(rawText: string): string[] {
  const cleaned = rawText.replace(/```[\s\S]*?```/g, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const sentences = cleaned.match(/(?:[^.!?]|[.!?](?!\s|$))+[.!?]*/g) ?? [cleaned];
  const chunks: string[] = [];

  for (const rawSentence of sentences) {
    const s = rawSentence.trim();
    if (!s) continue;
    if (s.length <= 180) {
      chunks.push(s);
      continue;
    }
    let rest = s;
    while (rest.length > 180) {
      let cut = rest.lastIndexOf(",", 180);
      if (cut < 60) cut = rest.lastIndexOf(" ", 180);
      if (cut < 40) cut = 180;
      chunks.push(rest.slice(0, cut + 1).trim());
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) chunks.push(rest);
  }
  return chunks;
}
