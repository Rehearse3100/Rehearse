/**
 * call-io-atmee.ts
 * Atmee as the live call's face (the FacePart contract in lib/call-io.ts): an Atmee V2
 * avatar that lip-syncs the voice, rendered by Atmee inside a LiveKit room that Atmee
 * hosts. The browser never holds Atmee's key: our server starts the avatar session
 * (POST /api/student/call-face-session) and hands back only the room's address and the
 * token our side joins it with. lib/call-io-provider.ts builds this plug for the
 * tester-only "split-face" provider; lib/call-io-compose.ts composes it with a hearing and
 * a voice. The voice writes its sound into this face's audio sink, so what is heard is the
 * avatar's own audio track, in step with its lips, and never our speakers.
 *
 * ── What was confirmed (Atmee's and LiveKit's documentation, 2026-12-27) ───
 * Our side's sound goes to the avatar as a LiveKit byte stream on the topic
 * "lk.audio_stream", sent to the avatar's identity only, with the attributes sample_rate
 * and num_channels as decimal strings; one stream per speech, closed at its end (LiveKit's
 * agents source, which Atmee's docs point to). The avatar publishes its video and audio as
 * its own participant. LiveKit's protocol also has three calls: we may call
 * "lk.clear_buffer" on the avatar to stop it, and the avatar may call "lk.playback_started"
 * and "lk.playback_finished" (JSON: playback_position, interrupted) on us.
 * Atmee's docs do NOT say that its avatar handles or makes those three calls, nor that a
 * browser may be the side that sends the sound. Both are used here and both have a
 * fallback, so the call works without them:
 * - `started`: the avatar's lk.playback_started, or the first sound measured on the
 *   avatar's own audio track, whichever comes first;
 * - `finished`: the avatar's lk.playback_finished, or an estimate (the first sound, plus
 *   the length of the sound sent, plus FINISH_MARGIN_MS), logged as estimated;
 * - a cut-in (clear): the stream is closed at once and lk.clear_buffer is called; when the
 *   avatar doesn't know that call, its audio is hushed on the page until the sound already
 *   sent has run out. Sound is released at most FACE_LEAD_MS ahead of real time, so at
 *   most that much is ever left.
 *
 * ── The session ───
 * waitUntilReady() gets a room pass (the lobby's, if wakeAtmeeFace already has a fresh
 * one), joins the room with the LiveKit browser library (loaded only here, on demand), and
 * resolves true once the avatar's video is on the page; false after FACE_READY_WAIT_MS.
 * A V2 avatar can take minutes to start after a quiet period: meanwhile our route answers
 * 503 with the seconds to wait, and the request is tried again.
 * end() leaves the room and asks our server to end the session (DELETE); the same DELETE
 * goes when the page is closed. A room connection that is lost for good, or the avatar
 * leaving, is reported once as connectionClosed.
 */

import type { RemoteParticipant, RemoteTrack, Room, RpcInvocationData } from "livekit-client";
import { getPlaybackContext } from "@/lib/audio-playback";
import type {
  AudioSink,
  CallIOHost,
  CallIOSession,
  FaceListeners,
  FacePart,
  SinkPlayback,
  SinkPlaybackEnd,
} from "@/lib/call-io";
import type { AvatarRef } from "@/types";

// ── What the call screen offers this plug ───

/** Where the call screen shows and plays the avatar. */
export type FaceMediaElements = {
  video: HTMLVideoElement | null;
  audio: HTMLAudioElement | null;
};

/** The handle of the call screen's video face (components/call/VideoFace.tsx): the Avatar's, plus its media elements. */
export type VideoFaceRef = AvatarRef & {
  mediaElements: () => FaceMediaElements;
};

// ── Settings ───

/** Our server's route for the avatar session. */
const FACE_SESSION_ENDPOINT = "/api/student/call-face-session";
/** LiveKit's avatar protocol: the sound's stream and the three calls. */
const AUDIO_STREAM_TOPIC = "lk.audio_stream";
const RPC_CLEAR_BUFFER = "lk.clear_buffer";
const RPC_PLAYBACK_STARTED = "lk.playback_started";
const RPC_PLAYBACK_FINISHED = "lk.playback_finished";
/** LiveKit's error code for a call the other side doesn't know. */
const RPC_UNSUPPORTED_METHOD = 1400;
/** The sound the avatar takes: 16 kHz, one channel (the sink's format in lib/call-io.ts). */
export const FACE_SAMPLE_RATE = 16_000;
/** How long Join waits for the avatar before giving up. */
export const FACE_READY_WAIT_MS = 90_000;
/** Sound is released to the avatar at most this far ahead of real time. */
export const FACE_LEAD_MS = 1_000;
/** A pass from the lobby is used only this long: Atmee ends a room nobody joined about a minute after the avatar. */
export const WAKE_PASS_FRESH_MS = 45_000;
/** How long the lobby keeps trying to wake a warming avatar. */
const WAKE_WAIT_MS = 6 * 60_000;
/** With no report of the first sound, the avatar is taken to start this long after the sound was sent. */
const ASSUMED_START_DELAY_MS = 500;
/** Added to the estimate of when a speech has finished playing. */
export const FINISH_MARGIN_MS = 300;
/** How often the avatar's audio is checked for its first sound, and the level that counts. */
const SOUND_POLL_MS = 50;
const SOUND_LEVEL = 0.01;
const LOG_PREFIX = "[call-io]";
/** What the log and the hook are told. */
const ROOM_LOST_REASON = "face connection lost";
const AVATAR_LEFT_REASON = "the avatar left the call";
/** Shown to the student when a call has no attempt to run for. */
const MISSING_SESSION_MESSAGE = "Missing attempt ID or stage for the call.";
/** Shown to the student when the avatar didn't come within FACE_READY_WAIT_MS. */
const NOT_READY_MESSAGE = "The avatar is still waking up. Wait a minute, then join again.";

// ── The room pass, and waking the avatar from the lobby ───

/** What our server hands back for one avatar session. */
type RoomPass = { roomUrl: string; roomToken: string; at: number };

/** The passes the lobby asked for, by attempt and stage (null: the wake-up failed). */
const wokenPasses = new Map<string, Promise<RoomPass | null>>();

const passKey = (session: CallIOSession): string => `${session.attemptId}:${session.stage}`;

function wait(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void): void => {
    setTimeout(resolve, ms);
  });
}

/**
 * Asks our server to start an avatar session. While the avatar is warming up (503 with
 * the seconds to wait) it tries again, until `giveUpAt`.
 */
async function requestRoomPass(session: CallIOSession, giveUpAt: number): Promise<RoomPass> {
  for (;;) {
    const response = await fetch(FACE_SESSION_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attemptId: session.attemptId, stage: session.stage }),
    });
    const body = (await response.json().catch((): null => null)) as {
      roomUrl?: unknown;
      roomToken?: unknown;
      retryAfterSeconds?: unknown;
    } | null;
    if (response.ok) {
      const roomUrl = typeof body?.roomUrl === "string" ? body.roomUrl : "";
      const roomToken = typeof body?.roomToken === "string" ? body.roomToken : "";
      if (!roomUrl || !roomToken) {
        throw new Error("The face session came back with no room.");
      }
      return { roomUrl, roomToken, at: Date.now() };
    }
    const retryAfterSeconds =
      response.status === 503 && typeof body?.retryAfterSeconds === "number" ? body.retryAfterSeconds : null;
    if (retryAfterSeconds === null) {
      throw new Error(`Face session failed (${response.status}).`);
    }
    const waitMs = retryAfterSeconds * 1000;
    if (Date.now() + waitMs > giveUpAt) {
      throw new Error("The avatar is still waking up.");
    }
    await wait(waitMs);
  }
}

/**
 * Wakes the avatar while the student is in the lobby: asks for a session now, trying again
 * while the avatar warms up, and keeps the pass for the call. Nothing is billed until our
 * side joins the room. One wake-up at a time per attempt and stage.
 * @param session - The student's attempt and the call stage
 */
export function wakeAtmeeFace(session: CallIOSession): void {
  const key = passKey(session);
  if (wokenPasses.has(key)) {
    return;
  }
  wokenPasses.set(
    key,
    requestRoomPass(session, Date.now() + WAKE_WAIT_MS).catch((): null => null)
  );
}

/** Asks our server to end the session (it finishes even while the page is closing). */
function requestSessionEnd(session: CallIOSession): Promise<void> {
  return fetch(FACE_SESSION_ENDPOINT, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ attemptId: session.attemptId, stage: session.stage }),
    keepalive: true,
  }).then(
    (): void => undefined,
    (): void => undefined
  );
}

// ── The face ───

export type AtmeeFaceOptions = {
  /** The hook's face ref (the video face's handle while it is on the page) and its "is the call active" check. */
  host: CallIOHost;
  /** The call's session (whose avatar is shown); null before the hook has set one. */
  session: () => CallIOSession | null;
};

/** What a byte stream's writer offers. */
type StreamWriter = Awaited<ReturnType<Room["localParticipant"]["streamBytes"]>>;

/** One speech's sound on its way to the avatar. */
type FacePlayback = {
  /** Sound waiting for its turn (the lead). */
  queue: Int16Array[];
  releasedSamples: number;
  firstReleaseAt: number | null;
  startedAt: number | null;
  isEnded: boolean;
  isOver: boolean;
  isStreamClosed: boolean;
  writer: Promise<StreamWriter> | null;
  /** The writes so far, one after the other. */
  sending: Promise<void>;
  releaseTimer: ReturnType<typeof setTimeout> | null;
  finishTimer: ReturnType<typeof setTimeout> | null;
  markStarted: () => void;
  close: (how: SinkPlaybackEnd) => void;
};

/**
 * Builds the face plug on Atmee.
 * @param options - The hook's face ref and the call's session
 * @returns The face part, with the audio sink the voice writes into
 */
export function createAtmeeFace(options: AtmeeFaceOptions): FacePart & { audioSink: AudioSink } {
  let listeners: FaceListeners | null = null;
  let room: Room | null = null;
  /** Who publishes the avatar's video: the sound and the calls go to this identity. */
  let avatarIdentity: string | null = null;
  let isReadyNow = false;
  /** Our own leaving is under way: the disconnect it brings is not a lost connection. */
  let isLeaving = false;
  /** Goes up on every connect and every end: what an older connect still has under way is dropped. */
  let connectRun = 0;
  let readying: Promise<boolean> | null = null;
  /** The session a pass was asked for: the one to end. */
  let sessionToEnd: CallIOSession | null = null;
  /** The speeches whose sound hasn't finished, oldest first. */
  let playbacks: FacePlayback[] = [];
  let stopSoundWatch: (() => void) | null = null;
  let streamCount = 0;
  /** The avatar answered that it doesn't know lk.clear_buffer. */
  let isClearUnsupported = false;
  let unmuteTimer: ReturnType<typeof setTimeout> | null = null;

  const face = (): VideoFaceRef | null => options.host.surface.current as VideoFaceRef | null;

  const mediaElements = (): FaceMediaElements => {
    const handle = face();
    return typeof handle?.mediaElements === "function" ? handle.mediaElements() : { video: null, audio: null };
  };

  // ── The sink: one speech's sound ───

  const closeStream = (playback: FacePlayback): void => {
    if (playback.isStreamClosed || !playback.writer) {
      return;
    }
    playback.isStreamClosed = true;
    const writer = playback.writer;
    playback.sending = playback.sending
      .then(async (): Promise<void> => (await writer).close())
      .catch((err: unknown): void => console.error(err));
  };

  /** With no word from the avatar, the speech is taken to end when its sound has run its length. */
  const armFinishEstimate = (playback: FacePlayback): void => {
    if (playback.isOver || playback.firstReleaseAt === null) {
      return;
    }
    if (playback.finishTimer !== null) {
      clearTimeout(playback.finishTimer);
    }
    const startAt = playback.startedAt ?? playback.firstReleaseAt + ASSUMED_START_DELAY_MS;
    const lengthMs = (playback.releasedSamples / FACE_SAMPLE_RATE) * 1000;
    const waitMs = Math.max(0, startAt + lengthMs + FINISH_MARGIN_MS - Date.now());
    playback.finishTimer = setTimeout((): void => {
      console.info(`${LOG_PREFIX} face: speech end estimated`);
      playback.close("played");
    }, waitMs);
  };

  /** Everything that may go now goes; the rest waits until it is within the lead. */
  const release = (playback: FacePlayback): void => {
    if (playback.isOver || playback.releaseTimer !== null) {
      return;
    }
    while (playback.queue.length > 0) {
      const now = Date.now();
      const next = playback.queue[0];
      const nextMs = (next.length / FACE_SAMPLE_RATE) * 1000;
      if (playback.firstReleaseAt !== null) {
        const releasedMs = (playback.releasedSamples / FACE_SAMPLE_RATE) * 1000;
        const aheadMs = releasedMs + nextMs - (now - playback.firstReleaseAt);
        if (aheadMs > FACE_LEAD_MS) {
          playback.releaseTimer = setTimeout((): void => {
            playback.releaseTimer = null;
            release(playback);
          }, aheadMs - FACE_LEAD_MS);
          return;
        }
      } else {
        playback.firstReleaseAt = now;
      }
      playback.queue.shift();
      playback.releasedSamples += next.length;
      send(playback, next);
    }
    if (playback.isEnded) {
      closeStream(playback);
      armFinishEstimate(playback);
    }
  };

  /** One piece of sound goes to the avatar, on the speech's own stream. */
  const send = (playback: FacePlayback, samples: Int16Array): void => {
    const current = room;
    const destination = avatarIdentity;
    if (!current || !destination) {
      return;
    }
    if (!playback.writer) {
      streamCount += 1;
      playback.writer = current.localParticipant.streamBytes({
        name: `speech-${streamCount}`,
        topic: AUDIO_STREAM_TOPIC,
        destinationIdentities: [destination],
        attributes: { sample_rate: String(FACE_SAMPLE_RATE), num_channels: "1" },
      });
    }
    const writer = playback.writer;
    // The samples as they are stored: 16-bit, little-endian on every machine a browser runs on.
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    playback.sending = playback.sending
      .then(async (): Promise<void> => (await writer).write(bytes))
      .catch((err: unknown): void => console.error(err));
  };

  const begin = (): SinkPlayback => {
    let resolveStarted: () => void = (): void => undefined;
    let resolveFinished: (how: SinkPlaybackEnd) => void = (): void => undefined;
    const started = new Promise<void>((resolve: () => void): void => {
      resolveStarted = resolve;
    });
    const finished = new Promise<SinkPlaybackEnd>((resolve: (how: SinkPlaybackEnd) => void): void => {
      resolveFinished = resolve;
    });

    const playback: FacePlayback = {
      queue: [],
      releasedSamples: 0,
      firstReleaseAt: null,
      startedAt: null,
      isEnded: false,
      isOver: false,
      isStreamClosed: false,
      writer: null,
      sending: Promise.resolve(),
      releaseTimer: null,
      finishTimer: null,
      markStarted: (): void => {
        if (playback.isOver || playback.startedAt !== null) {
          return;
        }
        playback.startedAt = Date.now();
        resolveStarted();
        // A better estimate of its end, now that its start is known.
        if (playback.finishTimer !== null) {
          armFinishEstimate(playback);
        }
      },
      close: (how: SinkPlaybackEnd): void => {
        if (playback.isOver) {
          return;
        }
        playback.isOver = true;
        playback.queue = [];
        if (playback.releaseTimer !== null) {
          clearTimeout(playback.releaseTimer);
          playback.releaseTimer = null;
        }
        if (playback.finishTimer !== null) {
          clearTimeout(playback.finishTimer);
          playback.finishTimer = null;
        }
        closeStream(playback);
        playbacks = playbacks.filter((other: FacePlayback): boolean => other !== playback);
        resolveFinished(how);
      },
    };
    playbacks.push(playback);

    return {
      write: (samples: Int16Array): void => {
        if (playback.isOver || playback.isEnded || samples.length === 0) {
          return;
        }
        playback.queue.push(samples);
        release(playback);
      },
      end: (): void => {
        if (playback.isOver || playback.isEnded) {
          return;
        }
        playback.isEnded = true;
        if (playback.firstReleaseAt === null && playback.queue.length === 0) {
          // A speech with no sound has nothing to play.
          playback.close("played");
          return;
        }
        release(playback);
      },
      started,
      finished,
    };
  };

  /** The avatar's audio is hushed on the page for this long (sound it already has, that it can't be told to drop). */
  const hushFor = (ms: number): void => {
    const audio = mediaElements().audio;
    if (!audio || ms <= 0) {
      return;
    }
    audio.muted = true;
    if (unmuteTimer !== null) {
      clearTimeout(unmuteTimer);
    }
    unmuteTimer = setTimeout((): void => {
      unmuteTimer = null;
      audio.muted = false;
    }, ms);
  };

  const clear = (): void => {
    const open = playbacks;
    const now = Date.now();
    // The longest the avatar may still have to say of what was sent.
    let leftMs = 0;
    for (const playback of open) {
      if (playback.firstReleaseAt !== null) {
        const startAt = playback.startedAt ?? playback.firstReleaseAt + ASSUMED_START_DELAY_MS;
        const lengthMs = (playback.releasedSamples / FACE_SAMPLE_RATE) * 1000;
        leftMs = Math.max(leftMs, startAt + lengthMs + FINISH_MARGIN_MS - now);
      }
    }
    for (const playback of open) {
      playback.close("cleared");
    }
    const current = room;
    const destination = avatarIdentity;
    if (leftMs <= 0 || !current || !destination) {
      // Nothing of it reached the avatar, or it has all been said: nothing to stop.
      return;
    }
    if (isClearUnsupported) {
      hushFor(leftMs);
      return;
    }
    current.localParticipant
      .performRpc({ destinationIdentity: destination, method: RPC_CLEAR_BUFFER, payload: "" })
      .catch((err: unknown): void => {
        // The avatar can't be told to stop: it is hushed until the sound already sent has run out.
        if ((err as { code?: unknown } | null)?.code === RPC_UNSUPPORTED_METHOD) {
          isClearUnsupported = true;
        }
        hushFor(leftMs - (Date.now() - now));
      });
  };

  const audioSink: AudioSink = {
    resume: (): void => {
      const { video, audio } = mediaElements();
      void video?.play().catch((): void => undefined);
      void audio?.play().catch((): void => undefined);
    },
    begin,
    clear,
  };

  // ── What the avatar tells us ───

  /** The oldest speech whose sound has gone out and hasn't started yet has started. */
  const markOldestStarted = (): void => {
    playbacks
      .find((playback: FacePlayback): boolean => playback.firstReleaseAt !== null && playback.startedAt === null)
      ?.markStarted();
  };

  const isFromAvatar = (data: RpcInvocationData): boolean =>
    avatarIdentity === null || data.callerIdentity === avatarIdentity;

  const handlePlaybackStarted = async (data: RpcInvocationData): Promise<string> => {
    if (!isFromAvatar(data)) {
      return "reject";
    }
    markOldestStarted();
    return "ok";
  };

  const handlePlaybackFinished = async (data: RpcInvocationData): Promise<string> => {
    if (!isFromAvatar(data)) {
      return "reject";
    }
    let isInterrupted = false;
    try {
      isInterrupted = (JSON.parse(data.payload) as { interrupted?: unknown }).interrupted === true;
    } catch {
      isInterrupted = false;
    }
    // A speech we cut off was already finished here when it was cleared.
    if (!isInterrupted) {
      playbacks.find((playback: FacePlayback): boolean => playback.isEnded)?.close("played");
    }
    return "ok";
  };

  /** Listens on the avatar's own audio for the first sound of a speech (needs nothing from Atmee). */
  const watchForSound = (mediaTrack: MediaStreamTrack): void => {
    stopSoundWatch?.();
    stopSoundWatch = null;
    try {
      const context = getPlaybackContext();
      const source = context.createMediaStreamSource(new MediaStream([mediaTrack]));
      const analyser = context.createAnalyser();
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const timer = setInterval((): void => {
        const isWaiting = playbacks.some(
          (playback: FacePlayback): boolean => playback.firstReleaseAt !== null && playback.startedAt === null
        );
        if (!isWaiting) {
          return;
        }
        analyser.getFloatTimeDomainData(samples);
        let peak = 0;
        for (let index = 0; index < samples.length; index += 1) {
          peak = Math.max(peak, Math.abs(samples[index]));
        }
        if (peak >= SOUND_LEVEL) {
          markOldestStarted();
        }
      }, SOUND_POLL_MS);
      stopSoundWatch = (): void => {
        clearInterval(timer);
        source.disconnect();
      };
    } catch (err) {
      // Without it `started` still comes from the avatar's own call, if it makes one.
      console.error(err);
    }
  };

  // ── The room ───

  const handlePageHide = (): void => {
    if (sessionToEnd) {
      void requestSessionEnd(sessionToEnd);
    }
  };

  /** Lets go of a room: its speeches are over, and it is left if it is still joined. */
  const leaveRoom = async (): Promise<void> => {
    const current = room;
    room = null;
    isReadyNow = false;
    avatarIdentity = null;
    stopSoundWatch?.();
    stopSoundWatch = null;
    if (unmuteTimer !== null) {
      clearTimeout(unmuteTimer);
      unmuteTimer = null;
    }
    for (const playback of playbacks) {
      playback.close("cleared");
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", handlePageHide);
    }
    if (current) {
      isLeaving = true;
      try {
        await current.disconnect();
      } catch (err) {
        console.error(err);
      }
      isLeaving = false;
    }
  };

  /** The room is lost for good, or the avatar has gone: reported once, and the room is let go. */
  const reportClosed = (lost: Room, reason: string): void => {
    if (room !== lost || !isReadyNow || isLeaving) {
      return;
    }
    connectRun += 1;
    void leaveRoom();
    listeners?.connectionClosed(reason);
  };

  /** Gets a pass, joins the room and waits for the avatar's video. False when this connect was dropped meanwhile. */
  const connect = async (session: CallIOSession, forRun: number, startedAt: number): Promise<boolean> => {
    const elements = mediaElements();
    if (!elements.video || !elements.audio) {
      return false;
    }
    const video = elements.video;
    const audio = elements.audio;

    // The lobby's pass, if it is still fresh; else a new one. A wake-up still under way is
    // waited for (it stays in the map meanwhile, so a second Join waits for the same one).
    const key = passKey(session);
    const woken = wokenPasses.get(key);
    sessionToEnd = session;
    let pass: RoomPass | null = null;
    if (woken) {
      pass = await woken;
      if (wokenPasses.get(key) === woken) {
        wokenPasses.delete(key);
      }
      if (forRun !== connectRun) {
        // Given up while the avatar was still waking: its pass is kept for the next Join.
        if (pass && !wokenPasses.has(key)) {
          wokenPasses.set(key, Promise.resolve(pass));
        }
        return false;
      }
    }
    if (!pass || Date.now() - pass.at > WAKE_PASS_FRESH_MS) {
      pass = await requestRoomPass(session, startedAt + FACE_READY_WAIT_MS);
      if (forRun !== connectRun) {
        return false;
      }
    }

    const { Room: LiveKitRoom, RoomEvent, Track } = await import("livekit-client");
    if (forRun !== connectRun) {
      return false;
    }
    const next = new LiveKitRoom();
    room = next;

    let showVideo: () => void = (): void => undefined;
    const videoShown = new Promise<void>((resolve: () => void): void => {
      showVideo = resolve;
    });
    next.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _publication: unknown, participant: RemoteParticipant): void => {
      if (room !== next) {
        return;
      }
      if (track.kind === Track.Kind.Video) {
        track.attach(video);
        avatarIdentity = participant.identity;
        showVideo();
      } else if (track.kind === Track.Kind.Audio) {
        track.attach(audio);
        watchForSound(track.mediaStreamTrack);
      }
    });
    next.on(RoomEvent.Disconnected, (): void => reportClosed(next, ROOM_LOST_REASON));
    next.on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant): void => {
      if (participant.identity === avatarIdentity) {
        reportClosed(next, AVATAR_LEFT_REASON);
      }
    });
    next.registerRpcMethod(RPC_PLAYBACK_STARTED, handlePlaybackStarted);
    next.registerRpcMethod(RPC_PLAYBACK_FINISHED, handlePlaybackFinished);

    await next.connect(pass.roomUrl, pass.roomToken);
    if (forRun !== connectRun) {
      return false;
    }
    const joinedAt = Date.now();
    await videoShown;
    if (forRun !== connectRun) {
      return false;
    }
    console.info(
      `${LOG_PREFIX} face: room joined ${joinedAt - startedAt} ms, avatar video ${Date.now() - startedAt} ms`
    );
    isReadyNow = true;
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", handlePageHide);
    }
    return true;
  };

  /** One try at getting ready, given up after FACE_READY_WAIT_MS. */
  const makeReady = async (): Promise<boolean> => {
    const session = options.session();
    if (!session || !face()) {
      return false;
    }
    connectRun += 1;
    const forRun = connectRun;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const gaveUp = new Promise<false>((resolve: (isReady: false) => void): void => {
      timer = setTimeout((): void => resolve(false), FACE_READY_WAIT_MS);
    });
    const connected = connect(session, forRun, startedAt).catch((err: unknown): boolean => {
      console.error(err);
      return false;
    });
    const isReady = await Promise.race([connected, gaveUp]);
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (!isReady && forRun === connectRun) {
      // Whatever the connect still has under way is dropped, and its room left.
      connectRun += 1;
      await leaveRoom();
    }
    return isReady;
  };

  return {
    prepare: (): void => undefined,
    isMounted: (): boolean => face() !== null,
    isReady: (): boolean => isReadyNow,
    waitUntilReady: (): Promise<boolean> => {
      if (isReadyNow) {
        return Promise.resolve(true);
      }
      if (!readying) {
        readying = makeReady().finally((): void => {
          readying = null;
        });
      }
      return readying;
    },
    resumePlayback: (): void => audioSink.resume(),
    end: async (): Promise<void> => {
      connectRun += 1;
      const session = sessionToEnd;
      sessionToEnd = null;
      await leaveRoom();
      if (session) {
        await requestSessionEnd(session);
      }
    },
    missingSessionMessage: (): string => MISSING_SESSION_MESSAGE,
    notReadyMessage: (): string => NOT_READY_MESSAGE,
    listen: (next: FaceListeners): (() => void) => {
      listeners = next;
      return (): void => {
        if (listeners === next) {
          listeners = null;
        }
      };
    },
    audioSink,
  };
}
