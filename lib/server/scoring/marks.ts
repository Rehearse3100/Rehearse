/**
 * marks.ts — SERVER ONLY
 * The scoring engine's arithmetic, all in code: the AI only says yes, partly or no (with
 * a quote) for each AI check; this file turns that into every number. yes = 1,
 * partly = 0.5, no = 0; a yes or partly whose quote isn't in the submission (compared
 * case-insensitively with whitespace collapsed) is voided to 0 and flagged; a code check
 * gives its own credit. A row earns weight × the average credit of its checks, the total
 * is out of 100 and the mark is total / 10 to one decimal. Each row's outcome (met at an
 * average of 0.75 or more, partial at 0.25 or more, else missing) picks its coaching
 * sentence, and planNote picks what the manager note covers: at most one strength and the
 * two highest-weight rows that are not met, or two strengths when every row is met.
 * applyGate zeroes a submission whose real-attempt gate is "no" (every credit, the total
 * and the mark) and flags it "not-an-attempt"; "yes" or "partly" changes nothing. Also
 * the saved result record's shape, a stage score combined from several marks with their
 * weights (combineMarks), and a first-try outcome record (recordFirstOutcome). Used by
 * lib/server/scoring/grade.ts and lib/server/tempo-prospecting-grading.ts.
 *
 * For a transcript rubric (lib/server/scoring/rubric.ts) it also:
 * - verifies a quote against the lines of the speaker the check names only (a quote found
 *   only in the other speaker's line is voided and flagged like one that isn't there);
 * - turns a "must not happen" check round: it happened (with a verified quote) earns
 *   nothing, it half happened earns half, it did not happen earns full credit, and a
 *   claim that it happened whose quote can't be found is not held against the student;
 *   the saved level is the one the credit stands for;
 * - gives a measure check the credit of its bands (lib/server/scoring/measures.ts), and
 *   flags a measure the submission can't be measured for;
 * - with groups, totals each group out of 100 and the whole as the groups' totals times
 *   their shares, and ranks the note's rows by weight × share;
 * - keeps each check's quote and whose line it was found in, for a later review, and
 *   lets the note quote only words found in the student's own lines.
 */

import { creditForMeasure, measureValue } from "@/lib/server/scoring/measures";
import {
  isTranscriptRubric,
  type AnyRubric,
  type CheckCredit,
  type CheckLevel,
  type FieldSource,
  type ProofFrom,
  type RowOutcome,
  type Submission,
  type SubmissionField,
} from "@/lib/server/scoring/rubric";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/marks.ts is server-only: rubric results must never reach the browser.");
}

// ── Constants ───

/** The credit each judge level earns before the quote check. */
export const LEVEL_CREDIT: Readonly<Record<CheckLevel, CheckCredit>> = { yes: 1, partly: 0.5, no: 0 };

/** A row's lowest average credit for each outcome (below partial is missing). */
export const ROW_OUTCOME_THRESHOLDS = { met: 0.75, partial: 0.25 } as const;

// ── Shapes ───

/** The judge's answer for one AI check. */
export type JudgeVerdict = { id: string; level: CheckLevel; quote: string };

/** One group's judge answers, kept so a later pass need not ask for them again. */
export type JudgedGroup = { groupId: string; verdicts: JudgeVerdict[] };

/** One check's saved result. */
export type CheckResult = {
  id: string;
  /**
   * The judge's level for an AI check; for a code or measure check, and for a "must not
   * happen" check, the level its credit stands for.
   */
  level: CheckLevel;
  credit: CheckCredit;
  /** True only for an AI check's yes or partly whose quote was found in the submission. */
  quoteVerified: boolean;
  /** Transcript rubrics only: the quote the judge gave for its yes or partly, found or not. */
  quote?: string;
  /** Transcript rubrics only: whose line the quote was found in. */
  quoteSource?: FieldSource;
};

/** One row's saved result. credit is the marks it earned: weight × the average credit of its checks. */
export type RowResult = { id: string; credit: number; outcome: RowOutcome; checks: CheckResult[] };

/** One group's total, out of 100. */
export type GroupResult = { id: string; total: number };

export type ScoreStatus = "graded" | "pending";

/** The saved result record. mark and total are null while pending: a failed judge is never a 0. */
export type ScoreResult = {
  rubricId: string;
  rubricVersion: string;
  status: ScoreStatus;
  /** total / 10, to one decimal. */
  mark: number | null;
  /** Out of 100. */
  total: number | null;
  rows: RowResult[];
  flags: string[];
  note: string;
  gradedAt: string;
  /** A rubric with groups, once graded: each group's total. */
  groups?: GroupResult[];
  /** A rubric with groups, while pending: the groups whose judge call did succeed. */
  judged?: JudgedGroup[];
};

/** What scoring hands to the note step: never statements, weights or levels. */
export type ScoredSubmission = {
  total: number;
  mark: number;
  rows: RowResult[];
  flags: string[];
  /** Each row's yes and partly quotes that were found in the submission, once each, in check order. */
  quotesByRow: Readonly<Record<string, readonly string[]>>;
  /** A rubric with groups: each group's total. */
  groups?: GroupResult[];
};

// ── Quote check ───

/** Lower case with whitespace collapsed, for comparing quotes. */
export function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Quote marks a model may wrap around a quote. */
const QUOTE_EDGES = /^["'“”‘’]+|["'“”‘’]+$/g;

/** A quote without the quote marks a model may wrap around it. */
export function trimQuoteMarks(quote: string): string {
  return quote.trim().replace(QUOTE_EDGES, "").trim();
}

/**
 * The first field the quote appears inside (any case, whitespace collapsed), or null.
 * With a speaker, only that speaker's lines are looked in; "either" or none looks in all.
 */
export function findQuoteField(quote: string, submission: Submission, proofFrom?: ProofFrom): SubmissionField | null {
  const needle = normalizeForMatch(trimQuoteMarks(quote));
  if (needle.length === 0) {
    return null;
  }
  const isAllowed = (field: SubmissionField): boolean => proofFrom === undefined || proofFrom === "either" || field.source === proofFrom;
  return submission.fields.find((field) => isAllowed(field) && normalizeForMatch(field.value).includes(needle)) ?? null;
}

/** True when the quote appears inside one field of the submission (any case, whitespace collapsed). */
export function isQuoteInSubmission(quote: string, submission: Submission): boolean {
  return findQuoteField(quote, submission) !== null;
}

// ── Scoring ───

/** met at an average of 0.75 or more, partial at 0.25 or more, else missing. */
export function outcomeFor(averageCredit: number): RowOutcome {
  if (averageCredit >= ROW_OUTCOME_THRESHOLDS.met) {
    return "met";
  }
  return averageCredit >= ROW_OUTCOME_THRESHOLDS.partial ? "partial" : "missing";
}

const LEVEL_FOR_CREDIT: Readonly<Record<CheckCredit, CheckLevel>> = { 1: "yes", 0.5: "partly", 0: "no" };

/** The credit a "must not happen" check earns for the judge's level: it happened, none; half happened, half. */
const ABSENT_CREDIT: Readonly<Record<"yes" | "partly", CheckCredit>> = { yes: 0, partly: 0.5 };

/** Two decimals, so saved marks read cleanly (87.5, 16.67). */
const roundTo2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Scores a submission from the judge's verdicts (by AI check id): each AI check's credit
 * after the quote check (an AI check with no verdict counts as no), each code check's
 * own credit, each row's marks and outcome, the total and the mark. Flags name every
 * voided quote ("quote-not-found:<check id>").
 * For a transcript rubric: the quote is looked for in the lines of the check's speaker
 * only; a "must not happen" check is turned round; a measure check takes its bands'
 * credit ("measure-unavailable:<check id>" when it has no value); each check keeps its
 * quote; only quotes found in the student's lines are handed to the note; and with
 * groups the total is each group's total times its share.
 */
export function scoreSubmission(
  rubric: AnyRubric,
  submission: Submission,
  verdicts: ReadonlyMap<string, JudgeVerdict>
): ScoredSubmission {
  const isTranscript = isTranscriptRubric(rubric);
  const groups = isTranscript ? rubric.groups : undefined;
  const flags: string[] = [];
  const quotesByRow: Record<string, string[]> = {};
  const groupMarks = new Map<string, number>();
  let total = 0;
  const rows = rubric.rows.map((row): RowResult => {
    const verifiedQuotes: string[] = [];
    quotesByRow[row.id] = verifiedQuotes;
    const checks = row.checks.map((check): CheckResult => {
      if (check.kind === "code") {
        const credit = check.evaluate(submission);
        return { id: check.id, level: LEVEL_FOR_CREDIT[credit], credit, quoteVerified: false };
      }
      if (check.kind === "measure") {
        const value = measureValue(check.measure, submission, check.params);
        if (value === null) {
          flags.push(`measure-unavailable:${check.id}`);
        }
        const credit = creditForMeasure(value, check);
        return { id: check.id, level: LEVEL_FOR_CREDIT[credit], credit, quoteVerified: false };
      }
      const verdict = verdicts.get(check.id);
      if (verdict === undefined) {
        return { id: check.id, level: "no", credit: 0, quoteVerified: false };
      }
      const isAbsent = isTranscript && check.absent === true;
      if (verdict.level === "no") {
        // A "must not happen" check: it did not happen, which is full credit.
        return isAbsent
          ? { id: check.id, level: "yes", credit: 1, quoteVerified: false }
          : { id: check.id, level: "no", credit: 0, quoteVerified: false };
      }
      const found = findQuoteField(verdict.quote, submission, isTranscript ? check.proofFrom : undefined);
      const quote = trimQuoteMarks(verdict.quote);
      // Kept for a later review of the score; a rubric of the first kind saves no quote.
      const kept = isTranscript ? { quote, ...(found?.source ? { quoteSource: found.source } : {}) } : {};
      if (!found) {
        flags.push(`quote-not-found:${check.id}`);
        // An unproven claim earns nothing; an unproven "it happened" is not held against the student.
        return isAbsent
          ? { id: check.id, level: "yes", credit: 1, quoteVerified: false, ...kept }
          : { id: check.id, level: verdict.level, credit: 0, quoteVerified: false, ...kept };
      }
      if (isAbsent) {
        const credit = ABSENT_CREDIT[verdict.level];
        return { id: check.id, level: LEVEL_FOR_CREDIT[credit], credit, quoteVerified: true, ...kept };
      }
      // The note quotes the student only: in a transcript, a quote from the other speaker's line is not handed on.
      const isQuotable = !isTranscript || findQuoteField(verdict.quote, submission, "student") !== null;
      if (isQuotable && !verifiedQuotes.some((seen) => normalizeForMatch(seen) === normalizeForMatch(quote))) {
        verifiedQuotes.push(quote);
      }
      return { id: check.id, level: verdict.level, credit: LEVEL_CREDIT[verdict.level], quoteVerified: true, ...kept };
    });
    const average = checks.reduce((sum, check) => sum + check.credit, 0) / checks.length;
    const marks = row.weight * average;
    total += marks;
    if (row.group !== undefined) {
      groupMarks.set(row.group, (groupMarks.get(row.group) ?? 0) + marks);
    }
    return { id: row.id, credit: roundTo2(marks), outcome: outcomeFor(average), checks };
  });
  if (groups === undefined) {
    const roundedTotal = roundTo2(total);
    return { total: roundedTotal, mark: Math.round(roundedTotal) / 10, rows, flags, quotesByRow };
  }
  // With groups: each group is out of 100, and the total is every group's total times its share.
  const groupResults = groups.map((group): GroupResult => ({ id: group.id, total: roundTo2(groupMarks.get(group.id) ?? 0) }));
  const sharedTotal = roundTo2(groups.reduce((sum, group) => sum + ((groupMarks.get(group.id) ?? 0) * group.share) / 100, 0));
  return { total: sharedTotal, mark: Math.round(sharedTotal) / 10, rows, flags, quotesByRow, groups: groupResults };
}

// ── The real-attempt gate ───

/** The saved flag when the gate is "no": the submission is not a real attempt and scores 0. */
export const NOT_AN_ATTEMPT_FLAG = "not-an-attempt";

/**
 * The scored submission with the gate applied. "yes" or "partly" returns it unchanged.
 * "no" gives every check (AI and code) a credit of 0, every row 0 marks and its outcome
 * at 0, no quotes, a total and mark of 0 (every group's total too), and adds the
 * not-an-attempt flag. Each check's level is kept as the judge (or code) gave it.
 */
export function applyGate(scored: ScoredSubmission, gate: CheckLevel): ScoredSubmission {
  if (gate !== "no") {
    return scored;
  }
  return {
    total: 0,
    mark: 0,
    rows: scored.rows.map((row) => ({
      ...row,
      credit: 0,
      outcome: outcomeFor(0),
      checks: row.checks.map((check) => ({ ...check, credit: 0 })),
    })),
    flags: [...scored.flags, NOT_AN_ATTEMPT_FLAG],
    quotesByRow: Object.fromEntries(Object.keys(scored.quotesByRow).map((id) => [id, []])),
    ...(scored.groups ? { groups: scored.groups.map((group) => ({ ...group, total: 0 })) } : {}),
  };
}

// ── What the note covers ───

/** The most rows that are not met a note covers (the highest-weight ones). */
export const NOTE_MAX_GAPS = 2;
/** The most strengths a note names while any row is not met. */
export const NOTE_MAX_STRENGTHS_WITH_GAPS = 1;
/** The strengths a note names when every row is met. */
export const NOTE_STRENGTHS_WHEN_ALL_MET = 2;

/** One strength the note names: the row's met coaching sentence and the student's verified words from that row. */
export type NoteStrength = { coaching: string; quotes: readonly string[] };

/** What a manager note covers; other rows are left out. */
export type NotePlan = {
  strengths: readonly NoteStrength[];
  /** The coaching sentences (partial or missing) of the rows not met, highest weight first. */
  gaps: readonly string[];
};

/**
 * Picks what the note covers: at most one strength and the two highest-weight rows that
 * are not met; when every row is met, two strengths and no gaps. A strength is a met row:
 * rows with a verified quote first (so the note can quote the student), then the higher
 * weight; ties keep rubric order. Gaps are ordered by weight, ties in rubric order. In a
 * rubric with groups a row's weight counts times its group's share.
 */
export function planNote(rubric: AnyRubric, scored: Pick<ScoredSubmission, "rows" | "quotesByRow">): NotePlan {
  const outcomes = new Map(scored.rows.map((row) => [row.id, row.outcome]));
  const shares = new Map((isTranscriptRubric(rubric) ? rubric.groups ?? [] : []).map((group) => [group.id, group.share]));
  const entries = rubric.rows.flatMap((row, index) => {
    const outcome = outcomes.get(row.id);
    const share = row.group === undefined ? undefined : shares.get(row.group);
    // A row outside any group counts its weight as it is.
    const weight = share === undefined ? row.weight : (row.weight * share) / 100;
    return outcome ? [{ row, index, outcome, weight, quotes: scored.quotesByRow[row.id] ?? [] }] : [];
  });
  type Entry = (typeof entries)[number];
  const byWeight = (a: Entry, b: Entry): number => b.weight - a.weight || a.index - b.index;
  const met = entries
    .filter((entry) => entry.outcome === "met")
    .sort((a, b) => Number(b.quotes.length > 0) - Number(a.quotes.length > 0) || byWeight(a, b));
  const unmet = entries.filter((entry) => entry.outcome !== "met").sort(byWeight);
  const strengthCount = unmet.length === 0 ? NOTE_STRENGTHS_WHEN_ALL_MET : NOTE_MAX_STRENGTHS_WITH_GAPS;
  return {
    strengths: met.slice(0, strengthCount).map((entry) => ({ coaching: entry.row.coaching.met, quotes: entry.quotes })),
    gaps: unmet.slice(0, NOTE_MAX_GAPS).map((entry) => entry.row.coaching[entry.outcome]),
  };
}

// ── Stage score from several marks ───

/** A score out of 100 from several marks, and the parts that had no mark. */
export type CombinedScore<Part extends string> = { score: number | null; missing: Part[] };

/**
 * The weighted average of marks out of 10, times 10, rounded to a whole number. A part
 * with no mark (null, e.g. still pending) is left out and the other weights are re-scaled;
 * it is listed in missing. score is null when no part has a mark.
 */
export function combineMarks<Part extends string>(
  marks: Readonly<Record<Part, number | null>>,
  weights: Readonly<Record<Part, number>>
): CombinedScore<Part> {
  const parts = Object.keys(weights) as Part[];
  const graded = parts.filter((part) => {
    const mark = marks[part];
    return typeof mark === "number" && Number.isFinite(mark);
  });
  const missing = parts.filter((part) => !graded.includes(part));
  const weightSum = graded.reduce((sum, part) => sum + weights[part], 0);
  if (weightSum <= 0) {
    return { score: null, missing };
  }
  const weighted = graded.reduce((sum, part) => sum + weights[part] * (marks[part] as number), 0);
  return { score: Math.round((weighted * 10) / weightSum), missing };
}

// ── First-try outcome ───

/** A first-try outcome and its mark (never changed by later tries), with the number of tries so far. */
export type FirstOutcomeRecord<Outcome extends string> = {
  firstOutcome: Outcome;
  mark: number;
  attempts: number;
  recordedAt: string;
};

/**
 * The record after one more try. A valid saved record keeps its firstOutcome, mark and
 * recordedAt and only takes the new count of tries; otherwise this try is the first and
 * its mark comes from marks.
 */
export function recordFirstOutcome<Outcome extends string>(
  saved: unknown,
  outcome: Outcome,
  marks: Readonly<Record<Outcome, number>>,
  attempts: number,
  now: Date
): FirstOutcomeRecord<Outcome> {
  const record = saved && typeof saved === "object" ? (saved as Record<string, unknown>) : null;
  const firstOutcome = record?.firstOutcome;
  if (
    record &&
    typeof firstOutcome === "string" &&
    Object.prototype.hasOwnProperty.call(marks, firstOutcome) &&
    typeof record.mark === "number" &&
    typeof record.recordedAt === "string"
  ) {
    return { firstOutcome: firstOutcome as Outcome, mark: record.mark, attempts, recordedAt: record.recordedAt };
  }
  return { firstOutcome: outcome, mark: marks[outcome], attempts, recordedAt: now.toISOString() };
}
