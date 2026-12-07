/**
 * Live voice sessions (ADR 0003). One session per question:
 *
 *   1. POST /interviews/:id/live      owner + quota checked under the user's quota lock;
 *                                     any other open session of the user is closed; the
 *                                     interviewer's instructions are built from the stored
 *                                     plan; the provider mints a short-lived credential
 *                                     with them inside; a live_sessions row records it.
 *   2. The browser connects to the provider (OpenAI through the SDP relay below).
 *   3. POST /interviews/:id/live/:sid/end   books the server-measured seconds.
 *   4. The sweeper expires sessions the browser never ended, booking their full length.
 *
 * Nothing the browser sends becomes part of the instructions.
 */
import crypto from "node:crypto";
import type { LiveSessionEnd, LiveSessionGrant } from "@open-conversation/types";
import { config, providerKey } from "../../core/config";
import { type Actor, requireActive } from "../../core/context";
import { Effects, withTransaction } from "../../core/effects";
import { badRequest, conflict, HttpError, notFound } from "../../core/errors";
import { newId } from "../../core/ids";
import { captureError } from "../../core/logger";
import { db } from "../../db/kysely";
import { defaultBaseUrl } from "../../integrations/llm";
import { realtimeAdapter, realtimeBaseUrl, RealtimeMintError } from "../../integrations/realtime";
import { runGeminiTurn, streamGeminiTts, type GeminiTurnInput, type TurnMessage } from "../../integrations/realtime/gemini-turn";
import { redis } from "../../integrations/redis";
import { planOf } from "../../presenters/interview.presenter";
import { findModel, realtimeProviderOf, resolveRealtimeModel, resolveTextModel, endpointFor } from "../models.service";
import { preferencesOf } from "../preferences.service";
import { limitsFor, lockUserQuota, recordUsage, usedThisMonth, voiceSecondsAllowed } from "../quota.service";
import { getSettings } from "../settings.service";
import { ownedInterview } from "./interview.service";
import { questionAt } from "./plan";
import { END_QUESTION_TOOL, interviewerInstructions } from "./prompts";
import { closeOpenSessions, closeSession } from "./sessions";

export function hashCredential(credential: string): string {
  return crypto.createHash("sha256").update(credential).digest("hex");
}

const serviceUnavailable = (message: string, code: string) => new HttpError(503, message, code);
const liveCtxKey = (sessionId: string) => `live:ctx:${sessionId}`;
const GEMINI_TURN_MODEL_REF = "gemini-3.5-flash-lite";

interface LiveTurnContext {
  instructions: string;
  voice: string;
  modelId: string;
  textModelId: string;
  textModelRef: string;
  providerId: string;
  baseUrl: string;
  history: TurnMessage[];
}

export interface PreparedLiveTurn {
  userId: string;
  sessionId: string;
  expiresAt: Date;
  ctx: LiveTurnContext;
  apiKey: string;
  input: GeminiTurnInput;
}

export async function startLive(actor: Actor, interviewId: string, at: { round?: number; question?: number; greeting?: string }): Promise<LiveSessionGrant> {
  const a = requireActive(actor);
  const row = await ownedInterview(a.id, interviewId);
  if (row.status === "COMPLETED") throw conflict("This interview is finished", "INTERVIEW_COMPLETED");
  if (row.status !== "READY" && row.status !== "IN_PROGRESS") throw conflict("The plan is not ready yet", "PLAN_NOT_READY");
  const plan = planOf(row);
  if (!plan) throw conflict("The plan is not ready yet", "PLAN_NOT_READY");
  const round = at.round ?? row.current_round;
  const index = at.question ?? row.current_question;
  const asked = questionAt(plan, round, index);
  if (!asked) throw badRequest("There is no such question", "QUESTION_NOT_FOUND");

  const [prefs, settings, owner, prevAnswers] = await Promise.all([
    preferencesOf(a.id),
    getSettings(),
    db.selectFrom("users").select("display_name").where("id", "=", a.id).executeTakeFirst(),
    db.selectFrom("answers").select(["round_index", "question_index", "transcript"]).where("interview_id", "=", row.id).orderBy("round_index", "desc").orderBy("question_index", "desc").limit(2).execute(),
  ]);
  // With code questions switched off, a code question is asked and answered by voice.
  const q = settings.features.codeQuestions ? asked : { ...asked, code: false, language: null };
  const effectivePlan = settings.features.codeQuestions ? plan : plan.map((r) => ({ ...r, questions: r.questions.map((x) => ({ ...x, code: false, language: null })) }));
  const model = await resolveRealtimeModel(row.realtime_model_id, prefs.defaultRealtimeModelId);
  if (!model) throw serviceUnavailable("No voice model is set up yet. Ask an admin to add one.", "NO_REALTIME_MODEL");
  const provider = realtimeProviderOf(model.kind)!;
  const voice = model.model.voices.includes(prefs.voice) ? prefs.voice : (model.model.voices[0] ?? prefs.voice);
  const first = row.started_at === null && round === 0 && index === 0;
  const recentContext = prevAnswers
    .slice()
    .reverse()
    .map((ans) => {
      const pq = questionAt(effectivePlan, ans.round_index, ans.question_index);
      const turns = ((ans.transcript as { role: string; text: string }[]) ?? [])
        .filter((t) => t.role === "candidate" && t.text?.trim())
        .map((t) => t.text.trim())
        .join(" ")
        .slice(0, 320);
      return pq && turns ? `Q: ${pq.text.slice(0, 140)}\nCandidate said: ${turns}` : null;
    })
    .filter(Boolean)
    .join("\n\n");
  const instructions = interviewerInstructions({
    interviewerName: settings.interviewerName,
    candidateName: owner?.display_name ?? null,
    greeting: at.greeting ?? null,
    recentContext: recentContext || null,
    addendum: settings.interviewerAddendum,
    summary: row.summary,
    company: row.company,
    role: row.role,
    plan: effectivePlan,
    round,
    question: index,
    first,
    language: prefs.transcriptionLanguage,
  });

  // Book the session under the quota lock; mint after commit so a slow provider never holds the lock.
  const fx = new Effects();
  const session = await db.transaction().execute(async (trx) => {
    await lockUserQuota(a.id, trx);
    await closeOpenSessions(trx, a.id, fx);
    const maxSeconds = await voiceSecondsAllowed(a.id, trx);
    const now = new Date();
    const s = await trx
      .insertInto("live_sessions")
      .values({
        id: newId(),
        interview_id: row.id,
        user_id: a.id,
        model_id: model.model.id,
        provider_kind: model.kind,
        round_index: round,
        question_index: index,
        max_seconds: maxSeconds,
        expires_at: new Date(now.getTime() + (config.REALTIME_CONNECT_TTL_SECONDS + maxSeconds + config.REALTIME_GRACE_SECONDS) * 1000),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx
      .updateTable("interviews")
      .set({ status: "IN_PROGRESS", started_at: row.started_at ?? now, current_round: round, current_question: index, realtime_model_id: row.realtime_model_id ?? model.model.id, updated_at: now })
      .where("id", "=", row.id)
      .execute();
    return s;
  });
  await fx.flush();

  const script = provider === "stub" ? [first ? `Hi, I'm ${settings.interviewerName}. Let's begin.` : "Alright, next question.", q.text] : [];
  if (provider === "gemini") {
    const textResolved = await resolveTextModel(row.text_model_id ?? undefined);
    const textModelId = (textResolved?.kind === "GEMINI" ? textResolved.model.id : null) ?? model.model.id;
    const textModelRef =
      textResolved?.kind === "GEMINI" && textResolved.model.model_ref.includes("gemini-3.5")
        ? textResolved.model.model_ref
        : GEMINI_TURN_MODEL_REF;
    const baseUrl = (model.provider.base_url?.trim() || defaultBaseUrl("GEMINI") || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
    const ctx: LiveTurnContext = {
      instructions,
      voice,
      modelId: model.model.id,
      textModelId,
      textModelRef,
      providerId: model.provider.id,
      baseUrl,
      history: [],
    };
    const expiresAt = new Date(Date.now() + config.REALTIME_CONNECT_TTL_SECONDS * 1000);
    try {
      await redis().set(liveCtxKey(session.id), JSON.stringify(ctx), "EX", session.max_seconds + 120);
      await db.updateTable("live_sessions").set({ credential_hash: hashCredential("server-turn") }).where("id", "=", session.id).execute();
      return {
        id: session.id,
        provider,
        credential: "server-turn",
        model: model.model.model_ref,
        voice,
        connectUrl: `/interviews/${row.id}/live/${session.id}/turn`,
        expiresAt: expiresAt.toISOString(),
        maxSeconds: session.max_seconds,
        question: { round, index, text: q.text, code: q.code, language: q.language },
      };
    } catch (err) {
      await db.updateTable("live_sessions").set({ status: "ENDED", seconds: 0, ended_at: new Date() }).where("id", "=", session.id).where("status", "=", "OPEN").execute();
      throw err;
    }
  }

  try {
    const minted = await realtimeAdapter(provider).mint(
      {
        model: model.model.model_ref,
        voice,
        instructions,
        tool: { ...END_QUESTION_TOOL, parameters: { ...END_QUESTION_TOOL.parameters } },
        transcriptionLanguage: prefs.transcriptionLanguage,
        connectTtlSeconds: config.REALTIME_CONNECT_TTL_SECONDS,
        maxSeconds: session.max_seconds,
        script,
      },
      model.endpoint.apiKey,
      realtimeBaseUrl(provider, model.provider.base_url),
    );
    await db.updateTable("live_sessions").set({ credential_hash: hashCredential(minted.credential) }).where("id", "=", session.id).execute();
    return {
      id: session.id,
      provider,
      credential: minted.credential,
      model: model.model.model_ref,
      voice,
      connectUrl: minted.connectUrl,
      expiresAt: minted.expiresAt.toISOString(),
      maxSeconds: session.max_seconds,
      question: { round, index, text: q.text, code: q.code, language: q.language },
      ...(provider === "stub" ? { script } : {}),
    };
  } catch (err) {
    // Nothing was spoken: close the session at zero seconds.
    await db.updateTable("live_sessions").set({ status: "ENDED", seconds: 0, ended_at: new Date() }).where("id", "=", session.id).where("status", "=", "OPEN").execute();
    if (err instanceof RealtimeMintError) {
      captureError(err, { where: "live.mint", provider, status: err.status });
      throw new HttpError(502, "The voice service could not start a session. Try again in a moment.", "REALTIME_UNAVAILABLE");
    }
    throw err;
  }
}

export async function endLive(actor: Actor, interviewId: string, sessionId: string): Promise<LiveSessionEnd> {
  const a = requireActive(actor);
  const seconds = await withTransaction(async (trx, fx) => {
    const s = await trx.selectFrom("live_sessions").select(["id", "status", "seconds"]).where("id", "=", sessionId).where("interview_id", "=", interviewId).where("user_id", "=", a.id).executeTakeFirst();
    if (!s) throw notFound("Session not found", "LIVE_SESSION_NOT_FOUND");
    if (s.status !== "OPEN") return s.seconds;
    return (await closeSession(trx, s.id, "ENDED", fx)) ?? 0;
  });
  const [limits, used] = await Promise.all([limitsFor(a.id), usedThisMonth(a.id)]);
  await redis().del(liveCtxKey(sessionId)).catch(() => undefined);
  return { seconds, voiceMinutesLeft: limits.monthlyVoiceMinutes === null ? null : Math.max(0, limits.monthlyVoiceMinutes - Math.ceil(used.voiceSeconds / 60)) };
}

/** Validate a Gemini live turn before SSE headers are sent so HTTP auth/ownership errors keep their status. */
export async function prepareLiveTurn(actor: Actor, interviewId: string, sessionId: string, input: GeminiTurnInput): Promise<PreparedLiveTurn> {
  const a = requireActive(actor);
  const cleanText = input.text?.trim();
  if (!input.init && !input.audioWav && !cleanText) {
    throw badRequest("Provide audio or text for this turn", "EMPTY_TURN");
  }
  const normalizedInput: GeminiTurnInput = input.init ? { init: true } : cleanText !== undefined ? { text: cleanText } : { audioWav: input.audioWav };

  const s = await db
    .selectFrom("live_sessions")
    .select(["id", "status", "expires_at", "provider_kind"])
    .where("id", "=", sessionId)
    .where("interview_id", "=", interviewId)
    .where("user_id", "=", a.id)
    .executeTakeFirst();
  if (!s) throw notFound("Session not found", "LIVE_SESSION_NOT_FOUND");
  if (s.status !== "OPEN" || s.expires_at.getTime() <= Date.now()) {
    throw conflict("This live session has ended", "LIVE_SESSION_ENDED");
  }
  if (s.provider_kind !== "GEMINI") {
    throw badRequest("Server turn streaming is only supported for Gemini sessions", "UNSUPPORTED_PROVIDER");
  }

  const rawCtx = await redis().get(liveCtxKey(sessionId));
  if (!rawCtx) throw conflict("This live session has ended", "LIVE_SESSION_ENDED");
  let ctx: LiveTurnContext;
  try {
    ctx = JSON.parse(rawCtx) as LiveTurnContext;
  } catch {
    throw conflict("This live session has ended", "LIVE_SESSION_ENDED");
  }

  const apiKey = providerKey(ctx.providerId) ?? providerKey("gemini");
  if (!apiKey) throw serviceUnavailable("No Gemini API key configured", "REALTIME_UNAVAILABLE");

  return { userId: a.id, sessionId, expiresAt: s.expires_at, ctx, apiKey, input: normalizedInput };
}

/** Run the Gemini multimodal turn, update Redis history, and stream TTS audio chunks to the SSE callback. */
export async function streamLiveTurn(
  prepared: PreparedLiveTurn,
  emit: (event: string, data: unknown) => void,
  signal?: AbortSignal,
): Promise<void> {
  const { userId, sessionId, expiresAt, ctx, apiKey, input } = prepared;
  const turn = await runGeminiTurn({
    instructions: ctx.instructions,
    history: ctx.history,
    input,
    modelRef: ctx.textModelRef,
    baseUrl: ctx.baseUrl,
    apiKey,
    signal,
  });

  if (turn.inputTokens > 0 || turn.outputTokens > 0) {
    await recordUsage({ userId, modelId: ctx.textModelId, calls: 1, inputTokens: turn.inputTokens, outputTokens: turn.outputTokens }).catch((err) => {
      captureError(err, { where: "live.turn.usage", sessionId });
    });
  }

  const nextHistory = ctx.history.slice();
  if (!input.init) {
    const candidateLine = input.text?.trim() || (!turn.unclear ? turn.transcript.trim() : "");
    if (candidateLine) nextHistory.push({ role: "candidate", text: candidateLine });
  }
  nextHistory.push({ role: "interviewer", text: turn.reply });
  const ttl = Math.max(60, Math.ceil((expiresAt.getTime() - Date.now()) / 1000) + 120);
  await redis().set(liveCtxKey(sessionId), JSON.stringify({ ...ctx, history: nextHistory.slice(-16) }), "EX", ttl);

  if (signal?.aborted) return;
  emit("turn", {
    transcript: turn.transcript,
    unclear: turn.unclear,
    reply: turn.reply,
    endQuestion: turn.endQuestion,
  });

  const tts = await streamGeminiTts({
    text: turn.reply,
    voice: ctx.voice,
    baseUrl: ctx.baseUrl,
    apiKey,
    signal,
    onChunk: (data) => {
      if (!signal?.aborted) emit("audio", { data });
    },
  });

  if (!tts.streamed && !signal?.aborted) {
    emit("local_tts", { text: turn.reply });
  }
  if (!signal?.aborted) {
    emit("done", { endQuestion: turn.endQuestion, modelUsed: tts.modelUsed });
  }
}

/** Sessions past their expiry become EXPIRED and book their full length. Returns how many. */
export async function sweepLiveSessions(now = new Date()): Promise<number> {
  const due = await db.selectFrom("live_sessions").select("id").where("status", "=", "OPEN").where("expires_at", "<=", now).limit(500).execute();
  let n = 0;
  for (const { id } of due) {
    try {
      const closed = await withTransaction((trx, fx) => closeSession(trx, id, "EXPIRED", fx, now));
      if (closed !== null) n++;
    } catch (err) {
      captureError(err, { where: "live.sweep", sessionId: id });
    }
  }
  return n;
}

/**
 * The SDP relay's gate: an OPEN OpenAI session minted with exactly this credential,
 * still inside its connection window, and not yet connected. Returns the session id.
 */
export async function claimRelay(credential: string): Promise<{ sessionId: string; baseUrl: string } | null> {
  const s = await db
    .selectFrom("live_sessions")
    .select(["id", "created_at", "model_id"])
    .where("credential_hash", "=", hashCredential(credential))
    .where("status", "=", "OPEN")
    .where("provider_kind", "=", "OPENAI")
    .where("provider_call_id", "is", null)
    .executeTakeFirst();
  if (!s) return null;
  if (Date.now() - s.created_at.getTime() > config.REALTIME_CONNECT_TTL_SECONDS * 1000) return null;
  // The same base URL the credential was minted on (a provider row may point at a proxy).
  const m = s.model_id ? await findModel(s.model_id) : null;
  return { sessionId: s.id, baseUrl: realtimeBaseUrl("openai", m?.provider.base_url ?? null) };
}

export async function rememberCall(sessionId: string, callId: string): Promise<void> {
  await db.updateTable("live_sessions").set({ provider_call_id: callId.slice(0, 200) }).where("id", "=", sessionId).execute();
}

/** Job: hang up the provider call of a closed session (best effort). */
export async function hangup(sessionId: string): Promise<void> {
  const s = await db.selectFrom("live_sessions").select(["provider_call_id", "model_id"]).where("id", "=", sessionId).executeTakeFirst();
  if (!s?.provider_call_id || !s.model_id) return;
  const m = await findModel(s.model_id);
  if (!m) return;
  const adapter = realtimeAdapter("openai");
  const endpoint = endpointFor(m.provider);
  await adapter.hangup?.(s.provider_call_id, endpoint?.apiKey ?? null, realtimeBaseUrl("openai", m.provider.base_url));
}
