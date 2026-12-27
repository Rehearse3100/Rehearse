/**
 * audio-playback.ts
 * The shared AudioContext for call sound: resumed from a user gesture, so the browser
 * lets the call be heard.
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
 * Returns or creates a shared AudioContext for TTS playback.
 */
function getPlaybackContext(): AudioContext {
  if (!sharedContext || sharedContext.state === "closed") {
    sharedContext = new AudioContext();
  }
  return sharedContext;
}
