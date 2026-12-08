/**
 * grade.ts — SERVER ONLY
 * The generic scoring engine's entry point: grades one submission against one rubric
 * (lib/server/scoring/rubrics/) and returns the result record to save. Steps:
 * 1. Clean the submission (rubric.ts cleanSubmission) so every step sees the same text.
 * 2. One judge call (judge.ts) for the real-attempt gate and the AI checks; if it fails
 *    after its retry (a reply without the gate included), the result is "pending" with
 *    the rubric's neutral note and no mark (never a 0). A submission shorter than the
 *    gate's minWords fails the gate in code, with no model call at all.
 * 3. Code computes every number (marks.ts): credits, the quote check, row marks and
 *    outcomes, the total and the mark; a gate of "no" makes all of them 0 (applyGate).
 * 4. Not a real attempt: no note call; the note is the rubric's fixed notAnAttempt line.
 *    Otherwise the manager note (note.ts) from the submission and what code picked for it
 *    (at most one strength and the two highest-weight rows not met, or two strengths when
 *    every row is met) only; code checks it and falls back to the code-built note.
 * The engine knows nothing about any simulation. Callers: lib/server/tempo-prospecting-grading.ts
 * (the ICP for app/api/student/icp-check, and the ICP and opening message for complete-stage).
 */

import type OpenAI from "openai";
import { runJudge, type JudgeReply } from "@/lib/server/scoring/judge";
import { applyGate, planNote, scoreSubmission, type ScoreResult } from "@/lib/server/scoring/marks";
import { buildCodeNote, findNoteProblems, writeNote } from "@/lib/server/scoring/note";
import {
  aiChecksOf,
  cleanSubmission,
  countSubmissionWords,
  validateRubric,
  type Rubric,
  type Submission,
} from "@/lib/server/scoring/rubric";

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

  // ── Judge: the gate and the AI checks in one call ───
  // Too short to be an attempt: the gate fails in code, the AI is never asked, and with
  // no verdicts every AI check counts as no.
  const { minWords } = rubric.gate;
  const isTooShort = minWords !== undefined && countSubmissionWords(submission) < minWords;
  const reply: JudgeReply | null = isTooShort
    ? { gate: "no", verdicts: new Map() }
    : input.openai
      ? await runJudge(input.openai, rubric, submission)
      : null;
  if (!reply) {
    return { ...base, status: "pending", mark: null, total: null, rows: [], flags: [JUDGE_FAILED_FLAG], note: rubric.note.pending };
  }

  // ── Marks (code only) ───
  const scored = applyGate(scoreSubmission(rubric, submission, reply.verdicts), reply.gate);
  if (reply.gate === "no") {
    // Not a real attempt: 0, and the fixed note instead of a note call.
    return { ...base, status: "graded", mark: scored.mark, total: scored.total, rows: scored.rows, flags: scored.flags, note: rubric.note.notAnAttempt };
  }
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
