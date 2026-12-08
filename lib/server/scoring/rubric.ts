/**
 * rubric.ts — SERVER ONLY
 * The scoring engine's rubric shape and the check that a rubric is well formed. A rubric
 * is content, not logic: a real-attempt gate (a statement true of any genuine attempt at
 * the task, however weak, with an optional minimum word count; a "no" scores the whole
 * submission 0), then rows (weights adding up to 100), each with checks the AI judges
 * (a true-or-false statement about the submission, optionally with a fact the judge
 * needs) or code evaluates, plus coaching sentences safe to show a student. The engine
 * (lib/server/scoring/grade.ts) knows nothing about any simulation; each rubric lives in
 * lib/server/scoring/rubrics/. Statements, weights and needed facts never leave the
 * server: no browser file may import this folder (tests/persona-prompts.test.ts walks the
 * import graph to check).
 */

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/rubric.ts is server-only: rubrics must never reach the browser.");
}

// ── Submission ───

/** One labelled field of the student's work, as the judge and the note writer see it. */
export type SubmissionField = { id: string; label: string; value: string };

export type Submission = { fields: readonly SubmissionField[] };

// ── Checks ───

/** What the judge says about one statement. */
export type CheckLevel = "yes" | "partly" | "no";

export const CHECK_LEVELS: readonly CheckLevel[] = ["yes", "partly", "no"];

/** A check's credit: full, half or none. */
export type CheckCredit = 1 | 0.5 | 0;

/** Judged by the AI: a statement that is true or false about the submission. */
export type AiCheck = {
  id: string;
  kind: "ai";
  statement: string;
  /** A fact the judge needs to decide the statement (server only). */
  needs?: string;
};

/** Evaluated in code from the submission alone. */
export type CodeCheck = {
  id: string;
  kind: "code";
  evaluate: (submission: Submission) => CheckCredit;
};

export type Check = AiCheck | CodeCheck;

// ── Gate ───

/** The gate's id in the judge's reply; no check may use it. */
export const GATE_CHECK_ID = "real_attempt";

/**
 * The real-attempt gate, judged in the same call as the checks. A "no" means the
 * submission is not a real attempt at the task, and it scores 0 (marks.ts applyGate).
 */
export type RubricGate = {
  /** True of any genuine attempt at the task, even a weak or wrong one; false only for junk or text that isn't an attempt. */
  statement: string;
  /** A submission with fewer words than this fails the gate in code, without asking the AI. */
  minWords?: number;
};

// ── Rows ───

/** How a row went, from the average credit of its checks (see outcomeFor in marks.ts). */
export type RowOutcome = "met" | "partial" | "missing";

export type RubricRow = {
  id: string;
  /** A label that is safe to show a student. */
  topic: string;
  /** This row's share of 100. */
  weight: number;
  checks: readonly Check[];
  /** One sentence per outcome, safe to show a student: no answers, no list of what earns marks. */
  coaching: Readonly<Record<RowOutcome, string>>;
};

// ── Note copy ───

/** The wording around the manager note: who writes it, the code-built note's frame, and the pending note. */
export type RubricNoteCopy = {
  /** Who writes the note, e.g. "a sales manager at …". */
  writer: string;
  /** Who it is for. */
  reader: string;
  /** What it is about. */
  subject: string;
  /** The code-built note's first sentence. */
  opening: string;
  /** The code-built note's closing line. */
  closing: string;
  /** Saved when the judge fails: neutral, no verdicts. */
  pending: string;
  /** Saved instead of a written note when the gate is "no": safe to show, asking for a real attempt. */
  notAnAttempt: string;
};

// ── Rubric ───

/** A named band: the lowest total (out of 100) that falls in it. */
export type RubricBand = { id: string; min: number };

export type Rubric = {
  id: string;
  version: string;
  /** What the submission is, for the judge only. */
  context: string;
  gate: RubricGate;
  rows: readonly RubricRow[];
  /** Optional named bands over the total; the engine checks them but saves no band. */
  bands?: readonly RubricBand[];
  /** Words the manager note may never contain (whole words, any case), e.g. territory places. */
  forbiddenTerms: readonly string[];
  note: RubricNoteCopy;
};

/** Every AI check in rubric order. */
export function aiChecksOf(rubric: Rubric): AiCheck[] {
  return rubric.rows.flatMap((row) => row.checks.filter((check): check is AiCheck => check.kind === "ai"));
}

/** Weights must add up to exactly this. */
export const RUBRIC_TOTAL_WEIGHT = 100;

/**
 * The problems with a rubric (empty when it is well formed): an id and version, a gate
 * with a statement (and a positive whole minWords when set), at least one row, unique row
 * and check ids (none the gate's), positive weights adding up to 100, at least one check
 * per row, a statement on every AI check, every coaching sentence and note line filled
 * in, and bands between 0 and 100 with unique ids.
 */
export function validateRubric(rubric: Rubric): string[] {
  const problems: string[] = [];
  if (!rubric.id.trim() || !rubric.version.trim()) {
    problems.push("missing id or version");
  }
  // Checked at run time too: a rubric built from data could leave the gate out.
  const gate = rubric.gate as RubricGate | undefined;
  if (!gate || typeof gate.statement !== "string" || !gate.statement.trim()) {
    problems.push("missing gate");
  } else if (gate.minWords !== undefined && !(Number.isInteger(gate.minWords) && gate.minWords > 0)) {
    problems.push("gate minWords must be a positive whole number");
  }
  if (rubric.rows.length === 0) {
    problems.push("no rows");
  }
  const rowIds = new Set<string>();
  const checkIds = new Set<string>();
  let weightSum = 0;
  for (const row of rubric.rows) {
    if (rowIds.has(row.id)) {
      problems.push(`duplicate row id ${row.id}`);
    }
    rowIds.add(row.id);
    if (!(row.weight > 0)) {
      problems.push(`row ${row.id}: weight must be positive`);
    }
    weightSum += row.weight;
    if (row.checks.length === 0) {
      problems.push(`row ${row.id}: no checks`);
    }
    for (const check of row.checks) {
      if (checkIds.has(check.id)) {
        problems.push(`duplicate check id ${check.id}`);
      }
      if (check.id === GATE_CHECK_ID) {
        problems.push(`check id ${check.id} is reserved for the gate`);
      }
      checkIds.add(check.id);
      if (check.kind === "ai" && !check.statement.trim()) {
        problems.push(`check ${check.id}: empty statement`);
      }
    }
    if (!row.topic.trim() || !row.coaching.met.trim() || !row.coaching.partial.trim() || !row.coaching.missing.trim()) {
      problems.push(`row ${row.id}: missing topic or coaching`);
    }
  }
  // Weights are whole or simple numbers; the tolerance only absorbs float addition.
  if (Math.abs(weightSum - RUBRIC_TOTAL_WEIGHT) > 1e-9) {
    problems.push(`weights add up to ${weightSum}, not ${RUBRIC_TOTAL_WEIGHT}`);
  }
  const { note } = rubric;
  if (![note.writer, note.reader, note.subject, note.opening, note.closing, note.pending, note.notAnAttempt].every((line) => line?.trim())) {
    problems.push("missing note copy");
  }
  const bandIds = new Set<string>();
  for (const band of rubric.bands ?? []) {
    if (bandIds.has(band.id) || !(band.min >= 0 && band.min <= RUBRIC_TOTAL_WEIGHT)) {
      problems.push(`band ${band.id}: duplicate or out of range`);
    }
    bandIds.add(band.id);
  }
  return problems;
}

// ── Cleaning the submission ───

/**
 * The submission as every step sees it: values trimmed, empty fields dropped, and runs
 * of three or more angle brackets collapsed to one, so nothing a student types can
 * match the judge's submission markers (lib/server/scoring/judge.ts).
 */
export function cleanSubmission(submission: Submission): Submission {
  return {
    fields: submission.fields
      .map((field) => ({
        id: field.id,
        label: field.label.trim(),
        value: field.value.replace(/<{3,}/g, "<").replace(/>{3,}/g, ">").trim(),
      }))
      .filter((field) => field.value.length > 0),
  };
}

/** A field's value by id ("" when absent). */
export function fieldValue(submission: Submission, id: string): string {
  return submission.fields.find((field) => field.id === id)?.value ?? "";
}

/** The number of words in every field together (runs of whitespace split words). */
export function countSubmissionWords(submission: Submission): number {
  return submission.fields.reduce((sum, field) => sum + field.value.split(/\s+/).filter(Boolean).length, 0);
}
