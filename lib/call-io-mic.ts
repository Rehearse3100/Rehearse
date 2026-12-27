/**
 * call-io-mic.ts
 * The student's microphone as plain sound for a hearing plug: 16 kHz, one channel, signed
 * 16-bit samples, in 80 ms frames (1,280 samples). No vendor here; lib/call-io-deepgram.ts
 * sends the frames on.
 * - createMicFramer (pure): turns the blocks of samples the browser hands over, at the
 *   device's rate, into those frames. Muted, a frame is silence: the frames keep coming, so
 *   the hearing's stream stays open, and nothing the student says while muted leaves the page.
 * - startMicCapture (browser only): runs the microphone stream through the worklet in
 *   public/call-io-mic-worklet.js on the shared AudioContext (lib/audio-playback.ts) and
 *   feeds the framer. It never stops the stream's tracks: the call's owner does.
 */

import { getPlaybackContext } from "@/lib/audio-playback";

/** The rate of the frames. */
export const MIC_SAMPLE_RATE = 16_000;
/** One frame: 80 ms, the chunk size the hearing's vendor recommends. */
export const MIC_FRAME_SAMPLES = 1_280;
/** The largest 16-bit sample. */
const INT16_MAX = 32_767;
/** The worklet's address (a file in public/) and the name it registers. */
const MIC_WORKLET_URL = "/call-io-mic-worklet.js";
const MIC_WORKLET_NAME = "call-io-mic";

export type MicFramer = {
  /** Takes the next block of samples (-1..1) at the device's rate. */
  push: (block: Float32Array) => void;
  /** Muted, the frames are silence. */
  setMuted: (isMuted: boolean) => void;
};

export type MicCapture = {
  /** Muted, the frames are silence. */
  setMuted: (isMuted: boolean) => void;
  /** Swaps the microphone stream of a capture under way. */
  replaceInput: (micStream: MediaStream) => void;
  /** Stops the frames (the stream's tracks are left as they are). */
  stop: () => void;
};

/**
 * Turns blocks of samples at the device's rate into 16 kHz frames of MIC_FRAME_SAMPLES.
 * Each output sample is the average of the input samples it covers.
 * @param inputRate - The device's sample rate (the AudioContext's)
 * @param onFrame - Gets each full frame (a new array every time)
 * @returns The framer
 */
export function createMicFramer(inputRate: number, onFrame: (frame: Int16Array) => void): MicFramer {
  /** How many input samples make one output sample. */
  const step = inputRate / MIC_SAMPLE_RATE;
  let frame = new Int16Array(MIC_FRAME_SAMPLES);
  let filled = 0;
  let phase = 0;
  let sum = 0;
  let count = 0;
  let isMuted = false;

  const emit = (value: number): void => {
    const clamped = Math.max(-1, Math.min(1, value));
    frame[filled] = isMuted ? 0 : Math.round(clamped * INT16_MAX);
    filled += 1;
    if (filled === MIC_FRAME_SAMPLES) {
      onFrame(frame);
      frame = new Int16Array(MIC_FRAME_SAMPLES);
      filled = 0;
    }
  };

  return {
    push: (block: Float32Array): void => {
      for (let index = 0; index < block.length; index += 1) {
        sum += block[index];
        count += 1;
        phase += 1;
        if (phase >= step) {
          const value = sum / count;
          // More than once only when the device's rate is below the frames' rate.
          while (phase >= step) {
            emit(value);
            phase -= step;
          }
          sum = 0;
          count = 0;
        }
      }
    },
    setMuted: (next: boolean): void => {
      isMuted = next;
    },
  };
}

/**
 * Starts turning a microphone stream into frames.
 * @param micStream - The call's microphone stream (the lobby's, echo-cancelled)
 * @param onFrame - Gets each 80 ms frame
 * @param isMuted - Whether the capture starts muted
 * @returns The capture, once the frames are on their way
 */
export async function startMicCapture(
  micStream: MediaStream,
  onFrame: (frame: Int16Array) => void,
  isMuted: boolean
): Promise<MicCapture> {
  const context = getPlaybackContext();
  await context.audioWorklet.addModule(MIC_WORKLET_URL);
  const node = new AudioWorkletNode(context, MIC_WORKLET_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: "explicit",
  });
  const framer = createMicFramer(context.sampleRate, onFrame);
  framer.setMuted(isMuted);
  node.port.onmessage = (event: MessageEvent<Float32Array>): void => framer.push(event.data);
  let source = context.createMediaStreamSource(micStream);
  source.connect(node);
  // A node nothing listens to may not be run. The worklet writes no sound, so what reaches
  // the speakers from it is silence.
  node.connect(context.destination);

  return {
    setMuted: (next: boolean): void => framer.setMuted(next),
    replaceInput: (nextStream: MediaStream): void => {
      source.disconnect();
      source = context.createMediaStreamSource(nextStream);
      source.connect(node);
    },
    stop: (): void => {
      node.port.onmessage = null;
      source.disconnect();
      node.disconnect();
    },
  };
}
