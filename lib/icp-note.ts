/**
 * icp-note.ts
 * The only part of the Prospecting ICP review that browser code may see: the manager's
 * note and its status ("graded"; "pending" while the review couldn't run; "retry" when
 * the ICP didn't read as a real attempt and may be edited and sent again). Client safe:
 * no rubric, mark, rows, flags or retry count (those stay in attempts.stage_data.icp,
 * written by app/api/student/icp-check with lib/server/scoring/). The server decides
 * "retry" (lib/server/tempo-prospecting-grading.ts) and only ever sends it in a response;
 * the saved record itself is "graded". readIcpNoteView reads the saved record or an API
 * response; isIcpNoteSeen reads whether the student clicked Continue on the note
 * (feedbackSeen, kept on the saved record for the server's ICP-step checks).
 * Both also read records saved before tempo-icp-v2 so existing attempts keep working.
 */

export type IcpReviewStatus = "graded" | "pending" | "retry";

/** What the browser receives about the ICP review. */
export type IcpNoteView = { status: IcpReviewStatus; note: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * The note and status from a saved stage_data.icp record or an icp-check response; null
 * for anything else. Tolerant of the two older saved shapes so existing attempts load:
 * tempo-icp-v1's "ungraded" reads as pending, and the pass/fail record
 * ({ result: "affirmed" | "corrected", displayText }) reads as pending with its text.
 */
export function readIcpNoteView(raw: unknown): IcpNoteView | null {
  if (!isRecord(raw)) {
    return null;
  }
  if ((raw.status === "graded" || raw.status === "pending" || raw.status === "retry") && typeof raw.note === "string") {
    return { status: raw.status, note: raw.note };
  }
  // Saved before tempo-icp-v2.
  if (raw.status === "ungraded" && typeof raw.note === "string") {
    return { status: "pending", note: raw.note };
  }
  if (raw.result === "affirmed" || raw.result === "corrected") {
    return { status: "pending", note: typeof raw.displayText === "string" ? raw.displayText : "" };
  }
  return null;
}

/** True when stage_data.icp is a readable review the student has clicked Continue on. */
export function isIcpNoteSeen(raw: unknown): boolean {
  return readIcpNoteView(raw) !== null && isRecord(raw) && raw.feedbackSeen === true;
}
