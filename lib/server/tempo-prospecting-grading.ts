/**
 * tempo-prospecting-grading.ts — SERVER ONLY
 * Tempo Prospecting grading on the generic scoring engine (lib/server/scoring/grade.ts):
 * - the ICP, graded by app/api/student/icp-check and once more at submit if it is still
 *   "pending" (gradeTempoIcp, readIcpFields); a not-an-attempt ICP may be edited and sent
 *   to icp-check again up to the config's icpRetries times, counted on the saved record
 *   (countIcpNotAnAttempts, isIcpRetryAllowed), and icp-check tells the browser "retry"
 *   meanwhile (readIcpReviewView);
 * - the opening message, graded at submit with the selected account's server-only facts
 *   from crm_prospect_directory (loadSelectedAccountFacts): the keyed trigger goes only
 *   into the trigger check's needed fact, and the hidden-field values only into the
 *   note's forbidden terms;
 * - the Prospecting score (buildProspectingScore): the ICP mark, the opening-message mark
 *   and the first-try target-selection mark (stage_data.targetSelection, written by
 *   app/api/student/crm-leads/[leadId]/select), weighted by
 *   lib/server/scoring/rubrics/tempo-prospecting.ts; a part with no mark is left out and
 *   listed as missing;
 * - the Prospecting badges (decideProspectingBadges), decided by code from the saved
 *   opening-message review by the config's badge rules, with no AI badge call; pending
 *   while that review is pending.
 * gradeTempoProspectingSubmission runs the submit-time steps for app/api/student/complete-stage;
 * gradeTempoProspectingBadges runs app/api/student/grade-badges for Tempo Prospecting (a
 * pending opening-message review graded once more, then the rules).
 * Nothing here is sent to the browser: icp-check returns only the ICP note and status,
 * complete-stage returns none of these records, and grade-badges returns only the badge ids.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import OpenAI from "openai";
import { evaluateBadgeRules } from "@/lib/server/scoring/badges";
import { gradeSubmission } from "@/lib/server/scoring/grade";
import { combineMarks, NOT_AN_ATTEMPT_FLAG, type ScoreResult } from "@/lib/server/scoring/marks";
import { buildTempoIcpSubmission, TEMPO_ICP_RUBRIC } from "@/lib/server/scoring/rubrics/tempo-icp";
import {
  buildTempoOpeningRubric,
  buildTempoOpeningSubmission,
  type TempoOpeningFacts,
} from "@/lib/server/scoring/rubrics/tempo-opening-message";
import { TEMPO_PROSPECTING_SCORING, type ProspectingScorePart } from "@/lib/server/scoring/rubrics/tempo-prospecting";
import { readIcpNoteView, type IcpNoteView } from "@/lib/icp-note";
import { isCloseMatch, similarity } from "@/lib/string-similarity";
import type { ProspectingBadgeId } from "@/lib/tempo-badges";
import {
  DEFAULT_PROSPECTING_WIZARD_STATE,
  ICP_FORM_FIELD_KEYS,
  isIcpDefinitionComplete,
  type ProspectingWizardState,
} from "@/lib/tempo-prospecting";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/tempo-prospecting-grading.ts is server-only: grades and account facts must never reach the browser.");
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

// ── Model client ───

/** A model client when the server has an API key; null otherwise, which the engine saves as "pending". */
export function createScoringClient(logTag: string): OpenAI | null {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.error(`[${logTag}] OPENAI_API_KEY missing — saving pending.`);
    return null;
  }
  return new OpenAI({ apiKey });
}

// ── ICP ───

type IcpFormKey = (typeof ICP_FORM_FIELD_KEYS)[number];

export type IcpFormFields = Pick<ProspectingWizardState, IcpFormKey>;

/**
 * attempts.stage_data.icp: the engine's result record plus whether the student clicked
 * Continue and, on records icp-check saves, how many not-an-attempt results the ICP has
 * had so far (this one included).
 */
export type SavedIcpReview = ScoreResult & { feedbackSeen: boolean; notAnAttemptCount?: number };

/** The longest text accepted for any ICP field (the form caps at 500). */
const MAX_ICP_FIELD_CHARS = 500;

/**
 * The ICP form fields from a request body or saved stage_data, or null unless every
 * field is a string and they pass the ICP step's own completeness check.
 */
export function readIcpFields(raw: unknown): IcpFormFields | null {
  if (!isRecord(raw)) {
    return null;
  }
  const fields = { ...DEFAULT_PROSPECTING_WIZARD_STATE } as ProspectingWizardState;
  for (const key of ICP_FORM_FIELD_KEYS) {
    const value = raw[key];
    if (typeof value !== "string") {
      return null;
    }
    (fields as Record<IcpFormKey, string>)[key] = value.slice(0, MAX_ICP_FIELD_CHARS);
  }
  if (!isIcpDefinitionComplete(fields)) {
    return null;
  }
  return Object.fromEntries(ICP_FORM_FIELD_KEYS.map((key) => [key, fields[key]])) as IcpFormFields;
}

/**
 * True when a saved review (stage_data.icp or stage_data.openingMessageReview) is the
 * engine's record saved as "pending" (ICP records saved before tempo-icp-v2 are not).
 */
export function isPendingReview(raw: unknown): boolean {
  return isRecord(raw) && raw.status === "pending";
}

/** The simulation's public directory company names (the ICP note must never name one); empty when unavailable. */
async function loadDirectoryCompanyNames(supabase: SupabaseClient, simulationId: string | null): Promise<string[]> {
  if (!simulationId) {
    return [];
  }
  const { data, error } = await supabase
    .from("crm_prospect_directory")
    .select("company_name")
    .eq("simulation_id", simulationId)
    .eq("is_active", true);
  if (error) {
    console.error("[tempo-prospecting-grading] company names", error);
    return [];
  }
  return ((data ?? []) as Array<Record<string, unknown>>)
    .map((row) => (typeof row.company_name === "string" ? row.company_name : ""))
    .filter((name) => name.trim().length > 0);
}

/** Grades the ICP with the engine; a null client is saved as "pending". */
export async function gradeTempoIcp(input: {
  supabase: SupabaseClient;
  openai: OpenAI | null;
  fields: IcpFormFields;
  simulationId: string | null;
  feedbackSeen: boolean;
}): Promise<SavedIcpReview> {
  const result = await gradeSubmission({
    rubric: TEMPO_ICP_RUBRIC,
    // Built server-side from the validated fields, so what is graded is what was checked.
    submission: buildTempoIcpSubmission(input.fields),
    openai: input.openai,
    extraForbiddenTerms: await loadDirectoryCompanyNames(input.supabase, input.simulationId),
  });
  return { ...result, feedbackSeen: input.feedbackSeen };
}

// ── ICP retry ───

/** True when a saved review's real-attempt gate was "no". */
function isNotAnAttempt(raw: unknown): boolean {
  return isRecord(raw) && Array.isArray(raw.flags) && raw.flags.includes(NOT_AN_ATTEMPT_FLAG);
}

/**
 * How many not-an-attempt results a saved ICP record counts: its notAnAttemptCount, or for
 * a record saved without one, 1 when it is a not-an-attempt result and 0 otherwise.
 */
function readNotAnAttemptCount(raw: unknown): number {
  const count = isRecord(raw) ? raw.notAnAttemptCount : undefined;
  if (typeof count === "number" && Number.isInteger(count) && count >= 0) {
    return count;
  }
  return isNotAnAttempt(raw) ? 1 : 0;
}

/**
 * The record to save for a fresh ICP grade: notAnAttemptCount carried over from the saved
 * record it replaces, plus one when this result is not an attempt too.
 */
export function countIcpNotAnAttempts(graded: SavedIcpReview, previous: unknown): SavedIcpReview {
  return { ...graded, notAnAttemptCount: readNotAnAttemptCount(previous) + (isNotAnAttempt(graded) ? 1 : 0) };
}

/**
 * True when the saved ICP may be edited and sent again: a graded not-an-attempt result the
 * student hasn't continued past, and no more than the config's icpRetries such results so
 * far. The next one after that is final, as is any real result, weak or not.
 */
export function isIcpRetryAllowed(raw: unknown): boolean {
  return (
    isRecord(raw) &&
    raw.status === "graded" &&
    isNotAnAttempt(raw) &&
    raw.feedbackSeen !== true &&
    readNotAnAttemptCount(raw) <= TEMPO_PROSPECTING_SCORING.icpRetries
  );
}

/**
 * The ICP note and status for the browser from the saved record: "retry" while
 * isIcpRetryAllowed, otherwise the saved status; null when nothing readable is saved.
 */
export function readIcpReviewView(raw: unknown): IcpNoteView | null {
  const view = readIcpNoteView(raw);
  if (!view) {
    return null;
  }
  return { status: isIcpRetryAllowed(raw) ? "retry" : view.status, note: view.note };
}

// ── Opening message ───

/** The longest opening message sent to the judge (the wizard's gate is 120 words, far below this). */
const MAX_OPENING_MESSAGE_CHARS = 2000;

/**
 * The opening message that was submitted: the stage transcript's openingMessage, else the
 * draft saved in stage_data, else "".
 */
export function readSubmittedOpeningMessage(transcript: string, stageData: Record<string, unknown>): string {
  try {
    const parsed = transcript.trim() ? (JSON.parse(transcript) as unknown) : null;
    if (isRecord(parsed) && typeof parsed.openingMessage === "string") {
      return parsed.openingMessage;
    }
  } catch {
    /* not JSON: fall back to the saved draft */
  }
  return typeof stageData.openingMessage === "string" ? stageData.openingMessage : "";
}

/** The hidden directory columns, other than the keyed trigger, that the note may never contain. */
const OTHER_HIDDEN_COLUMNS = ["class", "subtype", "fit_rank", "trigger_quality", "best_contact", "why"] as const;

/** The attempt's selected lead: status selected or converted, most recently updated first. */
export function pickSelectedLead(leads: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> | null {
  const chosen = leads
    .filter((lead) => lead.status === "selected" || lead.status === "converted")
    .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));
  return chosen[0] ?? null;
}

/** The directory row whose company name is the closest fuzzy match for the lead's company, or null. */
export function pickDirectoryRow(
  companyName: string,
  rows: ReadonlyArray<Record<string, unknown>>
): Record<string, unknown> | null {
  const matches = rows
    .filter((row) => typeof row.company_name === "string" && isCloseMatch(companyName, row.company_name))
    .sort((a, b) => similarity(companyName, String(b.company_name)) - similarity(companyName, String(a.company_name)));
  return matches[0] ?? null;
}

/**
 * The selected account's server-only facts: its keyed trigger and other hidden-field
 * values, from the crm_prospect_directory row matching the selected lead's company.
 * Empty when the lead or the row can't be found (the trigger check is then judged on the
 * message alone). The values are never logged.
 */
export async function loadSelectedAccountFacts(
  supabase: SupabaseClient,
  attemptId: string,
  simulationId: string | null
): Promise<TempoOpeningFacts> {
  const none: TempoOpeningFacts = { keyedTrigger: null, otherHiddenValues: [] };
  if (!simulationId) {
    return none;
  }
  const { data: leads, error: leadsError } = await supabase
    .from("crm_leads")
    .select("company_name, status, updated_at")
    .eq("attempt_id", attemptId);
  if (leadsError) {
    console.error("[tempo-prospecting-grading] selected lead", leadsError);
    return none;
  }
  const lead = pickSelectedLead((leads ?? []) as Array<Record<string, unknown>>);
  if (!lead || typeof lead.company_name !== "string") {
    console.error("[tempo-prospecting-grading] no selected lead: the opening message is judged without the account's facts.");
    return none;
  }
  const { data: rows, error: rowsError } = await supabase
    .from("crm_prospect_directory")
    // A literal column list (the client parses it for types): company_name, keyed_trigger and OTHER_HIDDEN_COLUMNS.
    .select("company_name, keyed_trigger, class, subtype, fit_rank, trigger_quality, best_contact, why")
    .eq("simulation_id", simulationId)
    .eq("is_active", true);
  if (rowsError) {
    console.error("[tempo-prospecting-grading] directory row", rowsError);
    return none;
  }
  const row = pickDirectoryRow(lead.company_name, (rows ?? []) as Array<Record<string, unknown>>);
  if (!row) {
    console.error("[tempo-prospecting-grading] no directory row for the selected lead: the opening message is judged without the account's facts.");
    return none;
  }
  const keyedTrigger = typeof row.keyed_trigger === "string" && row.keyed_trigger.trim() ? row.keyed_trigger.trim() : null;
  const otherHiddenValues = OTHER_HIDDEN_COLUMNS.map((column) => row[column])
    .filter((value): value is string | number => typeof value === "string" || typeof value === "number")
    .map((value) => String(value).trim())
    .filter((value) => value.length > 0);
  return { keyedTrigger, otherHiddenValues };
}

/** Grades the opening message against the rubric built from the account's facts; a null client is "pending". */
export async function gradeTempoOpeningMessage(input: {
  openai: OpenAI | null;
  message: string;
  facts: TempoOpeningFacts;
}): Promise<ScoreResult> {
  return gradeSubmission({
    rubric: buildTempoOpeningRubric(input.facts),
    submission: buildTempoOpeningSubmission(input.message.slice(0, MAX_OPENING_MESSAGE_CHARS)),
    openai: input.openai,
  });
}

// ── Prospecting score ───

/** attempts.stage_data.prospectingScore: the score and its breakdown (never sent to the browser). */
export type ProspectingScoreRecord = {
  /** Out of 100; null only when no part has a mark. */
  score: number | null;
  /** Each part's mark out of 10, or null when it has none. */
  parts: Record<ProspectingScorePart, number | null>;
  /** The configured weights (a missing part's weight is left out of the average). */
  weights: Record<ProspectingScorePart, number>;
  missing: ProspectingScorePart[];
  computedAt: string;
};

/** A graded engine record's mark, or null (pending, missing, or saved before tempo-icp-v2). */
function readGradedMark(raw: unknown): number | null {
  return isRecord(raw) && raw.status === "graded" && typeof raw.mark === "number" ? raw.mark : null;
}

/** The first-try target-selection mark (stage_data.targetSelection.mark), or null. */
function readTargetSelectionMark(raw: unknown): number | null {
  return isRecord(raw) && typeof raw.mark === "number" ? raw.mark : null;
}

/** The Prospecting score from the saved parts: the ICP and opening-message records and the target selection. */
export function buildProspectingScore(
  saved: { icp: unknown; openingMessageReview: unknown; targetSelection: unknown },
  now: Date
): ProspectingScoreRecord {
  const parts: Record<ProspectingScorePart, number | null> = {
    icp: readGradedMark(saved.icp),
    openingMessage: readGradedMark(saved.openingMessageReview),
    targetSelection: readTargetSelectionMark(saved.targetSelection),
  };
  const weights = { ...TEMPO_PROSPECTING_SCORING.weights };
  const { score, missing } = combineMarks(parts, weights);
  return { score, parts, weights, missing, computedAt: now.toISOString() };
}

// ── At submit ───

/** What complete-stage saves for a Tempo Prospecting submit. */
export type TempoProspectingGrades = {
  /** The ICP graded once more (it was pending), or null when it wasn't re-graded. */
  regradedIcp: SavedIcpReview | null;
  /** attempts.stage_data.openingMessageReview. */
  openingMessageReview: ScoreResult;
  /** attempts.stage_data.prospectingScore. */
  prospectingScore: ProspectingScoreRecord;
};

/**
 * The submit-time grading: the ICP once more if it is still pending (from the ICP fields
 * saved in stage_data, keeping feedbackSeen) and the opening message, side by side; then
 * the Prospecting score from the ICP, the opening message and stage_data.targetSelection.
 */
export async function gradeTempoProspectingSubmission(input: {
  supabase: SupabaseClient;
  attemptId: string;
  simulationId: string | null;
  stageData: Record<string, unknown>;
  openingMessage: string;
  now?: Date;
}): Promise<TempoProspectingGrades> {
  const { supabase, attemptId, simulationId, stageData } = input;
  const openai = createScoringClient("complete-stage");
  const icpFields = isPendingReview(stageData.icp) ? readIcpFields(stageData) : null;
  const feedbackSeen = isRecord(stageData.icp) && stageData.icp.feedbackSeen === true;

  const [regradedIcp, openingMessageReview] = await Promise.all([
    icpFields ? gradeTempoIcp({ supabase, openai, fields: icpFields, simulationId, feedbackSeen }) : Promise.resolve(null),
    loadSelectedAccountFacts(supabase, attemptId, simulationId).then((facts) =>
      gradeTempoOpeningMessage({ openai, message: input.openingMessage, facts })
    ),
  ]);

  const prospectingScore = buildProspectingScore(
    { icp: regradedIcp ?? stageData.icp, openingMessageReview, targetSelection: stageData.targetSelection },
    input.now ?? new Date()
  );
  return { regradedIcp, openingMessageReview, prospectingScore };
}

/** stage_scores.score for a Prospecting score record: the score, or 0 when no part has a mark (the column can't be empty). */
export function prospectingStageScore(record: ProspectingScoreRecord): number {
  return record.score ?? 0;
}

/**
 * Saves the submit-time grades into attempts.stage_data (icp when it was graded once more,
 * openingMessageReview, prospectingScore), merged into a fresh read so wizard autosaves
 * made while grading ran are kept. Returns the merged stage_data, or null when the save
 * failed (logged).
 */
export async function saveTempoProspectingGrades(
  supabase: SupabaseClient,
  attemptId: string,
  grades: TempoProspectingGrades,
  stageData: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const gradesPatch: Record<string, unknown> = {
    ...(grades.regradedIcp ? { icp: grades.regradedIcp } : {}),
    openingMessageReview: grades.openingMessageReview,
    prospectingScore: grades.prospectingScore,
  };
  const { data: latest } = await supabase.from("attempts").select("stage_data").eq("id", attemptId).single();
  const latestStageData = ((latest?.stage_data as Record<string, unknown> | null) ?? stageData) as Record<string, unknown>;
  const merged = { ...latestStageData, ...gradesPatch };
  const { error } = await supabase.from("attempts").update({ stage_data: merged }).eq("id", attemptId);
  if (error) {
    console.error("[tempo-prospecting-grading] could not save the Prospecting grades:", error);
    return null;
  }
  return merged;
}

// ── Badges ───

/**
 * The Prospecting badges earned, decided by code from the saved opening-message review by
 * the config's rules (no AI badge call); null while that review is pending, so the badges
 * stay pending.
 */
export function decideProspectingBadges(openingMessageReview: unknown): ProspectingBadgeId[] | null {
  if (isPendingReview(openingMessageReview)) {
    return null;
  }
  return evaluateBadgeRules(TEMPO_PROSPECTING_SCORING.badgeRules, { openingMessageReview });
}

/** What grade-badges saves for Tempo Prospecting. */
export type TempoProspectingBadgeGrades = {
  badges: ProspectingBadgeId[];
  /** stage_scores.score recomputed after grading once more; null when nothing was graded again (the saved score stands). */
  regradedScore: number | null;
};

/**
 * grade-badges for Tempo Prospecting, with no AI badge call. If the saved opening-message
 * review is pending, the submission is graded once more (gradeTempoProspectingSubmission,
 * with the opening message from the saved stage transcript) and the grades and the
 * recomputed Prospecting score are saved to stage_data; then the badges come from the
 * rules (none while the review is still pending). Throws when stage_data can't be read
 * or the grades can't be saved.
 */
export async function gradeTempoProspectingBadges(input: {
  supabase: SupabaseClient;
  attemptId: string;
  simulationId: string | null;
  transcript: string;
  now?: Date;
}): Promise<TempoProspectingBadgeGrades> {
  const { supabase, attemptId } = input;
  const { data, error } = await supabase.from("attempts").select("stage_data").eq("id", attemptId).single();
  if (error) {
    throw new Error("could not load the attempt's stage_data");
  }
  const raw: unknown = data?.stage_data;
  const stageData = isRecord(raw) ? raw : {};
  if (!isPendingReview(stageData.openingMessageReview)) {
    return { badges: decideProspectingBadges(stageData.openingMessageReview) ?? [], regradedScore: null };
  }
  const grades = await gradeTempoProspectingSubmission({
    supabase,
    attemptId,
    simulationId: input.simulationId,
    stageData,
    openingMessage: readSubmittedOpeningMessage(input.transcript, stageData),
    now: input.now,
  });
  if (!(await saveTempoProspectingGrades(supabase, attemptId, grades, stageData))) {
    throw new Error("could not save the Prospecting grades");
  }
  return {
    badges: decideProspectingBadges(grades.openingMessageReview) ?? [],
    regradedScore: prospectingStageScore(grades.prospectingScore),
  };
}
