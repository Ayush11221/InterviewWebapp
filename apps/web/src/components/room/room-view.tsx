"use client";

/**
 * The live interview room. One realtime session per question:
 *
 *   preflight   microphone (and camera, with proctoring) checked, one tap to join
 *   connecting  POST /interviews/:id/live, then the transport connects with the grant
 *   live        the interviewer asks and follows up; the candidate speaks, types or codes
 *   submitting  the question's transcript (or code) goes to the API, which scores it later
 *   between     a short pause naming the next question, then the next session
 *   done        the last answer is in: on to the report
 *
 * A question ends when the interviewer calls end_question, when the candidate presses
 * Next question (or Submit code), or when the session's time runs out.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Camera, CameraOff, ChevronRight, Keyboard, MessageSquareText, Mic, MicOff } from "lucide-react";
import type { Interview, LiveSessionGrant, TranscriptLine } from "@open-conversation/types";
import { Button, cn, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, IconButton, Sheet, SheetContent, Spinner, toast } from "@open-conversation/ui";
import { RequireAuth } from "@/components/common/require-auth";
import { ErrorState } from "@/components/common/states";
import { LogoMark } from "@/components/common/wordmark";
import { clock } from "@/components/interview/format";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { useInterview } from "@/lib/interviews/queries";
import { useAppMeta } from "@/lib/meta";
import { qk } from "@/lib/query-keys";
import { transportFor, type RealtimeTransport, type TransportEvent } from "@/lib/realtime";
import { useFaceCheck, useProctorEvents, type FaceState } from "@/lib/realtime/proctor";
import { CodeEditor } from "./code-editor";
import { InterviewerOrb } from "./interviewer-orb";
import { TranscriptPanel, type ShownLine } from "./transcript-panel";

type Phase = "preflight" | "connecting" | "live" | "submitting" | "between" | "done";

function timeGreeting(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

function useMicLevel(stream: MediaStream | null, paused: boolean): { level: number; voiceActive: boolean } {
  const [state, setState] = useState<{ level: number; voiceActive: boolean }>({ level: 0, voiceActive: false });
  useEffect(() => {
    if (paused || !stream || typeof window === "undefined") return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    let closed = false;
    let noiseFloor = 0.03;
    let lastVoiceAt = 0;
    const ctx = new AudioCtx();
    void ctx.resume().catch(() => undefined);
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.65;
    const sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(analyser);
    analyser.connect(sink);
    sink.connect(ctx.destination);
    const data = new Uint8Array(analyser.frequencyBinCount);
    const id = window.setInterval(() => {
      if (closed) return;
      analyser.getByteTimeDomainData(data);
      let sumSq = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i]! - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / data.length);
      const level = Math.min(1, rms * 5.5);
      const displayLevel = level < 0.015 ? 0 : level;
      const now = Date.now();
      const onset = Math.max(0.14, noiseFloor * 2.3);
      if (level >= onset) {
        lastVoiceAt = now;
      } else if (level < noiseFloor * 1.4) {
        noiseFloor = Math.max(0.015, Math.min(0.12, noiseFloor * 0.94 + level * 0.06));
      }
      const voiceActive = now - lastVoiceAt < 650;
      setState({ level: displayLevel, voiceActive });
    }, 70);
    return () => {
      closed = true;
      window.clearInterval(id);
      try {
        source.disconnect();
        analyser.disconnect();
        sink.disconnect();
        void ctx.close();
      } catch {
        /* ignore cleanup errors */
      }
    };
  }, [stream, paused]);
  return paused || !stream ? { level: 0, voiceActive: false } : state;
}

function MicBars({ level, muted, active }: { level: number; muted: boolean; active: boolean }) {
  const heights = [0.45, 0.75, 1, 0.6];
  const thresholds = [0.04, 0.12, 0.22, 0.36];
  return (
    <span className="inline-flex h-4 items-end gap-[2px]" aria-hidden>
      {heights.map((scale, i) => {
        const lit = !muted && level >= thresholds[i]!;
        const h = muted ? 3 : Math.max(3, Math.round(4 + Math.min(1, level * scale * 1.4) * 12));
        return (
          <span
            key={i}
            style={{ height: `${h}px` }}
            className={cn("w-[3px] rounded-full transition-[height,background-color] duration-75", muted ? "bg-muted-foreground/40" : lit || active ? "bg-primary" : "bg-border")}
          />
        );
      })}
    </span>
  );
}

export function RoomView({ id }: { id: string }) {
  return (
    <RequireAuth>
      <Room id={id} />
    </RequireAuth>
  );
}

/**
 * Three-tier mic acquisition: preferred device + voice DSP -> default device + DSP -> bare `{ audio: true }`
 * for USB/Bluetooth headsets that reject processing constraints with OverconstrainedError/NotReadableError.
 */
async function acquireMic(deviceId?: string): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    }
  }
}

function Room({ id }: { id: string }) {
  const router = useRouter();
  const qc = useQueryClient();
  const { data: meta } = useAppMeta();
  const { data: iv, error, refetch } = useInterview(id);
  const name = meta?.interviewerName ?? "Avani";

  const [phase, setPhase] = useState<Phase>("preflight");
  const [grant, setGrant] = useState<LiveSessionGrant | null>(null);
  const [lines, setLines] = useState<ShownLine[]>([]);
  const [speaking, setSpeaking] = useState<{ interviewer: boolean; candidate: boolean }>({ interviewer: false, candidate: false });
  const [thinking, setThinking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [typed, setTyped] = useState("");
  const [typing, setTyping] = useState(false);
  const [code, setCode] = useState("");
  const [language, setLanguage] = useState("python");
  const [showTranscript, setShowTranscript] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [nextLabel, setNextLabel] = useState<string>("");
  const [devices, setDevices] = useState<{ mic: MediaStream | null; camera: MediaStream | null; error: string | null }>({ mic: null, camera: null, error: null });

  const transport = useRef<RealtimeTransport | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const questionLines = useRef<TranscriptLine[]>([]);
  const finishing = useRef(false);
  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const micDeviceRef = useRef<string | undefined>(undefined);
  const wantsMicRef = useRef(false);
  const ivRef = useRef<Interview | undefined>(iv);
  ivRef.current = iv;

  const position = grant ? { round: grant.question.round, question: grant.question.index } : (iv?.position ?? { round: 0, question: 0 });
  const plan = iv?.plan ?? [];
  const round = plan[position.round];
  const total = plan.reduce((n, r) => n + r.questions.length, 0);
  const number = plan.slice(0, position.round).reduce((n, r) => n + r.questions.length, 0) + position.question + 1;
  const isCode = !!grant?.question.code && meta?.features.codeQuestions !== false;

  // Proctoring
  const proctoring = !!iv?.proctoring && phase !== "preflight" && phase !== "done";
  const face = useFaceCheck(video, proctoring && !!devices.camera);
  const { tabStrikes } = useProctorEvents(id, proctoring, devices.camera ? face : "off", position, !devices.camera);

  useEffect(() => {
    if (video.current && devices.camera) video.current.srcObject = devices.camera;
  }, [devices.camera, phase]);

  // Release devices and the session when leaving the page.
  useEffect(
    () => () => {
      transport.current?.close();
      devicesRef.current.mic?.getTracks().forEach((t) => t.stop());
      devicesRef.current.camera?.getTracks().forEach((t) => t.stop());
    },
    [],
  );

  const onEvent = useCallback((e: TransportEvent) => {
    if (e.type === "line") {
      setProblem(null);
      setCanRetry(false);
      setLines((all) => {
        const last = all[all.length - 1];
        if (last && last.role === e.role && last.partial) return [...all.slice(0, -1), { role: e.role, text: e.text, partial: e.partial }];
        return [...all, { role: e.role, text: e.text, partial: e.partial }];
      });
      if (!e.partial) questionLines.current.push({ role: e.role, text: e.text });
    } else if (e.type === "speaking") {
      if (e.on) {
        setProblem(null);
        setCanRetry(false);
      }
      setSpeaking((s) => ({ ...s, [e.who]: e.on }));
    } else if (e.type === "thinking") setThinking(e.on);
    else if (e.type === "end_question") void finishRef.current?.("interviewer");
    else if (e.type === "error") {
      setProblem(e.message);
      setCanRetry(Boolean(e.canRetry));
    }
  }, []);

  const startQuestion = useCallback(
    async (at?: { round: number; question: number }, micOverride?: MediaStream | null) => {
      transport.current?.close();
      transport.current = null;
      setPhase("connecting");
      setProblem(null);
      setCanRetry(false);
      setThinking(false);
      setSpeaking({ interviewer: false, candidate: false });
      questionLines.current = [];
      finishing.current = false;
      try {
        const g = await api().interviews.startLive(id, { ...(at ?? {}), greeting: timeGreeting() });
        setGrant(g);
        setLines((all) => [...all, { role: "divider", text: `${g.question.round + 1}.${g.question.index + 1}` }]);
        setRemaining(g.maxSeconds);
        if (g.question.code) {
          setCode("");
          setLanguage(g.question.language ?? "python");
        }
        const t = await transportFor(g.provider);
        transport.current = t;
        let micStream = micOverride !== undefined ? micOverride : (devicesRef.current.mic ?? devices.mic);
        // Re-acquire transparently between questions (or on Reconnect) if the audio track ended.
        if (micOverride === undefined && wantsMicRef.current && (!micStream || !micStream.getAudioTracks().some((tr) => tr.readyState === "live"))) {
          micStream?.getTracks().forEach((tr) => tr.stop());
          try {
            micStream = await acquireMic(micDeviceRef.current);
            devicesRef.current = { ...devicesRef.current, mic: micStream };
            setDevices((d) => ({ ...d, mic: micStream }));
          } catch {
            micStream = null;
          }
        }
        await t.connect({
          grant: g,
          mic: micStream,
          audio: audio.current!,
          sendTurn: (input, signal) => api().interviews.liveTurn(id, g.id, input, signal),
          onEvent,
        });
        t.setMuted(muted);
        setPhase("live");
      } catch (e) {
        transport.current?.close();
        transport.current = null;
        setPhase("live");
        setProblem(e instanceof Error && !("code" in e) ? e.message : errorMessage(e));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id, devices.mic, onEvent],
  );

  const finish = useCallback(
    async (by: "interviewer" | "candidate" | "timeout") => {
      if (finishing.current || !grant) return;
      finishing.current = true;
      setPhase("submitting");
      // Wait for interviewer playback to finish (max 2500ms) instead of cutting off or waiting blindly.
      if (by === "interviewer") {
        await new Promise((r) => setTimeout(r, 150));
        const deadline = Date.now() + 2350;
        while (speakingRef.current.interviewer && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 80));
        }
      }
      transport.current?.close();
      transport.current = null;
      setProblem(null);
      setCanRetry(false);
      setThinking(false);
      setSpeaking({ interviewer: false, candidate: false });
      try {
        await api().interviews.endLive(id, grant.id).catch(() => undefined);
        await api().interviews.answer(id, {
          round: grant.question.round,
          question: grant.question.index,
          transcript: questionLines.current,
          ...(grant.question.code ? { code, language: language as never } : {}),
        });
        const next = await refetch();
        void qc.invalidateQueries({ queryKey: qk.interviewsAll });
        void qc.invalidateQueries({ queryKey: qk.usage });
        const nextIv = next.data;
        if (!nextIv || nextIv.status === "COMPLETED") {
          setPhase("done");
          setTimeout(() => router.push(`/i/${id}/report`), 1400);
          return;
        }
        const r = nextIv.plan?.[nextIv.position.round];
        setNextLabel(nextIv.position.question === 0 && r ? `Round ${nextIv.position.round + 1}: ${r.name}` : `Question ${nextIv.position.question + 1} of ${r?.questions.length ?? 0}`);
        setGrant(null);
        setPhase("between");
        setTimeout(() => void startQuestion(nextIv.position), 450);
      } catch (e) {
        finishing.current = false;
        setPhase("live");
        toast.error({ title: "Your answer was not saved", description: errorMessage(e) });
      }
    },
    [grant, id, code, language, refetch, qc, router, startQuestion],
  );
  const finishRef = useRef(finish);
  finishRef.current = finish;

  // The session clock.
  useEffect(() => {
    if (phase !== "live" || remaining === null) return;
    if (remaining <= 0) {
      void finish("timeout");
      return;
    }
    const t = setTimeout(() => setRemaining((r) => (r === null ? r : r - 1)), 1000);
    return () => clearTimeout(t);
  }, [phase, remaining, finish]);

  const join = async (deviceId?: string) => {
    micDeviceRef.current = deviceId;
    wantsMicRef.current = true;
    try {
      const mic = await acquireMic(deviceId);
      let camera: MediaStream | null = null;
      if (iv?.proctoring) camera = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } }).catch(() => null);
      devicesRef.current = { mic, camera, error: null };
      setDevices({ mic, camera, error: null });
      // Pass `mic` explicitly so question 1 never sees a stale null closure before re-render.
      void startQuestion(undefined, mic);
    } catch {
      devicesRef.current = { mic: null, camera: null, error: null };
      setDevices({ mic: null, camera: null, error: "The microphone is blocked. Allow it in the browser's address bar, then try again. You can also continue by typing." });
    }
  };
  const joinTyping = () => {
    wantsMicRef.current = false;
    setTyping(true);
    setProblem(null);
    setCanRetry(false);
    devicesRef.current = { mic: null, camera: null, error: null };
    setDevices({ mic: null, camera: null, error: null });
    void startQuestion(undefined, null);
  };

  const leave = async (how: "pause" | "finish") => {
    transport.current?.close();
    transport.current = null;
    if (grant) await api().interviews.endLive(id, grant.id).catch(() => undefined);
    if (how === "finish") {
      if (grant && !finishing.current && (questionLines.current.some((l) => l.role === "candidate") || (grant.question.code && code.trim()))) {
        await api().interviews
          .answer(id, {
            round: grant.question.round,
            question: grant.question.index,
            transcript: questionLines.current,
            advance: false,
            ...(grant.question.code ? { code, language: language as never } : {}),
          })
          .catch(() => undefined);
      }
      await api().interviews.complete(id).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: qk.interviewsAll });
      router.push(`/i/${id}/report`);
    } else router.push(`/i/${id}`);
  };

  const sendTyped = () => {
    const text = typed.trim();
    if (!text || !transport.current) return;
    setProblem(null);
    setCanRetry(false);
    transport.current.sendText(text);
    setTyped("");
  };

  const { level: micLevel, voiceActive } = useMicLevel(devices.mic, muted || phase !== "live");
  const hearingMic = !muted && phase === "live" && !speaking.interviewer && !thinking && (speaking.candidate || voiceActive);

  const latestLine = useMemo(() => {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i] && lines[i]!.role !== "divider") return lines[i];
    }
    return null;
  }, [lines]);

  const status = useMemo(() => {
    if (phase === "connecting") return "Connecting";
    if (phase === "submitting") return "Saving your answer";
    if (phase === "between") return "Next question";
    if (phase === "done") return "That was the last question";
    if (thinking) return `${name} is thinking...`;
    if (speaking.interviewer) return `${name} is speaking`;
    if (speaking.candidate) return `${name} hears you`;
    if (hearingMic) return "Hearing your voice";
    if (muted && devices.mic) return "Mic muted — unmute or type";
    return isCode ? "Write your solution, then submit" : devices.mic ? "Listening — speak naturally" : "Type your answer below";
  }, [phase, thinking, speaking, hearingMic, muted, devices.mic, name, isCode]);

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} className="mt-24" />;
  if (!iv)
    return (
      <div className="flex h-dvh items-center justify-center">
        <Spinner />
      </div>
    );
  if (iv.status === "COMPLETED" && phase === "preflight")
    return (
      <div className="mx-auto max-w-md px-6 pt-24 text-center">
        <h1 className="font-display text-[24px] font-semibold">This interview is finished</h1>
        <Button asChild className="mt-6">
          <Link href={`/i/${id}/report`}>See the report</Link>
        </Button>
      </div>
    );
  if (iv.status === "PLANNING" || iv.status === "PLAN_FAILED")
    return (
      <div className="mx-auto max-w-md px-6 pt-24 text-center">
        <h1 className="font-display text-[24px] font-semibold">The plan is not ready</h1>
        <Button asChild className="mt-6">
          <Link href={`/i/${id}`}>Back to the plan</Link>
        </Button>
      </div>
    );

  return (
    <div className="flex h-dvh flex-col bg-background">
      <audio ref={audio} autoPlay className="hidden" />
      {/* Header: where we are, the clock, and the way out */}
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4 sm:px-6">
        <LogoMark className="size-7" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold">{iv.title}</p>
          <p className="truncate text-[12.5px] text-subtle-foreground">
            {round ? `Round ${position.round + 1} of ${plan.length} · ${round.name} · Question ${number} of ${total}` : ""}
          </p>
        </div>
        {remaining !== null && phase === "live" ? (
          <span className={cn("text-[13px] tabular-nums", remaining <= 30 ? "font-semibold text-warning" : "text-subtle-foreground")} aria-live="off" title="Time left for this question">
            {clock(remaining)}
          </span>
        ) : null}
        <IconButton label="Transcript" className="lg:hidden" onClick={() => setShowTranscript(true)}>
          <MessageSquareText />
        </IconButton>
        <Button variant="outline" size="sm" onClick={() => (phase === "preflight" ? router.push(`/i/${id}`) : setLeaving(true))}>
          {phase === "preflight" ? "Back" : "End"}
        </Button>
      </header>
      <RoundProgress plan={plan} position={position} answered={iv.answers.map((a) => `${a.round}:${a.question}`)} />

      <div className="flex min-h-0 flex-1">
        <main className="flex min-w-0 flex-1 flex-col">
          {phase === "preflight" ? (
            <Preflight name={name} proctoring={iv.proctoring} error={devices.error} onJoin={join} onTyping={joinTyping} resumed={iv.status === "IN_PROGRESS"} />
          ) : (
            <div className={cn("flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 py-6 sm:px-8", isCode && phase === "live" ? "lg:flex-row" : "items-center justify-center")}>
              <section className={cn("flex flex-col items-center text-center", isCode && phase === "live" ? "lg:w-[38%] lg:shrink-0 lg:items-start lg:text-left" : "w-full max-w-[640px]")}>
                <InterviewerOrb speaking={speaking.interviewer} listening={speaking.candidate || hearingMic} busy={phase === "connecting" || phase === "submitting" || phase === "between" || thinking} size={isCode && phase === "live" ? "sm" : "lg"} />
                <p className="mt-5 font-display text-[22px] font-semibold tracking-[-0.01em]">{name}</p>
                <p className="mt-1 text-[14px] text-muted-foreground" role="status" aria-live="polite">
                  {phase === "between" ? nextLabel : status}
                </p>
                {latestLine && phase === "live" ? (
                  <p className="mt-4 max-w-[540px] rounded-[12px] border border-border/70 bg-card/60 px-4 py-2.5 text-[14px] leading-relaxed text-foreground/90">
                    <span className="mr-1.5 text-[12px] font-semibold uppercase tracking-wide text-subtle-foreground">
                      {latestLine.role === "candidate" ? "You:" : `${name}:`}
                    </span>
                    {latestLine.text}
                  </p>
                ) : null}
                {grant && phase !== "between" ? (
                  <details className="mt-6 w-full max-w-[640px] text-left" open={isCode}>
                    <summary className="cursor-pointer text-[13px] font-medium text-subtle-foreground">The question</summary>
                    <p className="mt-2 whitespace-pre-line text-[15px] leading-relaxed">{grant.question.text}</p>
                  </details>
                ) : null}
                {problem ? (
                  <div className="mt-6 w-full max-w-[640px] border-l-2 border-danger pl-3 text-left">
                    <p className="text-[14px] text-foreground">{problem}</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {canRetry && transport.current?.retryTurn ? (
                        <Button
                          size="sm"
                          onClick={() => {
                            setProblem(null);
                            setCanRetry(false);
                            transport.current?.retryTurn?.();
                          }}
                        >
                          Retry answer
                        </Button>
                      ) : null}
                      <Button size="sm" variant="outline" onClick={() => void startQuestion(position)}>
                        Reconnect
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => (setProblem(null), setCanRetry(false), setTyping(true))}>
                        Continue by typing
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => (setProblem(null), setCanRetry(false))}>
                        Dismiss
                      </Button>
                    </div>
                  </div>
                ) : null}
                {phase === "done" ? (
                  <p className="mt-6 text-[15px] text-muted-foreground">Scoring your answers. Taking you to the report.</p>
                ) : null}
              </section>
              {isCode && phase === "live" ? (
                <section className="min-h-[360px] min-w-0 flex-1">
                  <CodeEditor value={code} onChange={setCode} language={language} onLanguage={setLanguage} />
                </section>
              ) : null}
            </div>
          )}

          {phase !== "preflight" && phase !== "done" ? (
            <ProctorLine face={iv.proctoring ? (devices.camera ? face : "off") : "off"} tabStrikes={iv.proctoring ? tabStrikes : 0} cameraMissing={iv.proctoring && !devices.camera} />
          ) : null}

          {/* Control bar */}
          {phase !== "preflight" && phase !== "done" ? (
            <div className="shrink-0 border-t border-border px-4 py-3 sm:px-6">
              <div className="mx-auto flex max-w-[1100px] items-center gap-2">
                {devices.mic ? (
                  <div className="flex items-center gap-2">
                    <IconButton
                      label={muted ? "Unmute microphone" : "Mute microphone"}
                      variant={muted ? "muted" : "outline"}
                      onClick={() => {
                        transport.current?.setMuted(!muted);
                        setMuted(!muted);
                      }}
                    >
                      {muted ? <MicOff /> : <Mic className={hearingMic ? "text-primary" : undefined} />}
                    </IconButton>
                    <div className="hidden items-center gap-1.5 sm:flex" title={muted ? "Microphone muted" : "Live microphone level"}>
                      <MicBars level={micLevel} muted={muted} active={speaking.candidate} />
                      <span className={cn("text-[12px]", muted ? "text-subtle-foreground" : hearingMic ? "font-medium text-primary" : "text-subtle-foreground")}>
                        {muted ? "Muted" : hearingMic ? "Hearing you" : "Mic ready"}
                      </span>
                    </div>
                  </div>
                ) : null}
                {iv.proctoring ? (
                  <div className="relative hidden h-10 w-14 overflow-hidden rounded-[10px] bg-muted sm:block" title="Your camera stays on this device">
                    {devices.camera ? <video ref={video} autoPlay muted playsInline className="size-full scale-x-[-1] object-cover" /> : <CameraOff className="m-auto mt-2.5 size-5 text-subtle-foreground" />}
                  </div>
                ) : null}
                {typing || !devices.mic ? (
                  <form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={(e) => (e.preventDefault(), sendTyped())}>
                    <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Type your answer and press Enter" aria-label="Type your answer" className="h-10 min-w-0 flex-1 rounded-[10px] border border-input bg-card px-3 text-[14px] outline-none focus-visible:border-ring" disabled={phase !== "live"} />
                  </form>
                ) : (
                  <div className="min-w-0 flex-1">
                    <button type="button" onClick={() => setTyping(true)} className="inline-flex items-center gap-1.5 text-[13px] text-subtle-foreground hover:text-foreground">
                      <Keyboard className="size-4" /> Type instead
                    </button>
                  </div>
                )}
                {!isCode && !typing && devices.mic && !muted ? (
                  speaking.interviewer && transport.current?.interrupt ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="md"
                      onClick={() => transport.current?.interrupt?.()}
                      title="Stop Avani and start your answer now"
                    >
                      Interrupt
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="md"
                      disabled={phase !== "live" || thinking || speaking.interviewer || !grant}
                      onClick={() => {
                        setProblem(null);
                        setCanRetry(false);
                        transport.current?.finishTurn?.();
                      }}
                      title="Signal that you finished answering this turn"
                    >
                      {thinking ? "Sending answer..." : "Done speaking"}
                    </Button>
                  )
                ) : null}
                <Button data-testid="next-question" size="md" disabled={phase !== "live" || !grant} onClick={() => void finish("candidate")}>
                  {isCode ? "Submit code" : number >= total ? "Finish" : "Next question"} <ChevronRight />
                </Button>
              </div>
            </div>
          ) : null}
        </main>

        <aside className="hidden w-[340px] shrink-0 border-l border-border lg:flex">
          <TranscriptPanel lines={lines} name={name} />
        </aside>
      </div>

      <Sheet open={showTranscript} onOpenChange={setShowTranscript}>
        <SheetContent side="right" width="max-w-[380px]" className="w-[90vw] p-0" aria-label="Transcript">
          <TranscriptPanel lines={lines} name={name} />
        </SheetContent>
      </Sheet>

      <Dialog open={leaving} onOpenChange={setLeaving}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>Leave the interview?</DialogTitle>
            <DialogDescription>Pause to come back to this question later, or finish now and see the report. Unanswered questions stay unanswered.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setLeaving(false)}>
              Stay
            </Button>
            <Button variant="outline" onClick={() => void leave("pause")}>
              Pause and leave
            </Button>
            <Button onClick={() => void leave("finish")}>Finish and see report</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Preflight({ name, proctoring, error, onJoin, onTyping, resumed }: { name: string; proctoring: boolean; error: string | null; onJoin: (deviceId?: string) => Promise<void> | void; onTyping: () => void; resumed: boolean }) {
  const [joining, setJoining] = useState(false);
  const [mics, setMics] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [selectedMic, setSelectedMic] = useState("");
  const [testMic, setTestMic] = useState<MediaStream | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const { level: testLevel, voiceActive: testVoice } = useMicLevel(testMic, false);

  const loadMics = useCallback(async () => {
    try {
      const list = await navigator.mediaDevices?.enumerateDevices?.();
      if (!list) return;
      const inputs = list
        .filter((d) => d.kind === "audioinput")
        .map((d, idx) => ({ deviceId: d.deviceId, label: d.label || `Microphone ${idx + 1}` }));
      setMics(inputs);
    } catch {
      /* device enumeration optional */
    }
  }, []);

  useEffect(() => {
    void loadMics();
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    const onChange = () => void loadMics();
    md?.addEventListener?.("devicechange", onChange);
    return () => md?.removeEventListener?.("devicechange", onChange);
  }, [loadMics]);

  useEffect(() => () => testMic?.getTracks().forEach((t) => t.stop()), [testMic]);

  const toggleMicTest = async () => {
    if (testMic) {
      testMic.getTracks().forEach((t) => t.stop());
      setTestMic(null);
      return;
    }
    setTestError(null);
    try {
      const stream = await acquireMic(selectedMic || undefined);
      setTestMic(stream);
      void loadMics();
    } catch {
      setTestError("Could not access microphone. Check browser permissions and try again.");
    }
  };

  const stopTest = () => {
    if (!testMic) return;
    testMic.getTracks().forEach((t) => t.stop());
    setTestMic(null);
  };

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-1 flex-col justify-center px-6 py-10">
      <InterviewerOrb speaking={false} listening={!!testMic && testVoice} busy={false} size="md" />
      <h1 className="mt-8 font-display text-[28px] font-semibold tracking-[-0.02em]">{resumed ? "Pick up where you left off" : `${name} is ready for you`}</h1>
      <ul className="mt-4 space-y-2 text-[15px] text-muted-foreground">
        <li className="flex gap-2">
          <Mic className="mt-0.5 size-4 shrink-0 text-primary" /> Speak naturally. {name} listens, gives quick feedback, and moves on smoothly when you finish.
        </li>
        {proctoring ? (
          <li className="flex gap-2">
            <Camera className="mt-0.5 size-4 shrink-0 text-primary" /> Proctoring is on: stay in view of the camera and on this tab. Video never leaves your device.
          </li>
        ) : null}
        <li className="flex gap-2">
          <ChevronRight className="mt-0.5 size-4 shrink-0 text-primary" /> Press Done speaking or Next question any time. Only what you say is used for your report.
        </li>
      </ul>
      <div className="mt-6 rounded-[12px] border border-border bg-card/60 p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => void toggleMicTest()}>
            <Mic className={cn("size-3.5", testMic && "text-primary")} />
            {testMic ? "Stop mic test" : "Test microphone"}
          </Button>
          {mics.length > 0 ? (
            <select
              aria-label="Select microphone"
              value={selectedMic}
              onChange={(e) => {
                setSelectedMic(e.target.value);
                stopTest();
              }}
              className="h-8 min-w-0 flex-1 rounded-[8px] border border-input bg-background px-2.5 text-[13px] outline-none focus-visible:border-ring"
            >
              <option value="">Default microphone</option>
              {mics.map((m) => (
                <option key={m.deviceId} value={m.deviceId}>
                  {m.label}
                </option>
              ))}
            </select>
          ) : null}
          <div className="flex items-center gap-1.5">
            <MicBars level={testLevel} muted={!testMic} active={testVoice} />
            <span className={cn("text-[12.5px]", testMic && testVoice ? "font-medium text-primary" : "text-subtle-foreground")}>
              {testMic ? (testVoice ? "Hearing you" : "Say hello...") : "Not tested"}
            </span>
          </div>
        </div>
        {testError ? <p className="mt-2 text-[13px] text-danger">{testError}</p> : null}
      </div>
      {error ? <p className="mt-5 border-l-2 border-danger pl-3 text-[14px]">{error}</p> : null}
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Button
          size="lg"
          data-testid="join-interview"
          loading={joining}
          onClick={() => {
            stopTest();
            setJoining(true);
            void Promise.resolve(onJoin(selectedMic || undefined)).finally(() => setJoining(false));
          }}
        >
          {resumed ? "Continue" : "Join the interview"}
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            stopTest();
            onTyping();
          }}
        >
          Type instead of speaking
        </Button>
      </div>
      <p className="mt-4 text-[12.5px] text-subtle-foreground">Your browser will ask for the microphone{proctoring ? " and the camera" : ""}. Use headphones if you can.</p>
    </div>
  );
}

function RoundProgress({ plan, position, answered }: { plan: Interview["plan"]; position: { round: number; question: number }; answered: string[] }) {
  if (!plan?.length) return null;
  const done = new Set(answered);
  return (
    <div className="flex h-[3px] shrink-0 gap-[3px] bg-background" aria-hidden>
      {plan.map((r, ri) => {
        const n = r.questions.length;
        const finished = r.questions.filter((_, qi) => done.has(`${ri}:${qi}`)).length;
        return (
          <div key={ri} className="relative flex-1 bg-border" style={{ flexGrow: n }}>
            <div className={cn("absolute inset-y-0 left-0", ri === position.round ? "bg-primary" : "bg-primary/60")} style={{ width: `${(finished / n) * 100}%` }} />
          </div>
        );
      })}
    </div>
  );
}

function ProctorLine({ face, tabStrikes, cameraMissing }: { face: FaceState; tabStrikes: number; cameraMissing: boolean }) {
  const message =
    face === "no-face"
      ? "We cannot see you. Stay in view of the camera."
      : face === "multiple"
        ? "More than one person is in view."
        : cameraMissing
          ? "The camera is off, so presence is not checked."
          : face === "unavailable"
            ? "The face check could not start in this browser. Tab checks are still on."
            : tabStrikes > 0
              ? `You left this tab ${tabStrikes === 1 ? "once" : `${tabStrikes} times`}. It is noted in your report.`
              : null;
  if (!message) return null;
  return (
    <p className="shrink-0 border-t border-warning/40 bg-warning-soft px-4 py-2 text-center text-[13px] text-warning-soft-foreground sm:px-6" role="status">
      {message}
    </p>
  );
}

