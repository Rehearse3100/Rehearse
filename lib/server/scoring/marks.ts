/**
 * marks.ts — SERVER ONLY
 * The scoring engine's arithmetic, all in code: the AI only says yes, partly or no (with
 * a quote) for each AI check; this file turns that into every number. yes = 1,
 * partly = 0.5, no = 0; a yes or partly whose quote isn't in the submission (compared
 * case-insensitively with whitespace collapsed) is voided to 0 and flagged; a code check
 * gives its own credit. A row earns weight × the average credit of its checks, the total
 * is out of 100 and the mark is total / 10 to one decimal. Each row's outcome (met at an
 * average of 0.75 or more, partial at 0.25 or more, else missing) picks its coaching
 * sentence. Also the saved result record's shape. Used by lib/server/scoring/grade.ts.
 */

import type { CheckCredit, CheckLevel, Rubric, RowOutcome, Submission } from "@/lib/server/scoring/rubric";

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

/** One check's saved result. */
export type CheckResult = {
  id: string;
  /** The judge's level for an AI check; for a code check, the level its credit stands for. */
  level: CheckLevel;
  credit: CheckCredit;
  /** True only for an AI check's yes or partly whose quote was found in the submission. */
  quoteVerified: boolean;
};

/** One row's saved result. credit is the marks it earned: weight × the average credit of its checks. */
export type RowResult = { id: string; credit: number; outcome: RowOutcome; checks: CheckResult[] };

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
};

/** What scoring hands to the note step: never statements, weights or levels. */
export type ScoredSubmission = {
  total: number;
  mark: number;
  rows: RowResult[];
  flags: string[];
  /** The yes and partly quotes that were found in the submission, once each, in rubric order. */
  verifiedQuotes: string[];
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

/** True when the quote appears inside one field of the submission (any case, whitespace collapsed). */
export function isQuoteInSubmission(quote: string, submission: Submission): boolean {
  const needle = normalizeForMatch(trimQuoteMarks(quote));
  return needle.length > 0 && submission.fields.some((field) => normalizeForMatch(field.value).includes(needle));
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

/** Two decimals, so saved marks read cleanly (87.5, 16.67). */
const roundTo2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Scores a submission from the judge's verdicts (by AI check id): each AI check's credit
 * after the quote check (an AI check with no verdict counts as no), each code check's
 * own credit, each row's marks and outcome, the total and the mark. Flags name every
 * voided quote ("quote-not-found:<check id>").
 */
export function scoreSubmission(
  rubric: Rubric,
  submission: Submission,
  verdicts: ReadonlyMap<string, JudgeVerdict>
): ScoredSubmission {
  const flags: string[] = [];
  const verifiedQuotes: string[] = [];
  let total = 0;
  const rows = rubric.rows.map((row): RowResult => {
    const checks = row.checks.map((check): CheckResult => {
      if (check.kind === "code") {
        const credit = check.evaluate(submission);
        return { id: check.id, level: LEVEL_FOR_CREDIT[credit], credit, quoteVerified: false };
      }
      const verdict = verdicts.get(check.id) ?? { id: check.id, level: "no", quote: "" };
      if (verdict.level === "no") {
        return { id: check.id, level: "no", credit: 0, quoteVerified: false };
      }
      if (!isQuoteInSubmission(verdict.quote, submission)) {
        flags.push(`quote-not-found:${check.id}`);
        return { id: check.id, level: verdict.level, credit: 0, quoteVerified: false };
      }
      const quote = trimQuoteMarks(verdict.quote);
      if (!verifiedQuotes.some((seen) => normalizeForMatch(seen) === normalizeForMatch(quote))) {
        verifiedQuotes.push(quote);
      }
      return { id: check.id, level: verdict.level, credit: LEVEL_CREDIT[verdict.level], quoteVerified: true };
    });
    const average = checks.reduce((sum, check) => sum + check.credit, 0) / checks.length;
    const marks = row.weight * average;
    total += marks;
    return { id: row.id, credit: roundTo2(marks), outcome: outcomeFor(average), checks };
  });
  const roundedTotal = roundTo2(total);
  return { total: roundedTotal, mark: Math.round(roundedTotal) / 10, rows, flags, verifiedQuotes };
}

/**
 * Each row's coaching sentence for its outcome, met rows first, then partial, then
 * missing (rubric order within each), as the note step uses them.
 */
export function pickCoaching(rubric: Rubric, rows: readonly RowResult[]): string[] {
  const order: readonly RowOutcome[] = ["met", "partial", "missing"];
  const outcomes = new Map(rows.map((row) => [row.id, row.outcome]));
  return order.flatMap((outcome) =>
    rubric.rows.filter((row) => outcomes.get(row.id) === outcome).map((row) => row.coaching[outcome])
  );
}
