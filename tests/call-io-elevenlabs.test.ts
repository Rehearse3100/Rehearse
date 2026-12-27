/**
 * call-io-elevenlabs.test.ts
 * lib/call-io-elevenlabs.ts, the voice plug, against a mocked speech route and a fake
 * sink: the request (the session and the text, nothing else), the stream's bytes becoming
 * 16-bit samples in the sink as they arrive (a sample split across two chunks included),
 * the speech handle (`sent` on the server's answer, `started` and `finished` from the
 * sink's real playback), stopAll and cancel (the request cancelled, the sink cleared, the
 * speech cut off at once), a speech stopped before any sound, a request that fails, a
 * stream that breaks midway, and two failures in a row reported once as closed. Nothing
 * leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioSink, SinkPlayback, SinkPlaybackEnd, VoicePart } from "@/lib/call-io";
import { createElevenLabsVoice, SINK_CHUNK_SAMPLES, VOICE_FAILURES_BEFORE_CLOSED } from "@/lib/call-io-elevenlabs";

// ── A fake sink ───

type FakePlayback = {
  playback: SinkPlayback;
  written: Int16Array[];
  isEnded: boolean;
  /** The first sound is playing. */
  markStarted: () => void;
  /** Playback has really finished. */
  finishAs: (how: SinkPlaybackEnd) => void;
};

function fakeSink(): { sink: AudioSink; playbacks: FakePlayback[]; clear: ReturnType<typeof vi.fn> } {
  const playbacks: FakePlayback[] = [];
  const clear = vi.fn((): void => {
    for (const fake of playbacks) {
      fake.finishAs("cleared");
    }
  });
  const sink: AudioSink = {
    resume: vi.fn(),
    begin: (): SinkPlayback => {
      let markStarted: () => void = (): void => undefined;
      let finishAs: (how: SinkPlaybackEnd) => void = (): void => undefined;
      const fake: FakePlayback = {
        written: [],
        isEnded: false,
        markStarted: (): void => markStarted(),
        finishAs: (how: SinkPlaybackEnd): void => finishAs(how),
        playback: {
          write: (samples: Int16Array): void => {
            fake.written.push(samples);
          },
          end: (): void => {
            fake.isEnded = true;
          },
          started: new Promise<void>((resolve) => {
            markStarted = resolve;
          }),
          finished: new Promise<SinkPlaybackEnd>((resolve) => {
            finishAs = resolve;
          }),
        },
      };
      playbacks.push(fake);
      return fake.playback;
    },
    clear,
  };
  return { sink, playbacks, clear };
}

// ── The speech route, mocked ───

/** A request the plug made, with what the test answers it by. */
type PendingRequest = {
  url: string;
  init: RequestInit;
  /** The server starts answering with a stream the test feeds. */
  answer: () => { push: (bytes: Uint8Array) => void; close: () => void; fail: () => void };
  /** The server refuses. */
  refuse: (status: number) => void;
};

const requests: PendingRequest[] = [];

const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
  return new Promise<unknown>((resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(new DOMException("The request was cancelled.", "AbortError")));
    requests.push({
      url: String(input),
      init: init ?? {},
      answer: () => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(streamController) {
            controller = streamController;
          },
        });
        // A cancelled request breaks its stream, as fetch does.
        signal?.addEventListener("abort", () => {
          try {
            controller.error(new DOMException("The request was cancelled.", "AbortError"));
          } catch {
            // Already closed.
          }
        });
        resolve({ ok: true, status: 200, body });
        return {
          push: (bytes: Uint8Array): void => controller.enqueue(bytes),
          close: (): void => controller.close(),
          fail: (): void => controller.error(new Error("the stream broke")),
        };
      },
      refuse: (status: number): void => resolve({ ok: false, status, body: null }),
    });
  });
});

/** Samples as the bytes the server sends: 16-bit, little-endian. */
function bytesOf(samples: number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** What a promise has settled with so far. */
function watch<T>(promise: Promise<T>): { state: "pending" | "resolved" | "rejected"; value?: T } {
  const seen: { state: "pending" | "resolved" | "rejected"; value?: T } = { state: "pending" };
  promise.then(
    (value) => {
      seen.state = "resolved";
      seen.value = value;
    },
    () => {
      seen.state = "rejected";
    }
  );
  return seen;
}

type Built = {
  voice: VoicePart;
  sink: ReturnType<typeof fakeSink>;
  call: { session: { attemptId: string; stage: "discovery" | "objections" } | null };
  closed: string[];
};

function build(): Built {
  const sink = fakeSink();
  const call: Built["call"] = { session: { attemptId: "attempt-1", stage: "objections" } };
  const voice = createElevenLabsVoice({ session: () => call.session, sink: sink.sink });
  const closed: string[] = [];
  voice.listen({ closed: (reason) => closed.push(reason) });
  return { voice, sink, call, closed };
}

/** A speech whose request the server refused. */
async function failedSpeech(built: Built): Promise<void> {
  const speech = built.voice.speak("A line that fails.");
  await flush();
  requests[requests.length - 1]?.refuse(502);
  await expect(speech.sent).rejects.toThrow("Speech request failed (502).");
}

/** A speech that played in full. */
async function goodSpeech(built: Built): Promise<void> {
  const speech = built.voice.speak("A line that works.");
  await flush();
  const stream = requests[requests.length - 1]?.answer();
  stream?.push(bytesOf([1, 2]));
  stream?.close();
  await flush();
  built.sink.playbacks[built.sink.playbacks.length - 1]?.finishAs("played");
  await speech.finished;
}

beforeEach(() => {
  requests.length = 0;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── A speech ───

describe("speak", () => {
  it("asks our server for the speech with the session and the text, and nothing else", async () => {
    const built = build();
    built.voice.speak("Thanks for calling.");
    await flush();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("/api/student/call-speech");
    expect(requests[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      attemptId: "attempt-1",
      stage: "objections",
      text: "Thanks for calling.",
    });
    expect(Object.keys((requests[0]?.init.headers ?? {}) as Record<string, string>)).toEqual(["Content-Type"]);
  });

  it("`sent` resolves when the server starts answering; the bytes become samples, a split one included", async () => {
    const built = build();
    const speech = built.voice.speak("Hello.");
    const sent = watch(speech.sent);
    await flush();
    expect(sent.state).toBe("pending");
    expect(built.voice.inFlight()).toBe(1);

    const stream = requests[0]?.answer();
    await flush();
    expect(sent.state).toBe("resolved");

    const bytes = bytesOf([1, -2, 300, -32768, 32767]);
    // The first chunk ends in the middle of the second sample.
    stream?.push(bytes.slice(0, 3));
    stream?.push(bytes.slice(3));
    stream?.close();
    await flush();

    const fake = built.sink.playbacks[0] as FakePlayback;
    expect(fake.written.map((piece) => Array.from(piece))).toEqual([[1, -2, 300, -32768, 32767]]);
    expect(fake.isEnded).toBe(true);
  });

  it("sound reaches the sink while the stream is still coming, in pieces of 100 ms", async () => {
    const built = build();
    built.voice.speak("A longer line.");
    await flush();
    const stream = requests[0]?.answer();
    const fake = built.sink.playbacks[0] as FakePlayback;

    stream?.push(bytesOf(new Array<number>(SINK_CHUNK_SAMPLES - 1).fill(5)));
    await flush();
    expect(fake.written).toHaveLength(0);

    stream?.push(bytesOf(new Array<number>(SINK_CHUNK_SAMPLES + 11).fill(5)));
    await flush();
    // Two full pieces are playing before the stream has ended.
    expect(fake.written.map((piece) => piece.length)).toEqual([SINK_CHUNK_SAMPLES, SINK_CHUNK_SAMPLES]);
    expect(fake.isEnded).toBe(false);

    stream?.close();
    await flush();
    expect(fake.written.map((piece) => piece.length)).toEqual([SINK_CHUNK_SAMPLES, SINK_CHUNK_SAMPLES, 10]);
    expect(fake.written.every((piece) => piece.every((sample) => sample === 5))).toBe(true);
    expect(fake.isEnded).toBe(true);
  });

  it("`started` and `finished` are the sink's real playback: finished only once the sound has played", async () => {
    const built = build();
    const speech = built.voice.speak("Hello.");
    const started = watch(speech.started as Promise<void>);
    const finished = watch(speech.finished);
    await flush();
    const stream = requests[0]?.answer();
    stream?.push(bytesOf([1, 2, 3]));
    stream?.close();
    await flush();
    const fake = built.sink.playbacks[0] as FakePlayback;

    // All the sound has arrived, but it is still playing.
    expect(started.state).toBe("pending");
    expect(finished.state).toBe("pending");
    expect(built.voice.inFlight()).toBe(1);

    fake.markStarted();
    await flush();
    expect(started.state).toBe("resolved");
    expect(finished.state).toBe("pending");

    fake.finishAs("played");
    await flush();
    expect(finished).toEqual({ state: "resolved", value: "played in full" });
    expect(built.voice.inFlight()).toBe(0);
  });

  it("with no session there is nothing to speak in: `sent` rejects and nothing is in flight", async () => {
    const built = build();
    built.call.session = null;
    const speech = built.voice.speak("Hello.");
    await expect(speech.sent).rejects.toThrow("No call session to speak in.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(built.voice.inFlight()).toBe(0);
  });
});

// ── Stopping ───

describe("stopAll and cancel", () => {
  it("stopAll cancels the requests, clears the sink and cuts every speech off at once", async () => {
    const built = build();
    const speech = built.voice.speak("A line that gets cut off.");
    const finished = watch(speech.finished);
    await flush();
    const stream = requests[0]?.answer();
    stream?.push(bytesOf(new Array<number>(SINK_CHUNK_SAMPLES).fill(9)));
    await flush();

    built.voice.stopAll();
    expect(built.voice.inFlight()).toBe(0);
    expect(built.sink.clear).toHaveBeenCalledTimes(1);
    expect((requests[0]?.init.signal as AbortSignal).aborted).toBe(true);
    await flush();
    expect(finished).toEqual({ state: "resolved", value: "cut off" });
    // Being cut off is not a failure.
    expect(built.closed).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("a speech stopped before any sound came went out and was cut off: `sent` resolves, and it is no failure", async () => {
    const built = build();
    for (let i = 0; i < VOICE_FAILURES_BEFORE_CLOSED + 1; i += 1) {
      const speech = built.voice.speak("Stopped before the server answered.");
      const finished = watch(speech.finished);
      await flush();
      built.voice.stopAll();
      await expect(speech.sent).resolves.toBeUndefined();
      await flush();
      expect(finished).toEqual({ state: "resolved", value: "cut off" });
    }
    expect(built.closed).toEqual([]);
    expect(built.voice.inFlight()).toBe(0);
  });

  it("cancel stops its speech the same way, and does nothing once the speech is over", async () => {
    const built = build();
    const speech = built.voice.speak("Hello.");
    const finished = watch(speech.finished);
    await flush();
    requests[0]?.answer();
    await flush();

    speech.cancel();
    await flush();
    expect(finished).toEqual({ state: "resolved", value: "cut off" });
    expect(built.sink.clear).toHaveBeenCalledTimes(1);
    expect((requests[0]?.init.signal as AbortSignal).aborted).toBe(true);

    speech.cancel();
    expect(built.sink.clear).toHaveBeenCalledTimes(1);
  });
});

// ── Failures ───

describe("a speech that fails", () => {
  it("a refused request rejects `sent`; the speech is not in flight and has no end to report", async () => {
    const built = build();
    const speech = built.voice.speak("A line that fails.");
    const finished = watch(speech.finished);
    await flush();
    requests[0]?.refuse(502);
    await expect(speech.sent).rejects.toThrow("Speech request failed (502).");
    await flush();
    expect(built.voice.inFlight()).toBe(0);
    expect(finished.state).toBe("pending");
    // The sink's playback is closed, with nothing in it.
    expect(built.sink.playbacks[0]?.isEnded).toBe(true);
    expect(built.sink.playbacks[0]?.written).toEqual([]);
    expect(built.closed).toEqual([]);
  });

  it("a stream that breaks midway plays what arrived, then finishes", async () => {
    const built = build();
    const speech = built.voice.speak("A line that breaks.");
    const finished = watch(speech.finished);
    await flush();
    const stream = requests[0]?.answer();
    stream?.push(bytesOf(new Array<number>(SINK_CHUNK_SAMPLES).fill(3)));
    await flush();
    stream?.fail();
    await flush();

    const fake = built.sink.playbacks[0] as FakePlayback;
    expect(fake.written).toHaveLength(1);
    expect(fake.isEnded).toBe(true);
    expect(finished.state).toBe("pending");
    fake.finishAs("played");
    await flush();
    expect(finished).toEqual({ state: "resolved", value: "cut short" });
    expect(built.closed).toEqual([]);
  });

  it(`${VOICE_FAILURES_BEFORE_CLOSED} failed speeches in a row are reported once as closed; one that works resets the count`, async () => {
    const built = build();
    await failedSpeech(built);
    expect(built.closed).toEqual([]);
    await goodSpeech(built);
    await failedSpeech(built);
    expect(built.closed).toEqual([]);

    await failedSpeech(built);
    expect(built.closed).toEqual(["voice connection lost"]);
  });
});
