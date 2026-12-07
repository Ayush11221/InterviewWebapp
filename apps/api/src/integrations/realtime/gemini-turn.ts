/**
 * Turn-based Gemini voice conversation and streaming TTS.
 *
 * Instead of fragile Live WebSocket VAD (which drops quiet speech on real laptops, stalls
 * in silence on ambient noise, and struggles to follow cross-question rules with zero
 * thinking), each candidate turn is transcribed + answered accurately by `gemini-3.5-flash-lite`
 * and streamed back aloud over SSE via Google's fast 24kHz PCM16 TTS models (with seamless
 * per-model rate-limit rotation and browser speech fallback).
 */
import { z } from "zod";
import { captureError } from "../../core/logger";
import { parseJsonObject } from "../../services/interview/ai";
import { providerFetch, ProviderError, readSse, withTimeout } from "../http";

export interface TurnMessage {
  role: "interviewer" | "candidate";
  text: string;
}

export interface GeminiTurnInput {
  init?: boolean;
  text?: string;
  audioWav?: Buffer;
}

export interface GeminiTurnOutput {
  transcript: string;
  unclear: boolean;
  reply: string;
  endQuestion: boolean;
  inputTokens: number;
  outputTokens: number;
}

const turnSchema = z.object({
  transcript: z.string().default(""),
  unclear: z.boolean().default(false),
  reply: z.string().trim().min(1).max(2000),
  endQuestion: z.boolean().default(false),
});

const TTS_MODELS = ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts", "gemini-3.1-flash-tts-preview"] as const;
const TURN_FALLBACK_MODELS = ["gemini-flash-lite-latest", "gemini-3-flash-preview"] as const;
const TURN_CALL_TIMEOUT_MS = 8_500;
const TOTAL_TURN_TIMEOUT_MS = 22_000;
const TTS_COOLDOWN_MS = 35_000;
const TTS_RATE_LIMIT_COOLDOWN_MS = 600_000;
const TURN_COOLDOWN_MS = 20_000;
const ttsCooldownUntil = new Map<string, number>();
const turnCooldownUntil = new Map<string, number>();

export function resetTtsCooldownsForTests(): void {
  ttsCooldownUntil.clear();
  turnCooldownUntil.clear();
}

function buildTurnSystemPrompt(instructions: string): string {
  return `${instructions}

Output format requirement:
Return ONE valid JSON object and nothing else:
{
  "transcript": "exact verbatim words the candidate spoke in the attached audio, or '' if this is the opening turn, typed text, silence, or noise",
  "unclear": false,
  "reply": "what you say aloud to the candidate in 1 to 3 natural spoken sentences",
  "endQuestion": false
}

Additional rules for your JSON fields:
- Never mention a tool name like "end_question" aloud; instead set "endQuestion": true when the question is finished (or the candidate asks to skip/move on) and give a brief 1-sentence wrap-up in "reply" WITHOUT ending with a question.
- NEVER set "endQuestion": true on the opening turn or whenever your "reply" asks a question ("?") expecting the candidate to answer — always set "endQuestion": false so the candidate gets a turn to respond.
- When evaluating attached audio: transcribe EVERY spoken word faithfully in "transcript". Ignore clicks, fan hum, or isolated stray punctuation (never output just "."). If the audio is silent, noise-only, or cut off / unintelligible without a coherent point (unless a brief clear reply like "yes", "ready", "no", "skip", "next question"), set "unclear": true, "transcript": "", "endQuestion": false, and warmly ask them to repeat or finish what they started saying.
- Never open "reply" with empty praise ("That makes sense", "That's a great point", "Sounds good") — directly address the exact detail, choice, or number the candidate just mentioned, give on-the-spot correction if inaccurate, and ask a concrete follow-up cross-question before setting "endQuestion": true.`;
}

function toGeminiContents(history: TurnMessage[], input: GeminiTurnInput): Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> {
  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [];
  const push = (role: "user" | "model", parts: Array<Record<string, unknown>>) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  for (const h of history) {
    push(h.role === "interviewer" ? "model" : "user", [{ text: h.text }]);
  }

  if (input.init) {
    push("user", [{ text: "(The candidate has joined this question session and is ready. Speak your opening turn now.)" }]);
  } else if (input.text !== undefined) {
    push("user", [{ text: `Candidate (typed): ${input.text}` }]);
  } else if (input.audioWav) {
    push("user", [
      { text: "(The candidate's latest spoken audio is attached. Transcribe it verbatim in `transcript` and respond per instructions.)" },
      { inlineData: { mimeType: "audio/wav", data: input.audioWav.toString("base64") } },
    ]);
  }
  return contents;
}

interface GenerateContentResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

export async function runGeminiTurn(opts: {
  instructions: string;
  history: TurnMessage[];
  input: GeminiTurnInput;
  modelRef: string;
  baseUrl: string;
  apiKey: string;
  signal?: AbortSignal;
}): Promise<GeminiTurnOutput> {
  const systemPrompt = buildTurnSystemPrompt(opts.instructions);
  const contents = toGeminiContents(opts.history, opts.input);
  const base = opts.baseUrl.replace(/\/$/, "");
  const allModels = Array.from(new Set([opts.modelRef, ...TURN_FALLBACK_MODELS]));
  const now = Date.now();
  const ready = allModels.filter((m) => (turnCooldownUntil.get(m) ?? 0) <= now);
  const baseOrder = ready.length ? ready : allModels;
  const fallbackTail = allModels.find((m) => !baseOrder.includes(m)) ?? baseOrder[0];
  const order = fallbackTail ? [...baseOrder, fallbackTail] : baseOrder;
  const deadline = now + TOTAL_TURN_TIMEOUT_MS;

  let inputTokens = 0;
  let outputTokens = 0;
  let lastErr: unknown = null;

  for (let mIdx = 0; mIdx < order.length; mIdx++) {
    const model = order[mIdx]!;
    if (opts.signal?.aborted) break;
    if (deadline - Date.now() < 1_500) break;
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    const generationConfig: Record<string, unknown> = {
      responseMimeType: "application/json",
      maxOutputTokens: 600,
      temperature: 0.35,
      ...(model.includes("gemini-3-flash") ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 1_200 || opts.signal?.aborted) break;
      const callTimeoutMs = Math.min(TURN_CALL_TIMEOUT_MS, remaining);
      let res: Response;
      try {
        res = await providerFetch("gemini", url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": opts.apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents,
            generationConfig,
          }),
          signal: withTimeout(opts.signal, callTimeoutMs),
        });
      } catch (err) {
        if ((err as Error).name === "AbortError" || opts.signal?.aborted) throw err;
        if (err instanceof ProviderError && (err.failure === "UNAVAILABLE" || err.failure === "RATE_LIMITED" || err.failure === "TIMEOUT")) {
          turnCooldownUntil.set(model, Date.now() + TURN_COOLDOWN_MS);
          lastErr = err;
          captureError(err, { where: "live.turn.model", model });
          const pauseMs = Math.min(250, Math.max(0, deadline - Date.now() - 1_500));
          if (mIdx < order.length - 1 && pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
          break;
        }
        throw err;
      }

      const json = (await res.json()) as GenerateContentResponse;
      if (json.usageMetadata) {
        inputTokens += json.usageMetadata.promptTokenCount ?? 0;
        outputTokens += (json.usageMetadata.candidatesTokenCount ?? 0) + (json.usageMetadata.thoughtsTokenCount ?? 0);
      }
      const rawText = (json.candidates?.[0]?.content?.parts ?? [])
        .filter((p) => p.text && !p.thought)
        .map((p) => p.text)
        .join("");
      const parsed = turnSchema.safeParse(parseJsonObject(rawText));
      if (parsed.success) {
        const cleanedTranscript = parsed.data.transcript.trim();
        const hasWords = /[\p{L}\p{N}]/u.test(cleanedTranscript);
        const unclear = parsed.data.unclear || (Boolean(opts.input.audioWav) && !hasWords);
        const asksQuestion = /\?\s*(?:["')\]]\s*)*$/.test(parsed.data.reply);
        return {
          transcript: unclear ? "" : cleanedTranscript,
          unclear,
          reply: parsed.data.reply,
          endQuestion: unclear || opts.input.init || asksQuestion ? false : parsed.data.endQuestion,
          inputTokens,
          outputTokens,
        };
      }
    }
  }
  if (lastErr) throw lastErr;
  throw new Error("The voice model returned an invalid turn payload");
}

interface GeminiTtsSseChunk {
  candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> } }>;
}

/** Streams 24kHz PCM16 base64 audio chunks via SSE, rotating across TTS models on cooldown/error. */
export async function streamGeminiTts(opts: {
  text: string;
  voice: string;
  baseUrl: string;
  apiKey: string;
  signal?: AbortSignal;
  onChunk: (base64Pcm: string) => void | Promise<void>;
}): Promise<{ streamed: boolean; modelUsed: string | null }> {
  const base = opts.baseUrl.replace(/\/$/, "");
  const now = Date.now();
  const order = TTS_MODELS.filter((m) => (ttsCooldownUntil.get(m) ?? 0) <= now);
  if (order.length === 0) return { streamed: false, modelUsed: null };

  for (const model of order) {
    if (opts.signal?.aborted) return { streamed: false, modelUsed: null };
    const url = `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    try {
      const res = await providerFetch("gemini", url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": opts.apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: opts.text }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: opts.voice } } },
          },
        }),
        signal: withTimeout(opts.signal, 20_000),
      });
      let count = 0;
      for await (const ev of readSse(res.body)) {
        let chunk: GeminiTtsSseChunk;
        try {
          chunk = JSON.parse(ev.data) as GeminiTtsSseChunk;
        } catch {
          continue;
        }
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          if (part.inlineData?.data) {
            count++;
            await opts.onChunk(part.inlineData.data);
          }
        }
      }
      if (count > 0) return { streamed: true, modelUsed: model };
    } catch (err) {
      if ((err as Error).name === "AbortError" || opts.signal?.aborted) return { streamed: false, modelUsed: null };
      const cooldown = err instanceof ProviderError && err.failure === "RATE_LIMITED" ? TTS_RATE_LIMIT_COOLDOWN_MS : TTS_COOLDOWN_MS;
      ttsCooldownUntil.set(model, Date.now() + cooldown);
      captureError(err, { where: "live.tts", model });
    }
  }
  return { streamed: false, modelUsed: null };
}
