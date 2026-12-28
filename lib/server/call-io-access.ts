/**
 * call-io-access.ts — SERVER ONLY
 * The checks the separate call I/O's routes share (POST /api/student/call-hearing-pass,
 * POST /api/student/call-speech and /api/student/call-face-session), in this order:
 * 1. a signed-in student (401 otherwise);
 * 2. the server-side test bypass flag is on (404 otherwise: without it the routes are not
 *    there at all, so students keep the call they have);
 * 3. a JSON body with attemptId and a call stage, "discovery" or "objections" (400);
 * 4. the attempt is the student's own and is Tempo's (404);
 * 5. the student holds a place in the waiting line for this attempt and stage (409
 *    otherwise; lib/server/call-places.ts). The one statement that checks the place also
 *    refreshes it, so every request here is a heartbeat for the call. It runs alongside
 *    the attempt's query, so it adds no wait. Ending a face session (DELETE) skips it
 *    (withoutPlace): that must work after the place is gone, too;
 * 6. the route's rate cap (429 otherwise; lib/server/action-limits.ts), checked inside the
 *    same database call as the place, so it adds no round trip. Each route names its
 *    action.
 * The same checks as POST /api/student/anam-session, plus the flag. A database error is
 * logged here and answered as "not found"; nothing of it reaches the browser.
 *
 * The same query that loads the attempt also loads its own simulation's persona voice and
 * avatar ids for the call (simulations.call_voice_ids and call_avatar_ids: JSON maps by
 * call stage, as the Anam ids are), and the result carries the ones for the request's
 * stage ("" when the simulation has none). They are for the routes' calls to the vendors
 * only: no route returns them to the browser.
 */

import { NextResponse } from "next/server";
import { requireStudentApi } from "@/lib/api-auth";
import type { CallIOStage } from "@/lib/call-io";
import { CALL_PLACE_ENDED_MESSAGE } from "@/lib/call-place";
import { TEMPO_SIMULATION_ID } from "@/lib/constants";
import { limitedResponse, type ActionName } from "@/lib/server/action-limits";
import { keepCallPlace } from "@/lib/server/call-places";
import { createServiceClient } from "@/lib/supabase/server";
import { isAnamSessionStage, normalizeAnamIdMap } from "@/lib/tempo-anam-config";
import { isGateBypassEnabled } from "@/lib/tempo-test-bypass";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/call-io-access.ts is server-only.");
}

/** A request that passed every check (with its parsed body and the stage's ids), or the response to send back. */
export type CallIOAccess =
  | {
      ok: true;
      /** The signed-in student. */
      studentId: string;
      attemptId: string;
      stage: CallIOStage;
      body: Record<string, unknown>;
      /** The simulation's voice id for this stage ("" when it has none). Never sent to the browser. */
      voiceId: string;
      /** The simulation's avatar id for this stage ("" when it has none). Never sent to the browser. */
      avatarId: string;
    }
  | { ok: false; response: NextResponse };

function refuse(error: string, status: number): CallIOAccess {
  return { ok: false, response: NextResponse.json({ error }, { status }) };
}

/** The id a simulation's map holds for a call stage ("" when the map or the stage is missing). */
function idForStage(ids: unknown, stage: CallIOStage): string {
  return normalizeAnamIdMap(ids)?.[stage] ?? "";
}

/**
 * What a route's place check is: the route's action (its place and its rate cap are
 * checked together), or none at all for a request that ends something and must work
 * without a place.
 */
export type CallIOAccessOptions = { action: ActionName } | { withoutPlace: true };

/**
 * Runs the checks for one request.
 * @param request - The route's request (its JSON body is read here, once)
 * @param options - The route's action; or withoutPlace, to skip the place and rate checks
 *   (every other check still runs)
 * @returns The attempt id, the stage, the body and the stage's ids, or the response that refuses the request
 */
export async function checkCallIOAccess(request: Request, options: CallIOAccessOptions): Promise<CallIOAccess> {
  const auth = await requireStudentApi();
  if (!auth.ok) {
    return { ok: false, response: auth.response };
  }

  // Testers only.
  if (!isGateBypassEnabled()) {
    return refuse("Not found.", 404);
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return refuse("Invalid request.", 400);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return refuse("Invalid request.", 400);
  }
  const body = raw as Record<string, unknown>;
  const attemptId = typeof body.attemptId === "string" ? body.attemptId.trim() : "";
  const stage = typeof body.stage === "string" ? body.stage.trim() : "";
  if (!attemptId || !isAnamSessionStage(stage)) {
    return refuse("attemptId and a call stage are required.", 400);
  }

  const supabase = createServiceClient();
  // The place check (which also refreshes the place, and holds the route's rate check)
  // runs alongside the attempt's query.
  const action = "action" in options ? options.action : null;
  const [{ data: attempt, error: attemptError }, place] = await Promise.all([
    supabase
      .from("attempts")
      .select("id, simulation_id, simulations(call_voice_ids, call_avatar_ids)")
      .eq("id", attemptId)
      .eq("student_id", auth.session.studentId)
      .maybeSingle(),
    action ? keepCallPlace({ studentId: auth.session.studentId, attemptId, stage }, action) : Promise.resolve(null),
  ]);
  if (attemptError) {
    console.error("[call-io] attempt lookup failed:", attemptError);
  }
  if (attemptError || !attempt || attempt.simulation_id !== TEMPO_SIMULATION_ID) {
    return refuse("Attempt not found.", 404);
  }
  if (action && place) {
    if (!place.hasPlace) {
      return refuse(CALL_PLACE_ENDED_MESSAGE, 409);
    }
    if (place.refusal) {
      return { ok: false, response: limitedResponse(action, place.refusal) };
    }
  }

  // The attempt's own simulation (the join comes back as one row, or as a one-row list).
  const joined: unknown = attempt.simulations;
  const simulation = (Array.isArray(joined) ? joined[0] : joined) as
    | { call_voice_ids?: unknown; call_avatar_ids?: unknown }
    | null
    | undefined;

  return {
    ok: true,
    studentId: auth.session.studentId,
    attemptId,
    stage,
    body,
    voiceId: idForStage(simulation?.call_voice_ids, stage),
    avatarId: idForStage(simulation?.call_avatar_ids, stage),
  };
}
