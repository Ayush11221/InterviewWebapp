import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@open-conversation/ui";
import type { Interview, LiveSessionGrant } from "@open-conversation/types";
import { session } from "@/lib/session";
import { me } from "../fixtures";

const mockStartLive = vi.fn<() => Promise<LiveSessionGrant>>();
const mockConnect = vi.fn();
const mockSetMuted = vi.fn();
const mockClose = vi.fn();
const mockSendText = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/room/iv_1",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/auth", () => ({
  useAuth: () => ({ status: "signed-in", isAdmin: false }),
}));

vi.mock("@/lib/api", () => ({
  api: () => ({
    meta: {
      get: vi.fn(async () => ({
        interviewerName: "Avani",
        features: { resumeUpload: true, jobDescription: true, codeQuestions: true, proctoring: false, sharing: true, pdfExport: true },
      })),
    },
    interviews: {
      get: vi.fn(async (): Promise<Interview> => ({
        id: "iv_1",
        title: "Backend Engineer",
        source: "JOB_DESCRIPTION",
        status: "READY",
        company: "Acme",
        role: "Backend Engineer",
        domain: "Engineering",
        overallScore: null,
        questionCount: 1,
        answeredCount: 0,
        createdAt: "2026-12-07T08:00:00Z",
        completedAt: null,
        summary: "Test interview",
        plan: [{ name: "Intro", focus: "Background", description: "", questions: [{ text: "Introduce yourself.", code: false, language: null }] }],
        planError: null,
        proctoring: false,
        position: { round: 0, question: 0 },
        editable: true,
        realtimeModel: null,
        answers: [],
      })),
      startLive: mockStartLive,
      endLive: vi.fn(async () => ({})),
      answer: vi.fn(async () => ({})),
      complete: vi.fn(async () => ({})),
    },
  }),
}));

vi.mock("@/lib/realtime", () => ({
  transportFor: vi.fn(async () => ({
    connect: mockConnect,
    sendText: mockSendText,
    setMuted: mockSetMuted,
    close: mockClose,
  })),
}));

import { RoomView } from "@/components/room/room-view";

describe("RoomView regression tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    session.apply({ accessToken: "tok", expiresIn: 900, user: me });
    mockStartLive.mockResolvedValue({
      id: "ls_1",
      provider: "gemini",
      model: "gemini-2.5-flash-native-audio-preview-12-2025",
      voice: "Aoede",
      credential: "auth_tokens/test",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      connectUrl: null,
      maxSeconds: 600,
      question: { round: 0, index: 0, text: "Introduce yourself.", code: false, language: null },
    });
    mockConnect.mockResolvedValue(undefined);
  });

  afterEach(() => {
    session.clear();
    vi.unstubAllGlobals();
  });

  it("passes the captured MediaStream directly to transport.connect on question 1", async () => {
    const fakeTrack = { stop: vi.fn(), kind: "audio" };
    const fakeStream = { getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] } as unknown as MediaStream;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => fakeStream),
        enumerateDevices: vi.fn(async () => []),
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RoomView id="iv_1" />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const joinBtn = await screen.findByTestId("join-interview");
    await userEvent.click(joinBtn);

    await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1));
    const connectOpts = mockConnect.mock.calls[0]![0] as { mic: MediaStream | null };
    expect(connectOpts.mic).toBe(fakeStream);
  });
});
