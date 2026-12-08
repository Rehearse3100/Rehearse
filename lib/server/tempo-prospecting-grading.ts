/**
 * tempo-prospecting-grading.ts — SERVER ONLY
 * Tempo Prospecting grading on the generic scoring engine (lib/server/scoring/grade.ts):
 * - the ICP, graded by app/api/student/icp-check and once more at submit if it is still
 *   "pending" (gradeTempoIcp, readIcpFields);
 * - the opening message, graded at submit with the selected account's server-only facts
 *   from crm_prospect_directory (loadSelectedAccountFacts): the keyed trigger goes only
 *   into the trigger check's needed fact, and the hidden-field values only into the
 *   note's forbidden terms;
 * - the Prospecting score (buildProspectingScore): the ICP mark, the opening-message mark
 *   and the first-try target-selection mark (stage_data.targetSelection, written by
 *   app/api/student/crm-leads/[leadId]/select), weighted by
 *   lib/server/scoring/rubrics/tempo-prospecting.ts; a part with no mark is left out and
 *   listed as missing.
 * gradeTempoProspectingSubmission runs the submit-time steps for app/api/student/complete-stage.
 * Nothing here is sent to the browser: icp-check returns only the ICP note and status, and
 * complete-stage returns none of these records.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import OpenAI from "openai";
import { gradeSubmission } from "@/lib/server/scoring/grade";
import { combineMarks, type ScoreResult } from "@/lib/server/scoring/marks";
import { buildTempoIcpSubmission, TEMPO_ICP_RUBRIC } from "@/lib/server/scoring/rubrics/tempo-icp";
import {
  buildTempoOpeningRubric,
  buildTempoOpeningSubmission,
  type TempoOpeningFacts,
} from "@/lib/server/scoring/rubrics/tempo-opening-message";
import { TEMPO_PROSPECTING_SCORING, type ProspectingScorePart } from "@/lib/server/scoring/rubrics/tempo-prospecting";
import { isCloseMatch, similarity } from "@/lib/string-similarity";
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

/** attempts.stage_data.icp: the engine's result record plus whether the student clicked Continue. */
export type SavedIcpReview = ScoreResult & { feedbackSeen: boolean };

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

/** True when stage_data.icp is the engine's record saved as "pending" (records saved before tempo-icp-v2 are not). */
export function isPendingIcpReview(raw: unknown): boolean {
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

// ── Opening message ───

/** The longest opening message sent to the judge (the wizard's gate is 120 words, far below this). */
const MAX_OPENING_MESSAGE_CHARS = 2000;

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
  const icpFields = isPendingIcpReview(stageData.icp) ? readIcpFields(stageData) : null;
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
