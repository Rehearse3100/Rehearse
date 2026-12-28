/**
 * call-face-session/route.ts
 * The Atmee avatar session behind the separate call I/O's face (lib/call-io-atmee.ts).
 * Both methods run the shared checks first (lib/server/call-io-access.ts: a signed-in
 * student, the test bypass flag, their own Tempo attempt, a call stage). POST also needs
 * the student's place in the waiting line (409 without one) and is rate-limited (429);
 * DELETE needs neither, so a session can always be ended. A Join allows only a few
 * session starts (lib/server/call-places.ts): POST asks before it asks Atmee and counts
 * once Atmee has started a session; a warming answer is never counted.
 *
 * POST { attemptId, stage } — starts an avatar-only session in a room Atmee hosts, with
 * the server-only key (lib/server/call-face-config.ts) and that stage's avatar, which is
 * the attempt's own simulation's (simulations.call_avatar_ids, loaded with the checks), and
 * returns only { roomUrl, roomToken }: the room's address and the token our side of the
 * call joins it with. The session's hard limit is the call's backstop plus a minute, so
 * Atmee itself ends a session that is never reported as ended. While the avatar is
 * warming up (Atmee answers 503 avatar_warming) it answers 503 with
 * { error, retryAfterSeconds } so the browser tries again.
 *
 * DELETE { attemptId, stage } — ends that session at Atmee, so it stops when the call
 * ends or the student leaves, not at its limit. Safe to repeat.
 *
 * Atmee has no way to look a session up by attempt, so its id is kept in a cookie the
 * page's JavaScript cannot read (HttpOnly), limited to this route's path, one per call
 * stage, holding the attempt it belongs to. A new POST first ends the session that cookie
 * names. The key, the avatar id and the session id never appear in a response body, and
 * Atmee's errors are logged here: the browser gets only a generic message.
 */

import { NextResponse } from "next/server";
import { anamMaxSessionLengthSeconds, CALL_TIMINGS, type CallPersona } from "@/lib/call-config";
import type { CallIOStage } from "@/lib/call-io";
import { CALL_PLACE_ENDED_MESSAGE } from "@/lib/call-place";
import { checkCallIOAccess } from "@/lib/server/call-io-access";
import { countCallSessionStart, mayStartCallSession } from "@/lib/server/call-places";
import { ATMEE_API_URL, readCallFaceKey } from "@/lib/server/call-face-config";

export const dynamic = "force-dynamic";

/** Atmee's avatar-only sessions. */
const ATMEE_SESSIONS_URL = `${ATMEE_API_URL}/v1/avatar_sessions`;
/** This route's own path: the session cookie is sent nowhere else. */
const ROUTE_PATH = "/api/student/call-face-session";
/** Atmee's "try again shortly" answers: the avatar is waking up, and nothing is billed. */
const WARMING_CODES = ["avatar_warming", "avatar_start_interrupted"];
/** The wait we tell the browser when Atmee names none, and the longest we pass on. */
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const MAX_RETRY_AFTER_SECONDS = 30;
/** What a session id may look like (Atmee's are UUIDs): anything else is never sent on. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const GENERIC_ERROR = "Could not start the avatar.";
const WARMING_ERROR = "The avatar is waking up.";
const END_ERROR = "Could not end the avatar session.";

/** The call persona each stage's call runs (its backstop sets the session's limit). */
const STAGE_PERSONAS: Record<CallIOStage, CallPersona> = {
  discovery: "tempo_discovery",
  objections: "tempo_objections",
};

type StartResponse = { sessionId?: unknown; livekitUrl?: unknown; agentToken?: unknown };

function cookieName(stage: CallIOStage): string {
  return `call_face_${stage}`;
}

/** The session id this browser's cookie holds for the attempt and stage, or null. */
function readSessionCookie(request: Request, attemptId: string, stage: CallIOStage): string | null {
  const header = request.headers.get("cookie") ?? "";
  const prefix = `${cookieName(stage)}=`;
  const pair = header
    .split(";")
    .map((part: string): string => part.trim())
    .find((part: string): boolean => part.startsWith(prefix));
  if (!pair) {
    return null;
  }
  let value = "";
  try {
    value = decodeURIComponent(pair.slice(prefix.length));
  } catch {
    return null;
  }
  const separator = value.indexOf(":");
  const cookieAttemptId = separator === -1 ? "" : value.slice(0, separator);
  const sessionId = separator === -1 ? "" : value.slice(separator + 1);
  return cookieAttemptId === attemptId && SESSION_ID_PATTERN.test(sessionId) ? sessionId : null;
}

/** Ends a session at Atmee. True when Atmee took it (an already-ended session included). */
async function endAtmeeSession(apiKey: string, sessionId: string): Promise<boolean> {
  const ended = await fetch(`${ATMEE_SESSIONS_URL}/${encodeURIComponent(sessionId)}/end`, {
    method: "POST",
    headers: { "X-Api-Key": apiKey },
  });
  if (!ended.ok) {
    const detail = await ended.text().catch((): string => "");
    console.error("[call-face-session] end failed:", ended.status, detail.slice(0, 500));
  }
  return ended.ok;
}

/** The seconds Atmee asks us to wait, within our own bounds. */
function retryAfterSeconds(response: Response): number {
  const asked = Number.parseInt(response.headers.get("Retry-After") ?? "", 10);
  if (!Number.isFinite(asked) || asked < 1) {
    return DEFAULT_RETRY_AFTER_SECONDS;
  }
  return Math.min(asked, MAX_RETRY_AFTER_SECONDS);
}

/**
 * POST /api/student/call-face-session
 * Body: { attemptId, stage: 'discovery' | 'objections' }
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const access = await checkCallIOAccess(request, { action: "call_face_session" });
    if (!access.ok) {
      return access.response;
    }
    const { attemptId, stage, avatarId } = access;
    const owner = { studentId: access.studentId, attemptId, stage };

    const apiKey = readCallFaceKey();
    if (!apiKey) {
      console.error("[call-face-session] ATMEE_API_KEY is not set.");
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
    }
    if (!avatarId) {
      console.error(
        `[call-face-session] the simulation has no avatar id for stage '${stage}' (simulations.call_avatar_ids).`
      );
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
    }

    // A Join allows only a few session starts: asked before Atmee is.
    if (!(await mayStartCallSession(owner))) {
      return NextResponse.json({ error: CALL_PLACE_ENDED_MESSAGE }, { status: 409 });
    }

    // One session per browser, attempt and stage: an earlier one (a reload) is ended
    // before the next starts. If that fails, Atmee's own rules still end it.
    const previous = readSessionCookie(request, attemptId, stage);
    if (previous) {
      await endAtmeeSession(apiKey, previous).catch((error: unknown): void => {
        console.error("[call-face-session] ending the earlier session failed:", error);
      });
    }

    const maxDurationSeconds = anamMaxSessionLengthSeconds(CALL_TIMINGS[STAGE_PERSONAS[stage]]);
    const started = await fetch(ATMEE_SESSIONS_URL, {
      method: "POST",
      headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
      // No room details: Atmee hosts the room and answers with its address and our token.
      body: JSON.stringify({ avatarId, maxDurationSeconds, metadata: { attemptId, stage } }),
    });
    const text = await started.text();

    if (started.status === 503 && WARMING_CODES.some((code: string): boolean => text.includes(code))) {
      return NextResponse.json(
        { error: WARMING_ERROR, retryAfterSeconds: retryAfterSeconds(started) },
        { status: 503 }
      );
    }
    if (!started.ok) {
      console.error("[call-face-session] start failed:", started.status, text.slice(0, 500));
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 502 });
    }

    let parsed: StartResponse = {};
    try {
      parsed = JSON.parse(text) as StartResponse;
    } catch {
      parsed = {};
    }
    const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId.trim() : "";
    const roomUrl = typeof parsed.livekitUrl === "string" ? parsed.livekitUrl.trim() : "";
    const roomToken = typeof parsed.agentToken === "string" ? parsed.agentToken.trim() : "";
    if (!SESSION_ID_PATTERN.test(sessionId) || !roomUrl || !roomToken) {
      console.error("[call-face-session] start returned no session, room address or token.");
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 502 });
    }

    // Counted now that Atmee has started one. If a request sent at the same moment took
    // the place's last start, this session is ended and not handed out.
    if (!(await countCallSessionStart(owner))) {
      await endAtmeeSession(apiKey, sessionId).catch((error: unknown): void => {
        console.error("[call-face-session] ending the uncounted session failed:", error);
      });
      return NextResponse.json({ error: CALL_PLACE_ENDED_MESSAGE }, { status: 409 });
    }

    const response = NextResponse.json({ roomUrl, roomToken });
    response.cookies.set({
      name: cookieName(stage),
      value: `${attemptId}:${sessionId}`,
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      path: ROUTE_PATH,
      maxAge: maxDurationSeconds,
    });
    return response;
  } catch (error) {
    console.error("[call-face-session] unexpected:", error);
    return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
  }
}

/**
 * DELETE /api/student/call-face-session
 * Body: { attemptId, stage: 'discovery' | 'objections' }
 */
export async function DELETE(request: Request): Promise<NextResponse> {
  try {
    // No place needed: a session must still be ended after the call's place is gone.
    const access = await checkCallIOAccess(request, { withoutPlace: true });
    if (!access.ok) {
      return access.response;
    }
    const { attemptId, stage } = access;

    const sessionId = readSessionCookie(request, attemptId, stage);
    if (!sessionId) {
      // Nothing this browser started for this attempt and stage: nothing to end.
      return NextResponse.json({ ended: false });
    }

    const apiKey = readCallFaceKey();
    if (!apiKey) {
      console.error("[call-face-session] ATMEE_API_KEY is not set.");
      return NextResponse.json({ error: END_ERROR }, { status: 500 });
    }

    if (!(await endAtmeeSession(apiKey, sessionId))) {
      // The cookie stays, so the next try can still end it.
      return NextResponse.json({ error: END_ERROR }, { status: 502 });
    }

    const response = NextResponse.json({ ended: true });
    response.cookies.set({
      name: cookieName(stage),
      value: "",
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      path: ROUTE_PATH,
      maxAge: 0,
    });
    return response;
  } catch (error) {
    console.error("[call-face-session] unexpected:", error);
    return NextResponse.json({ error: END_ERROR }, { status: 500 });
  }
}
