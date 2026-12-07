import type { ConnectOptions, RealtimeTransport, TransportEvent } from "./types";
import { applyFemaleUtteranceStyle, pickFemaleVoice, splitSpeechChunks, warmSpeechVoices } from "./voice";

const TARGET_RATE = 16_000;
const PLAYBACK_RATE = 24_000;
const PRE_ROLL_MS = 550;
const SILENCE_COMMIT_MS = 1_600;
const MAX_TURN_MS = 45_000;
const TURN_CLIENT_TIMEOUT_MS = 26_000;
const FAST_RETRY_WINDOW_MS = 8_000;
const POST_SPEECH_SETTLE_MS = 250;
const MIN_NOISE_FLOOR = 0.008;
const MAX_NOISE_FLOOR = 0.035;
const MIN_SPEECH_RMS = 0.014;
const MIN_VOICED_HOLD_RMS = 0.01;
const MIN_AUTO_VOICED_MS = 220;

interface PcmChunk {
  pcm: Int16Array;
  ms: number;
}

interface AudioDataLike {
  readonly sampleRate: number;
  readonly numberOfFrames: number;
  copyTo(dest: Float32Array<ArrayBuffer>, opts: { planeIndex: number; format: "f32-planar" }): void;
  close(): void;
}

type TrackProcessorCtor = new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<AudioDataLike> };

function clampInt16(v: number): number {
  const s = v < -1 ? -1 : v > 1 ? 1 : v;
  return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
}

/**
 * Stateful phase-continuous linear resampler so chunk boundaries never drop or duplicate samples
 * regardless of the microphone hardware sample rate (e.g. 48kHz, 44.1kHz, 16kHz).
 */
export function makeResampler(fromRate: number, toRate = TARGET_RATE): { push: (input: Float32Array) => Int16Array; reset: () => void } {
  const ratio = fromRate / toRate;
  let pos = 0;
  let prevSample = 0;

  return {
    reset() {
      pos = 0;
      prevSample = 0;
    },
    push(input: Float32Array): Int16Array {
      if (input.length === 0) return new Int16Array(0);
      if (fromRate === toRate) {
        const out = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) out[i] = clampInt16(input[i] ?? 0);
        prevSample = input[input.length - 1] ?? 0;
        return out;
      }

      const estimated = Math.max(0, Math.ceil((input.length - pos) / ratio));
      const out = new Int16Array(estimated);
      let n = 0;
      while (pos < input.length) {
        const i0 = Math.floor(pos);
        const i1 = i0 + 1;
        if (i1 >= input.length) break;
        const frac = pos - i0;
        const s0 = i0 < 0 ? prevSample : (input[i0] ?? 0);
        const s1 = input[i1] ?? 0;
        out[n++] = clampInt16(s0 + (s1 - s0) * frac);
        pos += ratio;
      }
      prevSample = input[input.length - 1] ?? 0;
      pos -= input.length;
      return n === out.length ? out : out.subarray(0, n);
    },
  };
}

/** Encode mono 16kHz signed-16 PCM chunks into raw RIFF WAV bytes. */
export function encodeWav16kBytes(chunks: Int16Array[], sampleRate = TARGET_RATE): Uint8Array<ArrayBuffer> {
  let totalSamples = 0;
  for (const c of chunks) totalSamples += c.length;
  const dataBytes = totalSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      view.setInt16(offset, c[i] ?? 0, true);
      offset += 2;
    }
  }
  return new Uint8Array(buf);
}

/** Encode mono 16kHz signed-16 PCM chunks into a standard RIFF WAV Blob. */
export function encodeWav16k(chunks: Int16Array[], sampleRate = TARGET_RATE): Blob {
  return new Blob([encodeWav16kBytes(chunks, sampleRate)], { type: "audio/wav" });
}

function base64ToInt16(b64: string): Int16Array {
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const aligned = bytes.byteLength - (bytes.byteLength % 2);
  return new Int16Array(bytes.buffer, bytes.byteOffset, aligned / 2);
}

interface ParsedSse {
  event: string;
  data: string;
}

async function readNextChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function* parseSseStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<ParsedSse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const drainBlock = (block: string): ParsedSse | null => {
    if (!block.trim()) return null;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return null;
    return { event, data: dataLines.join("\n") };
  };

  try {
    while (true) {
      const { value, done } = await readNextChunk(reader, signal);
      if (value) {
        buf += decoder.decode(value, { stream: !done }).replace(/\r\n/g, "\n");
        let idx = buf.indexOf("\n\n");
        while (idx !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const parsed = drainBlock(block);
          if (parsed) yield parsed;
          idx = buf.indexOf("\n\n");
        }
      }
      if (done) break;
    }
    const tail = buf.trim();
    if (tail) {
      const parsed = drainBlock(tail);
      if (parsed) yield parsed;
    }
  } finally {
    if (signal?.aborted) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function rmsOf(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i] ?? 0;
    sum += x * x;
  }
  return Math.sqrt(sum / samples.length);
}

function dropOldChunks(q: PcmChunk[], maxMs: number): number {
  let total = 0;
  for (const item of q) total += item.ms;
  while (q.length > 1 && total > maxMs) {
    const removed = q.shift()!;
    total -= removed.ms;
  }
  return total;
}

export function geminiTransport(): RealtimeTransport {
  let emit: ((e: TransportEvent) => void) | null = null;
  let sendTurnFn: ConnectOptions["sendTurn"] | null = null;
  let ctx: AudioContext | null = null;
  let micSource: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let muted = false;
  let closed = false;

  // Turn & SSE state
  let turnSeq = 0;
  let turnInFlight = false;
  let activeAbort: AbortController | null = null;
  let lastFailedInput: { init?: boolean; text?: string; audioWav?: Blob } | null = null;
  let cleanupMicListener: (() => void) | null = null;

  // Playback state (24kHz PCM16 + browser speechSynthesis fallback)
  let playEpoch = 0;
  let nextAt = 0;
  let speakingOut = false;
  let streamFinished = false;
  let localTtsActive = false;
  let localTtsTimer: ReturnType<typeof setTimeout> | null = null;
  let playbackTimer: ReturnType<typeof setTimeout> | null = null;
  let playbackEndWallMs = 0;
  let pendingEndQuestion = false;
  let settleUntil = 0;
  const activeSources = new Set<AudioBufferSourceNode>();

  // Capture / adaptive VAD state
  let resampler: ReturnType<typeof makeResampler> | null = null;
  let resamplerRate = 0;
  let trackReader: ReadableStreamDefaultReader<AudioDataLike> | null = null;
  let noiseFloor = MIN_NOISE_FLOOR;
  let preRoll: PcmChunk[] = [];
  let turnRing: PcmChunk[] = [];
  let speechChunks: Int16Array[] = [];
  let inSpeech = false;
  let onsetFrames = 0;
  let speechMs = 0;
  let voicedMs = 0;
  let silenceMs = 0;
  let candidateSpeaking = false;

  const setCandidateSpeaking = (on: boolean) => {
    if (candidateSpeaking === on) return;
    candidateSpeaking = on;
    emit?.({ type: "speaking", who: "candidate", on });
  };

  const setInterviewerSpeaking = (on: boolean) => {
    if (speakingOut === on) return;
    speakingOut = on;
    emit?.({ type: "speaking", who: "interviewer", on });
  };

  const resetCapture = () => {
    preRoll = [];
    turnRing = [];
    speechChunks = [];
    inSpeech = false;
    onsetFrames = 0;
    speechMs = 0;
    voicedMs = 0;
    silenceMs = 0;
    resampler?.reset();
    setCandidateSpeaking(false);
  };

  const maybeCompletePlayback = () => {
    if (!streamFinished || activeSources.size > 0 || localTtsActive) return;
    if (playbackTimer) {
      clearTimeout(playbackTimer);
      playbackTimer = null;
    }
    playbackEndWallMs = 0;
    settleUntil = Math.max(settleUntil, Date.now() + POST_SPEECH_SETTLE_MS);
    setInterviewerSpeaking(false);
    if (pendingEndQuestion && !closed) {
      pendingEndQuestion = false;
      emit?.({ type: "end_question" });
    }
  };

  const stopPlayback = (opts: { abortInFlight?: boolean } = {}) => {
    playEpoch++;
    pendingEndQuestion = false;
    streamFinished = false;
    localTtsActive = false;
    playbackEndWallMs = 0;
    if (localTtsTimer) {
      clearTimeout(localTtsTimer);
      localTtsTimer = null;
    }
    if (playbackTimer) {
      clearTimeout(playbackTimer);
      playbackTimer = null;
    }
    if (opts.abortInFlight && activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    for (const src of activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // already stopped
      }
    }
    activeSources.clear();
    nextAt = 0;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore synthesis cancel errors
      }
    }
    if (speakingOut) {
      settleUntil = Date.now() + 120;
      setInterviewerSpeaking(false);
    }
  };

  const ensureAudioCtx = (): AudioContext | null => {
    if (ctx && ctx.state === "closed") ctx = null;
    if (ctx) return ctx;
    if (typeof AudioContext === "undefined") return null;
    ctx = new AudioContext();
    return ctx;
  };

  const playPcmChunk = async (b64: string, epoch: number) => {
    if (closed || epoch !== playEpoch) return;
    const ac = ensureAudioCtx();
    if (!ac) return;
    if (ac.state === "suspended") {
      await Promise.race([ac.resume().catch(() => undefined), new Promise<void>((r) => setTimeout(r, 150))]);
    }
    if (closed || epoch !== playEpoch) return;

    const pcm = base64ToInt16(b64);
    if (pcm.length === 0) return;

    const f32 = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f32[i] = (pcm[i] ?? 0) / 0x8000;

    const buf = ac.createBuffer(1, f32.length, PLAYBACK_RATE);
    buf.getChannelData(0).set(f32);
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(ac.destination);

    setInterviewerSpeaking(true);
    const startAt = Math.max(ac.currentTime + 0.02, nextAt);
    nextAt = startAt + buf.duration;
    activeSources.add(src);

    // Wall-clock watchdog so paused/suspended AudioContext (e.g. headless Chrome or slept OS audio)
    // can never strand `speakingOut = true` and lock the candidate's microphone forever.
    const acRemainingMs = Math.max(0, (nextAt - ac.currentTime) * 1000);
    playbackEndWallMs = Math.max(playbackEndWallMs, Date.now() + acRemainingMs);
    if (playbackTimer) clearTimeout(playbackTimer);
    playbackTimer = setTimeout(() => {
      if (epoch !== playEpoch) return;
      for (const node of activeSources) {
        try {
          node.onended = null;
          node.stop();
          node.disconnect();
        } catch {
          // already stopped
        }
      }
      activeSources.clear();
      nextAt = 0;
      playbackTimer = null;
      maybeCompletePlayback();
    }, Math.max(400, playbackEndWallMs - Date.now() + 650));

    src.onended = () => {
      activeSources.delete(src);
      if (epoch !== playEpoch) return;
      maybeCompletePlayback();
    };
    src.start(startAt);
  };

  const speakLocally = (text: string, epoch: number) => {
    if (closed || epoch !== playEpoch) return;
    const synth = typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null;
    if (!synth || typeof SpeechSynthesisUtterance === "undefined") {
      maybeCompletePlayback();
      return;
    }

    const chunks = splitSpeechChunks(text);
    if (chunks.length === 0) {
      maybeCompletePlayback();
      return;
    }

    localTtsActive = true;
    setInterviewerSpeaking(true);
    const finishAll = () => {
      if (epoch !== playEpoch) return;
      localTtsActive = false;
      if (localTtsTimer) {
        clearTimeout(localTtsTimer);
        localTtsTimer = null;
      }
      maybeCompletePlayback();
    };

    try {
      synth.cancel();
      const voice = typeof synth.getVoices === "function" ? pickFemaleVoice(synth.getVoices()) : null;
      let idx = 0;

      const speakNext = () => {
        if (closed || epoch !== playEpoch) {
          finishAll();
          return;
        }
        const chunk = chunks[idx++];
        if (!chunk) {
          finishAll();
          return;
        }
        if (localTtsTimer) clearTimeout(localTtsTimer);
        const u = new SpeechSynthesisUtterance(chunk);
        applyFemaleUtteranceStyle(u, voice);
        let settled = false;
        const advance = () => {
          if (settled) return;
          settled = true;
          if (localTtsTimer) {
            clearTimeout(localTtsTimer);
            localTtsTimer = null;
          }
          speakNext();
        };
        u.onend = advance;
        u.onerror = advance;
        localTtsTimer = setTimeout(advance, Math.min(14_000, Math.max(2_200, chunk.length * 85)));
        synth.speak(u);
      };

      speakNext();
    } catch {
      finishAll();
    }
  };

  const runTurn = async (input: { init?: boolean; text?: string; audioWav?: Blob }, onTurnVisible?: () => void) => {
    if (closed || !sendTurnFn) return;
    const seq = ++turnSeq;
    const epoch = playEpoch;
    turnInFlight = true;
    lastFailedInput = null;
    streamFinished = false;
    pendingEndQuestion = false;
    emit?.({ type: "thinking", on: true });

    let notifiedVisible = false;
    const markVisible = () => {
      if (notifiedVisible) return;
      notifiedVisible = true;
      onTurnVisible?.();
    };

    let finalErrorMessage: string | null = null;

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (closed || seq !== turnSeq) return;
        const ac = new AbortController();
        activeAbort = ac;
        let timedOut = false;
        let gotTurn = false;
        let gotErrorEvent: string | null = null;
        const startedAt = Date.now();
        const turnTimer = setTimeout(() => {
          timedOut = true;
          ac.abort();
        }, TURN_CLIENT_TIMEOUT_MS);

        try {
          const res = await sendTurnFn(input, ac.signal);
          if (!res.ok) {
            let message = "The voice service could not process that turn. Please try again.";
            const raw = await res.text().catch(() => "");
            if (raw) {
              try {
                const parsed = JSON.parse(raw) as { error?: string; message?: string };
                if (parsed.error || parsed.message) message = parsed.error ?? parsed.message!;
              } catch {
                // keep default friendly message
              }
            }
            throw new Error(message);
          }
          if (!res.body) throw new Error("The voice service returned an empty stream.");

          for await (const ev of parseSseStream(res.body, ac.signal)) {
            if (closed || ac.signal.aborted || seq !== turnSeq) break;
            let data: Record<string, unknown>;
            try {
              data = JSON.parse(ev.data) as Record<string, unknown>;
            } catch {
              continue;
            }

            if (ev.event === "turn") {
              gotTurn = true;
              const transcript = typeof data.transcript === "string" ? data.transcript.trim() : "";
              const reply = typeof data.reply === "string" ? data.reply.trim() : "";
              const endQuestion = Boolean(data.endQuestion);
              if (!input.init && !input.text && transcript) {
                emit?.({ type: "line", role: "candidate", text: transcript });
              }
              if (reply) emit?.({ type: "line", role: "interviewer", text: reply });
              pendingEndQuestion = endQuestion;
            } else if (ev.event === "audio") {
              const b64 = typeof data.data === "string" ? data.data : "";
              if (b64) {
                emit?.({ type: "thinking", on: false });
                await playPcmChunk(b64, epoch);
                markVisible();
              }
            } else if (ev.event === "local_tts") {
              const text = typeof data.text === "string" ? data.text : "";
              if (text) {
                emit?.({ type: "thinking", on: false });
                speakLocally(text, epoch);
                markVisible();
              }
            } else if (ev.event === "done") {
              emit?.({ type: "thinking", on: false });
              streamFinished = true;
              if (typeof data.endQuestion === "boolean") pendingEndQuestion = data.endQuestion;
              maybeCompletePlayback();
              markVisible();
            } else if (ev.event === "error") {
              gotErrorEvent = typeof data.message === "string" ? data.message : "The voice service could not process that turn.";
            }
          }

          if (closed || seq !== turnSeq) return;
          if (gotTurn) {
            streamFinished = true;
            maybeCompletePlayback();
            finalErrorMessage = null;
            return;
          }
          if (ac.signal.aborted && !timedOut) return;

          finalErrorMessage = gotErrorEvent ?? (timedOut ? "Avani took too long to respond. Please try your answer again." : "The connection was interrupted before Avani replied. Please try speaking again.");
        } catch (err) {
          if (closed || seq !== turnSeq) return;
          const name = (err as Error)?.name;
          if ((name === "AbortError" || ac.signal.aborted) && !timedOut) return;
          finalErrorMessage = timedOut
            ? "Avani took too long to respond. Please try your answer again."
            : (err as Error).message || "The voice service could not process that turn.";
        } finally {
          clearTimeout(turnTimer);
          if (activeAbort === ac) activeAbort = null;
        }

        const elapsed = Date.now() - startedAt;
        if (attempt === 0 && !timedOut && elapsed < FAST_RETRY_WINDOW_MS && !closed && seq === turnSeq) {
          await new Promise((r) => setTimeout(r, 650));
          continue;
        }
        break;
      }

      if (!closed && seq === turnSeq && finalErrorMessage) {
        lastFailedInput = input;
        emit?.({ type: "thinking", on: false });
        emit?.({ type: "error", message: finalErrorMessage, canRetry: true });
      }
    } finally {
      if (seq === turnSeq) {
        turnInFlight = false;
        activeAbort = null;
        emit?.({ type: "thinking", on: false });
        settleUntil = Math.max(settleUntil, Date.now() + POST_SPEECH_SETTLE_MS);
      }
      markVisible();
    }
  };

  const commitSpeechTurn = (chunks: Int16Array[]) => {
    if (chunks.length === 0 || closed || turnInFlight) return;
    resetCapture();
    const audioWav = encodeWav16k(chunks);
    void runTurn({ audioWav });
  };

  const handleAudioFrame = (input: Float32Array, sampleRate: number) => {
    if (closed) return;
    const paused = muted || turnInFlight || speakingOut || localTtsActive || Date.now() < settleUntil;
    if (paused) {
      if (inSpeech || turnRing.length > 0 || preRoll.length > 0) resetCapture();
      return;
    }

    if (!resampler || resamplerRate !== sampleRate) {
      resamplerRate = sampleRate;
      resampler = makeResampler(sampleRate, TARGET_RATE);
    }
    const pcm = resampler.push(input);
    if (pcm.length === 0) return;

    const frameMs = (input.length / sampleRate) * 1000;
    const rms = rmsOf(input);
    const onsetThresh = Math.max(MIN_SPEECH_RMS, noiseFloor * 2.1);

    turnRing.push({ pcm, ms: frameMs });
    dropOldChunks(turnRing, MAX_TURN_MS);

    if (!inSpeech) {
      preRoll.push({ pcm, ms: frameMs });
      const preMs = dropOldChunks(preRoll, PRE_ROLL_MS);

      if (rms < onsetThresh) {
        noiseFloor = Math.min(MAX_NOISE_FLOOR, Math.max(MIN_NOISE_FLOOR * 0.5, noiseFloor * 0.96 + rms * 0.04));
        onsetFrames = 0;
        return;
      }

      onsetFrames++;
      const neededFrames = frameMs >= 100 ? 1 : Math.min(6, Math.max(2, Math.ceil(60 / frameMs)));
      if (onsetFrames < neededFrames) return;

      inSpeech = true;
      speechChunks = preRoll.map((c) => c.pcm);
      speechMs = preMs;
      voicedMs = frameMs;
      silenceMs = 0;
      preRoll = [];
      setCandidateSpeaking(true);
      return;
    }

    speechChunks.push(pcm);
    speechMs += frameMs;
    const holdThresh = Math.max(MIN_VOICED_HOLD_RMS, noiseFloor * 1.6);
    if (rms >= holdThresh) {
      voicedMs += frameMs;
      silenceMs = 0;
    } else {
      silenceMs += frameMs;
    }

    if (silenceMs >= SILENCE_COMMIT_MS || speechMs >= MAX_TURN_MS) {
      if (voicedMs < MIN_AUTO_VOICED_MS && speechMs < MAX_TURN_MS) {
        // Ignore a single transient bump or keyclick so silence isn't sent to the model.
        speechChunks = [];
        inSpeech = false;
        onsetFrames = 0;
        speechMs = 0;
        voicedMs = 0;
        silenceMs = 0;
        setCandidateSpeaking(false);
        return;
      }
      commitSpeechTurn(speechChunks.slice());
    }
  };

  return {
    async connect(opts: ConnectOptions) {
      closed = false;
      emit = opts.onEvent;
      sendTurnFn = opts.sendTurn ?? null;
      if (!sendTurnFn) throw new Error("Gemini live turn handler is missing");
      warmSpeechVoices();

      const ac = ensureAudioCtx();
      if (ac && ac.state === "suspended") {
        await Promise.race([ac.resume().catch(() => undefined), new Promise<void>((r) => setTimeout(r, 150))]);
      }

      if (opts.mic) {
        const stream = opts.mic;
        const attachScriptProcessor = (audioCtx: AudioContext) => {
          if (closed || processor) return;
          resamplerRate = audioCtx.sampleRate;
          resampler = makeResampler(audioCtx.sampleRate, TARGET_RATE);
          micSource = audioCtx.createMediaStreamSource(stream);
          processor = audioCtx.createScriptProcessor(2048, 1, 1);
          processor.onaudioprocess = (e) => {
            const out = e.outputBuffer.getChannelData(0);
            out.fill(0);
            handleAudioFrame(e.inputBuffer.getChannelData(0), audioCtx.sampleRate);
          };
          micSource.connect(processor);
          processor.connect(audioCtx.destination);
        };

        let attachedTrackProcessor = false;
        const track = typeof stream.getAudioTracks === "function" ? stream.getAudioTracks()[0] : undefined;
        const onTrackEnded = () => {
          if (!closed) {
            emit?.({ type: "error", message: "Your microphone disconnected. Reconnect it or continue by typing." });
          }
        };
        if (track && typeof track.addEventListener === "function") {
          track.addEventListener("ended", onTrackEnded);
          cleanupMicListener = () => track.removeEventListener?.("ended", onTrackEnded);
        }

        const TrackProcessor = (globalThis as unknown as { MediaStreamTrackProcessor?: TrackProcessorCtor }).MediaStreamTrackProcessor;
        if (track && TrackProcessor) {
          try {
            const readable = new TrackProcessor({ track }).readable;
            const reader = readable.getReader();
            trackReader = reader;
            attachedTrackProcessor = true;
            void (async () => {
              let scratch = new Float32Array(0);
              try {
                while (!closed && trackReader === reader) {
                  const { value, done } = await reader.read();
                  if (done || !value) break;
                  try {
                    const frames = value.numberOfFrames;
                    if (frames > 0) {
                      if (scratch.length !== frames) scratch = new Float32Array(frames);
                      value.copyTo(scratch, { planeIndex: 0, format: "f32-planar" });
                      handleAudioFrame(scratch, value.sampleRate);
                    }
                  } finally {
                    value.close();
                  }
                }
              } catch {
                // Fall back to ScriptProcessor if TrackProcessor failed while the track is still live.
              }
              if (!closed && trackReader === reader) {
                trackReader = null;
                if (track.readyState === "ended") onTrackEnded();
                else if (ac) attachScriptProcessor(ac);
              }
            })();
          } catch {
            attachedTrackProcessor = false;
          }
        }
        if (!attachedTrackProcessor && ac) {
          attachScriptProcessor(ac);
        }
      }

      emit({ type: "stage", stage: "live" });

      // Wait until the opening turn text is emitted so the room leaves "Connecting"
      // right as Avani begins speaking, while streaming audio continues smoothly.
      await new Promise<void>((resolve) => {
        void runTurn({ init: true }, resolve);
      });
    },

    finishTurn() {
      if (closed || muted || turnInFlight || speakingOut || localTtsActive) return;
      const chunks = speechChunks.length > 0 ? speechChunks.slice() : turnRing.map((c) => c.pcm);
      let totalSamples = 0;
      for (const c of chunks) totalSamples += c.length;
      if (totalSamples < 400) return;
      commitSpeechTurn(chunks);
    },

    retryTurn() {
      if (closed || turnInFlight || !lastFailedInput) return;
      const saved = lastFailedInput;
      lastFailedInput = null;
      void runTurn(saved);
    },

    interrupt() {
      if (closed) return;
      const wasSpeakingOrThinking = speakingOut || localTtsActive || turnInFlight;
      if (!wasSpeakingOrThinking) return;
      stopPlayback({ abortInFlight: true });
      emit?.({ type: "thinking", on: false });
      turnInFlight = false;
      resetCapture();
    },

    sendText(text: string) {
      const clean = text.trim();
      if (!clean || closed) return;
      stopPlayback({ abortInFlight: true });
      resetCapture();
      emit?.({ type: "line", role: "candidate", text: clean });
      void runTurn({ text: clean });
    },

    setMuted(m: boolean) {
      muted = m;
      if (m) resetCapture();
    },

    close() {
      closed = true;
      stopPlayback({ abortInFlight: true });
      resetCapture();
      cleanupMicListener?.();
      cleanupMicListener = null;
      lastFailedInput = null;
      if (trackReader) {
        void trackReader.cancel().catch(() => undefined);
        trackReader = null;
      }
      try {
        processor?.disconnect();
        micSource?.disconnect();
      } catch {
        // ignore audio node disconnect errors
      }
      processor = null;
      micSource = null;
      if (ctx) {
        void ctx.close().catch(() => undefined);
        ctx = null;
      }
      emit = null;
      sendTurnFn = null;
    },
  };
}
