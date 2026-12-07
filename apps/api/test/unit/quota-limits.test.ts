import { describe, expect, test } from "vitest";
import type { Executor } from "../../src/db/kysely";
import { loadConfig } from "../../src/core/config";
import { assertInterviewLeft, limitsFor, voiceSecondsAllowed } from "../../src/services/quota.service";

function mockExecutor(row: Record<string, unknown>, usedRow: { interviews: number; voice_seconds: number }): Executor {
  const makeQuery = () => {
    let isUsage = false;
    const chain = {
      leftJoin: () => chain,
      select: (cols: unknown) => {
        if (Array.isArray(cols) && cols.length === 2) isUsage = true;
        return chain;
      },
      where: () => chain,
      executeTakeFirst: async () => (isUsage ? usedRow : row),
    };
    return {
      selectFrom: (table: string) => {
        isUsage = table === "usage_daily";
        return chain;
      },
    };
  };
  return makeQuery() as unknown as Executor;
}

describe("unlimited quota defaults & config bounds", () => {
  test("MAX_RESUME_MB defaults to 25 MB and allows up to 50 MB", () => {
    expect(loadConfig({}).MAX_RESUME_MB).toBe(25);
    expect(loadConfig({ MAX_RESUME_MB: "50" }).MAX_RESUME_MB).toBe(50);
  });

  test("unlimited default tier permits high interview and voice usage with 120m fallback session", async () => {
    const exec = mockExecutor(
      {
        tier_id: null,
        t_interviews: null,
        t_minutes: null,
        t_session: null,
        d_interviews: null,
        d_minutes: null,
        d_session: null,
        o_user: null,
        o_interviews: null,
        o_minutes: null,
      },
      { interviews: 500, voice_seconds: 100_000 },
    );

    const limits = await limitsFor("u1", exec);
    expect(limits).toEqual({
      monthlyInterviews: null,
      monthlyVoiceMinutes: null,
      maxSessionMinutes: 120,
    });
    await expect(assertInterviewLeft("u1", exec)).resolves.toBeUndefined();
    await expect(voiceSecondsAllowed("u1", exec)).resolves.toBe(7200);
  });
});
