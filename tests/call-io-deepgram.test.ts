/**
 * call-io-deepgram.test.ts
 * lib/call-io-deepgram.ts, the hearing plug, against a fake WebSocket, a mocked microphone
 * capture and a mocked pass route: the pass asked for the call's session and used once as
 * the stream's sub-protocol (never in its address), the stream's settings, frames sent as
 * they come, the turn events (a start of turn, the words so far, and an end of turn that
 * becomes exactly one utterance), nothing reported while the call isn't active, mute, a
 * dropped stream that comes back on a new pass, one that doesn't (reported once), a fatal
 * error message, stop, and a start that fails. Timers are fake; nothing leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HearingPart } from "@/lib/call-io";
import { createDeepgramHearing, FLUX_SETTINGS, HEARING_RECONNECT_DELAYS_MS } from "@/lib/call-io-deepgram";

// ── The microphone capture, mocked ───

type FakeCapture = {
  micStream: unknown;
  onFrame: (frame: Int16Array) => void;
  startedMuted: boolean;
  setMuted: ReturnType<typeof vi.fn>;
  replaceInput: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
};

const mic = vi.hoisted(() => ({ captures: [] as FakeCapture[] }));

vi.mock("@/lib/call-io-mic", () => ({
  MIC_SAMPLE_RATE: 16_000,
  startMicCapture: async (micStream: unknown, onFrame: (frame: Int16Array) => void, isMuted: boolean) => {
    const capture: FakeCapture = {
      micStream,
      onFrame,
      startedMuted: isMuted,
      setMuted: vi.fn(),
      replaceInput: vi.fn(),
      stop: vi.fn(),
    };
    mic.captures.push(capture);
    return capture;
  },
}));

// ── A fake WebSocket ───

class FakeSocket {
  static instances: FakeSocket[] = [];
  /** What a new socket does by itself: open, fail, or wait for the test. */
  static behaviour: "open" | "fail" | "wait" = "open";

  readyState = 0;
  binaryType = "";
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols: string[]
  ) {
    FakeSocket.instances.push(this);
    if (FakeSocket.behaviour === "open") {
      void Promise.resolve().then(() => this.open());
    } else if (FakeSocket.behaviour === "fail") {
      void Promise.resolve().then(() => this.fail());
    }
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  fail(): void {
    this.readyState = 3;
    this.onerror?.();
    this.onclose?.();
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  /** A message from the server. */
  message(body: unknown): void {
    this.onmessage?.({ data: typeof body === "string" ? body : JSON.stringify(body) });
  }

  /** The connection drops. */
  drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

const sockets = (): FakeSocket[] => FakeSocket.instances;
const lastSocket = (): FakeSocket => FakeSocket.instances[FakeSocket.instances.length - 1] as FakeSocket;

// ── The pass route, mocked ───

/** The status of the next pass requests (200 by default). */
let passStatus = 200;
const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
  const count = fetchMock.mock.calls.length;
  return {
    ok: passStatus === 200,
    status: passStatus,
    json: async () => (passStatus === 200 ? { token: `pass-${count}`, expiresInSeconds: 30 } : { error: "Not found." }),
  };
});

const STREAM = { id: "mic-1" } as unknown as MediaStream;

type Built = {
  hearing: HearingPart;
  call: { isActive: boolean; session: { attemptId: string; stage: "discovery" | "objections" } | null };
  heard: { events: string[]; soFar: string[]; utterances: string[]; closed: string[] };
};

function build(): Built {
  const call: Built["call"] = { isActive: true, session: { attemptId: "attempt-1", stage: "discovery" } };
  const hearing = createDeepgramHearing({ session: () => call.session, isActive: () => call.isActive });
  const heard: Built["heard"] = { events: [], soFar: [], utterances: [], closed: [] };
  hearing.listen({
    speechStarted: () => heard.events.push("speechStarted"),
    speechEnded: () => heard.events.push("speechEnded"),
    utterance: (text) => heard.utterances.push(text),
    heardSoFar: (text) => heard.soFar.push(text),
    closed: (reason) => heard.closed.push(reason),
  });
  return { hearing, call, heard };
}

/** Lets promises settle and timers up to `ms` run. */
async function advance(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

const turn = (event: string, transcript = ""): Record<string, unknown> => ({ type: "TurnInfo", event, transcript, turn_index: 0 });

beforeEach(() => {
  vi.useFakeTimers();
  mic.captures = [];
  FakeSocket.instances = [];
  FakeSocket.behaviour = "open";
  passStatus = 200;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── Starting ───

describe("start", () => {
  it("asks our server for a pass for the session, and opens the stream with it as the sub-protocol", async () => {
    const { hearing } = build();
    await hearing.start(STREAM);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/student/call-hearing-pass");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ attemptId: "attempt-1", stage: "discovery" });

    expect(sockets()).toHaveLength(1);
    const socket = lastSocket();
    expect(socket.protocols).toEqual(["bearer", "pass-1"]);
    // The pass is not in the address.
    expect(socket.url).not.toContain("pass-1");
    const address = new URL(socket.url);
    expect(`${address.protocol}//${address.host}${address.pathname}`).toBe("wss://api.deepgram.com/v2/listen");
    expect(Object.fromEntries(address.searchParams)).toEqual({
      model: FLUX_SETTINGS.model,
      encoding: "linear16",
      sample_rate: "16000",
      eot_threshold: String(FLUX_SETTINGS.eot_threshold),
      eot_timeout_ms: String(FLUX_SETTINGS.eot_timeout_ms),
    });
    // The eager end of turn stays off.
    expect(address.searchParams.has("eager_eot_threshold")).toBe(false);

    expect(mic.captures).toHaveLength(1);
    expect(mic.captures[0]?.micStream).toBe(STREAM);
  });

  it("frames go out as they come, as binary messages, and are dropped while no stream is open", async () => {
    const { hearing } = build();
    await hearing.start(STREAM);
    const frame = new Int16Array([1, -2, 3]);
    mic.captures[0]?.onFrame(frame);
    expect(lastSocket().sent).toEqual([frame]);

    lastSocket().readyState = 3;
    mic.captures[0]?.onFrame(new Int16Array([4]));
    expect(lastSocket().sent).toEqual([frame]);
  });

  it("a start that can't get a pass, or can't open the stream, rejects with a message for the student and leaves nothing running", async () => {
    passStatus = 404;
    const first = build();
    await expect(first.hearing.start(STREAM)).rejects.toThrow("Could not connect the call's hearing. Reload and try again.");
    expect(sockets()).toHaveLength(0);
    expect(mic.captures).toHaveLength(0);

    passStatus = 200;
    FakeSocket.behaviour = "fail";
    const second = build();
    await expect(second.hearing.start(STREAM)).rejects.toThrow("Could not connect the call's hearing.");
    expect(mic.captures).toHaveLength(0);
    await advance(10_000);
    // No retries after a failed start: that is the hook's "could not start" path.
    expect(sockets()).toHaveLength(1);
    expect(second.heard.closed).toEqual([]);
  });

  it("with no session there is nothing to ask a pass for", async () => {
    const built = build();
    built.call.session = null;
    await expect(built.hearing.start(STREAM)).rejects.toThrow("Could not connect the call's hearing.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── Turn events ───

describe("turn events", () => {
  it("a start of turn, the words so far, and an end of turn that becomes exactly one utterance", async () => {
    const { hearing, heard } = build();
    await hearing.start(STREAM);
    const socket = lastSocket();

    socket.message({ type: "Connected", request_id: "r-1" });
    socket.message(turn("StartOfTurn", "So we"));
    socket.message(turn("Update", "So we book"));
    socket.message(turn("Update", ""));
    socket.message(turn("Update", "So we book everything by phone"));
    socket.message(turn("EndOfTurn", "  So we book everything by phone.  "));

    expect(heard.events).toEqual(["speechStarted", "speechEnded"]);
    expect(heard.soFar).toEqual(["So we", "So we book", "So we book everything by phone"]);
    expect(heard.utterances).toEqual(["So we book everything by phone."]);
  });

  it("an end of turn with no words is a speech end only; other messages are ignored", async () => {
    const { hearing, heard } = build();
    await hearing.start(STREAM);
    const socket = lastSocket();

    socket.message(turn("StartOfTurn", "uh"));
    socket.message(turn("EndOfTurn", "   "));
    socket.message(turn("EagerEndOfTurn", "should not count"));
    socket.message(turn("TurnResumed", "should not count"));
    socket.message({ type: "ConfigureSuccess" });
    socket.message("not json");
    socket.onmessage?.({ data: new ArrayBuffer(4) });

    expect(heard.events).toEqual(["speechStarted", "speechEnded"]);
    expect(heard.utterances).toEqual([]);
    expect(heard.soFar).toEqual(["uh"]);
  });

  it("nothing is reported while the call isn't active", async () => {
    const { hearing, heard, call } = build();
    await hearing.start(STREAM);
    call.isActive = false;
    lastSocket().message(turn("StartOfTurn", "Hello there"));
    lastSocket().message(turn("EndOfTurn", "Hello there."));
    expect(heard).toEqual({ events: [], soFar: [], utterances: [], closed: [] });
  });
});

// ── Mute and input ───

describe("mute and input", () => {
  it("a mute set before the start is how the capture starts; later mutes and a new stream reach the capture", async () => {
    const { hearing } = build();
    hearing.setMuted(true);
    await hearing.start(STREAM);
    const capture = mic.captures[0] as FakeCapture;
    expect(capture.startedMuted).toBe(true);
    expect(capture.setMuted).toHaveBeenLastCalledWith(true);

    hearing.setMuted(false);
    expect(capture.setMuted).toHaveBeenLastCalledWith(false);

    const other = { id: "mic-2" } as unknown as MediaStream;
    hearing.replaceInput(other);
    expect(capture.replaceInput).toHaveBeenCalledWith(other);
  });
});

// ── Drops ───

describe("a dropped stream", () => {
  it("comes back on a new pass and a new stream: nothing is reported, and frames go to the new one", async () => {
    const { hearing, heard } = build();
    await hearing.start(STREAM);
    const first = lastSocket();

    first.drop();
    await advance(HEARING_RECONNECT_DELAYS_MS[0]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sockets()).toHaveLength(2);
    expect(lastSocket().protocols).toEqual(["bearer", "pass-2"]);
    expect(heard.closed).toEqual([]);
    expect(console.info).toHaveBeenCalledWith("[call-io] hearing reconnected");

    const frame = new Int16Array([7]);
    mic.captures[0]?.onFrame(frame);
    expect(first.sent).toEqual([]);
    expect(lastSocket().sent).toEqual([frame]);
    // The capture was never restarted.
    expect(mic.captures).toHaveLength(1);

    // The new stream is heard like the first.
    lastSocket().message(turn("EndOfTurn", "Still here."));
    expect(heard.utterances).toEqual(["Still here."]);
  });

  it("that doesn't come back after every try is reported once, as closed", async () => {
    const { hearing, heard } = build();
    await hearing.start(STREAM);
    FakeSocket.behaviour = "fail";

    lastSocket().drop();
    await advance(HEARING_RECONNECT_DELAYS_MS.reduce<number>((sum, delay) => sum + delay, 0));

    expect(sockets()).toHaveLength(1 + HEARING_RECONNECT_DELAYS_MS.length);
    expect(heard.closed).toEqual(["hearing connection lost"]);
    await advance(60_000);
    expect(heard.closed).toEqual(["hearing connection lost"]);
    expect(sockets()).toHaveLength(1 + HEARING_RECONNECT_DELAYS_MS.length);
  });

  it("a try that fails for the pass counts as a try, and a later one can still work", async () => {
    const { hearing, heard } = build();
    await hearing.start(STREAM);
    passStatus = 502;
    lastSocket().drop();
    await advance(HEARING_RECONNECT_DELAYS_MS[0]);
    expect(sockets()).toHaveLength(1);

    passStatus = 200;
    await advance(HEARING_RECONNECT_DELAYS_MS[1]);
    expect(sockets()).toHaveLength(2);
    expect(heard.closed).toEqual([]);
  });

  it("a fatal error message is a drop too; its code is logged, never the student's words", async () => {
    const { hearing, heard } = build();
    await hearing.start(STREAM);
    const first = lastSocket();
    first.message({ type: "Error", code: "INACTIVE_CLIENT", description: "No audio received." });
    await advance(HEARING_RECONNECT_DELAYS_MS[0]);

    expect(console.warn).toHaveBeenCalledWith("[call-io] hearing error: INACTIVE_CLIENT");
    expect(first.readyState).toBe(3);
    expect(sockets()).toHaveLength(2);
    expect(heard.closed).toEqual([]);
  });

  it("a stream that never opens gives up after its time limit", async () => {
    const { hearing, heard } = build();
    await hearing.start(STREAM);
    FakeSocket.behaviour = "wait";
    lastSocket().drop();
    await advance(60_000);
    expect(heard.closed).toEqual(["hearing connection lost"]);
  });
});

// ── Stop ───

describe("stop", () => {
  it("tells the stream to close, closes it and stops the capture; nothing comes back after", async () => {
    const { hearing, heard } = build();
    await hearing.start(STREAM);
    const socket = lastSocket();
    const capture = mic.captures[0] as FakeCapture;

    hearing.stop();
    expect(socket.sent).toEqual([JSON.stringify({ type: "CloseStream" })]);
    expect(socket.readyState).toBe(3);
    expect(capture.stop).toHaveBeenCalledTimes(1);

    // The close that follows is ours: no new pass, no new stream, nothing reported.
    socket.drop();
    socket.message(turn("EndOfTurn", "Too late."));
    await advance(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(1);
    expect(heard).toEqual({ events: [], soFar: [], utterances: [], closed: [] });
  });

  it("a stop while a new stream is being tried ends the tries", async () => {
    const { hearing, heard } = build();
    await hearing.start(STREAM);
    FakeSocket.behaviour = "fail";
    lastSocket().drop();
    await advance(HEARING_RECONNECT_DELAYS_MS[0]);
    const triesSoFar = sockets().length;

    hearing.stop();
    await advance(60_000);
    expect(sockets()).toHaveLength(triesSoFar);
    expect(heard.closed).toEqual([]);
  });

  it("a second start begins afresh on a new pass and a new stream", async () => {
    const { hearing } = build();
    await hearing.start(STREAM);
    const first = lastSocket();
    await hearing.start(STREAM);
    expect(first.readyState).toBe(3);
    expect(mic.captures[0]?.stop).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(2);
    expect(lastSocket().protocols).toEqual(["bearer", "pass-2"]);
    expect(mic.captures).toHaveLength(2);
  });
});
