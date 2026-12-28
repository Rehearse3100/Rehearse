/**
 * call-place.ts
 * The waiting line for live calls: the part the page and the server share. Client-safe.
 * It holds the timings, the shape of the server's answer and of what the page shows, the
 * exact words a student sees, and the pure rules that turn an answer into the page's
 * view. A student who presses Join asks for a place (hooks/useCallPlace.ts →
 * POST /api/student/call-place → lib/server/call-places.ts): they have one, they are in
 * line with their number, or they already hold one in another tab or on another device.
 * The limit and the number of calls running are never here: they stay in the database.
 * Nothing in this file knows which simulation or which vendor the call runs on.
 * Design: docs/call-waiting-line-design.md.
 */

// ── The route and its timings ───

/** Our server's route: POST claims, polls and beats; DELETE gives the place back. */
export const CALL_PLACE_ENDPOINT = "/api/student/call-place";

/** How often a waiting page asks whether it is its turn. */
export const CALL_PLACE_POLL_SECONDS = 5;
/** How often a page in a call says it is still there. */
export const CALL_PLACE_BEAT_SECONDS = 15;
/** Not heard from this long: skipped in line, and another tab of the same student may take the row over. */
export const CALL_PLACE_QUIET_SECONDS = 30;
/**
 * A place in a call not heard from this long is freed. 75 s, not less: a browser may slow
 * a background tab's timers to one a minute, and the beat has to survive that.
 */
export const CALL_PLACE_STALE_SECONDS = 75;
/** A row in line not heard from this long is removed (a slowed background tab may miss two polls). */
export const CALL_PLACE_WAITING_STALE_SECONDS = 180;
/** Added to the longest call's own clock for a place's hard maximum (the time a call may take to connect). */
export const CALL_PLACE_CONNECT_ALLOWANCE_SECONDS = 180;
/** A request with no answer after this long is dropped; the next tick asks again. */
export const CALL_PLACE_REQUEST_TIMEOUT_MS = 10_000;

// ── The server's answer ───

/** What the server answers a claim: nothing else about the line ever reaches the page. */
export type CallPlaceReply =
  | { status: "active" }
  | { status: "waiting"; position: number }
  | { status: "elsewhere" };

/**
 * Reads the route's answer.
 * @param data - The parsed response body
 * @returns The answer, or null when the body isn't one
 */
export function readCallPlaceReply(data: unknown): CallPlaceReply | null {
  if (!data || typeof data !== "object") {
    return null;
  }
  const { status, position } = data as { status?: unknown; position?: unknown };
  if (status === "active" || status === "elsewhere") {
    return { status };
  }
  if (status === "waiting" && typeof position === "number" && Number.isInteger(position) && position >= 1) {
    return { status, position };
  }
  return null;
}

/** What a tab's key looks like: 16 to 64 letters, digits or dashes. */
const HOLDER_PATTERN = /^[A-Za-z0-9-]{16,64}$/;

/**
 * Whether a value can be a tab's key (the random id a page makes once per page load, which
 * tells "this tab" from "another tab or device"; it is not a secret).
 * @param value - What the request sent
 * @returns True for 16 to 64 letters, digits or dashes
 */
export function isCallPlaceHolder(value: unknown): value is string {
  return typeof value === "string" && HOLDER_PATTERN.test(value);
}

// ── What the page shows ───

/** Where the page stands with the line. */
export type CallPlaceView =
  | { status: "idle" }
  /** The first claim, sent at Join, has not been answered yet. */
  | { status: "joining" }
  | { status: "waiting"; position: number; isUnreachable: boolean }
  | { status: "elsewhere" }
  | { status: "active" }
  /** The page had a place in a call and the server says it is gone. */
  | { status: "lost" }
  /** The first claim failed: nothing is held. `message`: the server's own sentence, when it refused with one. */
  | { status: "failed"; message?: string };

/**
 * The view after the server answered.
 * @param view - The view before
 * @param reply - The server's answer
 * @returns The view after: a page that had a place and is told anything but "active" has lost it
 */
export function viewAfterReply(view: CallPlaceView, reply: CallPlaceReply): CallPlaceView {
  if (reply.status === "active") {
    return { status: "active" };
  }
  if (view.status === "active" || view.status === "lost") {
    return { status: "lost" };
  }
  if (reply.status === "waiting") {
    return { status: "waiting", position: reply.position, isUnreachable: false };
  }
  return { status: "elsewhere" };
}

/**
 * The view after a request got no answer (no network, a timeout, a server error).
 * @param view - The view before
 * @returns The first claim fails; a waiting page says so and keeps asking; a call carries on
 */
export function viewAfterNoAnswer(view: CallPlaceView): CallPlaceView {
  if (view.status === "joining") {
    return { status: "failed" };
  }
  if (view.status === "waiting") {
    return { ...view, isUnreachable: true };
  }
  return view;
}

/**
 * The view after the server refused the request outright (signed out, not the student's
 * attempt, or too many joins).
 * @param view - The view before
 * @param message - The server's own sentence for the student, when it sent one
 * @returns A call has lost its place; anything else has failed, with that sentence
 */
export function viewAfterRefusal(view: CallPlaceView, message?: string): CallPlaceView {
  if (view.status === "active" || view.status === "lost") {
    return { status: "lost" };
  }
  return message ? { status: "failed", message } : { status: "failed" };
}

/**
 * How long the page waits before it asks again.
 * @param view - The view now
 * @returns The beat's pause in a call, the poll's pause otherwise, in milliseconds
 */
export function callPlaceDelayMs(view: CallPlaceView): number {
  return (view.status === "active" ? CALL_PLACE_BEAT_SECONDS : CALL_PLACE_POLL_SECONDS) * 1000;
}

/**
 * Whether the page is asking the line for a place, or has just been given one, so the
 * waiting screen shows in the lobby's place.
 * @param view - The view now
 * @returns True from Join until the call screen takes over, or the student leaves the line
 */
export function isInCallLine(view: CallPlaceView): boolean {
  return (
    view.status === "joining" || view.status === "waiting" || view.status === "elsewhere" || view.status === "active"
  );
}

// ── The exact words a student sees ───

/** In the lobby, under Join: the first check failed. */
export const CALL_PLACE_FAILED_MESSAGE = "We couldn't check the call line. Please try again.";
/** In the lobby, under Join, and what a call's own routes answer: the place is gone. */
export const CALL_PLACE_ENDED_MESSAGE = "Your place in the call line has ended. Please join again.";

/** The waiting screen's words: a part that is null isn't shown. */
export type CallWaitingRoomCopy = {
  heading: string | null;
  line: string;
  note: string | null;
  button: string | null;
};

/**
 * The words the waiting screen shows for a view.
 * @param view - The view now
 * @returns The heading, the line, the note under it and the button's label
 */
export function callWaitingRoomCopy(view: CallPlaceView): CallWaitingRoomCopy {
  if (view.status === "elsewhere") {
    return {
      heading: "You already have a call open",
      line: "You're in a call, or in line for one, in another tab or on another device. Finish or close it there. This page checks again by itself.",
      note: null,
      button: "Back to the lobby",
    };
  }
  if (view.status === "waiting") {
    const place =
      view.position <= 1
        ? "All call lines are busy. You're next."
        : `All call lines are busy. You are number ${view.position} in line.`;
    return {
      heading: "You're in line for your call",
      line: view.isUnreachable ? "We can't reach the call line. Trying again…" : place,
      note: "Keep this tab open and in front. Your call starts by itself when it's your turn.",
      button: "Leave the line",
    };
  }
  // The first check is running (most students get a place at once and never see more than this).
  return { heading: null, line: "Checking the call line…", note: null, button: null };
}
