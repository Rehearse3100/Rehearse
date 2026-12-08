/**
 * grade.ts — SERVER ONLY
 * The generic scoring engine's entry point: grades one submission against one rubric
 * (lib/server/scoring/rubrics/) and returns the result record to save. Steps:
 * 1. Clean the submission (rubric.ts cleanSubmission) so every step sees the same text.
 * 2. One judge call (judge.ts) for the AI checks; if it fails after its retry, the
 *    result is "pending" with the rubric's neutral note and no mark (never a 0).
 * 3. Code computes every number (marks.ts): credits, the quote check, row marks and
 *    outcomes, the total and the mark.
 * 4. The manager note (note.ts) from the submission and what code picked for it (at most
 *    one strength and the two highest-weight rows not met, or two strengths when every
 *    row is met) only; code checks it and falls back to the code-built note.
 * The engine knows nothing about any simulation. Callers: lib/server/tempo-prospecting-grading.ts
 * (the ICP for app/api/student/icp-check, and the ICP and opening message for complete-stage).
 */

import type OpenAI from "openai";
import { runJudge } from "@/lib/server/scoring/judge";
import { planNote, scoreSubmission, type JudgeVerdict, type ScoreResult } from "@/lib/server/scoring/marks";
import { buildCodeNote, findNoteProblems, writeNote } from "@/lib/server/scoring/note";
import { aiChecksOf, cleanSubmission, validateRubric, type Rubric, type Submission } from "@/lib/server/scoring/rubric";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/grade.ts is server-only: rubric results must never reach the browser.");
}

/** The saved flag when the judge failed after its retry (or there was no model client). */
export const JUDGE_FAILED_FLAG = "judge-failed";

/**
 * Grades a submission. openai is null when no model client is available (the result is
 * then "pending"). extraForbiddenTerms joins the rubric's forbidden terms for the note
 * check (e.g. names loaded at request time). Throws only for a malformed rubric.
 */
export async function gradeSubmission(input: {
  rubric: Rubric;
  submission: Submission;
  openai: OpenAI | null;
  extraForbiddenTerms?: readonly string[];
  now?: Date;
}): Promise<ScoreResult> {
  const { rubric } = input;
  const problems = validateRubric(rubric);
  if (problems.length > 0) {
    throw new Error(`[scoring] rubric ${rubric.id} is malformed: ${problems.join("; ")}`);
  }
  const submission = cleanSubmission(input.submission);
  const base = { rubricId: rubric.id, rubricVersion: rubric.version, gradedAt: (input.now ?? new Date()).toISOString() };

  // ── Judge ───
  const hasAiChecks = aiChecksOf(rubric).length > 0;
  const verdicts = hasAiChecks
    ? input.openai
      ? await runJudge(input.openai, rubric, submission)
      : null
    : new Map<string, JudgeVerdict>();
  if (!verdicts) {
    return { ...base, status: "pending", mark: null, total: null, rows: [], flags: [JUDGE_FAILED_FLAG], note: rubric.note.pending };
  }

  // ── Marks (code only) ───
  const scored = scoreSubmission(rubric, submission, verdicts);
  const plan = planNote(rubric, scored);
  const forbiddenTerms = [...rubric.forbiddenTerms, ...(input.extraForbiddenTerms ?? [])];

  // ── Manager note ───
  const draft = input.openai ? await writeNote(input.openai, rubric.note, { ...plan, submission }, rubric.id) : null;
  const noteProblems = draft
    ? findNoteProblems(draft, {
        submission,
        forbiddenTerms,
        protectedTexts: aiChecksOf(rubric).flatMap((check) => [check.statement, ...(check.needs ? [check.needs] : [])]),
      })
    : ["no note"];
  if (noteProblems.length > 0) {
    console.error(`[scoring] ${rubric.id}: using the code-built note (${noteProblems.join(", ")}).`);
  }

  return {
    ...base,
    status: "graded",
    mark: scored.mark,
    total: scored.total,
    rows: scored.rows,
    flags: noteProblems.length > 0 ? [...scored.flags, `note-code-built:${noteProblems.join(",")}`] : scored.flags,
    note: draft && noteProblems.length === 0 ? draft : buildCodeNote(rubric.note, plan, forbiddenTerms),
  };
}
