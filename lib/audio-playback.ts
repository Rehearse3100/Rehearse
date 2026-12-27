/**
 * audio-playback.ts
 * The shared AudioContext for call sound: resumed from a user gesture, so the browser
 * lets the call be heard. The live call's speakers (lib/call-io-voice-only.ts) and its
 * microphone capture (lib/call-io-mic.ts) run on it.
 */

let sharedContext: AudioContext | null = null;

/**
 * Resumes the shared AudioContext — call from a user gesture (e.g. Start Call).
 */
export async function resumePlaybackContext(): Promise<void> {
  const ctx = getPlaybackContext();
  if (ctx.state === "suspended") {
    await ctx.resume();
  }
}

/**
 * Returns or creates the shared AudioContext for call sound.
 * @returns The one context (a new one if the last was closed)
 */
export function getPlaybackContext(): AudioContext {
  if (!sharedContext || sharedContext.state === "closed") {
    sharedContext = new AudioContext();
  }
  return sharedContext;
}
