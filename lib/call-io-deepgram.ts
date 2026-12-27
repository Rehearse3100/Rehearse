/**
 * call-io-deepgram.ts
 * Deepgram Flux as the live call's hearing (the HearingPart contract in lib/call-io.ts).
 * The browser never holds Deepgram's key: our server hands it a 30-second pass
 * (POST /api/student/call-hearing-pass), which opens the turn-based stream and is not
 * needed again. lib/call-io-provider.ts builds this plug; lib/call-io-compose.ts composes
 * it with a voice and a face.
 *
 * ── What was confirmed in Deepgram's documentation (2026-12-27) ───
 * The stream is a WebSocket at api.deepgram.com, path /v2/listen, with the model, and for
 * raw sound the encoding (linear16) and the sample rate (16 kHz recommended, mono, 80 ms
 * chunks as binary messages). A browser passes its credential as the WebSocket's
 * sub-protocols: the pair "bearer" and the pass (taken from Deepgram's official JavaScript
 * SDK source; the prose docs only say a sub-protocol value is used).
 * Messages from the server are JSON with a `type`. "TurnInfo" carries an `event`:
 * - "StartOfTurn": the student began speaking; it always has words. speechStarted, then
 *   heardSoFar;
 * - "Update": more of the turn, about every quarter second. heardSoFar;
 * - "EndOfTurn": the turn is finished, with its transcript. speechEnded, then utterance
 *   (trimmed; an empty one isn't reported).
 * The eager end of turn is off (its threshold isn't sent), so its two events never come.
 * "Error" is fatal: the server closes after it.
 * The stream takes no keep-alive message and closes after 60 s with no sound and no ping.
 * A browser cannot send pings, so sound never stops: muted, the frames are silence
 * (lib/call-io-mic.ts). Stopping sends {"type":"CloseStream"}.
 *
 * ── Drops ───
 * A close the plug didn't ask for, or an "Error" message, is a drop: it asks for a new pass
 * and opens a new stream, after each wait in HEARING_RECONNECT_DELAYS_MS. Sound during the
 * gap is lost. When every try fails it reports `closed` once, and the composed call I/O
 * passes that to the hook's lost-connection rules. Nothing is reported while the host says
 * the call isn't active. Logs carry codes and counts only, never the student's words.
 */

import type { CallIOSession, HearingPart, HearingPartListeners } from "@/lib/call-io";
import { MIC_SAMPLE_RATE, startMicCapture, type MicCapture } from "@/lib/call-io-mic";

/** Our server's route for the pass. */
const HEARING_PASS_ENDPOINT = "/api/student/call-hearing-pass";
/** Deepgram's turn-based stream. */
const FLUX_STREAM_URL = "wss://api.deepgram.com/v2/listen";
/** The model and the end-of-turn settings (Deepgram's defaults; tuned after tester calls). */
export const FLUX_SETTINGS = { model: "flux-general-en", eot_threshold: 0.7, eot_timeout_ms: 5000 } as const;
/** How long one try at opening the stream may take. */
const CONNECT_TIMEOUT_MS = 8_000;
/** The wait before each try at a new stream after a drop. */
export const HEARING_RECONNECT_DELAYS_MS = [0, 1_000, 2_000] as const;
/** WebSocket.OPEN (the constant isn't there where the tests run). */
const SOCKET_OPEN = 1;
const LOG_PREFIX = "[call-io]";
/** What the log and the hook are told when every try at a new stream failed. */
const CONNECTION_LOST_REASON = "hearing connection lost";
/** Shown to the student when the stream can't be opened at the start of the call. */
const START_ERROR_MESSAGE = "Could not connect the call's hearing. Reload and try again.";

/** The fields this plug reads from a message of the stream. */
type FluxMessage = { type?: unknown; event?: unknown; transcript?: unknown; code?: unknown };

export type DeepgramHearingOptions = {
  /** The call's session (whose pass is asked for); null before the hook has set one. */
  session: () => CallIOSession | null;
  /** True while the call is active: what is heard at any other time is dropped. */
  isActive: () => boolean;
};

/** The stream's address with its settings (the pass is not in it). */
function fluxStreamUrl(): string {
  const query = new URLSearchParams({
    model: FLUX_SETTINGS.model,
    encoding: "linear16",
    sample_rate: String(MIC_SAMPLE_RATE),
    eot_threshold: String(FLUX_SETTINGS.eot_threshold),
    eot_timeout_ms: String(FLUX_SETTINGS.eot_timeout_ms),
  });
  return `${FLUX_STREAM_URL}?${query.toString()}`;
}

function wait(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void): void => {
    setTimeout(resolve, ms);
  });
}

/**
 * Builds the hearing plug on Deepgram Flux.
 * @param options - The call's session and its "is the call active" check
 * @returns The hearing part
 */
export function createDeepgramHearing(options: DeepgramHearingOptions): HearingPart {
  let listeners: HearingPartListeners | null = null;
  let socket: WebSocket | null = null;
  let capture: MicCapture | null = null;
  let isMuted = false;
  /** Goes up on every start() and stop(): what an older run still has under way is dropped. */
  let run = 0;
  let isReconnecting = false;

  const requestPass = async (): Promise<string> => {
    const session = options.session();
    if (!session) {
      throw new Error("No call session to hear in.");
    }
    const response = await fetch(HEARING_PASS_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attemptId: session.attemptId, stage: session.stage }),
    });
    const body = response.ok ? ((await response.json().catch((): null => null)) as { token?: unknown } | null) : null;
    const token = typeof body?.token === "string" ? body.token.trim() : "";
    if (!token) {
      throw new Error(`Hearing pass failed (${response.status}).`);
    }
    return token;
  };

  /** A new stream on a new pass; resolves once it is open. */
  const openStream = async (): Promise<WebSocket> => {
    const pass = await requestPass();
    return new Promise<WebSocket>((resolve: (opened: WebSocket) => void, reject: (reason: Error) => void): void => {
      const next = new WebSocket(fluxStreamUrl(), ["bearer", pass]);
      next.binaryType = "arraybuffer";
      const release = (): void => {
        clearTimeout(timer);
        next.onopen = null;
        next.onerror = null;
        next.onclose = null;
      };
      const timer = setTimeout((): void => {
        release();
        next.close();
        reject(new Error("Hearing did not connect in time."));
      }, CONNECT_TIMEOUT_MS);
      next.onopen = (): void => {
        release();
        resolve(next);
      };
      const fail = (): void => {
        release();
        reject(new Error("Hearing could not connect."));
      };
      next.onerror = fail;
      next.onclose = fail;
    });
  };

  /** Every try at a new stream after a drop; `closed` when none worked. */
  const reconnect = async (forRun: number): Promise<void> => {
    for (const delayMs of HEARING_RECONNECT_DELAYS_MS) {
      await wait(delayMs);
      if (forRun !== run) {
        return;
      }
      try {
        const next = await openStream();
        if (forRun !== run) {
          next.close();
          return;
        }
        attach(next, forRun);
        isReconnecting = false;
        console.info(`${LOG_PREFIX} hearing reconnected`);
        return;
      } catch {
        // The next try, if there is one.
      }
    }
    if (forRun !== run) {
      return;
    }
    isReconnecting = false;
    listeners?.closed(CONNECTION_LOST_REASON);
  };

  /** The stream closed without being asked to, or sent a fatal error. */
  const handleDrop = (forRun: number): void => {
    if (forRun !== run || isReconnecting) {
      return;
    }
    isReconnecting = true;
    const dropped = socket;
    socket = null;
    if (dropped) {
      dropped.onmessage = null;
      dropped.onclose = null;
      dropped.close();
    }
    void reconnect(forRun);
  };

  const handleMessage = (data: unknown, forRun: number): void => {
    if (forRun !== run || typeof data !== "string") {
      return;
    }
    let message: FluxMessage;
    try {
      message = JSON.parse(data) as FluxMessage;
    } catch {
      return;
    }
    if (message.type === "Error") {
      console.warn(`${LOG_PREFIX} hearing error: ${typeof message.code === "string" ? message.code : "unknown"}`);
      handleDrop(forRun);
      return;
    }
    if (message.type !== "TurnInfo" || !options.isActive()) {
      return;
    }
    const transcript = typeof message.transcript === "string" ? message.transcript.trim() : "";
    if (message.event === "StartOfTurn") {
      listeners?.speechStarted();
      if (transcript) {
        listeners?.heardSoFar(transcript);
      }
    } else if (message.event === "Update") {
      if (transcript) {
        listeners?.heardSoFar(transcript);
      }
    } else if (message.event === "EndOfTurn") {
      listeners?.speechEnded();
      if (transcript) {
        listeners?.utterance(transcript);
      }
    }
  };

  /** Makes an open stream the one in use. */
  const attach = (next: WebSocket, forRun: number): void => {
    socket = next;
    next.onmessage = (event: MessageEvent): void => handleMessage(event.data, forRun);
    next.onclose = (): void => handleDrop(forRun);
  };

  /** One frame of sound goes out, unless no stream is open (a gap between two streams). */
  const sendFrame = (frame: Int16Array): void => {
    if (socket?.readyState === SOCKET_OPEN) {
      socket.send(frame);
    }
  };

  /** Ends the run under way: the stream is told and closed, the capture stopped. */
  const closeAll = (): void => {
    run += 1;
    isReconnecting = false;
    const open = socket;
    socket = null;
    if (open) {
      open.onmessage = null;
      open.onclose = null;
      if (open.readyState === SOCKET_OPEN) {
        open.send(JSON.stringify({ type: "CloseStream" }));
      }
      open.close();
    }
    capture?.stop();
    capture = null;
  };

  return {
    start: async (micStream: MediaStream): Promise<void> => {
      closeAll();
      const forRun = run;
      try {
        const next = await openStream();
        if (forRun !== run) {
          next.close();
          return;
        }
        attach(next, forRun);
        const started = await startMicCapture(micStream, sendFrame, isMuted);
        if (forRun !== run) {
          started.stop();
          return;
        }
        capture = started;
        // A mute that came while the capture was starting.
        capture.setMuted(isMuted);
      } catch (err) {
        console.error(err);
        if (forRun === run) {
          closeAll();
        }
        throw new Error(START_ERROR_MESSAGE);
      }
    },
    replaceInput: (micStream: MediaStream): void => {
      capture?.replaceInput(micStream);
    },
    setMuted: (next: boolean): void => {
      isMuted = next;
      capture?.setMuted(next);
    },
    stop: closeAll,
    listen: (next: HearingPartListeners): (() => void) => {
      listeners = next;
      return (): void => {
        if (listeners === next) {
          listeners = null;
        }
      };
    },
  };
}
