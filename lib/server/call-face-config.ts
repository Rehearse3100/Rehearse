/**
 * call-face-config.ts — SERVER ONLY
 * What the separate call I/O's face needs besides the simulation's own ids: Atmee's
 * address, and Atmee's key from the environment. Used by /api/student/call-face-session.
 * The persona avatar ids are not here: they belong to the simulation
 * (simulations.call_avatar_ids, loaded by lib/server/call-io-access.ts). None of it
 * reaches the browser: the route answers with a room's address and token only.
 */

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/call-face-config.ts is server-only.");
}

/** Atmee's API (its docs: "The base URL"; also the default of LiveKit's Atmee plugin). */
export const ATMEE_API_URL = "https://api.atmanity.us";

/** The variable that holds Atmee's key (one key, allowed every avatar the simulations use). */
const API_KEY_VARIABLE = "ATMEE_API_KEY";

/**
 * Reads Atmee's key from the environment.
 * @returns The key, or null when it isn't set
 */
export function readCallFaceKey(): string | null {
  return process.env[API_KEY_VARIABLE]?.trim() || null;
}
