/**
 * call-io-mic.test.ts
 * lib/call-io-mic.ts's framer (pure): blocks of samples at the device's rate become 16 kHz
 * frames of 80 ms, each sample the average of the input it covers; frames span blocks;
 * muted frames are silence and keep coming; loud input is clamped. The browser's capture
 * itself (startMicCapture: the worklet and the AudioContext) needs a browser and is not
 * covered here.
 */

import { describe, expect, it } from "vitest";
import { createMicFramer, MIC_FRAME_SAMPLES, MIC_SAMPLE_RATE } from "@/lib/call-io-mic";

/** A framer at this device rate, and the frames it has produced. */
function build(inputRate: number): { framer: ReturnType<typeof createMicFramer>; frames: Int16Array[] } {
  const frames: Int16Array[] = [];
  const framer = createMicFramer(inputRate, (frame) => frames.push(frame));
  return { framer, frames };
}

describe("createMicFramer", () => {
  it("a frame is 80 ms at 16 kHz", () => {
    expect(MIC_SAMPLE_RATE).toBe(16_000);
    expect(MIC_FRAME_SAMPLES).toBe(1_280);
    expect((MIC_FRAME_SAMPLES / MIC_SAMPLE_RATE) * 1000).toBe(80);
  });

  it("48 kHz in: three samples make one, and 80 ms of sound makes one frame", () => {
    const { framer, frames } = build(48_000);
    framer.push(new Float32Array(3_840 - 3).fill(0.5));
    expect(frames).toHaveLength(0);
    framer.push(new Float32Array(3).fill(0.5));
    expect(frames).toHaveLength(1);
    expect(frames[0]).toHaveLength(MIC_FRAME_SAMPLES);
    expect(frames[0]?.every((sample) => sample === 16_384)).toBe(true);
  });

  it("each output sample is the average of the input it covers", () => {
    const { framer, frames } = build(48_000);
    const block = new Float32Array(3_840);
    for (let index = 0; index < block.length; index += 3) {
      block[index] = 0.3;
      block[index + 1] = 0.6;
      block[index + 2] = 0.9;
    }
    framer.push(block);
    // The average of 0.3, 0.6 and 0.9 is 0.6.
    expect(frames[0]?.[0]).toBe(Math.round(0.6 * 32_767));
    expect(new Set(Array.from(frames[0] ?? [])).size).toBe(1);
  });

  it("frames span the browser's 128-sample blocks, and each is a new array", () => {
    const { framer, frames } = build(48_000);
    for (let block = 0; block < 60; block += 1) {
      framer.push(new Float32Array(128).fill(0.25));
    }
    // 60 blocks of 128 samples are 7,680 samples: two frames.
    expect(frames).toHaveLength(2);
    expect(frames[0]).not.toBe(frames[1]);
    expect(frames[1]?.every((sample) => sample === Math.round(0.25 * 32_767))).toBe(true);
  });

  it("44.1 kHz in: one second of sound is 16,000 samples out", () => {
    const { framer, frames } = build(44_100);
    framer.push(new Float32Array(44_100).fill(0.1));
    // 16,000 samples are twelve full frames, with half a frame waiting.
    expect(frames).toHaveLength(12);
    // A second second (and a few samples over, so rounding can't hold the last one back): 25 frames.
    framer.push(new Float32Array(44_100 + 10).fill(0.1));
    expect(frames).toHaveLength(25);
  });

  it("muted, the frames are silence and keep coming; unmuted, the sound is back", () => {
    const { framer, frames } = build(48_000);
    framer.setMuted(true);
    framer.push(new Float32Array(3_840).fill(0.5));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.every((sample) => sample === 0)).toBe(true);

    framer.setMuted(false);
    framer.push(new Float32Array(3_840).fill(0.5));
    expect(frames).toHaveLength(2);
    expect(frames[1]?.every((sample) => sample === 16_384)).toBe(true);
  });

  it("sound louder than full scale is clamped", () => {
    const { framer, frames } = build(48_000);
    const block = new Float32Array(3_840).fill(1.7);
    block.fill(-1.7, 1_920);
    framer.push(block);
    expect(frames[0]?.[0]).toBe(32_767);
    expect(frames[0]?.[MIC_FRAME_SAMPLES - 1]).toBe(-32_767);
  });

  it("a device slower than the frames' rate still fills frames (each sample repeated)", () => {
    const { framer, frames } = build(8_000);
    framer.push(new Float32Array(640).fill(0.5));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.every((sample) => sample === 16_384)).toBe(true);
  });
});
