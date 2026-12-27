/**
 * call-io-elevenlabs.ts
 * ElevenLabs as the live call's voice (the VoicePart contract in lib/call-io.ts). The
 * browser never talks to ElevenLabs and holds no key, pass, voice id or model: it asks our
 * server for the speech (POST /api/student/call-speech) and gets the sound back as a
 * stream, which it writes to the audio sink it was given (the speakers, or a face that
 * plays the voice). lib/call-io-provider.ts builds this plug; lib/call-io-compose.ts
 * composes it with a hearing and a face.
 *
 * ── Why through our server (ElevenLabs' documentation, 2026-12-27) ───
 * ElevenLabs has a single-use pass for browsers, but only for its WebSocket, which its own
 * docs advise against when the whole text is known up front (it buffers, so it can be
 * slower). A reply's text is whole, so the server calls the HTTP streaming endpoint, which
 * takes the key only, and passes the sound on: 16 kHz, one channel, signed 16-bit,
 * little-endian (the sink's format).
 *
 * ── A speech ───
 * `sent` resolves when the server has started answering with sound, and rejects when it
 * couldn't (that speech is then not in flight and its `finished` never settles).
 * The sound goes to the sink as it arrives, in pieces of SINK_CHUNK_SAMPLES, so the persona
 * starts speaking with the first piece. `started` and `finished` are the sink's own: the
 * first sound really playing, and the last one really played (or cleared).
 * cancel() and stopAll() cancel the requests and clear the sink at once; the sink has one
 * queue, so cancel() stops whatever is playing, as stopAll() does.
 * A stream that breaks midway plays what arrived, then finishes. VOICE_FAILURES_BEFORE_CLOSED
 * failed speeches in a row are reported as `closed`, once; a speech that works resets the count.
 */

import type { AudioSink, CallIOSession, PartListeners, SinkPlayback, Speech, VoicePart } from "@/lib/call-io";

/** Our server's route for the speech. */
const SPEECH_ENDPOINT = "/api/student/call-speech";
/** The sink gets the sound in pieces of this many samples: 100 ms at 16 kHz. */
export const SINK_CHUNK_SAMPLES = 1_600;
/** This many failed speeches in a row and the voice's connection counts as lost. */
export const VOICE_FAILURES_BEFORE_CLOSED = 2;
/** What the log and the hook are told then. */
const CONNECTION_LOST_REASON = "voice connection lost";

export type ElevenLabsVoiceOptions = {
  /** The call's session (whose voice speaks); null before the hook has set one. */
  session: () => CallIOSession | null;
  /** Where the sound goes. */
  sink: AudioSink;
};

/** A speech that hasn't finished: `stop` cancels its request and settles it as cut off. */
type SpeechInFlight = { stop: () => void };

/**
 * Writes a stream of 16-bit little-endian samples to a playback, in pieces of
 * SINK_CHUNK_SAMPLES (the last one is whatever is left). A chunk of the stream may end in
 * the middle of a sample: its first byte waits for the next chunk.
 */
async function pumpSound(body: ReadableStream<Uint8Array>, playback: SinkPlayback): Promise<void> {
  const reader = body.getReader();
  const piece = new Int16Array(SINK_CHUNK_SAMPLES);
  let filled = 0;
  let waitingByte: number | null = null;

  const add = (low: number, high: number): void => {
    // Stored in an Int16Array, the two bytes read as one signed sample.
    piece[filled] = low | (high << 8);
    filled += 1;
    if (filled === SINK_CHUNK_SAMPLES) {
      playback.write(piece.slice());
      filled = 0;
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    let index = 0;
    if (waitingByte !== null && value.length > 0) {
      add(waitingByte, value[0]);
      waitingByte = null;
      index = 1;
    }
    for (; index + 1 < value.length; index += 2) {
      add(value[index], value[index + 1]);
    }
    if (index < value.length) {
      waitingByte = value[index];
    }
  }
  if (filled > 0) {
    playback.write(piece.slice(0, filled));
  }
}

/**
 * Builds the voice plug on ElevenLabs, through our server.
 * @param options - The call's session and the sink the sound goes to
 * @returns The voice part
 */
export function createElevenLabsVoice(options: ElevenLabsVoiceOptions): VoicePart {
  let listeners: PartListeners | null = null;
  /** The speeches that went out and haven't finished, oldest first. */
  let speeches: SpeechInFlight[] = [];
  let failuresInARow = 0;

  /** A speech failed (the request, or its stream midway). */
  const countFailure = (): void => {
    failuresInARow += 1;
    if (failuresInARow >= VOICE_FAILURES_BEFORE_CLOSED) {
      failuresInARow = 0;
      listeners?.closed(CONNECTION_LOST_REASON);
    }
  };

  const requestSpeech = async (text: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> => {
    const session = options.session();
    if (!session) {
      throw new Error("No call session to speak in.");
    }
    const response = await fetch(SPEECH_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attemptId: session.attemptId, stage: session.stage, text }),
      signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`Speech request failed (${response.status}).`);
    }
    return response.body;
  };

  const speak = (text: string): Speech => {
    const abort = new AbortController();
    const playback = options.sink.begin();
    let isOver = false;
    let isCutShort = false;
    let finish: (how: string) => void = (): void => undefined;
    const finished = new Promise<string>((resolve: (how: string) => void): void => {
      finish = resolve;
    });

    /** The speech is over. `how` null: it never went out, so it has no end to report. */
    const settle = (how: string | null): void => {
      if (isOver) {
        return;
      }
      isOver = true;
      speeches = speeches.filter((other: SpeechInFlight): boolean => other !== inFlight);
      if (how !== null) {
        finish(how);
      }
    };
    const inFlight: SpeechInFlight = {
      stop: (): void => {
        abort.abort();
        settle("cut off");
      },
    };
    speeches.push(inFlight);

    void playback.finished.then((how: "played" | "cleared"): void => {
      settle(how === "cleared" ? "cut off" : isCutShort ? "cut short" : "played in full");
    });

    const sent = (async (): Promise<void> => {
      let body: ReadableStream<Uint8Array>;
      try {
        body = await requestSpeech(text, abort.signal);
      } catch (err) {
        if (abort.signal.aborted) {
          // Stopped before any sound came: it went out and was cut off, which isn't a failure.
          return;
        }
        settle(null);
        playback.end();
        countFailure();
        throw err;
      }
      void pumpSound(body, playback).then(
        (): void => {
          failuresInARow = 0;
          playback.end();
        },
        (err: unknown): void => {
          if (abort.signal.aborted) {
            return;
          }
          // The stream broke midway: what arrived is played, then the speech finishes.
          console.error(err);
          isCutShort = true;
          countFailure();
          playback.end();
        }
      );
    })();

    return {
      sent,
      finished,
      started: playback.started,
      cancel: (): void => {
        if (isOver) {
          return;
        }
        inFlight.stop();
        options.sink.clear();
      },
    };
  };

  return {
    speak,
    stopAll: (): void => {
      const stopping = speeches;
      for (const speech of stopping) {
        speech.stop();
      }
      options.sink.clear();
    },
    inFlight: (): number => speeches.length,
    listen: (next: PartListeners): (() => void) => {
      listeners = next;
      return (): void => {
        if (listeners === next) {
          listeners = null;
        }
      };
    },
  };
}
