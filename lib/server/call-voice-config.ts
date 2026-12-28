/**
 * call-voice-config.ts — SERVER ONLY
 * What the separate call I/O's voice needs from the environment: ElevenLabs' key and the
 * model. Used by POST /api/student/call-speech. The persona voice ids are not here: they
 * belong to the simulation (simulations.call_voice_ids, loaded by
 * lib/server/call-io-access.ts). None of it reaches the browser: the route answers with
 * sound only.
 */

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/call-voice-config.ts is server-only.");
}

/** The variable that holds ElevenLabs' key. */
const API_KEY_VARIABLE = "ELEVENLABS_API_KEY";
/** The optional variable that names another model. */
const MODEL_VARIABLE = "ELEVENLABS_MODEL_ID";
/** The model when that variable isn't set: one of the two ElevenLabs documents at about 100 ms. */
export const DEFAULT_CALL_VOICE_MODEL = "eleven_flash_v2_5";

export type CallVoiceConfig = {
  apiKey: string;
  modelId: string;
};

/**
 * Reads the voice's key and model from the environment.
 * @returns The settings, or the name of the variable that isn't set (for the server log)
 */
export function readCallVoiceConfig(): { ok: true; config: CallVoiceConfig } | { ok: false; missing: string } {
  const apiKey = process.env[API_KEY_VARIABLE]?.trim();
  if (!apiKey) {
    return { ok: false, missing: API_KEY_VARIABLE };
  }
  const modelId = process.env[MODEL_VARIABLE]?.trim() || DEFAULT_CALL_VOICE_MODEL;
  return { ok: true, config: { apiKey, modelId } };
}
