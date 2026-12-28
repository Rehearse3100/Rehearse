/**
 * action-limits.ts — SERVER ONLY
 * Protection against repeated requests: every cap in the project, and the one helper a
 * route calls with an action name. A browser bug that retries in a loop, or a script
 * using a student's sign-in, is held to these caps; a real student never reaches them.
 *
 * How it works: one table of counters (action_counts) and one database function
 * (take_action; supabase/FULL-SETUP.sql). A cap is "at most `max` in each window of
 * `seconds`"; windows are fixed slices of the clock. The check is one atomic statement per
 * cap ("add one only while below the cap"), so two requests at the same moment can never
 * both take the last slot. A refused request is not counted, so a retry loop cannot use
 * up the day's allowance. Counters are per subject: a student, a client address (sign-up,
 * where there is no student yet), or one attempt's stage (a submission being saved).
 *
 * takeAction(subject, action) answers { ok: true } or the ready-made 429. If the counters
 * cannot be reached it lets the request through and logs it: a broken counter must never
 * block a student's graded work. The call routes do not use takeAction: their rate check
 * rides inside their place check (lib/server/call-places.ts, keep_call_place_limited),
 * one database call for both, and there a failure refuses.
 *
 * Nothing here reaches the browser but one sentence and the seconds to wait: no cap, no
 * count, no action name. The action names say what the student does; nothing in this
 * file knows which simulation or which vendor is behind a route.
 * Design: docs/rate-limits-design.md.
 */

import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isGateBypassEnabled } from "@/lib/tempo-test-bypass";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/action-limits.ts is server-only.");
}

// ── The caps ───

/** At most `max` in each window of `seconds`. */
type ActionCap = { seconds: number; max: number };

const MINUTE = 60;
const TEN_MINUTES = 600;
const HOUR = 3_600;
const DAY = 86_400;

/**
 * Every cap, by action: shortest window first. Each is set well above normal use (the
 * normal figures are in docs/rate-limits-design.md, section 5.3).
 */
export const ACTION_LIMITS = {
  /** Pressing Join for a live call. */
  call_join: [{ seconds: HOUR, max: 10 }, { seconds: DAY, max: 30 }],
  /** The page's own check while in line or in a call (every 5 s or 15 s). */
  call_line_check: [{ seconds: MINUTE, max: 60 }],
  /** One turn of a live call. */
  call_turn: [{ seconds: MINUTE, max: 40 }, { seconds: DAY, max: 1_500 }],
  /** One spoken reply of a live call. */
  call_speech: [{ seconds: MINUTE, max: 40 }, { seconds: DAY, max: 1_500 }],
  /** A pass to open the call's hearing (one per call, plus reconnects). */
  call_hearing_pass: [{ seconds: MINUTE, max: 10 }, { seconds: DAY, max: 100 }],
  /** Asking for the call's face (one per call, plus tries while it warms up). */
  call_face_session: [{ seconds: MINUTE, max: 30 }],
  /** One message in a persona chat. */
  chat_message: [{ seconds: MINUTE, max: 10 }, { seconds: DAY, max: 100 }],
  /** One message in the company research chat. */
  research_message: [{ seconds: MINUTE, max: 20 }, { seconds: DAY, max: 400 }],
  /** One question to the research assistant (its own cap per attempt stays). */
  data_room_message: [{ seconds: MINUTE, max: 20 }],
  /** Sending the customer profile for review. */
  icp_review: [{ seconds: TEN_MINUTES, max: 6 }, { seconds: DAY, max: 20 }],
  /** Submitting a stage. */
  stage_submit: [{ seconds: TEN_MINUTES, max: 10 }, { seconds: DAY, max: 40 }],
  /** One attempt's stage being saved: a second request meanwhile waits (the route may run 60 s). */
  stage_saving: [{ seconds: 90, max: 1 }],
  /** Grading a submitted stage's badges. */
  badge_grading: [{ seconds: TEN_MINUTES, max: 20 }],
  /** Writing the notes of a finished call. */
  call_notes: [{ seconds: TEN_MINUTES, max: 10 }],
  /** Choosing the target lead. */
  lead_select: [{ seconds: MINUTE, max: 20 }],
  /** Restarting the simulation. */
  restart: [{ seconds: HOUR, max: 3 }, { seconds: DAY, max: 10 }],
  /** Joining a class by its code. */
  class_join: [{ seconds: TEN_MINUTES, max: 10 }],
  /** Creating an account, per client address (a whole class may share one address). */
  sign_up: [{ seconds: HOUR, max: 300 }],
  /** One turn on the tester's call page. */
  test_call_turn: [{ seconds: MINUTE, max: 40 }, { seconds: DAY, max: 1_500 }],
  /** One session on the tester's call page. */
  test_call_session: [{ seconds: TEN_MINUTES, max: 6 }, { seconds: DAY, max: 30 }],
} as const satisfies Record<string, readonly ActionCap[]>;

export type ActionName = keyof typeof ACTION_LIMITS;

/** How many vendor sessions one Join may start (the first, and room for a retry). */
export const CALL_SESSION_STARTS_PER_JOIN = 3;

// ── The words a student sees ───

/** What a refused request is answered with (HTTP 429). */
export const ACTION_LIMIT_MESSAGES = {
  fast: "You're going a bit fast. Please wait a moment and try again.",
  hour: "You've done this a lot in the last hour. Please try again in a little while.",
  day: "You've reached today's limit for this. Please try again tomorrow, or ask your instructor.",
  saving: "Your work is already being saved. Please wait a moment.",
} as const;

/** The sentence for a refusal: by how long the window is, never by the action or its cap. */
function refusalMessage(action: ActionName, windowSeconds: number): string {
  if (action === "stage_saving") {
    return ACTION_LIMIT_MESSAGES.saving;
  }
  if (windowSeconds <= TEN_MINUTES) {
    return ACTION_LIMIT_MESSAGES.fast;
  }
  return windowSeconds <= HOUR ? ACTION_LIMIT_MESSAGES.hour : ACTION_LIMIT_MESSAGES.day;
}

// ── The refusal ───

/** A cap was reached: the seconds until its window ends, and how long that window is. */
export type ActionRefusal = { retryAfterSeconds: number; windowSeconds: number };

/** What a route gets back: go ahead, or the response to send. */
export type ActionResult = { ok: true } | { ok: false; response: NextResponse };

/**
 * The caps of an action as the two lists the database functions take.
 * @param action - The action's name
 * @returns The window lengths and their caps, in the same order
 */
export function actionCapArgs(action: ActionName): { p_window_seconds: number[]; p_max: number[] } {
  const caps: readonly ActionCap[] = ACTION_LIMITS[action];
  return {
    p_window_seconds: caps.map((cap: ActionCap): number => cap.seconds),
    p_max: caps.map((cap: ActionCap): number => cap.max),
  };
}

/**
 * Reads the database's answer to a rate check.
 * @param row - A row with is_allowed, retry_after_seconds and refused_window_seconds
 * @returns Null when the action was allowed; otherwise the refusal (with safe defaults
 *   when the row says "refused" without readable numbers)
 */
export function readActionRefusal(row: unknown): ActionRefusal | null {
  const values = (row ?? {}) as {
    is_allowed?: unknown;
    retry_after_seconds?: unknown;
    refused_window_seconds?: unknown;
  };
  if (values.is_allowed === true) {
    return null;
  }
  return {
    retryAfterSeconds:
      typeof values.retry_after_seconds === "number" && values.retry_after_seconds >= 1
        ? Math.ceil(values.retry_after_seconds)
        : 1,
    windowSeconds: typeof values.refused_window_seconds === "number" ? values.refused_window_seconds : MINUTE,
  };
}

/**
 * The response for a refused action: 429, one sentence and the seconds to wait.
 * @param action - The action that was refused (chooses the sentence only)
 * @param refusal - The seconds to wait and the window's length
 * @returns The 429, with a Retry-After header
 */
export function limitedResponse(action: ActionName, refusal: ActionRefusal): NextResponse {
  return NextResponse.json(
    { error: refusalMessage(action, refusal.windowSeconds), retryAfterSeconds: refusal.retryAfterSeconds },
    { status: 429, headers: { "Retry-After": String(refusal.retryAfterSeconds) } }
  );
}

// ── Who is counted ───

/**
 * A server running with the tester flag keeps its counts apart from the others, as it
 * keeps its call line apart (lib/server/call-places.ts).
 */
function subjectPrefix(): string {
  return isGateBypassEnabled() ? "test:" : "";
}

/**
 * The subject for a signed-in student: what almost every cap is counted against.
 * @param studentId - The signed-in student's id
 * @returns The counter's subject
 */
export function studentSubject(studentId: string): string {
  return `${subjectPrefix()}student:${studentId}`;
}

/**
 * The subject for a client address, for sign-up, where there is no student yet.
 * @param addressHash - The hash of the client's address (never the address itself)
 * @returns The counter's subject
 */
export function addressSubject(addressHash: string): string {
  return `${subjectPrefix()}address:${addressHash}`;
}

/**
 * The subject for one attempt's stage, for the "already being saved" guard.
 * @param attemptId - The attempt
 * @param stage - The stage being submitted
 * @returns The counter's subject
 */
export function stageSubject(attemptId: string, stage: string): string {
  return `${subjectPrefix()}attempt:${attemptId}:${stage}`;
}

// ── The helper ───

/**
 * Counts one action against its caps.
 * @param subject - Who is counted (studentSubject, addressSubject or stageSubject)
 * @param action - What they are doing
 * @returns { ok: true }, or the 429 to send back. Never throws: if the counters cannot be
 *   reached the request is let through and the failure is logged.
 */
export async function takeAction(subject: string, action: ActionName): Promise<ActionResult> {
  try {
    const { data, error } = await createServiceClient().rpc("take_action", {
      p_subject: subject,
      p_action: action,
      ...actionCapArgs(action),
    });
    if (error) {
      console.error(`[action-limits] the counters could not be reached for "${action}"; letting it through:`, error);
      return { ok: true };
    }
    // A table-returning function comes back as a list of rows (one here); a single row is read too.
    const row: unknown = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row !== "object") {
      console.error(`[action-limits] unreadable answer for "${action}"; letting it through.`);
      return { ok: true };
    }
    const refusal = readActionRefusal(row);
    return refusal ? { ok: false, response: limitedResponse(action, refusal) } : { ok: true };
  } catch (error) {
    console.error(`[action-limits] the counters could not be reached for "${action}"; letting it through:`, error);
    return { ok: true };
  }
}
