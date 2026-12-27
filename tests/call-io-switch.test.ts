/**
 * call-io-switch.test.ts
 * The tester's choice of call I/O travelling down the hooks: hooks/useTempoCallSession.ts
 * hands its callIOProvider to hooks/useSimulationVoiceSession.ts, which builds its call
 * I/O on it (createCallIO's second argument); with none given, the voice hook names no
 * provider and the live call's own is used. React's hooks are replaced by a small
 * synchronous stand-in (one render), and the provider module, the audio context, the
 * Avatar wait and the window's event listeners are mocked. Nothing leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTempoCallSession, type TempoCallSessionOptions } from "@/hooks/useTempoCallSession";
import { createCallIO } from "@/lib/call-io-provider";

// ── A one-render stand-in for React's hooks ───

const hooks = vi.hoisted(() => ({ values: [] as unknown[], index: 0 }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const runEffect = (effect: () => unknown): void => {
    hooks.index += 1;
    effect();
  };
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = hooks.index++;
      if (!(slot in hooks.values)) {
        hooks.values[slot] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      return [hooks.values[slot], (): void => undefined];
    },
    useRef: (initial: unknown) => {
      const slot = hooks.index++;
      if (!(slot in hooks.values)) {
        hooks.values[slot] = { current: initial };
      }
      return hooks.values[slot];
    },
    useCallback: (fn: unknown) => fn,
    useEffect: runEffect,
    useLayoutEffect: runEffect,
  };
});

// ── The provider module, watched ───

vi.mock("@/lib/call-io-provider", () => ({
  CALL_IO_PROVIDER: "anam",
  CALL_IO_PROVIDERS: ["anam", "split"],
  createCallIO: vi.fn(() => ({
    hearing: { start: async (): Promise<void> => undefined, replaceInput: vi.fn(), setMuted: vi.fn(), stop: vi.fn() },
    voice: { speak: vi.fn(), stopAll: vi.fn(), inFlight: (): number => 0 },
    face: {
      prepare: vi.fn(),
      isMounted: (): boolean => false,
      isReady: (): boolean => false,
      waitUntilReady: async (): Promise<boolean> => false,
      resumePlayback: vi.fn(),
      end: async (): Promise<void> => undefined,
      missingSessionMessage: (): string => "missing",
      notReadyMessage: (): string => "not ready",
    },
    listen: (): (() => void) => (): void => undefined,
  })),
}));

vi.mock("@/lib/audio-playback", () => ({ resumePlaybackContext: async (): Promise<void> => undefined }));

// No face on the page in this test: the connect step ends with the session's error.
vi.mock("@/lib/call-media", () => ({
  waitForAvatarReady: async (): Promise<null> => null,
  hasLiveVideoTrack: (): boolean => false,
}));

const AUDIO_STREAM = { getAudioTracks: () => [{}], getTracks: () => [] } as unknown as MediaStream;

function options(callIOProvider?: "anam" | "split"): TempoCallSessionOptions<"dana"> {
  return {
    persona: "tempo_discovery",
    anamStage: "discovery",
    personaRole: "dana",
    connectErrorMessage: "Could not connect to Dana Reyes. Reload and try again.",
    attemptId: "attempt-1",
    ...(callIOProvider ? { callIOProvider } : {}),
    audioStream: AUDIO_STREAM,
    videoStream: null,
    onActive: vi.fn(),
    onError: vi.fn(),
    onSecondsChange: vi.fn(),
    onTranscriptChange: vi.fn(),
    onEnded: vi.fn(),
  };
}

/** One render of the call session's hook, and through it of the voice hook. */
async function render(sessionOptions: TempoCallSessionOptions<"dana">): Promise<void> {
  hooks.values = [];
  hooks.index = 0;
  useTempoCallSession(sessionOptions);
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.mocked(createCallIO).mockClear();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the call I/O provider through the hooks", () => {
  it("the call session's provider is the one the voice hook builds its call I/O on", async () => {
    await render(options("split"));
    expect(createCallIO).toHaveBeenCalledTimes(1);
    const [host, provider] = vi.mocked(createCallIO).mock.calls[0] ?? [];
    expect(provider).toBe("split");
    expect(Object.keys(host ?? {}).sort()).toEqual(["isActive", "surface"]);
    // The session is still set on the face, as for the live call.
    const io = vi.mocked(createCallIO).mock.results[0]?.value as { face: { prepare: ReturnType<typeof vi.fn> } };
    expect(io.face.prepare).toHaveBeenCalledWith({ attemptId: "attempt-1", stage: "discovery" });
  });

  it("with none given, the voice hook names no provider: the live call's own is used", async () => {
    await render(options());
    expect(createCallIO).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createCallIO).mock.calls[0]?.[1]).toBeUndefined();
  });

  it("\"anam\" given is passed on as it is", async () => {
    await render(options("anam"));
    expect(vi.mocked(createCallIO).mock.calls[0]?.[1]).toBe("anam");
  });
});
