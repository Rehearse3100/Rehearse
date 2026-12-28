/**
 * call-face-config.ts — SERVER ONLY
 * The persona faces of the separate call I/O, read from the environment: Atmee's key and
 * one avatar id per call stage (Dana for discovery, Dr. Kim for objections). Used by
 * /api/student/call-face-session. Nothing here is hard-coded but Atmee's address, and
 * none of it reaches the browser: the route answers with a room's address and token only.
 */

import type { CallIOStage } from "@/lib/call-io";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/call-face-config.ts is server-only.");
}

/** Atmee's API (its docs: "The base URL"; also the default of LiveKit's Atmee plugin). */
export const ATMEE_API_URL = "https://api.atmanity.us";

/** The variable that holds Atmee's key (one key, allowed both avatars). */
const API_KEY_VARIABLE = "ATMEE_API_KEY";
/** The variable that holds each call stage's avatar id. */
const AVATAR_ID_VARIABLES: Record<CallIOStage, string> = {
  discovery: "ATMEE_AVATAR_ID_DISCOVERY",
  objections: "ATMEE_AVATAR_ID_OBJECTIONS",
};

export type CallFaceConfig = {
  apiKey: string;
  avatarId: string;
};

/**
 * Reads Atmee's key from the environment.
 * @returns The key, or null when it isn't set
 */
export function readCallFaceKey(): string | null {
  return process.env[API_KEY_VARIABLE]?.trim() || null;
}

/**
 * Reads a call stage's face settings from the environment.
 * @param stage - The call stage whose persona is shown
 * @returns The settings, or the name of the first variable that isn't set (for the server log)
 */
export function readCallFaceConfig(
  stage: CallIOStage
): { ok: true; config: CallFaceConfig } | { ok: false; missing: string } {
  const apiKey = readCallFaceKey();
  if (!apiKey) {
    return { ok: false, missing: API_KEY_VARIABLE };
  }
  const avatarId = process.env[AVATAR_ID_VARIABLES[stage]]?.trim();
  if (!avatarId) {
    return { ok: false, missing: AVATAR_ID_VARIABLES[stage] };
  }
  return { ok: true, config: { apiKey, avatarId } };
}
