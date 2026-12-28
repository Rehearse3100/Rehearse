/**
 * call-places.ts — SERVER ONLY
 * The waiting line for live calls: the one place that talks to its two tables
 * (call_lines, call_places) and its database functions (claim_call_place,
 * keep_call_place_limited, use_call_session; supabase/FULL-SETUP.sql). The avatar vendor allows only so many calls
 * at once, so a student who presses Join claims a place: they get one, or they wait in
 * line, or they already hold one in another tab or on another device.
 * - claimCallPlace: the claim, the "is it my turn?" check and the heartbeat, one request.
 * - keepCallPlace: the check every route that feeds a call makes. The same single
 *   statement refreshes the place, so each turn and each vendor request is a heartbeat
 *   too (a browser may slow a background tab's timer; the call's own requests keep its
 *   place). The route's rate check (lib/server/action-limits.ts) rides in that same
 *   database call (keep_call_place_limited), so a turn or a spoken reply makes one round
 *   trip for both.
 * - mayStartCallSession / countCallSessionStart: for a route that starts a vendor
 *   session. A Join allows only CALL_SESSION_STARTS_PER_JOIN of them (use_call_session):
 *   the route asks before it asks the vendor, and counts once the vendor has answered.
 *   Both are the place check too.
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
  CALL_SESSION_STARTS_PER_JOIN,
  actionCapArgs,
  readActionRefusal,
  studentSubject,
  type ActionName,
  type ActionRefusal,
} from "@/lib/server/action-limits";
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
 * Which line this server's calls are on: every server with the tester flag on shares the
 * "test" line (and its limit), every server without it the "live" line. The flag is on in
 * the live deployment too, so while it is, the live site's calls are on "test", together
 * with any other server that runs with the flag on against the same database.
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

/** A call route's check: no place, or a place and whether the route's rate cap refused the request. */
export type CallPlaceCheck = { hasPlace: false } | { hasPlace: true; refusal: ActionRefusal | null };

/**
 * Whether the student holds a place for this attempt and stage, and whether the route's
 * rate cap lets this request through: one database call for both. The statement that
 * checks the place also refreshes it, so the request counts as a heartbeat (also when the
 * cap refuses it). A student with no place is not counted. Never throws: any failure is
 * logged and counts as "no place".
 * @param input - The student, their attempt and the call stage
 * @param action - What the route does (its caps are in lib/server/action-limits.ts)
 * @returns No place; or a place, with the refusal when the cap was reached
 */
export async function keepCallPlace(input: CallPlaceOwner, action: ActionName): Promise<CallPlaceCheck> {
  try {
    const { data, error } = await createServiceClient().rpc("keep_call_place_limited", {
      p_line: callLineName(),
      p_student_id: input.studentId,
      p_attempt_id: input.attemptId,
      p_stage: input.stage,
      p_stale_seconds: CALL_PLACE_STALE_SECONDS,
      p_subject: studentSubject(input.studentId),
      p_action: action,
      ...actionCapArgs(action),
    });
    if (error) {
      console.error("[call-place] the place check failed:", error);
      return { hasPlace: false };
    }
    // A table-returning function comes back as a list of rows (one here); a single row is read too.
    const row = (Array.isArray(data) ? data[0] : data) as { has_place?: unknown } | null | undefined;
    if (row?.has_place !== true) {
      return { hasPlace: false };
    }
    return { hasPlace: true, refusal: readActionRefusal(row) };
  } catch (error) {
    console.error("[call-place] the place check failed:", error);
    return { hasPlace: false };
  }
}

/** One use_call_session call. Never throws: any failure is logged and counts as "no". */
async function runSessionCheck(input: CallPlaceOwner, isStart: boolean): Promise<boolean> {
  try {
    const { data, error } = await createServiceClient().rpc("use_call_session", {
      p_line: callLineName(),
      p_student_id: input.studentId,
      p_attempt_id: input.attemptId,
      p_stage: input.stage,
      p_stale_seconds: CALL_PLACE_STALE_SECONDS,
      p_max_starts: CALL_SESSION_STARTS_PER_JOIN,
      p_is_start: isStart,
    });
    if (error) {
      console.error("[call-place] the session check failed:", error);
      return false;
    }
    // A single-value function comes back as the bare value; a one-item list is read too.
    return (Array.isArray(data) ? data[0] : data) === true;
  } catch (error) {
    console.error("[call-place] the session check failed:", error);
    return false;
  }
}

/**
 * Whether the student holds a place for this attempt and stage on which one more vendor
 * session may start. Asked before the vendor is; counts nothing. It is the place check
 * too, and refreshes the place.
 * @param input - The student, their attempt and the call stage
 * @returns True when the place is theirs, still good, and has a session start left
 */
export function mayStartCallSession(input: CallPlaceOwner): Promise<boolean> {
  return runSessionCheck(input, false);
}

/**
 * Counts one vendor session against the student's place, once the vendor has answered
 * with a session. One atomic statement, so requests sent together can never count more
 * than the place allows.
 * @param input - The student, their attempt and the call stage
 * @returns True when it was counted; false when the place is gone or has no start left
 *   (the route then hands out nothing)
 */
export function countCallSessionStart(input: CallPlaceOwner): Promise<boolean> {
  return runSessionCheck(input, true);
}
