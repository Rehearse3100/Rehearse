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
 *
 * A transcript rubric (rubric.ts) differs in step 2. Its gate is decided by code alone
 * (isRealAttempt against its attempt numbers), and the judge is asked no gate question.
 * With groups, each group that has AI checks gets its own judge call, side by side; a
 * group already judged on an earlier pass (handed in as `judged`) is not asked again;
 * and when a group's call fails the result is "pending" and carries the groups that did
 * succeed, for the caller to save and hand back.
 */

import type OpenAI from "openai";
import { runJudge, type JudgeReply } from "@/lib/server/scoring/judge";
import { applyGate, planNote, scoreSubmission, type JudgedGroup, type JudgeVerdict, type ScoreResult } from "@/lib/server/scoring/marks";
import { buildCodeNote, findNoteProblems, writeNote } from "@/lib/server/scoring/note";
import {
  aiChecksOf,
  CHECK_LEVELS,
  cleanSubmission,
  countSubmissionWords,
  isRealAttempt,
  isTranscriptRubric,
  validateRubric,
  type AnyRubric,
  type Submission,
  type TranscriptRubric,
} from "@/lib/server/scoring/rubric";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/grade.ts is server-only: rubric results must never reach the browser.");
}

/** The saved flag when the judge failed after its retry (or there was no model client). */
export const JUDGE_FAILED_FLAG = "judge-failed";

// ── Judging a rubric with groups ───

/** What judging the groups gave: every verdict when all succeeded (reply), and the groups that succeeded. */
type GroupJudging = { reply: JudgeReply | null; judged: JudgedGroup[] };

/**
 * An earlier pass's verdicts for a group, if they are still good: exactly one verdict
 * with a valid level and a string quote for each of the group's AI checks today.
 */
function reusableVerdicts(rubric: TranscriptRubric, groupId: string, judged: readonly JudgedGroup[]): JudgeVerdict[] | null {
  const earlier = judged.find((group) => group.groupId === groupId)?.verdicts;
  const ids = aiChecksOf(rubric, groupId).map((check) => check.id);
  if (!Array.isArray(earlier) || earlier.length !== ids.length) {
    return null;
  }
  const isGood = ids.every((id) => {
    const matches = earlier.filter((verdict) => verdict?.id === id);
    const match = matches[0];
    return matches.length === 1 && match !== undefined && CHECK_LEVELS.includes(match.level) && typeof match.quote === "string";
  });
  return isGood ? earlier : null;
}

/**
 * Judges a transcript rubric's groups, each in its own call, side by side. A group with
 * no AI checks needs no call; one judged on an earlier pass is not asked again; with no
 * model client every other group fails. reply is null when any group failed.
 */
async function judgeGroups(
  rubric: TranscriptRubric,
  submission: Submission,
  openai: OpenAI | null,
  earlier: readonly JudgedGroup[]
): Promise<GroupJudging> {
  const groupIds = (rubric.groups ?? []).map((group) => group.id).filter((groupId) => aiChecksOf(rubric, groupId).length > 0);
  const results = await Promise.all(
    groupIds.map(async (groupId): Promise<JudgedGroup | null> => {
      const kept = reusableVerdicts(rubric, groupId, earlier);
      if (kept) {
        return { groupId, verdicts: kept };
      }
      const reply = openai ? await runJudge(openai, rubric, submission, groupId) : null;
      return reply ? { groupId, verdicts: Array.from(reply.verdicts.values()) } : null;
    })
  );
  const judged = results.filter((result): result is JudgedGroup => result !== null);
  if (judged.length !== groupIds.length) {
    return { reply: null, judged };
  }
  const verdicts = new Map(judged.flatMap((group) => group.verdicts.map((verdict): [string, JudgeVerdict] => [verdict.id, verdict])));
  return { reply: { gate: "yes", verdicts }, judged };
}

// ── Grading ───

/**
 * Grades a submission. openai is null when no model client is available (the result is
 * then "pending"). extraForbiddenTerms joins the rubric's forbidden terms for the note
 * check (e.g. names loaded at request time). judged is for a transcript rubric with
 * groups: the groups an earlier pending result carried, which are not judged again.
 * Throws only for a malformed rubric.
 */
export async function gradeSubmission(input: {
  rubric: AnyRubric;
  submission: Submission;
  openai: OpenAI | null;
  extraForbiddenTerms?: readonly string[];
  now?: Date;
  judged?: readonly JudgedGroup[];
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
  // no verdicts every AI check counts as no. A transcript rubric's gate is only ever
  // decided here, against its attempt numbers.
  const isTooShort = isTranscriptRubric(rubric)
    ? !isRealAttempt(submission, rubric.attempt)
    : rubric.gate.minWords !== undefined && countSubmissionWords(submission) < rubric.gate.minWords;
  let reply: JudgeReply | null;
  // The groups whose judge call succeeded, when the rubric has groups.
  let judged: JudgedGroup[] | null = null;
  if (isTooShort) {
    reply = { gate: "no", verdicts: new Map() };
  } else if (isTranscriptRubric(rubric) && rubric.groups !== undefined) {
    ({ reply, judged } = await judgeGroups(rubric, submission, input.openai, input.judged ?? []));
  } else {
    reply = input.openai ? await runJudge(input.openai, rubric, submission) : null;
  }
  if (!reply) {
    return {
      ...base,
      status: "pending",
      mark: null,
      total: null,
      rows: [],
      flags: [JUDGE_FAILED_FLAG],
      note: rubric.note.pending,
      ...(judged && judged.length > 0 ? { judged } : {}),
    };
  }

  // ── Marks (code only) ───
  const scored = applyGate(scoreSubmission(rubric, submission, reply.verdicts), reply.gate);
  const groupTotals = scored.groups ? { groups: scored.groups } : {};
  if (reply.gate === "no") {
    // Not a real attempt: 0, and the fixed note instead of a note call.
    return {
      ...base,
      status: "graded",
      mark: scored.mark,
      total: scored.total,
      rows: scored.rows,
      flags: scored.flags,
      note: rubric.note.notAnAttempt,
      ...groupTotals,
    };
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
    ...groupTotals,
  };
}
