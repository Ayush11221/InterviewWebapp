import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveSessionGrant } from "@open-conversation/types";
import { encodeWav16k, encodeWav16kBytes, geminiTransport, makeResampler } from "@/lib/realtime/gemini";
import type { TransportEvent } from "@/lib/realtime/types";
import { pickFemaleVoice, splitSpeechChunks } from "@/lib/realtime/voice";

const GRANT: LiveSessionGrant = {
  id: "ls_1",
  provider: "gemini",
  model: "gemini-2.5-flash-native-audio-preview-12-2025",
  voice: "Aoede",
  credential: "server-turn",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  connectUrl: "/interviews/iv_1/live/ls_1/turn",
  maxSeconds: 600,
  question: { round: 0, index: 0, text: "Tell me about yourself.", code: false, language: null },
};

function sseResponse(events: Array<{ event: string; data: unknown }>): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const e of events) {
        c.enqueue(enc.encode(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`));
      }
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("geminiTransport turn pipeline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function installAudioMock() {
    let processFn:
      | ((e: { inputBuffer: { getChannelData: (c: number) => Float32Array }; outputBuffer: { getChannelData: (c: number) => Float32Array } }) => void)
      | null = null;
    const sources: Array<{ onended: (() => void) | null; stop: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> }> = [];

    class FakeAudioContext {
      sampleRate = 48_000;
      state = "running";
      currentTime = 0;
      destination = {};
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createScriptProcessor = vi.fn(() => {
        const node = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(fn: typeof processFn) {
            processFn = fn;
          },
          get onaudioprocess() {
            return processFn;
          },
        };
        return node;
      });
      createBuffer = vi.fn((_ch: number, len: number, _rate: number) => ({
        duration: len / 24_000,
        getChannelData: () => new Float32Array(len),
      }));
      createBufferSource = vi.fn(() => {
        const src = {
          buffer: null as unknown,
          connect: vi.fn(),
          disconnect: vi.fn(),
          onended: null as (() => void) | null,
          start: vi.fn(),
          stop: vi.fn(),
        };
        sources.push(src);
        return src;
      });
    }

    vi.stubGlobal("AudioContext", FakeAudioContext);
    const pushFrame = (amplitude: number, count = 1) => {
      for (let i = 0; i < count; i++) {
        const out = new Float32Array(2048).fill(0.5);
        processFn?.({
          inputBuffer: { getChannelData: () => new Float32Array(2048).fill(amplitude) },
          outputBuffer: { getChannelData: () => out },
        });
      }
    };
    return { pushFrame, sources, getProc: () => processFn };
  }

  it("resamples across 2048-sample boundaries without phase drift and builds valid 16kHz WAV headers", async () => {
    const r48 = makeResampler(48_000, 16_000);
    const c1 = r48.push(new Float32Array(2048).fill(0.25));
    const c2 = r48.push(new Float32Array(2048).fill(0.25));
    const c3 = r48.push(new Float32Array(2048).fill(0.25));
    expect(c1.length + c2.length + c3.length).toBe(2048);

    const r441 = makeResampler(44_100, 16_000);
    const a1 = r441.push(new Float32Array(2048).fill(0.5));
    const a2 = r441.push(new Float32Array(2048).fill(0.5));
    expect(a1.length + a2.length).toBeGreaterThan(1480);

    const wavBytes = encodeWav16kBytes([c1, c2]);
    const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
    expect(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3))).toBe("RIFF");
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe((c1.length + c2.length) * 2);

    const wav = encodeWav16k([c1, c2]);
    expect(wav.type).toBe("audio/wav");
    expect(wav.size).toBe(44 + (c1.length + c2.length) * 2);
  });

  it("streams greeting audio and waits for playback to complete before emitting end_question", async () => {
    const { sources } = installAudioMock();
    const events: TransportEvent[] = [];
    const sendTurn = vi.fn(async () =>
      sseResponse([
        { event: "turn", data: { transcript: "", unclear: false, reply: "Hello, let's wrap this one up.", endQuestion: true } },
        { event: "audio", data: { data: btoa("12345678") } },
        { event: "done", data: { endQuestion: true } },
      ]),
    );

    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: {} as MediaStream, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);

    expect(sendTurn).toHaveBeenCalledWith({ init: true }, expect.any(AbortSignal));
    expect(events.some((e) => e.type === "stage" && e.stage === "live")).toBe(true);
    expect(events.some((e) => e.type === "line" && e.role === "interviewer" && e.text.includes("wrap this one up"))).toBe(true);
    expect(events.some((e) => e.type === "speaking" && e.who === "interviewer" && e.on)).toBe(true);
    // Audio source is still playing: end_question must wait!
    expect(events.some((e) => e.type === "end_question")).toBe(false);

    sources[0]?.onended?.();
    expect(events.some((e) => e.type === "speaking" && e.who === "interviewer" && !e.on)).toBe(true);
    expect(events.some((e) => e.type === "end_question")).toBe(true);
    t.close();
  });

  it("releases speaking state via watchdog if AudioContext onended never fires", async () => {
    installAudioMock();
    const events: TransportEvent[] = [];
    const sendTurn = vi.fn(async () =>
      sseResponse([
        { event: "turn", data: { transcript: "", unclear: false, reply: "Short clip.", endQuestion: true } },
        { event: "audio", data: { data: btoa("12345678") } },
        { event: "done", data: { endQuestion: true } },
      ]),
    );

    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: null, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);
    expect(events.some((e) => e.type === "speaking" && e.who === "interviewer" && e.on)).toBe(true);
    expect(events.some((e) => e.type === "end_question")).toBe(false);

    // Do NOT call sources[0].onended: watchdog timer frees playback cleanly.
    await vi.advanceTimersByTimeAsync(1_200);
    expect(events.some((e) => e.type === "speaking" && e.who === "interviewer" && !e.on)).toBe(true);
    expect(events.some((e) => e.type === "end_question")).toBe(true);
    t.close();
  });

  it("commits both Done-speaking quiet audio and auto-VAD post-speech silence as WAV blobs", async () => {
    const { pushFrame, sources, getProc } = installAudioMock();
    const events: TransportEvent[] = [];
    const sendTurn = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "", unclear: false, reply: "Hi! Tell me about your background.", endQuestion: false } },
          { event: "audio", data: { data: btoa("1234") } },
          { event: "done", data: { endQuestion: false } },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "I built Redis caching at DataToBiz.", unclear: false, reply: "How did you handle cache invalidation?", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "We used write-through invalidation.", unclear: false, reply: "Got it.", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      );

    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: {} as MediaStream, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);
    sources[0]?.onended?.();

    // Wait out the 250ms echo settle window.
    await vi.advanceTimersByTimeAsync(300);

    // Zero outputBuffer verified + quiet mic frames below auto-VAD threshold (0.009 < 0.014).
    const outCheck = new Float32Array(2048).fill(0.5);
    getProc()?.({ inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.009) }, outputBuffer: { getChannelData: () => outCheck } });
    expect(outCheck[0]).toBe(0);
    pushFrame(0.009, 5);

    // Clicking "Done speaking" uploads the quiet turnRing immediately!
    t.finishTurn?.();
    await vi.advanceTimersByTimeAsync(300);
    expect(sendTurn).toHaveBeenCalledTimes(2);
    expect((sendTurn.mock.calls[1]?.[0] as { audioWav?: Blob }).audioWav).toBeInstanceOf(Blob);
    expect(events.some((e) => e.type === "line" && e.role === "candidate" && e.text === "I built Redis caching at DataToBiz.")).toBe(true);

    // Wait out settle window after turn 2.
    await vi.advanceTimersByTimeAsync(300);

    // Speak loudly (~250ms) then stay silent >1600ms (~40 frames at 48kHz = 1706ms) -> auto-VAD triggers.
    pushFrame(0.12, 8);
    expect(events.some((e) => e.type === "speaking" && e.who === "candidate" && e.on)).toBe(true);
    pushFrame(0.0, 42);
    await vi.advanceTimersByTimeAsync(20);

    expect(sendTurn).toHaveBeenCalledTimes(3);
    expect((sendTurn.mock.calls[2]?.[0] as { audioWav?: Blob }).audioWav?.type).toBe("audio/wav");
    expect(events.some((e) => e.type === "line" && e.role === "candidate" && e.text === "We used write-through invalidation.")).toBe(true);
    t.close();
  });

  it("supports local_tts fallback, interrupt, and sendText", async () => {
    installAudioMock();
    const cancelMock = vi.fn();
    const speakMock = vi.fn();
    vi.stubGlobal("speechSynthesis", { cancel: cancelMock, speak: speakMock });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        rate = 1;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(public text: string) {}
      },
    );

    const events: TransportEvent[] = [];
    const sendTurn = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "", unclear: false, reply: "Good morning! How are you?", endQuestion: false } },
          { event: "local_tts", data: { text: "Good morning! How are you?" } },
          { event: "done", data: { endQuestion: false } },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "", unclear: false, reply: "Great, thanks.", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      );

    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: null, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);

    expect(speakMock).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === "speaking" && e.who === "interviewer" && e.on)).toBe(true);

    t.interrupt?.();
    expect(cancelMock).toHaveBeenCalled();
    expect(events.some((e) => e.type === "speaking" && e.who === "interviewer" && !e.on)).toBe(true);

    t.sendText("I am doing great");
    await vi.advanceTimersByTimeAsync(10);
    expect(sendTurn).toHaveBeenLastCalledWith({ text: "I am doing great" }, expect.any(AbortSignal));
    expect(events.some((e) => e.type === "line" && e.role === "candidate" && e.text === "I am doing great")).toBe(true);
    t.close();
  });

  it("captures mic frames from MediaStreamTrackProcessor even when ScriptProcessor is unavailable", async () => {
    installAudioMock();
    let controller!: ReadableStreamDefaultController<{
      sampleRate: number;
      numberOfFrames: number;
      copyTo: (dest: Float32Array) => void;
      close: () => void;
    }>;
    const cancelSpy = vi.fn();
    const closeFrame = vi.fn();
    vi.stubGlobal(
      "MediaStreamTrackProcessor",
      class {
        readable = new ReadableStream({
          start(c) {
            controller = c;
          },
          cancel: cancelSpy,
        });
      },
    );

    const events: TransportEvent[] = [];
    const sendTurn = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "", unclear: false, reply: "Hello!", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "I optimized PostgreSQL indexes.", unclear: false, reply: "Which index type?", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      );

    const fakeTrack = { stop: vi.fn() } as unknown as MediaStreamTrack;
    const fakeMic = { getAudioTracks: () => [fakeTrack] } as unknown as MediaStream;

    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: fakeMic, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(350);

    // Push 8 frames of 480 samples at 48kHz (10ms each) with speech amplitude 0.2
    for (let i = 0; i < 8; i++) {
      controller.enqueue({
        sampleRate: 48_000,
        numberOfFrames: 480,
        copyTo: (dest) => dest.fill(0.2),
        close: closeFrame,
      });
    }
    await vi.advanceTimersByTimeAsync(20);
    expect(closeFrame).toHaveBeenCalledTimes(8);

    t.finishTurn?.();
    await vi.advanceTimersByTimeAsync(20);
    expect(sendTurn).toHaveBeenCalledTimes(2);
    expect((sendTurn.mock.calls[1]?.[0] as { audioWav?: Blob }).audioWav?.type).toBe("audio/wav");

    t.close();
    expect(cancelSpy).toHaveBeenCalled();
    expect(fakeTrack.stop).not.toHaveBeenCalled();
  });

  it("picks a consistent female voice for local_tts instead of Windows default male voices and chunks sentences", async () => {
    const v = (name: string, lang = "en-GB", localService = true, def = false) =>
      ({ name, lang, localService, default: def, voiceURI: name }) as unknown as SpeechSynthesisVoice;

    // Microsoft George is default: true on Windows EN-GB, must NOT be chosen when female voices exist.
    const pickedChrome = pickFemaleVoice([
      v("Microsoft George - English (United Kingdom)", "en-GB", true, true),
      v("Microsoft Hazel - English (United Kingdom)", "en-GB", true),
      v("Google US English", "en-US", false),
      v("Google UK English Female", "en-GB", false),
    ]);
    expect(pickedChrome?.name).toBe("Google UK English Female");

    const pickedEdge = pickFemaleVoice([
      v("Microsoft George - English (United Kingdom)", "en-GB", true, true),
      v("Google UK English Female", "en-GB", false),
      v("Microsoft Neerja Online (Natural) - English (India)", "en-IN", false),
    ]);
    expect(pickedEdge?.name).toBe("Microsoft Neerja Online (Natural) - English (India)");

    const pickedLocal = pickFemaleVoice([
      v("Microsoft David Desktop", "en-US", true, true),
      v("Microsoft Heera - English (India)", "en-IN", true),
    ]);
    expect(pickedLocal?.name).toBe("Microsoft Heera - English (India)");

    const chunks = splitSpeechChunks("First sentence with Node.js? Second sentence mentions 9.15 CGPA, with natural splitting!");
    expect(chunks).toEqual([
      "First sentence with Node.js?",
      "Second sentence mentions 9.15 CGPA, with natural splitting!",
    ]);

    // Verify local_tts attaches the picked female voice onto SpeechSynthesisUtterance across sequential chunks
    installAudioMock();
    const spoken: Array<{ text: string; voiceName?: string }> = [];
    vi.stubGlobal("speechSynthesis", {
      cancel: vi.fn(),
      getVoices: () => [
        v("Microsoft George - English (United Kingdom)", "en-GB", true, true),
        v("Google UK English Female", "en-GB", false),
      ],
      speak: vi.fn((u: { text: string; voice?: { name: string } | null; onend?: (() => void) | null }) => {
        spoken.push({ text: u.text, voiceName: u.voice?.name });
        setTimeout(() => u.onend?.(), 5);
      }),
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        voice = null;
        lang = "";
        rate = 1;
        pitch = 1;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(public text: string) {}
      },
    );

    const events: TransportEvent[] = [];
    const sendTurn = vi.fn(async () =>
      sseResponse([
        { event: "turn", data: { transcript: "", unclear: false, reply: "Hello Ayush. Ready to continue?", endQuestion: true } },
        { event: "local_tts", data: { text: "Hello Ayush. Ready to continue?" } },
        { event: "done", data: { endQuestion: true } },
      ]),
    );
    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: null, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(50);

    expect(spoken).toEqual([
      { text: "Hello Ayush.", voiceName: "Google UK English Female" },
      { text: "Ready to continue?", voiceName: "Google UK English Female" },
    ]);
    expect(events.some((e) => e.type === "end_question")).toBe(true);
    t.close();
  });

  it("auto-retries once silently after a fast turn failure before surfacing an error", async () => {
    installAudioMock();
    const events: TransportEvent[] = [];
    const sendTurn = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "", unclear: false, reply: "Tell me about your stack.", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      )
      .mockResolvedValueOnce(sseResponse([{ event: "error", data: { message: "Temporary 503." } }]))
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "React and Express.", unclear: false, reply: "Great, what database did you pick?", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      );

    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: null, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);

    t.sendText("React and Express.");
    // Advance past immediate dispatch + 650ms retry backoff.
    await vi.advanceTimersByTimeAsync(800);

    expect(sendTurn).toHaveBeenCalledTimes(3);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.some((e) => e.type === "line" && e.role === "interviewer" && e.text.includes("database"))).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: "thinking", on: false });
    t.close();
  });

  it("aborts stalled turns at the 26s watchdog, clears thinking, and supports retryTurn()", async () => {
    installAudioMock();
    const events: TransportEvent[] = [];
    let aborted = false;
    const sendTurn = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "", unclear: false, reply: "Go ahead.", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      )
      .mockImplementationOnce(async (_input: unknown, signal?: AbortSignal) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
        });
        // Headers arrive (with a keepalive), then the body stalls past the 26s client deadline.
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(": keepalive\n\n"));
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      })
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "I balanced labs in mornings.", unclear: false, reply: "Nice routine!", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      );

    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: null, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);

    t.sendText("I balanced labs in mornings.");
    await vi.advanceTimersByTimeAsync(26_100);

    expect(aborted).toBe(true);
    const errEv = events.find((e) => e.type === "error");
    expect(errEv).toEqual({
      type: "error",
      message: "Avani took too long to respond. Please try your answer again.",
      canRetry: true,
    });
    expect(events.some((e) => e.type === "thinking" && !e.on)).toBe(true);

    t.retryTurn?.();
    await vi.advanceTimersByTimeAsync(50);
    expect(events.some((e) => e.type === "line" && e.role === "interviewer" && e.text.includes("Nice routine"))).toBe(true);
    t.close();
  });

  it("surfaces retryable error on silent SSE EOF without turn/done/error", async () => {
    installAudioMock();
    const events: TransportEvent[] = [];
    const sendTurn = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "", unclear: false, reply: "Start.", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      )
      .mockResolvedValueOnce(sseResponse([]))
      .mockResolvedValueOnce(sseResponse([]));

    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: null, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(10);

    t.sendText("Testing silent EOF.");
    await vi.advanceTimersByTimeAsync(800);

    expect(sendTurn).toHaveBeenCalledTimes(3);
    expect(events.find((e) => e.type === "error")).toEqual({
      type: "error",
      message: "The connection was interrupted before Avani replied. Please try speaking again.",
      canRetry: true,
    });
    expect(events.some((e) => e.type === "thinking" && !e.on)).toBe(true);
    t.close();
  });

  it("falls back to ScriptProcessor when MediaStreamTrackProcessor errors on a live track, and warns on ended track", async () => {
    const { pushFrame } = installAudioMock();
    let controller!: ReadableStreamDefaultController<never>;
    vi.stubGlobal(
      "MediaStreamTrackProcessor",
      class {
        readable = new ReadableStream({
          start(c) {
            controller = c as ReadableStreamDefaultController<never>;
          },
        });
      },
    );

    const events: TransportEvent[] = [];
    const sendTurn = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "", unclear: false, reply: "Hello.", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          { event: "turn", data: { transcript: "Fallback mic audio.", unclear: false, reply: "Got it.", endQuestion: false } },
          { event: "done", data: { endQuestion: false } },
        ]),
      );

    const endedListeners: Array<() => void> = [];
    const fakeTrack = {
      readyState: "live",
      stop: vi.fn(),
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        if (ev === "ended") endedListeners.push(fn);
      }),
      removeEventListener: vi.fn(),
    } as unknown as MediaStreamTrack;
    const fakeMic = { getAudioTracks: () => [fakeTrack] } as unknown as MediaStream;

    const t = geminiTransport();
    await t.connect({ grant: GRANT, mic: fakeMic, audio: {} as HTMLAudioElement, sendTurn, onEvent: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(20);

    // Simulate track processor crashing mid-turn on a still-live track.
    controller.error(new Error("processor aborted"));
    await vi.advanceTimersByTimeAsync(350);

    // ScriptProcessor fallback should now be attached and capture speech frames cleanly.
    pushFrame(0.25, 2);
    await vi.advanceTimersByTimeAsync(20);
    t.finishTurn?.();
    await vi.advanceTimersByTimeAsync(30);

    expect(sendTurn).toHaveBeenCalledTimes(2);
    expect((sendTurn.mock.calls[1]?.[0] as { audioWav?: Blob }).audioWav?.type).toBe("audio/wav");

    // Now simulate OS disconnecting the mic track.
    expect(endedListeners.length).toBeGreaterThan(0);
    for (const fn of endedListeners) fn();
    expect(events.some((e) => e.type === "error" && e.message.includes("microphone disconnected"))).toBe(true);
    t.close();
  });
});
