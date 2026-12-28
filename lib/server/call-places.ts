/**
 * call-places.ts — SERVER ONLY
 * The waiting line for live calls: the one place that talks to its two tables
 * (call_lines, call_places) and its two database functions (claim_call_place,
 * keep_call_place; supabase/FULL-SETUP.sql). The avatar vendor allows only so many calls
 * at once, so a student who presses Join claims a place: they get one, or they wait in
 * line, or they already hold one in another tab or on another device.
 * - claimCallPlace: the claim, the "is it my turn?" check and the heartbeat, one request.
 * - keepCallPlace: the check every route that starts or feeds a call makes. The same
 *   single statement refreshes the place, so each turn and each vendor request is a
 *   heartbeat too (a browser may slow a background tab's timer; the call's own requests
 *   keep its place).
 * - releaseCallPlace: gives the place back.
 * The limit is a number in call_lines, read inside the claim; it is never returned from
 * here, and nothing about the line reaches the browser but the student's own status and
 * number in line. Timings: lib/call-place.ts. The hard maximum of a place is the longest
 * call's own last stop (CALL_TIMINGS' backstop) plus a connect allowance.
 * Nothing here knows which simulation or which vendor the call runs on.
 * Design: docs/call-waiting-line-design.md.
 */

import { CALL_TIMINGS } from "@/lib/call-config";
import {
  CALL_PLACE_CONNECT_ALLOWANCE_SECONDS,
  CALL_PLACE_QUIET_SECONDS,
  CALL_PLACE_STALE_SECONDS,
  CALL_PLACE_WAITING_STALE_SECONDS,
  type CallPlaceReply,
} from "@/lib/call-place";
import { createServiceClient } from "@/lib/supabase/server";
import { isGateBypassEnabled } from "@/lib/tempo-test-bypass";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/call-places.ts is server-only.");
}

/** The line real students are on, and the one a server running with the tester flag uses. */
const LIVE_LINE = "live";
const TEST_LINE = "test";

/** A place's hard maximum: the longest call's own last stop, plus the time a call may take to connect. */
export const CALL_PLACE_MAX_SECONDS =
  Math.max(...Object.values(CALL_TIMINGS).map((timings): number => timings.backstop)) +
  CALL_PLACE_CONNECT_ALLOWANCE_SECONDS;

/** The claim's answer: the page's three, or "refused" when the attempt isn't the student's own. */
export type CallPlaceClaim = CallPlaceReply | { status: "refused" };

/** Who asks, and for which call. */
type CallPlaceOwner = { studentId: string; attemptId: string; stage: string };

/**
 * Which line this server's calls are on. A server running with the tester flag shares the
 * live database, so its calls get a line (and a limit) of their own and can never hold up
 * the class.
 * @returns "test" with the tester flag on, otherwise "live"
 */
export function callLineName(): string {
  return isGateBypassEnabled() ? TEST_LINE : LIVE_LINE;
}

/**
 * Claims a place, asks whether it is the student's turn, or says the page is still there:
 * the same request does all three.
 * @param input - The student, their attempt and call stage, the tab's key, whether the tab
 *   is in front (a place is only given then), and whether this is the Join click (a new
 *   call's maximum length starts then)
 * @returns The student's status, with their number in line while waiting
 * @throws When the database refuses or answers something else (a line with no limit included)
 */
export async function claimCallPlace(
  input: CallPlaceOwner & { holder: string; isReady: boolean; isJoin: boolean }
): Promise<CallPlaceClaim> {
  const { data, error } = await createServiceClient().rpc("claim_call_place", {
    p_line: callLineName(),
    p_student_id: input.studentId,
    p_attempt_id: input.attemptId,
    p_stage: input.stage,
    p_holder: input.holder,
    p_is_ready: input.isReady,
    p_is_join: input.isJoin,
    p_quiet_seconds: CALL_PLACE_QUIET_SECONDS,
    p_stale_seconds: CALL_PLACE_STALE_SECONDS,
    p_waiting_stale_seconds: CALL_PLACE_WAITING_STALE_SECONDS,
    p_max_seconds: CALL_PLACE_MAX_SECONDS,
  });
  if (error) {
    throw new Error(`claim_call_place failed: ${error.message}`);
  }
  // A table-returning function comes back as a list of rows (one here); a single row is read too.
  const row = (Array.isArray(data) ? data[0] : data) as
    | { place_status?: unknown; line_position?: unknown }
    | null
    | undefined;
  const status = row?.place_status;
  if (status === "active" || status === "elsewhere" || status === "refused") {
    return { status };
  }
  if (status === "waiting" && typeof row?.line_position === "number") {
    return { status, position: row.line_position };
  }
  throw new Error("claim_call_place returned an answer this server doesn't know.");
}

/**
 * Gives the student's place back (in a call or in line). Nothing to give back is fine.
 * @param input - The student and the tab's key: only that tab's own row is removed
 * @throws When the database refuses
 */
export async function releaseCallPlace(input: { studentId: string; holder: string }): Promise<void> {
  const { error } = await createServiceClient()
    .from("call_places")
    .delete()
    .eq("line", callLineName())
    .eq("student_id", input.studentId)
    .eq("holder", input.holder);
  if (error) {
    throw new Error(`releasing the call place failed: ${error.message}`);
  }
}

/**
 * Whether the student holds a place for this attempt and stage, for a route that starts or
 * feeds a call. The one statement that checks the place also refreshes it, so the request
 * counts as a heartbeat. Never throws: any failure is logged and counts as "no place".
 * @param input - The student, their attempt and the call stage
 * @returns True when the place is theirs and still good
 */
export async function keepCallPlace(input: CallPlaceOwner): Promise<boolean> {
  try {
    const { data, error } = await createServiceClient().rpc("keep_call_place", {
      p_line: callLineName(),
      p_student_id: input.studentId,
      p_attempt_id: input.attemptId,
      p_stage: input.stage,
      p_stale_seconds: CALL_PLACE_STALE_SECONDS,
    });
    if (error) {
      console.error("[call-place] the place check failed:", error);
      return false;
    }
    // A single-value function comes back as the bare value; a one-item list is read too.
    return (Array.isArray(data) ? data[0] : data) === true;
  } catch (error) {
    console.error("[call-place] the place check failed:", error);
    return false;
  }
}
