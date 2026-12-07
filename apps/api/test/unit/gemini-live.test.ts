import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const calls: Array<Record<string, unknown>> = [];
let failuresRemaining = 0;

vi.mock("@google/genai", () => ({
  Modality: { AUDIO: "AUDIO" },
  StartSensitivity: { START_SENSITIVITY_LOW: "START_SENSITIVITY_LOW" },
  EndSensitivity: { END_SENSITIVITY_HIGH: "END_SENSITIVITY_HIGH" },
  GoogleGenAI: class {
    authTokens = {
      create: vi.fn(async (arg: Record<string, unknown>) => {
        calls.push(arg);
        if (failuresRemaining > 0) {
          failuresRemaining--;
          const err = new Error("overloaded") as Error & { status?: number };
          err.status = 503;
          throw err;
        }
        return { name: "auth_tokens/mock-token" };
      }),
    };
  },
}));

import { geminiLive } from "../../src/integrations/realtime/gemini";
import { resetTtsCooldownsForTests, runGeminiTurn, streamGeminiTts } from "../../src/integrations/realtime/gemini-turn";

describe("geminiLive.mint", () => {
  beforeEach(() => {
    calls.length = 0;
    failuresRemaining = 0;
  });

  test("configures noise-tolerant VAD, low-latency thinkingBudget, and retries transient 503", async () => {
    failuresRemaining = 1;
    const res = await geminiLive.mint(
      {
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
        voice: "Aoede",
        instructions: "Be warm.",
        transcriptionLanguage: "en",
        tool: { name: "end_question", description: "Done", parameters: { type: "object", properties: {} } },
        connectTtlSeconds: 60,
        maxSeconds: 600,
        script: [],
      },
      "AIza-test",
      "https://generativelanguage.googleapis.com",
    );

    expect(res.credential).toBe("auth_tokens/mock-token");
    expect(calls).toHaveLength(2);
    const liveCfg = (calls[0] as { config: { liveConnectConstraints: { config: Record<string, unknown> } } }).config.liveConnectConstraints.config;
    expect(liveCfg.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(liveCfg.realtimeInputConfig).toEqual({
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
        endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
        silenceDurationMs: 900,
        prefixPaddingMs: 120,
      },
    });
  });
});

describe("gemini-turn", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetTtsCooldownsForTests();
  });

  test("runGeminiTurn sends audio/wav inlineData, clears '.' fragments, and blocks endQuestion on follow-up questions", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        transcript: "I cached user sessions in Redis.",
                        unclear: false,
                        reply: "Which eviction policy did you pick for Redis and why?",
                        endQuestion: true,
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        transcript: ".",
                        unclear: false,
                        reply: "Sorry, I missed that.",
                        endQuestion: true,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        transcript: "We used LRU and monitored eviction rates.",
                        unclear: false,
                        reply: "Thanks for walking me through that. Let's move on.",
                        endQuestion: true,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const wav = Buffer.alloc(128, 1);
    const out1 = await runGeminiTurn({
      instructions: "Interview carefully.",
      history: [{ role: "interviewer", text: "Tell me about your caching work." }],
      input: { audioWav: wav },
      modelRef: "gemini-3.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
    });

    // Follow-up ends with '?' so endQuestion must stay false so candidate can answer!
    expect(out1).toEqual({
      transcript: "I cached user sessions in Redis.",
      unclear: false,
      reply: "Which eviction policy did you pick for Redis and why?",
      endQuestion: false,
      inputTokens: 120,
      outputTokens: 30,
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/models/gemini-3.5-flash-lite:generateContent");
    const reqBody = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as { body: string }).body));
    const lastUserParts = reqBody.contents[reqBody.contents.length - 1].parts;
    expect(lastUserParts[1]).toEqual({ inlineData: { mimeType: "audio/wav", data: wav.toString("base64") } });

    const out2 = await runGeminiTurn({
      instructions: "Interview carefully.",
      history: [],
      input: { audioWav: wav },
      modelRef: "gemini-3.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
    });
    expect(out2.unclear).toBe(true);
    expect(out2.transcript).toBe("");
    expect(out2.endQuestion).toBe(false);

    const out3 = await runGeminiTurn({
      instructions: "Interview carefully.",
      history: [],
      input: { text: "We used LRU and monitored eviction rates." },
      modelRef: "gemini-3.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
    });
    expect(out3.endQuestion).toBe(true);
  });

  test("runGeminiTurn retries once when first payload is invalid JSON", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "not valid json" }] } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: '```json\n{"transcript":"","unclear":false,"reply":"Walk me through your API design.","endQuestion":false}\n```',
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const out = await runGeminiTurn({
      instructions: "Be concise.",
      history: [],
      input: { init: true },
      modelRef: "gemini-3.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.reply).toBe("Walk me through your API design.");
  });

  test("runGeminiTurn falls back to gemini-flash-lite-latest when 3.5-flash-lite returns 503", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE" } }), { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        transcript: "I scaled webhooks using SQS queues.",
                        unclear: false,
                        reply: "How did you handle poison messages and dead-letter retries?",
                        endQuestion: false,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const out = await runGeminiTurn({
      instructions: "Be specific.",
      history: [],
      input: { text: "I scaled webhooks using SQS queues." },
      modelRef: "gemini-3.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
    });

    expect(out.reply).toContain("dead-letter");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("gemini-3.5-flash-lite");
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("gemini-flash-lite-latest");
  });

  test("runGeminiTurn falls back to gemini-3-flash-preview with zero thinkingBudget when both lite models return 503", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE" } }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE" } }), { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        transcript: "I prioritized coursework in the morning.",
                        unclear: false,
                        reply: "How did you protect focus time before exams?",
                        endQuestion: false,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const out = await runGeminiTurn({
      instructions: "Be specific.",
      history: [],
      input: { text: "I prioritized coursework in the morning." },
      modelRef: "gemini-3.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
    });

    expect(out.reply).toContain("focus time");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain("gemini-3-flash-preview");
    const thirdBody = JSON.parse(String((fetchMock.mock.calls[2]?.[1] as { body: string }).body));
    expect(thirdBody.generationConfig?.thinkingConfig?.thinkingBudget).toBe(0);
  });

  test("streamGeminiTts rotates on 429 cooldown and returns streamed=false when all models fail", async () => {
    const sseBody = (chunks: string[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          for (const data of chunks) {
            const payload = JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data } }] } }] });
            controller.enqueue(enc.encode(`data: ${payload}\n\n`));
          }
          controller.close();
        },
      });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response(sseBody(["AAAA", "BBBB"]), { status: 200, headers: { "Content-Type": "text/event-stream" } }))
      .mockResolvedValueOnce(new Response(sseBody(["CCCC"]), { status: 200, headers: { "Content-Type": "text/event-stream" } }))
      // Next call fails all remaining models
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("rate limited", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const got1: string[] = [];
    const res1 = await streamGeminiTts({
      text: "Hello there.",
      voice: "Aoede",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
      onChunk: (d) => {
        got1.push(d);
      },
    });
    expect(res1).toEqual({ streamed: true, modelUsed: "gemini-3.8-flash-tts" });
    expect(got1).toEqual(["AAAA", "BBBB"]);

    // Cooldown skips gemini-3.8-flash-lite-tts on the immediate follow-up turn.
    const got2: string[] = [];
    const res2 = await streamGeminiTts({
      text: "Next question.",
      voice: "Aoede",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
      onChunk: (d) => {
        got2.push(d);
      },
    });
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain("gemini-3.8-flash-tts");
    expect(res2).toEqual({ streamed: true, modelUsed: "gemini-3.8-flash-tts" });
    expect(got2).toEqual(["CCCC"]);

    // Both remaining un-cooled models fail -> local_tts signal
    const res3 = await streamGeminiTts({
      text: "Fallback.",
      voice: "Aoede",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
      onChunk: () => undefined,
    });
    expect(res3).toEqual({ streamed: false, modelUsed: null });

    // Once all TTS models are on cooldown, immediate follow-ups short-circuit without wasted 429 requests.
    const callsBefore = fetchMock.mock.calls.length;
    const res4 = await streamGeminiTts({
      text: "Skip retries.",
      voice: "Aoede",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-test",
      onChunk: () => undefined,
    });
    expect(res4).toEqual({ streamed: false, modelUsed: null });
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });
});
