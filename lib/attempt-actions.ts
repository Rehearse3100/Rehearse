/**
 * attempt-actions.ts
 * Client-side helpers for attempts and stage scores.
 */

import type { SimulationStage } from "@/types";

/** The longest "already being saved" wait completeStage sits out before it asks once more. */
const SAVE_RETRY_MAX_WAIT_SECONDS = 95;

type CompleteStageResult = {
  nextStage: SimulationStage | null;
  totalScore: number;
  /** True for Tempo stages: badges are graded by a separate grade-badges request. */
  badgesPending?: boolean;
};

/**
 * Saves a stage score and advances the attempt to the next stage.
 * For Tempo stages the server replies with badgesPending: true, and badge grading
 * is started in the background (never awaited, never throws).
 * score and feedback are undefined (left out of the request) for Tempo Prospecting,
 * which the server scores itself (for every Tempo stage the server ignores them).
 * A stage is saved once: if the server says the same stage is already being saved (429
 * with a short wait), this waits and asks once more, and gets the saved result.
 */
export async function completeStage(
  attemptId: string,
  stage: SimulationStage,
  score: number | undefined,
  feedback: string | undefined,
  transcript: string
): Promise<CompleteStageResult> {
  const send = (): Promise<Response> =>
    fetch("/api/student/complete-stage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attemptId, stage, score, feedback, transcript }),
    });

  let res = await send();
  if (res.status === 429) {
    // The same stage is already being saved (a second request while the first is still
    // running): wait the seconds the server gives, then ask once more. The answer is then
    // the saved result. A longer wait is a rate limit, and is shown as an error below.
    const limited = (await res.clone().json().catch(() => ({}))) as { retryAfterSeconds?: unknown };
    const waitSeconds = typeof limited.retryAfterSeconds === "number" ? limited.retryAfterSeconds : 0;
    if (waitSeconds > 0 && waitSeconds <= SAVE_RETRY_MAX_WAIT_SECONDS) {
      await new Promise<void>((resolve) => setTimeout(resolve, waitSeconds * 1000));
      res = await send();
    }
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? "Could not save stage progress.");
  }

  const result = (await res.json()) as CompleteStageResult;
  if (result.badgesPending === true) {
    requestBadgeGrading(attemptId, stage);
  }
  return result;
}

/**
 * Fire-and-forget POST to grade-badges. keepalive lets it finish if the page
 * navigates away; if it is lost, the results page finishes the grading.
 */
function requestBadgeGrading(attemptId: string, stage: SimulationStage): void {
  try {
    fetch("/api/student/grade-badges", {
      method: "POST",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attemptId, stage }),
    }).catch(() => {});
  } catch {
    // fetch threw synchronously; the results page finishes any pending grading.
  }
}
