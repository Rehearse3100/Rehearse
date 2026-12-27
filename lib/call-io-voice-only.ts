/**
 * call-io-voice-only.ts
 * What a live call with no avatar uses (the contracts in lib/call-io.ts; no vendor here):
 * - the speakers as the voice's sink (createSpeakerSink): each piece of sound is queued
 *   right after the one before it on the shared AudioContext (lib/audio-playback.ts), so a
 *   speech starts with its first piece; `finished` resolves only when the last piece has
 *   really played, and clear() stops everything at once;
 * - a face part with nothing to connect (createVoiceOnlyFace): it is there as soon as the
 *   call screen's placeholder (components/call/VoiceOnlyFace.tsx) is on the page, and its
 *   resumePlayback lets the speakers play.
 * lib/call-io-provider.ts builds both. A face that plays the voice itself brings its own
 * sink (FacePart.audioSink) and takes the place of both.
 */

import { getPlaybackContext } from "@/lib/audio-playback";
import type { AudioSink, CallIOHost, FacePart, SinkPlayback, SinkPlaybackEnd } from "@/lib/call-io";

/** The rate of the sound a sink is given (lib/call-io.ts: 16 kHz, one channel, 16-bit). */
export const SINK_SAMPLE_RATE = 16_000;
/** A 16-bit sample's range, to scale it to the -1..1 the browser plays. */
const INT16_SCALE = 32_768;

/** Shown to the student when a call has no attempt to run for. */
const MISSING_SESSION_MESSAGE = "Missing attempt ID or stage for the call.";
/** Shown to the student when the call screen never came up. */
const NOT_READY_MESSAGE = "The call screen is not ready. Reload and try again.";

/** What the speakers need of an AudioContext. */
export type SpeakerContext = Pick<
  AudioContext,
  "currentTime" | "state" | "destination" | "resume" | "createBuffer" | "createBufferSource"
>;

/**
 * The speakers as an audio sink.
 * @param getContext - Where the sound plays (the shared AudioContext by default)
 * @returns The sink a voice plug writes its sound to
 */
export function createSpeakerSink(getContext: () => SpeakerContext = getPlaybackContext): AudioSink {
  /** What stops each playback that hasn't finished. */
  let openPlaybacks: Array<() => void> = [];
  /** When the sound already queued ends, on the context's clock. */
  let queuedUntil = 0;

  const begin = (): SinkPlayback => {
    const context = getContext();
    /** The pieces queued or playing. */
    let sources: AudioBufferSourceNode[] = [];
    let isEnded = false;
    let isOver = false;
    let hasSound = false;
    let startedTimer: ReturnType<typeof setTimeout> | null = null;
    let markStarted: () => void = (): void => undefined;
    let finish: (how: SinkPlaybackEnd) => void = (): void => undefined;
    const started = new Promise<void>((resolve: () => void): void => {
      markStarted = resolve;
    });
    const finished = new Promise<SinkPlaybackEnd>((resolve: (how: SinkPlaybackEnd) => void): void => {
      finish = resolve;
    });

    const close = (how: SinkPlaybackEnd): void => {
      if (isOver) {
        return;
      }
      isOver = true;
      openPlaybacks = openPlaybacks.filter((other: () => void): boolean => other !== stop);
      finish(how);
    };

    const stop = (): void => {
      if (startedTimer !== null) {
        clearTimeout(startedTimer);
      }
      const queued = sources;
      sources = [];
      for (const source of queued) {
        source.onended = null;
        source.stop();
      }
      close("cleared");
    };
    openPlaybacks.push(stop);

    return {
      write: (samples: Int16Array): void => {
        if (isOver || isEnded || samples.length === 0) {
          return;
        }
        const buffer = context.createBuffer(1, samples.length, SINK_SAMPLE_RATE);
        const channel = buffer.getChannelData(0);
        for (let index = 0; index < samples.length; index += 1) {
          channel[index] = samples[index] / INT16_SCALE;
        }
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        // Right after the piece before it, or now when nothing is queued.
        const startAt = Math.max(context.currentTime, queuedUntil);
        queuedUntil = startAt + samples.length / SINK_SAMPLE_RATE;
        sources.push(source);
        source.onended = (): void => {
          sources = sources.filter((other: AudioBufferSourceNode): boolean => other !== source);
          if (isEnded && sources.length === 0) {
            close("played");
          }
        };
        source.start(startAt);
        if (!hasSound) {
          hasSound = true;
          // The first piece waits its turn when an earlier speech is still playing.
          const waitMs = (startAt - context.currentTime) * 1000;
          if (waitMs <= 0) {
            markStarted();
          } else {
            startedTimer = setTimeout(markStarted, waitMs);
          }
        }
      },
      end: (): void => {
        if (isOver) {
          return;
        }
        isEnded = true;
        if (sources.length === 0) {
          close("played");
        }
      },
      started,
      finished,
    };
  };

  return {
    resume: (): void => {
      const context = getContext();
      if (context.state === "suspended") {
        void context.resume();
      }
    },
    begin,
    clear: (): void => {
      const stops = openPlaybacks;
      openPlaybacks = [];
      queuedUntil = 0;
      for (const stop of stops) {
        stop();
      }
    },
  };
}

/**
 * The face part of a call with no avatar: nothing to connect, and never a close of its own.
 * @param host - The hook's face ref (the placeholder's handle while it is on the page)
 * @param sink - The sink the voice plays through, resumed when the call starts
 * @returns The face part
 */
export function createVoiceOnlyFace(host: CallIOHost, sink: AudioSink): FacePart {
  const isOnPage = (): boolean => host.surface.current !== null;
  return {
    prepare: (): void => undefined,
    isMounted: isOnPage,
    isReady: isOnPage,
    waitUntilReady: async (): Promise<boolean> => isOnPage(),
    resumePlayback: (): void => sink.resume(),
    end: async (): Promise<void> => undefined,
    missingSessionMessage: (): string => MISSING_SESSION_MESSAGE,
    notReadyMessage: (): string => NOT_READY_MESSAGE,
    listen: (): (() => void) => (): void => undefined,
  };
}
