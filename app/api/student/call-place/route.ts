/**
 * call-place/route.ts
 * A student's place in the waiting line for live calls (lib/server/call-places.ts). The
 * avatar vendor allows only so many calls at once; a student holds one place at a time.
 * Every signed-in student uses this route: it is not behind the tester flag, and it knows
 * no simulation and no vendor.
 *
 * POST { attemptId, stage, holder, isReady, isJoin } — the claim, the "is it my turn?"
 * check and the heartbeat, all the same request (hooks/useCallPlace.ts sends it at Join,
 * then on a timer). Answers 200 with only the student's own status:
 *   { status: "active" }                 they have a place: the call may run
 *   { status: "waiting", position }      they are in line; position 1 is next
 *   { status: "elsewhere" }              they hold a place in another tab or device
 * 401 signed out, 400 for a bad body, 404 when the attempt isn't the student's own, 429
 * past the caps on joining and on checking (lib/server/action-limits.ts: so nobody can
 * re-join for ever, or hammer the line), 500
 * otherwise (a line with no limit set included). The limit and the number of calls
 * running are never in an answer, and no database error text is either.
 *
 * DELETE { holder } — gives the place back (the call ended, the student left the line or
 * closed the page). 200 { ok: true } whether or not there was one.
 */

import { NextResponse } from "next/server";
import { requireStudentApi } from "@/lib/api-auth";
import { isCallPlaceHolder } from "@/lib/call-place";
import { studentSubject, takeAction } from "@/lib/server/action-limits";
import { claimCallPlace, releaseCallPlace } from "@/lib/server/call-places";
import { isAnamSessionStage } from "@/lib/tempo-anam-config";

export const dynamic = "force-dynamic";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVALID_ERROR = "Invalid request.";
const NOT_FOUND_ERROR = "Attempt not found.";
const CLAIM_ERROR = "Could not check the call line.";
const RELEASE_ERROR = "Could not leave the call line.";

/** The request's JSON body as an object, or null when it isn't one. */
async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return null;
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

/**
 * POST /api/student/call-place
 * Body: { attemptId, stage, holder, isReady, isJoin }
 */
export async function POST(request: Request): Promise<NextResponse> {
  const auth = await requireStudentApi();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = await readBody(request);
    const attemptId = typeof body?.attemptId === "string" ? body.attemptId.trim() : "";
    const stage = typeof body?.stage === "string" ? body.stage.trim() : "";
    const holder = body?.holder;
    const isReady = body?.isReady;
    const isJoin = body?.isJoin;
    if (
      !UUID_PATTERN.test(attemptId) ||
      !isAnamSessionStage(stage) ||
      !isCallPlaceHolder(holder) ||
      typeof isReady !== "boolean" ||
      typeof isJoin !== "boolean"
    ) {
      return NextResponse.json({ error: INVALID_ERROR }, { status: 400 });
    }

    // Joins are capped per hour and day, and the page's own checks per minute.
    const limit = await takeAction(studentSubject(auth.session.studentId), isJoin ? "call_join" : "call_line_check");
    if (!limit.ok) {
      return limit.response;
    }

    const claim = await claimCallPlace({
      studentId: auth.session.studentId,
      attemptId,
      stage,
      holder,
      isReady,
      isJoin,
    });
    if (claim.status === "refused") {
      return NextResponse.json({ error: NOT_FOUND_ERROR }, { status: 404 });
    }
    // Only the student's own status, and their number in line while waiting.
    return NextResponse.json(
      claim.status === "waiting" ? { status: claim.status, position: claim.position } : { status: claim.status }
    );
  } catch (error) {
    console.error("[call-place] claim failed:", error);
    return NextResponse.json({ error: CLAIM_ERROR }, { status: 500 });
  }
}

/**
 * DELETE /api/student/call-place
 * Body: { holder }
 */
export async function DELETE(request: Request): Promise<NextResponse> {
  const auth = await requireStudentApi();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = await readBody(request);
    const holder = body?.holder;
    if (!isCallPlaceHolder(holder)) {
      return NextResponse.json({ error: INVALID_ERROR }, { status: 400 });
    }
    await releaseCallPlace({ studentId: auth.session.studentId, holder });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[call-place] release failed:", error);
    return NextResponse.json({ error: RELEASE_ERROR }, { status: 500 });
  }
}
