/**
 * call-io-atmee.test.ts
 * lib/call-io-atmee.ts, the Atmee face plug, against a fake room (the LiveKit browser
 * library is mocked), fake streams and a mocked session route:
 * - getting ready: the room pass asked for the call's session, the room joined with it,
 *   ready once the avatar's video is on the page; a warming avatar tried again; giving up
 *   after the wait; the lobby's wake-up and its pass;
 * - the sink: one stream per speech to the avatar on "lk.audio_stream" with its
 *   attributes and 16-bit little-endian sound, released at most a second ahead; `started`
 *   from the avatar's call or from its measured sound; `finished` from the avatar's call
 *   or, with none, an estimate; a cut-in closing the stream, calling lk.clear_buffer and,
 *   when the avatar doesn't know that call, hushing its audio until the sound runs out;
 * - the end: the room left and the session ended on the server, also when the page is
 *   closed; a lost room or a departed avatar reported once.
 * Timers are fake; nothing leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallIOSession, SinkPlayback, SinkPlaybackEnd } from "@/lib/call-io";
import {
  createAtmeeFace,
  FACE_LEAD_MS,
  FACE_READY_WAIT_MS,
  FACE_SAMPLE_RATE,
  FINISH_MARGIN_MS,
  wakeAtmeeFace,
  WAKE_PASS_FRESH_MS,
} from "@/lib/call-io-atmee";

// ── A fake room (the LiveKit browser library, mocked) ───

type RpcData = { callerIdentity: string; payload: string; requestId: string; responseTimeout: number };
type FakeStream = {
  options: { name?: string; topic?: string; destinationIdentities?: string[]; attributes?: Record<string, string> };
  chunks: Uint8Array[];
  isClosed: boolean;
};

const lk = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  class FakeRoom {
    static rooms: FakeRoom[] = [];
    /** Whether the next rooms connect. */
    static canConnect = true;

    handlers: Record<string, Handler[]> = {};
    rpcMethods: Record<string, (data: RpcData) => Promise<string>> = {};
    connectedWith: { url: string; token: string } | null = null;
    disconnects = 0;
    streams: FakeStream[] = [];
    rpcCalls: Array<{ destinationIdentity: string; method: string; payload: string }> = [];
    /** What the avatar answers our calls with. */
    rpcAnswer: () => Promise<string> = async () => "ok";

    localParticipant = {
      streamBytes: async (options: FakeStream["options"]) => {
        const stream: FakeStream = { options, chunks: [], isClosed: false };
        this.streams.push(stream);
        return {
          write: async (chunk: Uint8Array): Promise<void> => {
            stream.chunks.push(chunk);
          },
          close: async (): Promise<void> => {
            stream.isClosed = true;
          },
        };
      },
      performRpc: (params: { destinationIdentity: string; method: string; payload: string }): Promise<string> => {
        this.rpcCalls.push(params);
        return this.rpcAnswer();
      },
    };

    constructor() {
      FakeRoom.rooms.push(this);
    }

    on(event: string, handler: Handler): this {
      (this.handlers[event] ??= []).push(handler);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const handler of this.handlers[event] ?? []) {
        handler(...args);
      }
    }

    registerRpcMethod(method: string, handler: (data: RpcData) => Promise<string>): void {
      if (this.rpcMethods[method]) {
        throw new Error(`${method} is already registered`);
      }
      this.rpcMethods[method] = handler;
    }

    async connect(url: string, token: string): Promise<void> {
      if (!FakeRoom.canConnect) {
        throw new Error("could not connect");
      }
      this.connectedWith = { url, token };
    }

    async disconnect(): Promise<void> {
      this.disconnects += 1;
      this.emit("disconnected");
    }
  }
  return { FakeRoom };
});

vi.mock("livekit-client", () => ({
  Room: lk.FakeRoom,
  RoomEvent: {
    TrackSubscribed: "trackSubscribed",
    Disconnected: "disconnected",
    ParticipantDisconnected: "participantDisconnected",
  },
  Track: { Kind: { Audio: "audio", Video: "video" } },
}));

type FakeRoomInstance = InstanceType<typeof lk.FakeRoom>;
const rooms = (): FakeRoomInstance[] => lk.FakeRoom.rooms;
const lastRoom = (): FakeRoomInstance => rooms()[rooms().length - 1] as FakeRoomInstance;

// ── The avatar's audio, as the page would measure it ───

const sound = vi.hoisted(() => ({ level: 0 }));

vi.mock("@/lib/audio-playback", () => ({
  getPlaybackContext: () => ({
    createMediaStreamSource: () => ({ connect: (): void => undefined, disconnect: (): void => undefined }),
    createAnalyser: () => ({
      fftSize: 8,
      getFloatTimeDomainData: (samples: Float32Array): void => {
        samples.fill(sound.level);
      },
    }),
  }),
}));

// ── The session route, mocked ───

/** Answers queued for the next POSTs (a pass by default). */
const routeAnswers: Array<{ status: number; body: unknown }> = [];
let passCount = 0;

const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
  if (init?.method === "DELETE") {
    return { ok: true, status: 200, json: async () => ({ ended: true }) };
  }
  const queued = routeAnswers.shift();
  if (queued) {
    return { ok: queued.status === 200, status: queued.status, json: async () => queued.body };
  }
  passCount += 1;
  return {
    ok: true,
    status: 200,
    json: async () => ({ roomUrl: "wss://atmee-room.example", roomToken: `room-token-${passCount}` }),
  };
});

type Sent = { method: string; body: Record<string, unknown>; keepalive: boolean };
const sent = (method: "POST" | "DELETE"): Sent[] =>
  fetchMock.mock.calls
    .map(([, init]) => ({
      method: String(init?.method),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      keepalive: init?.keepalive === true,
    }))
    .filter((call) => call.method === method);

const warming = (retryAfterSeconds: number): { status: number; body: unknown } => ({
  status: 503,
  body: { error: "The avatar is waking up.", retryAfterSeconds },
});

// ── The page ───

const page = { listeners: {} as Record<string, () => void> };

type Built = {
  face: ReturnType<typeof createAtmeeFace>;
  session: CallIOSession;
  call: { session: CallIOSession | null };
  surface: { current: unknown };
  elements: { video: { play: ReturnType<typeof vi.fn> }; audio: { play: ReturnType<typeof vi.fn>; muted: boolean } };
  closed: string[];
};

let attemptCount = 0;

/** A face for a new attempt (the lobby's passes are kept per attempt), with the video face on the page. */
function build(): Built {
  attemptCount += 1;
  const session: CallIOSession = { attemptId: `attempt-${attemptCount}`, stage: "discovery" };
  const elements: Built["elements"] = {
    video: { play: vi.fn(async (): Promise<void> => undefined) },
    audio: { play: vi.fn(async (): Promise<void> => undefined), muted: false },
  };
  const surface: Built["surface"] = { current: { mediaElements: () => elements } };
  const call: Built["call"] = { session };
  const face = createAtmeeFace({ host: { surface: surface as never, isActive: () => true }, session: () => call.session });
  const closed: string[] = [];
  face.listen({ connectionClosed: (reason) => closed.push(reason) });
  return { face, session, call, surface, elements, closed };
}

/**
 * Lets promises settle, with no time passing on the fake clock. The plug loads the room
 * library with a dynamic import, which needs real turns of the event loop (setImmediate is
 * left real for that), not just the fake timers' own.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

/** Waits on the real event loop, with no fake time passing, until the condition holds. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 5_000; i += 1) {
    if (condition()) {
      return;
    }
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** Waits until this many rooms exist and the latest has been joined (the library has loaded by then). */
async function joined(count: number): Promise<FakeRoomInstance> {
  await until(() => rooms().length === count && lastRoom().connectedWith !== null, `room ${count} to be joined`);
  return lastRoom();
}

type Tracks = {
  video: { kind: string; attach: ReturnType<typeof vi.fn>; mediaStreamTrack: object };
  audio: { kind: string; attach: ReturnType<typeof vi.fn>; mediaStreamTrack: object };
};

/** The avatar's audio and video arrive in the room. */
function avatarJoins(room: FakeRoomInstance, identity = "atmee-avatar-agent"): Tracks {
  const tracks: Tracks = {
    video: { kind: "video", attach: vi.fn(), mediaStreamTrack: { id: "video" } },
    audio: { kind: "audio", attach: vi.fn(), mediaStreamTrack: { id: "audio" } },
  };
  room.emit("trackSubscribed", tracks.audio, {}, { identity });
  room.emit("trackSubscribed", tracks.video, {}, { identity });
  return tracks;
}

/** Joins the room and lets the avatar arrive: the face is ready. */
async function ready(built: Built): Promise<{ room: FakeRoomInstance; tracks: Tracks }> {
  const before = rooms().length;
  const isReady = built.face.waitUntilReady();
  const room = await joined(before + 1);
  const tracks = avatarJoins(room);
  expect(await isReady).toBe(true);
  return { room, tracks };
}

/** A call from the avatar to our side. */
function avatarCalls(room: FakeRoomInstance, method: string, payload = "", callerIdentity = "atmee-avatar-agent"): Promise<string> {
  const handler = room.rpcMethods[method];
  if (!handler) {
    throw new Error(`${method} is not registered`);
  }
  return handler({ callerIdentity, payload, requestId: "request-1", responseTimeout: 10_000 });
}

/** A piece of `ms` milliseconds of sound. */
const piece = (ms = 100): Int16Array => new Int16Array((FACE_SAMPLE_RATE * ms) / 1000).fill(7);

/** Writes `seconds` of sound in 100 ms pieces, as the voice plug does. */
function writeSeconds(playback: SinkPlayback, seconds: number): void {
  for (let i = 0; i < seconds * 10; i += 1) {
    playback.write(piece());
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

const sentSeconds = (stream: FakeStream | undefined): number =>
  (stream?.chunks ?? []).reduce((bytes, chunk) => bytes + chunk.byteLength, 0) / 2 / FACE_SAMPLE_RATE;

let info: ReturnType<typeof vi.spyOn>;
const infoLines = (): string[] => info.mock.calls.map((call: unknown[]) => String(call[0]));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2026-12-27T10:00:00.000Z"));
  lk.FakeRoom.rooms = [];
  lk.FakeRoom.canConnect = true;
  routeAnswers.length = 0;
  passCount = 0;
  sound.level = 0;
  page.listeners = {};
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "MediaStream",
    class {
      constructor(readonly tracks: unknown[]) {}
    }
  );
  vi.stubGlobal("window", {
    addEventListener: (type: string, handler: () => void): void => {
      page.listeners[type] = handler;
    },
    removeEventListener: (type: string, handler: () => void): void => {
      if (page.listeners[type] === handler) {
        delete page.listeners[type];
      }
    },
  });
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── Getting ready ───

describe("getting ready", () => {
  it("asks our server for the session's room, joins it, and is ready once the avatar's video is on the page", async () => {
    const built = build();
    expect(built.face.isMounted()).toBe(true);
    expect(built.face.isReady()).toBe(false);

    const isReady = watch(built.face.waitUntilReady());
    await joined(1);
    expect(sent("POST")).toEqual([{ method: "POST", body: { attemptId: built.session.attemptId, stage: "discovery" }, keepalive: false }]);
    expect(lastRoom().connectedWith).toEqual({ url: "wss://atmee-room.example", token: "room-token-1" });
    // In the room, but no avatar yet.
    expect(isReady.value).toBeUndefined();
    expect(built.face.isReady()).toBe(false);

    const tracks = avatarJoins(lastRoom());
    await settle();
    expect(isReady.value).toBe(true);
    expect(built.face.isReady()).toBe(true);
    expect(tracks.video.attach).toHaveBeenCalledWith(built.elements.video);
    expect(tracks.audio.attach).toHaveBeenCalledWith(built.elements.audio);
    expect(infoLines().some((line) => /^\[call-io\] face: room joined \d+ ms, avatar video \d+ ms$/.test(line))).toBe(true);

    // Already ready: no second room.
    expect(await built.face.waitUntilReady()).toBe(true);
    expect(rooms()).toHaveLength(1);
  });

  it("two waits at once share one join", async () => {
    const built = build();
    const first = built.face.waitUntilReady();
    const second = built.face.waitUntilReady();
    avatarJoins(await joined(1));
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(sent("POST")).toHaveLength(1);
    expect(rooms()).toHaveLength(1);
  });

  it("with no video face on the page, or no session, there is nothing to join", async () => {
    const unmounted = build();
    unmounted.surface.current = null;
    expect(unmounted.face.isMounted()).toBe(false);
    expect(await unmounted.face.waitUntilReady()).toBe(false);

    const noSession = build();
    noSession.call.session = null;
    expect(await noSession.face.waitUntilReady()).toBe(false);

    // The Avatar's own handle has no media elements to attach to.
    const wrongFace = build();
    wrongFace.surface.current = { waitForMediaElements: async () => true };
    expect(await wrongFace.face.waitUntilReady()).toBe(false);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(rooms()).toHaveLength(0);
  });

  it("a warming avatar: the request is tried again after the wait our server names", async () => {
    const built = build();
    routeAnswers.push(warming(2), warming(3));
    const isReady = watch(built.face.waitUntilReady());
    await settle();
    expect(sent("POST")).toHaveLength(1);
    await advance(1_999);
    expect(sent("POST")).toHaveLength(1);
    await advance(1);
    expect(sent("POST")).toHaveLength(2);
    await advance(3_000);
    expect(sent("POST")).toHaveLength(3);
    avatarJoins(await joined(1));
    await settle();
    expect(isReady.value).toBe(true);
  });

  it("gives up after the wait when the avatar never comes, and leaves the room", async () => {
    const built = build();
    const isReady = watch(built.face.waitUntilReady());
    const room = await joined(1);
    await advance(FACE_READY_WAIT_MS - 1);
    expect(isReady.value).toBeUndefined();
    await advance(1);
    expect(isReady.value).toBe(false);
    expect(room.disconnects).toBe(1);
    expect(built.face.isReady()).toBe(false);
    expect(built.face.notReadyMessage()).toBe("The avatar is still waking up. Wait a minute, then join again.");
    // Giving up is not a lost connection.
    expect(built.closed).toEqual([]);

    // An avatar that turns up after that changes nothing.
    avatarJoins(room);
    await settle();
    expect(built.face.isReady()).toBe(false);
  });

  it("a refused request, or a room that can't be joined: not ready", async () => {
    const refused = build();
    routeAnswers.push({ status: 404, body: { error: "Not found." } });
    expect(await refused.face.waitUntilReady()).toBe(false);
    expect(rooms()).toHaveLength(0);

    const unjoinable = build();
    lk.FakeRoom.canConnect = false;
    const isReady = watch(unjoinable.face.waitUntilReady());
    await until(() => isReady.value !== undefined, "the join to fail");
    expect(isReady.value).toBe(false);
  });

  it("still warming when the wait runs out: not ready", async () => {
    const built = build();
    for (let i = 0; i < 12; i += 1) {
      routeAnswers.push(warming(10));
    }
    const isReady = watch(built.face.waitUntilReady());
    await advance(FACE_READY_WAIT_MS);
    expect(isReady.value).toBe(false);
    expect(rooms()).toHaveLength(0);
  });
});

// ── Waking the avatar in the lobby ───

describe("waking the avatar in the lobby", () => {
  it("the lobby's pass is the one the call joins with, while it is fresh", async () => {
    const built = build();
    wakeAtmeeFace(built.session);
    wakeAtmeeFace(built.session);
    await settle();
    expect(sent("POST")).toHaveLength(1);

    await advance(WAKE_PASS_FRESH_MS);
    const { room } = await ready(built);
    expect(sent("POST")).toHaveLength(1);
    expect(room.connectedWith?.token).toBe("room-token-1");
  });

  it("a pass older than that is not used: its room may be gone, so a new one is asked for", async () => {
    const built = build();
    wakeAtmeeFace(built.session);
    await settle();
    await advance(WAKE_PASS_FRESH_MS + 1);
    const { room } = await ready(built);
    expect(sent("POST")).toHaveLength(2);
    expect(room.connectedWith?.token).toBe("room-token-2");
  });

  it("a wake-up still warming at Join is the one waited for: no second request beside it", async () => {
    const built = build();
    routeAnswers.push(warming(5), warming(5));
    wakeAtmeeFace(built.session);
    await settle();
    const isReady = watch(built.face.waitUntilReady());
    await settle();
    expect(sent("POST")).toHaveLength(1);

    await advance(10_000);
    expect(sent("POST")).toHaveLength(3);
    avatarJoins(await joined(1));
    await settle();
    expect(isReady.value).toBe(true);
    expect(rooms()).toHaveLength(1);
  });

  it("a wake-up that failed is forgotten: Join asks afresh", async () => {
    const built = build();
    routeAnswers.push({ status: 502, body: { error: "Could not start the avatar." } });
    wakeAtmeeFace(built.session);
    await settle();
    await ready(built);
    expect(sent("POST")).toHaveLength(2);
  });
});

// ── The sink ───

describe("the sink: a speech's sound", () => {
  it("goes to the avatar on one stream, with the attributes it needs, as 16-bit little-endian sound", async () => {
    const built = build();
    const { room } = await ready(built);
    const playback = built.face.audioSink.begin();
    // Nothing is opened for a speech until it has sound.
    expect(room.streams).toHaveLength(0);

    playback.write(new Int16Array([1, -2, 258]));
    playback.write(new Int16Array(0));
    await settle();
    expect(room.streams).toHaveLength(1);
    const stream = room.streams[0] as FakeStream;
    expect(stream.options.topic).toBe("lk.audio_stream");
    expect(stream.options.destinationIdentities).toEqual(["atmee-avatar-agent"]);
    expect(stream.options.attributes).toEqual({ sample_rate: "16000", num_channels: "1" });
    expect(stream.chunks.map((chunk) => Array.from(chunk))).toEqual([[1, 0, 254, 255, 2, 1]]);
    expect(stream.isClosed).toBe(false);

    playback.end();
    await settle();
    expect(stream.isClosed).toBe(true);

    // The next speech has a stream of its own.
    built.face.audioSink.begin().write(piece());
    await settle();
    expect(room.streams).toHaveLength(2);
    expect(room.streams[1]?.options.name).not.toBe(stream.options.name);
  });

  it(`is released at most ${FACE_LEAD_MS} ms ahead of real time, and the stream closes when all of it has gone`, async () => {
    const built = build();
    const { room } = await ready(built);
    const playback = built.face.audioSink.begin();
    writeSeconds(playback, 3);
    playback.end();
    await settle();
    expect(sentSeconds(room.streams[0])).toBeCloseTo(1, 5);
    expect(room.streams[0]?.isClosed).toBe(false);

    await advance(1_000);
    expect(sentSeconds(room.streams[0])).toBeCloseTo(2, 5);
    await advance(1_000);
    expect(sentSeconds(room.streams[0])).toBeCloseTo(3, 5);
    expect(room.streams[0]?.isClosed).toBe(true);
  });

  it("`started` comes from the avatar's own call", async () => {
    const built = build();
    const { room } = await ready(built);
    const playback = built.face.audioSink.begin();
    const started = watch(playback.started);

    // A call before any sound went out belongs to no speech.
    expect(await avatarCalls(room, "lk.playback_started")).toBe("ok");
    await settle();
    expect(started.value).toBeUndefined();

    playback.write(piece());
    expect(await avatarCalls(room, "lk.playback_started")).toBe("ok");
    await settle();
    expect(started.value).toBe("resolved");
  });

  it("`started` also comes from the first sound measured on the avatar's own audio", async () => {
    const built = build();
    const { tracks } = await ready(built);
    // The watch is on the avatar's audio track.
    expect(tracks.audio.attach).toHaveBeenCalledTimes(1);
    const playback = built.face.audioSink.begin();
    const started = watch(playback.started);

    playback.write(piece());
    await advance(200);
    expect(started.value).toBeUndefined();

    sound.level = 0.2;
    await advance(50);
    expect(started.value).toBe("resolved");
  });

  it("`finished` comes from the avatar's own call, once the speech has ended", async () => {
    const built = build();
    const { room } = await ready(built);
    const playback = built.face.audioSink.begin();
    const finished = watch<SinkPlaybackEnd>(playback.finished);
    writeSeconds(playback, 1);

    // The stream is still open: this report is for no speech of ours.
    await avatarCalls(room, "lk.playback_finished", JSON.stringify({ playback_position: 0.4, interrupted: false }));
    await settle();
    expect(finished.value).toBeUndefined();

    playback.end();
    // A report that it was cut off, or one that isn't the avatar's, finishes nothing.
    await avatarCalls(room, "lk.playback_finished", JSON.stringify({ playback_position: 0.4, interrupted: true }));
    expect(await avatarCalls(room, "lk.playback_finished", "{}", "someone-else")).toBe("reject");
    await settle();
    expect(finished.value).toBeUndefined();

    expect(await avatarCalls(room, "lk.playback_finished", JSON.stringify({ playback_position: 1, interrupted: false }))).toBe("ok");
    await settle();
    expect(finished.value).toBe("played");
    expect(infoLines().some((line) => line.includes("estimated"))).toBe(false);
  });

  it("with no word from the avatar, `finished` is an estimate: the first sound, the sound's length and a margin", async () => {
    const built = build();
    await ready(built);
    const playback = built.face.audioSink.begin();
    const finished = watch<SinkPlaybackEnd>(playback.finished);
    writeSeconds(playback, 1);
    playback.end();

    // The first sound is measured 200 ms in.
    await advance(150);
    sound.level = 0.2;
    await advance(50);
    sound.level = 0;

    await advance(1_000 + FINISH_MARGIN_MS - 1);
    expect(finished.value).toBeUndefined();
    await advance(1);
    expect(finished.value).toBe("played");
    expect(infoLines()).toContain("[call-io] face: speech end estimated");
  });

  it("with no first sound either, the estimate counts from half a second after the sound went out", async () => {
    const built = build();
    await ready(built);
    const playback = built.face.audioSink.begin();
    const finished = watch<SinkPlaybackEnd>(playback.finished);
    writeSeconds(playback, 1);
    playback.end();
    await advance(500 + 1_000 + FINISH_MARGIN_MS - 1);
    expect(finished.value).toBeUndefined();
    await advance(1);
    expect(finished.value).toBe("played");
  });

  it("a speech with no sound finishes at once, with no stream", async () => {
    const built = build();
    const { room } = await ready(built);
    const playback = built.face.audioSink.begin();
    const finished = watch<SinkPlaybackEnd>(playback.finished);
    playback.end();
    await settle();
    expect(finished.value).toBe("played");
    expect(room.streams).toHaveLength(0);
  });

  it("resume() starts the page's video and audio elements playing", async () => {
    const built = build();
    built.face.resumePlayback();
    expect(built.elements.video.play).toHaveBeenCalledTimes(1);
    expect(built.elements.audio.play).toHaveBeenCalledTimes(1);
  });
});

// ── A cut-in ───

describe("the sink: a cut-in (clear)", () => {
  it("closes the stream at once, drops what was waiting, tells the avatar, and finishes the speech as cleared", async () => {
    const built = build();
    const { room } = await ready(built);
    const playback = built.face.audioSink.begin();
    const finished = watch<SinkPlaybackEnd>(playback.finished);
    writeSeconds(playback, 3);
    await advance(200);
    const sentBefore = sentSeconds(room.streams[0]);

    built.face.audioSink.clear();
    await settle();
    expect(finished.value).toBe("cleared");
    expect(room.streams[0]?.isClosed).toBe(true);
    expect(room.rpcCalls).toEqual([{ destinationIdentity: "atmee-avatar-agent", method: "lk.clear_buffer", payload: "" }]);
    // The avatar can be told, so its audio is not hushed.
    expect(built.elements.audio.muted).toBe(false);

    // Nothing more of that speech goes out.
    playback.write(piece());
    await advance(5_000);
    expect(sentSeconds(room.streams[0])).toBe(sentBefore);
    expect(room.streams).toHaveLength(1);
  });

  it("with nothing sent, or everything already said, there is nothing to tell the avatar", async () => {
    const built = build();
    const { room } = await ready(built);
    built.face.audioSink.clear();

    const silent = built.face.audioSink.begin();
    const silentFinished = watch<SinkPlaybackEnd>(silent.finished);
    built.face.audioSink.clear();
    await settle();
    expect(silentFinished.value).toBe("cleared");

    const said = built.face.audioSink.begin();
    writeSeconds(said, 1);
    await advance(500 + 1_000 + FINISH_MARGIN_MS);
    built.face.audioSink.clear();
    await settle();
    expect(room.rpcCalls).toEqual([]);
  });

  it("when the avatar doesn't know the call, its audio is hushed until the sound already sent has run out", async () => {
    const built = build();
    const { room } = await ready(built);
    room.rpcAnswer = async () => {
      throw Object.assign(new Error("Method not supported at destination"), { code: 1400 });
    };
    const first = built.face.audioSink.begin();
    writeSeconds(first, 1);
    await advance(200);

    // 1 s of sound, taken to start 500 ms after it went out, plus the margin: 1,600 ms are left.
    built.face.audioSink.clear();
    await settle();
    expect(room.rpcCalls).toHaveLength(1);
    expect(built.elements.audio.muted).toBe(true);
    await advance(500 + 1_000 + FINISH_MARGIN_MS - 200 - 1);
    expect(built.elements.audio.muted).toBe(true);
    await advance(1);
    expect(built.elements.audio.muted).toBe(false);

    // From then on a cut-in hushes at once, without asking again.
    const second = built.face.audioSink.begin();
    writeSeconds(second, 1);
    await settle();
    built.face.audioSink.clear();
    expect(built.elements.audio.muted).toBe(true);
    await settle();
    expect(room.rpcCalls).toHaveLength(1);
    await advance(2_000);
    expect(built.elements.audio.muted).toBe(false);
  });

  it("a call that fails for another reason hushes too, and the avatar is asked again next time", async () => {
    const built = build();
    const { room } = await ready(built);
    room.rpcAnswer = async () => {
      throw Object.assign(new Error("Response timeout"), { code: 1502 });
    };
    writeSeconds(built.face.audioSink.begin(), 1);
    await settle();
    built.face.audioSink.clear();
    await settle();
    expect(built.elements.audio.muted).toBe(true);
    await advance(2_000);

    writeSeconds(built.face.audioSink.begin(), 1);
    await settle();
    built.face.audioSink.clear();
    await settle();
    expect(room.rpcCalls).toHaveLength(2);
  });
});

// ── The end, and losses ───

describe("the end of the session", () => {
  it("end() leaves the room and asks our server to end the session; open speeches are over", async () => {
    const built = build();
    const { room } = await ready(built);
    const playback = built.face.audioSink.begin();
    const finished = watch<SinkPlaybackEnd>(playback.finished);
    writeSeconds(playback, 2);
    expect(page.listeners.pagehide).toBeDefined();

    await built.face.end();
    expect(room.disconnects).toBe(1);
    expect(sent("DELETE")).toEqual([
      { method: "DELETE", body: { attemptId: built.session.attemptId, stage: "discovery" }, keepalive: true },
    ]);
    expect(finished.value).toBe("cleared");
    expect(built.face.isReady()).toBe(false);
    expect(page.listeners.pagehide).toBeUndefined();
    // Our own leaving is not a lost connection.
    expect(built.closed).toEqual([]);

    // Ending again asks for nothing more.
    await built.face.end();
    expect(sent("DELETE")).toHaveLength(1);
  });

  it("end() with no session started ends nothing on the server", async () => {
    const built = build();
    await built.face.end();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("closing the page asks our server to end the session, in a request that outlives the page", async () => {
    const built = build();
    await ready(built);
    page.listeners.pagehide?.();
    expect(sent("DELETE")).toEqual([
      { method: "DELETE", body: { attemptId: built.session.attemptId, stage: "discovery" }, keepalive: true },
    ]);
  });

  it("end() while the avatar is still awaited drops the join", async () => {
    const built = build();
    const isReady = watch(built.face.waitUntilReady());
    const room = await joined(1);
    await built.face.end();
    avatarJoins(room);
    await advance(FACE_READY_WAIT_MS);
    expect(isReady.value).toBe(false);
    expect(built.face.isReady()).toBe(false);
    expect(room.disconnects).toBe(1);
  });
});

describe("a lost room", () => {
  it("a room connection lost for good is reported once, and the open speech is over", async () => {
    const built = build();
    const { room } = await ready(built);
    const finished = watch<SinkPlaybackEnd>(built.face.audioSink.begin().finished);

    room.emit("disconnected", "ROOM_DELETED");
    await settle();
    expect(built.closed).toEqual(["face connection lost"]);
    expect(built.face.isReady()).toBe(false);
    expect(finished.value).toBe("cleared");

    room.emit("disconnected", "ROOM_DELETED");
    await settle();
    expect(built.closed).toEqual(["face connection lost"]);
  });

  it("the avatar leaving the room is reported; another participant leaving is not", async () => {
    const built = build();
    const { room } = await ready(built);
    room.emit("participantDisconnected", { identity: "someone-else" });
    expect(built.closed).toEqual([]);
    room.emit("participantDisconnected", { identity: "atmee-avatar-agent" });
    await settle();
    expect(built.closed).toEqual(["the avatar left the call"]);
  });

  it("a disconnect before the avatar arrived is not a lost call", async () => {
    const built = build();
    void built.face.waitUntilReady();
    (await joined(1)).emit("disconnected");
    expect(built.closed).toEqual([]);
  });

  it("the face names no vendor to the student", () => {
    const built = build();
    expect(built.face.missingSessionMessage()).toBe("Missing attempt ID or stage for the call.");
    expect(`${built.face.missingSessionMessage()} ${built.face.notReadyMessage()}`).not.toMatch(/atmee|livekit|anam/i);
  });
});
