/**
 * call-io-voice-only.test.ts
 * lib/call-io-voice-only.ts with a fake AudioContext: the speakers as a sink (each piece
 * queued right after the one before it, at 16 kHz; `started` on the first sound;
 * `finished` only when the last piece has really played; clear() stopping everything at
 * once; a later speech waiting its turn) and the face part of a call with no avatar (there
 * once the placeholder is on the page, nothing to connect, resumePlayback letting the
 * speakers play). Timers are fake; nothing leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SinkPlaybackEnd } from "@/lib/call-io";
import { createSpeakerSink, createVoiceOnlyFace, SINK_SAMPLE_RATE, type SpeakerContext } from "@/lib/call-io-voice-only";

// ── A fake AudioContext ───

type FakeBuffer = { length: number; sampleRate: number; data: Float32Array; getChannelData: () => Float32Array };

type FakeSource = {
  buffer: FakeBuffer | null;
  onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
};

type FakeContext = {
  currentTime: number;
  state: string;
  destination: object;
  resume: ReturnType<typeof vi.fn>;
  sources: FakeSource[];
  createBuffer: (channels: number, length: number, sampleRate: number) => FakeBuffer;
  createBufferSource: () => FakeSource;
};

function fakeContext(): FakeContext {
  const context: FakeContext = {
    currentTime: 0,
    state: "running",
    destination: { name: "speakers" },
    resume: vi.fn(async (): Promise<void> => undefined),
    sources: [],
    createBuffer: (_channels: number, length: number, sampleRate: number): FakeBuffer => {
      const data = new Float32Array(length);
      return { length, sampleRate, data, getChannelData: (): Float32Array => data };
    },
    createBufferSource: (): FakeSource => {
      const source: FakeSource = { buffer: null, onended: null, connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
      context.sources.push(source);
      return source;
    },
  };
  return context;
}

function build(): { context: FakeContext; sink: ReturnType<typeof createSpeakerSink> } {
  const context = fakeContext();
  const sink = createSpeakerSink(() => context as unknown as SpeakerContext);
  return { context, sink };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

/** What a promise has resolved with so far (undefined: not yet). */
function watch<T>(promise: Promise<T>): { value: T | "resolved" | undefined } {
  const seen: { value: T | "resolved" | undefined } = { value: undefined };
  void promise.then((value) => {
    seen.value = value === undefined ? "resolved" : value;
  });
  return seen;
}

/** A piece of `ms` milliseconds of sound. */
const piece = (ms: number, sample = 16_384): Int16Array => new Int16Array((SINK_SAMPLE_RATE * ms) / 1000).fill(sample);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// ── The speakers ───

describe("the speakers as a sink", () => {
  it("a piece plays at 16 kHz, scaled to -1..1, into the speakers, now", () => {
    const { context, sink } = build();
    context.currentTime = 2;
    const playback = sink.begin();
    playback.write(new Int16Array([-32_768, 0, 16_384]));

    expect(context.sources).toHaveLength(1);
    const source = context.sources[0] as FakeSource;
    expect(source.buffer?.sampleRate).toBe(16_000);
    expect(Array.from(source.buffer?.data ?? [])).toEqual([-1, 0, 0.5]);
    expect(source.connect).toHaveBeenCalledWith(context.destination);
    expect(source.start).toHaveBeenCalledWith(2);
  });

  it("each piece is queued right after the one before it", () => {
    const { context, sink } = build();
    const playback = sink.begin();
    playback.write(piece(100));
    playback.write(piece(50));
    playback.write(piece(100));
    expect(context.sources.map((source) => source.start.mock.calls[0]?.[0])).toEqual([0, 0.1, 0.15000000000000002]);
    // An empty piece is nothing.
    playback.write(new Int16Array(0));
    expect(context.sources).toHaveLength(3);
  });

  it("`started` resolves with the first sound", async () => {
    const { sink } = build();
    const playback = sink.begin();
    const started = watch(playback.started);
    await flush();
    expect(started.value).toBeUndefined();
    playback.write(piece(100));
    await flush();
    expect(started.value).toBe("resolved");
  });

  it("`finished` resolves only when the last piece has really played, after end()", async () => {
    const { context, sink } = build();
    const playback = sink.begin();
    const finished = watch<SinkPlaybackEnd>(playback.finished);
    playback.write(piece(100));
    playback.write(piece(100));

    // The first piece has played; more may come.
    context.sources[0]?.onended?.();
    await flush();
    expect(finished.value).toBeUndefined();

    // No more will come, but the last piece is still playing.
    playback.end();
    await flush();
    expect(finished.value).toBeUndefined();

    context.sources[1]?.onended?.();
    await flush();
    expect(finished.value).toBe("played");
  });

  it("end() with everything already played, or nothing written, finishes at once", async () => {
    const { context, sink } = build();
    const played = sink.begin();
    const playedFinished = watch<SinkPlaybackEnd>(played.finished);
    played.write(piece(100));
    context.sources[0]?.onended?.();
    played.end();
    await flush();
    expect(playedFinished.value).toBe("played");

    const empty = sink.begin();
    const emptyFinished = watch<SinkPlaybackEnd>(empty.finished);
    empty.end();
    await flush();
    expect(emptyFinished.value).toBe("played");
  });

  it("clear() stops every queued piece at once and finishes the playback as cleared", async () => {
    const { context, sink } = build();
    const playback = sink.begin();
    const finished = watch<SinkPlaybackEnd>(playback.finished);
    playback.write(piece(100));
    playback.write(piece(100));

    sink.clear();
    expect(context.sources.every((source) => source.stop.mock.calls.length === 1)).toBe(true);
    await flush();
    expect(finished.value).toBe("cleared");

    // Nothing more plays for a cleared speech, and its pieces ending changes nothing.
    playback.write(piece(100));
    playback.end();
    expect(context.sources).toHaveLength(2);
    expect(context.sources.every((source) => source.onended === null)).toBe(true);
  });

  it("after a clear the next speech starts now, not after the sound that was dropped", () => {
    const { context, sink } = build();
    sink.begin().write(piece(1000));
    sink.clear();
    context.currentTime = 0.2;
    sink.begin().write(piece(100));
    expect(context.sources[1]?.start).toHaveBeenCalledWith(0.2);
  });

  it("a later speech waits its turn behind one still playing, and starts when its first sound does", async () => {
    const { context, sink } = build();
    const first = sink.begin();
    first.write(piece(300));
    const second = sink.begin();
    const started = watch(second.started);
    second.write(piece(100));
    expect(context.sources[1]?.start).toHaveBeenCalledWith(0.3);

    await vi.advanceTimersByTimeAsync(299);
    expect(started.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(started.value).toBe("resolved");
  });

  it("resume() resumes a suspended context, and leaves a running one alone", () => {
    const { context, sink } = build();
    sink.resume();
    expect(context.resume).not.toHaveBeenCalled();
    context.state = "suspended";
    sink.resume();
    expect(context.resume).toHaveBeenCalledTimes(1);
  });
});

// ── The face part with no avatar ───

describe("the face part of a call with no avatar", () => {
  it("is there once the placeholder is on the page, with nothing to connect", async () => {
    const surface = { current: null as unknown };
    const sink = { resume: vi.fn(), begin: vi.fn(), clear: vi.fn() };
    const face = createVoiceOnlyFace({ surface: surface as never, isActive: () => true }, sink);

    expect(face.isMounted()).toBe(false);
    expect(face.isReady()).toBe(false);
    expect(await face.waitUntilReady()).toBe(false);

    surface.current = { waitForMediaElements: async () => true };
    expect(face.isMounted()).toBe(true);
    expect(face.isReady()).toBe(true);
    expect(await face.waitUntilReady()).toBe(true);

    face.prepare({ attemptId: "attempt-1", stage: "discovery" });
    await expect(face.end()).resolves.toBeUndefined();
    expect(face.missingSessionMessage()).toBe("Missing attempt ID or stage for the call.");
    expect(face.notReadyMessage()).toBe("The call screen is not ready. Reload and try again.");
    expect(face.audioSink).toBeUndefined();
    // It has no connection of its own to lose.
    expect(typeof face.listen({ connectionClosed: () => undefined })).toBe("function");
  });

  it("resumePlayback lets the speakers play", () => {
    const sink = { resume: vi.fn(), begin: vi.fn(), clear: vi.fn() };
    const face = createVoiceOnlyFace({ surface: { current: null } as never, isActive: () => true }, sink);
    face.resumePlayback();
    expect(sink.resume).toHaveBeenCalledTimes(1);
  });
});
