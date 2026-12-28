/**
 * call-io-split.test.ts
 * The tester-only "split" call I/O as lib/call-io-provider.ts builds it, and the server's
 * decision to use it (testCallIOProvider in lib/tempo-test-bypass.ts): the separate plugs
 * only when the bypass is on and the address asks for them; the live call's provider still
 * "anam" and still built through Anam's builder; the split call I/O built without it, with
 * no avatar to connect; and the session the hook gives the face reaching the voice's and
 * the hearing's requests, with the voice's sound played through the speakers. The Avatar
 * module, the Anam SDK's MessageRole, the shared AudioContext and fetch are mocked; nothing
 * leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAnamCallIO } from "@/lib/call-io-anam";
import { CALL_IO_PROVIDER, CALL_IO_PROVIDERS, createCallIO, wakeCallIO } from "@/lib/call-io-provider";
import { testCallIOProvider } from "@/lib/tempo-test-bypass";

// ── Avatar module, SDK and AudioContext mocks ───

vi.mock("@/components/Avatar", () => ({
  getAvatarInitError: (): string | null => null,
  setAvatarSessionConfig: (): void => undefined,
  setAvatarVoiceCallbacks: (): void => undefined,
}));

vi.mock("@anam-ai/js-sdk", () => ({ MessageRole: { USER: "user", PERSONA: "persona" } }));

// The real builder, watched: the split call I/O must not go through it.
vi.mock("@/lib/call-io-anam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/call-io-anam")>();
  return { ...actual, createAnamCallIO: vi.fn(actual.createAnamCallIO) };
});

const audio = vi.hoisted(() => ({
  state: "running",
  resume: null as null | (() => Promise<void>),
  sourcesStarted: 0,
}));

vi.mock("@/lib/audio-playback", () => ({
  resumePlaybackContext: async (): Promise<void> => undefined,
  getPlaybackContext: (): unknown => ({
    currentTime: 0,
    get state(): string {
      return audio.state;
    },
    destination: {},
    resume: async (): Promise<void> => audio.resume?.(),
    createBuffer: (_channels: number, length: number): unknown => {
      const data = new Float32Array(length);
      return { getChannelData: (): Float32Array => data };
    },
    createBufferSource: (): unknown => ({
      buffer: null,
      onended: null,
      connect: (): void => undefined,
      start: (): void => {
        audio.sourcesStarted += 1;
      },
      stop: (): void => undefined,
    }),
  }),
}));

const fetchMock = vi.fn();

type Sent = { url: string; body: Record<string, unknown> };
const sent = (): Sent[] =>
  fetchMock.mock.calls.map(([input, init]) => ({
    url: String(input),
    body: JSON.parse(String((init as RequestInit | undefined)?.body ?? "{}")) as Record<string, unknown>,
  }));

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function host(): { surface: { current: unknown }; isActive: () => boolean } {
  return { surface: { current: null }, isActive: (): boolean => true };
}

beforeEach(() => {
  audio.state = "running";
  audio.resume = null;
  audio.sourcesStarted = 0;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(createAnamCallIO).mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── The server's decision ───

describe("testCallIOProvider", () => {
  it("the separate plugs only when the bypass is on and the address asks for them", () => {
    expect(testCallIOProvider(true, "split")).toBe("split");
    expect(testCallIOProvider(true, " split ")).toBe("split");
    // The same call with the avatar's face.
    expect(testCallIOProvider(true, "split-face")).toBe("split-face");
    expect(testCallIOProvider(true, " split-face ")).toBe("split-face");
  });

  it("the live call's own provider otherwise, whatever the address says", () => {
    for (const requested of ["split", " split ", "split-face", "anam", "SPLIT", "", "deepgram", undefined]) {
      expect(testCallIOProvider(false, requested), String(requested)).toBe("anam");
    }
    for (const requested of ["anam", "SPLIT", "", "deepgram", "split,anam", "split-faces", "face", "atmee", undefined]) {
      expect(testCallIOProvider(true, requested), String(requested)).toBe("anam");
    }
  });
});

// ── The provider ───

describe("the provider", () => {
  it("the live call stays on \"anam\"; \"split\" and \"split-face\" are the other providers there are", () => {
    expect(CALL_IO_PROVIDER).toBe("anam");
    expect(CALL_IO_PROVIDERS).toEqual(["anam", "split", "split-face"]);
  });

  it("with no provider given, or \"anam\", the call I/O is built through Anam's builder", () => {
    const first = host();
    createCallIO(first as never);
    const second = host();
    createCallIO(second as never, "anam");
    expect(createAnamCallIO).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createAnamCallIO).mock.calls.map((call) => call[0])).toEqual([first, second]);
  });

  it("\"split\" is built without Anam: three parts composed, and a face with nothing to connect", async () => {
    const callHost = host();
    const io = createCallIO(callHost as never, "split");
    expect(createAnamCallIO).not.toHaveBeenCalled();
    expect(Object.keys(io).sort()).toEqual(["face", "hearing", "listen", "voice"]);

    // The face is there once the call screen's placeholder is on the page.
    expect(io.face.isMounted()).toBe(false);
    callHost.surface.current = {};
    expect(io.face.isMounted()).toBe(true);
    expect(await io.face.waitUntilReady()).toBe(true);
    expect(io.face.missingSessionMessage()).not.toMatch(/anam/i);
    expect(io.face.notReadyMessage()).not.toMatch(/anam/i);
  });

  it("face.resumePlayback lets the speakers play", () => {
    const io = createCallIO(host() as never, "split");
    audio.state = "suspended";
    audio.resume = vi.fn(async (): Promise<void> => undefined);
    io.face.resumePlayback();
    expect(audio.resume).toHaveBeenCalledTimes(1);
  });
});

// ── The session ───

describe("the split call I/O's session", () => {
  it("before the hook has set one, there is nothing to speak or hear in", async () => {
    const io = createCallIO(host() as never, "split");
    await expect(io.voice.speak("Hello.").sent).rejects.toThrow("No call session to speak in.");
    await expect(io.hearing.start({} as MediaStream)).rejects.toThrow("Could not connect the call's hearing.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the session given to the face is the one the voice and the hearing ask our server for", async () => {
    const io = createCallIO(host() as never, "split");
    io.face.prepare({ attemptId: "attempt-7", stage: "objections" });

    // The voice: the speech route, and its sound out of the speakers.
    const sound = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3_200).fill(1));
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(sound, { status: 200 }));
    await io.voice.speak("Go on.").sent;
    await flush();
    expect(sent()[0]).toEqual({
      url: "/api/student/call-speech",
      body: { attemptId: "attempt-7", stage: "objections", text: "Go on." },
    });
    expect(audio.sourcesStarted).toBe(1);

    // The hearing: the pass route (refused here, which is enough to see what it asked).
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "Not found." }), { status: 404 }));
    await expect(io.hearing.start({} as MediaStream)).rejects.toThrow("Could not connect the call's hearing.");
    expect(sent()[1]).toEqual({
      url: "/api/student/call-hearing-pass",
      body: { attemptId: "attempt-7", stage: "objections" },
    });
  });

  it("a later session replaces the first", async () => {
    const io = createCallIO(host() as never, "split");
    io.face.prepare({ attemptId: "attempt-7", stage: "objections" });
    io.face.prepare({ attemptId: "attempt-8", stage: "discovery" });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 502 }));
    await expect(io.voice.speak("Hi.").sent).rejects.toThrow("Speech request failed (502).");
    expect(sent()[0]?.body).toEqual({ attemptId: "attempt-8", stage: "discovery", text: "Hi." });
  });
});

// ── The split call with a face ───

describe("the \"split-face\" provider", () => {
  it("is built without Anam, with the avatar's face: not ready until its room is joined", () => {
    const callHost = host();
    const io = createCallIO(callHost as never, "split-face");
    expect(createAnamCallIO).not.toHaveBeenCalled();
    expect(Object.keys(io).sort()).toEqual(["face", "hearing", "listen", "voice"]);

    callHost.surface.current = {};
    expect(io.face.isMounted()).toBe(true);
    expect(io.face.isReady()).toBe(false);
    expect(io.face.notReadyMessage()).toBe("The avatar is still waking up. Wait a minute, then join again.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the voice's sound goes to the face's own sink, never to the speakers", async () => {
    const io = createCallIO(host() as never, "split-face");
    io.face.prepare({ attemptId: "attempt-9", stage: "discovery" });
    const sound = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3_200).fill(1));
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(sound, { status: 200 }));
    await io.voice.speak("Go on.").sent;
    await flush();
    // The voice still asks our server with the session the face was given.
    expect(sent()[0]).toEqual({
      url: "/api/student/call-speech",
      body: { attemptId: "attempt-9", stage: "discovery", text: "Go on." },
    });
    expect(audio.sourcesStarted).toBe(0);
  });
});

// ── Waking in the lobby ───

describe("wakeCallIO", () => {
  it("\"split-face\" asks our server for the avatar's session while the student is in the lobby", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ roomUrl: "wss://room.example", roomToken: "room-token" }), { status: 200 }));
    wakeCallIO("split-face", { attemptId: "attempt-wake-1", stage: "objections" });
    await flush();
    expect(sent()).toEqual([
      { url: "/api/student/call-face-session", body: { attemptId: "attempt-wake-1", stage: "objections" } },
    ]);
    // Asked once per attempt and stage, however often the lobby shows.
    wakeCallIO("split-face", { attemptId: "attempt-wake-1", stage: "objections" });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the live call's provider and the voice-only call have nothing to wake", async () => {
    for (const provider of ["anam", "split", undefined] as const) {
      wakeCallIO(provider, { attemptId: "attempt-wake-2", stage: "discovery" });
    }
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
