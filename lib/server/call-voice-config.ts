/**
 * call-voice-config.ts — SERVER ONLY
 * The persona voices of the separate call I/O, read from the environment: ElevenLabs' key,
 * one voice id per call stage (Dana for discovery, Dr. Kim for objections) and the model.
 * Used by POST /api/student/call-speech. Nothing here is hard-coded but the default model,
 * and none of it reaches the browser: the route answers with sound only.
 */

import type { CallIOStage } from "@/lib/call-io";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/call-voice-config.ts is server-only.");
}

/** The variable that holds ElevenLabs' key. */
const API_KEY_VARIABLE = "ELEVENLABS_API_KEY";
/** The variable that holds each call stage's voice id. */
const VOICE_ID_VARIABLES: Record<CallIOStage, string> = {
  discovery: "ELEVENLABS_VOICE_ID_DISCOVERY",
  objections: "ELEVENLABS_VOICE_ID_OBJECTIONS",
};
/** The optional variable that names another model. */
const MODEL_VARIABLE = "ELEVENLABS_MODEL_ID";
/** The model when that variable isn't set: one of the two ElevenLabs documents at about 100 ms. */
export const DEFAULT_CALL_VOICE_MODEL = "eleven_flash_v2_5";

export type CallVoiceConfig = {
  apiKey: string;
  voiceId: string;
  modelId: string;
};

/**
 * Reads a call stage's voice settings from the environment.
 * @param stage - The call stage whose persona speaks
 * @returns The settings, or the name of the first variable that isn't set (for the server log)
 */
export function readCallVoiceConfig(
  stage: CallIOStage
): { ok: true; config: CallVoiceConfig } | { ok: false; missing: string } {
  const apiKey = process.env[API_KEY_VARIABLE]?.trim();
  if (!apiKey) {
    return { ok: false, missing: API_KEY_VARIABLE };
  }
  const voiceId = process.env[VOICE_ID_VARIABLES[stage]]?.trim();
  if (!voiceId) {
    return { ok: false, missing: VOICE_ID_VARIABLES[stage] };
  }
  const modelId = process.env[MODEL_VARIABLE]?.trim() || DEFAULT_CALL_VOICE_MODEL;
  return { ok: true, config: { apiKey, voiceId, modelId } };
}
