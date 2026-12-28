/**
 * call-io-access.ts — SERVER ONLY
 * The checks the separate call I/O's routes share (POST /api/student/call-hearing-pass,
 * POST /api/student/call-speech and /api/student/call-face-session), in this order:
 * 1. a signed-in student (401 otherwise);
 * 2. the server-side test bypass flag is on (404 otherwise: without it the routes are not
 *    there at all, so students keep the call they have);
 * 3. a JSON body with attemptId and a call stage, "discovery" or "objections" (400);
 * 4. the attempt is the student's own and is Tempo's (404).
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
import { TEMPO_SIMULATION_ID } from "@/lib/constants";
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
 * Runs the checks for one request.
 * @param request - The route's request (its JSON body is read here, once)
 * @returns The attempt id, the stage, the body and the stage's ids, or the response that refuses the request
 */
export async function checkCallIOAccess(request: Request): Promise<CallIOAccess> {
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
  const { data: attempt, error: attemptError } = await supabase
    .from("attempts")
    .select("id, simulation_id, simulations(call_voice_ids, call_avatar_ids)")
    .eq("id", attemptId)
    .eq("student_id", auth.session.studentId)
    .maybeSingle();
  if (attemptError) {
    console.error("[call-io] attempt lookup failed:", attemptError);
  }
  if (attemptError || !attempt || attempt.simulation_id !== TEMPO_SIMULATION_ID) {
    return refuse("Attempt not found.", 404);
  }

  // The attempt's own simulation (the join comes back as one row, or as a one-row list).
  const joined: unknown = attempt.simulations;
  const simulation = (Array.isArray(joined) ? joined[0] : joined) as
    | { call_voice_ids?: unknown; call_avatar_ids?: unknown }
    | null
    | undefined;

  return {
    ok: true,
    attemptId,
    stage,
    body,
    voiceId: idForStage(simulation?.call_voice_ids, stage),
    avatarId: idForStage(simulation?.call_avatar_ids, stage),
  };
}
