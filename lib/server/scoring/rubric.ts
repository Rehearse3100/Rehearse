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
 *
 * A second kind of rubric, for a transcript (a conversation, one submission field per
 * spoken line, each marked with its speaker), is plain data with no function in it
 * (TranscriptRubric; design: docs/call-scoring-design.md, section 6). It adds:
 * - whose lines can prove each AI check (the quote is verified against that speaker only);
 * - checks whose statement describes something that must not happen;
 * - optional groups, each with a share of the total, whose rows' weights add up to 100;
 * - code checks that name one of the engine's measures (lib/server/scoring/measures.ts)
 *   and the bands its value is held to;
 * - a gate decided by code alone (the attempt numbers), so the judge is asked no gate
 *   question.
 * A rubric of the first kind may use none of these (validateRubric refuses it), so it is
 * judged and scored exactly as before.
 */

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/rubric.ts is server-only: rubrics must never reach the browser.");
}

// ── Submission ───

/** Who said a line of a transcript. */
export type FieldSource = "student" | "persona";

export const FIELD_SOURCES: readonly FieldSource[] = ["student", "persona"];

/**
 * One labelled field of the student's work, as the judge and the note writer see it. In a
 * transcript a field is one spoken line, and the optional parts say who said it and what
 * is known about it.
 */
export type SubmissionField = {
  id: string;
  label: string;
  value: string;
  /** A transcript line: who said it. */
  source?: FieldSource;
  /** A transcript line: the label it was given when it was said (for the label_count measure and the attempt numbers). */
  lineLabel?: string;
  /** A transcript line: how long it took to say, in milliseconds, when that is known. */
  speakingMs?: number;
  /** A transcript line: true when the other speaker cut it off, false when it was said in full; left out when unknown. */
  isCutOff?: boolean;
};

export type Submission = { fields: readonly SubmissionField[] };

// ── Checks ───

/** What the judge says about one statement. */
export type CheckLevel = "yes" | "partly" | "no";

export const CHECK_LEVELS: readonly CheckLevel[] = ["yes", "partly", "no"];

/** A check's credit: full, half or none. */
export type CheckCredit = 1 | 0.5 | 0;

/** Whose lines can prove an AI check of a transcript rubric: one speaker's, or either's. */
export type ProofFrom = FieldSource | "either";

export const PROOF_SOURCES: readonly ProofFrom[] = ["student", "persona", "either"];

/** Judged by the AI: a statement that is true or false about the submission. */
export type AiCheck = {
  id: string;
  kind: "ai";
  statement: string;
  /** A fact the judge needs to decide the statement (server only). */
  needs?: string;
  /** Transcript rubrics only (and required there): whose lines can prove it. The quote must be in one line of that speaker. */
  proofFrom?: ProofFrom;
  /**
   * Transcript rubrics only: the statement describes something that must not happen. The
   * judge says whether it happened (with a quote when it did) and code turns that round:
   * it happened earns nothing, it half happened earns half, it did not happen earns full credit.
   */
  absent?: true;
};

/** Evaluated in code from the submission alone. */
export type CodeCheck = {
  id: string;
  kind: "code";
  evaluate: (submission: Submission) => CheckCredit;
};

// ── Measures (code checks as plain data) ───

/** The measures the engine owns (lib/server/scoring/measures.ts). */
export const MEASURE_NAMES = ["label_count", "talk_share", "pace", "interruptions", "longest_monologue"] as const;

export type MeasureName = (typeof MEASURE_NAMES)[number];

/** What a measure needs besides the submission (label_count: `labels`, the line labels it counts). */
export type MeasureParams = Readonly<Record<string, string | number | readonly string[]>>;

/** The values a band holds: from min to max, both included; one of them may be left out. */
export type MeasureBand = { min?: number; max?: number };

/**
 * Evaluated in code by a named measure: its value inside `yes` earns full credit, inside
 * `partly` half, anywhere else (or when it can't be measured) none. Plain data, no function.
 */
export type MeasureCheck = {
  id: string;
  kind: "measure";
  measure: MeasureName;
  params?: MeasureParams;
  yes: MeasureBand;
  partly?: MeasureBand;
};

export type Check = AiCheck | CodeCheck | MeasureCheck;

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

/**
 * A transcript rubric's gate, decided by code alone: a real attempt has at least this many
 * student lines and student words. Below either, the submission scores 0 and the judge is
 * not asked.
 */
export type RubricAttempt = {
  minStudentTurns: number;
  minStudentWords: number;
  /** How many more times the task may be tried after a not-an-attempt result (read by the caller, not by the engine). */
  retries: number;
  /** Student lines with one of these line labels count towards neither number. */
  ignoreLabels?: readonly string[];
};

// ── Rows ───

/** How a row went, from the average credit of its checks (see outcomeFor in marks.ts). */
export type RowOutcome = "met" | "partial" | "missing";

export type RubricRow = {
  id: string;
  /** A label that is safe to show a student. */
  topic: string;
  /** This row's share of 100 (of its group's 100, in a rubric with groups). */
  weight: number;
  /** In a rubric with groups: the group this row belongs to. */
  group?: string;
  checks: readonly Check[];
  /** One sentence per outcome, safe to show a student: no answers, no list of what earns marks. */
  coaching: Readonly<Record<RowOutcome, string>>;
};

/** A group of rows and its share of the total (the shares add up to 100). */
export type RubricGroup = {
  id: string;
  /** A label that is safe to show a student. */
  label: string;
  share: number;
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

/**
 * A rubric for a transcript: plain data (no function), with a code-only gate, a speaker
 * on every AI check, and optionally groups.
 */
export type TranscriptRubric = {
  id: string;
  version: string;
  kind: "transcript";
  /** What the conversation is, for the judge only. */
  context: string;
  /** The label on each speaker's lines, as the judge sees them. */
  speakers: Readonly<Record<FieldSource, string>>;
  attempt: RubricAttempt;
  /** Optional groups; without them the rows are one group of 100. */
  groups?: readonly RubricGroup[];
  rows: readonly RubricRow[];
  bands?: readonly RubricBand[];
  forbiddenTerms: readonly string[];
  note: RubricNoteCopy;
};

/** Either kind of rubric. */
export type AnyRubric = Rubric | TranscriptRubric;

/** True for a transcript rubric. */
export function isTranscriptRubric(rubric: AnyRubric): rubric is TranscriptRubric {
  return (rubric as { kind?: unknown }).kind === "transcript";
}

/** Every AI check in rubric order; with a group id, only that group's. */
export function aiChecksOf(rubric: AnyRubric, groupId?: string): AiCheck[] {
  return rubric.rows
    .filter((row) => groupId === undefined || row.group === groupId)
    .flatMap((row) => row.checks.filter((check): check is AiCheck => check.kind === "ai"));
}

/** Weights must add up to exactly this. */
export const RUBRIC_TOTAL_WEIGHT = 100;

// ── Validation ───

const isPositiveWhole = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value) && value > 0;

/** The problems with a band (none when it has a bound, its bounds are numbers, and min is not above max). */
function findBandProblems(band: unknown, name: string): string[] {
  if (!band || typeof band !== "object") {
    return [`${name} band missing`];
  }
  const { min, max } = band as MeasureBand;
  const isBound = (value: unknown): boolean => value === undefined || (typeof value === "number" && Number.isFinite(value));
  if (!isBound(min) || !isBound(max) || (min === undefined && max === undefined) || (min !== undefined && max !== undefined && min > max)) {
    return [`${name} band must have a min or a max, with min not above max`];
  }
  return [];
}

/** The problems with a measure check: an unknown measure, a bad band, or label_count without its labels. */
function findMeasureProblems(check: MeasureCheck): string[] {
  const problems: string[] = [];
  if (!MEASURE_NAMES.includes(check.measure)) {
    problems.push(`check ${check.id}: unknown measure ${String(check.measure)}`);
  }
  problems.push(...findBandProblems(check.yes, "yes").map((problem) => `check ${check.id}: ${problem}`));
  if (check.partly !== undefined) {
    problems.push(...findBandProblems(check.partly, "partly").map((problem) => `check ${check.id}: ${problem}`));
  }
  const labels = check.params?.labels;
  const hasLabels = Array.isArray(labels) && labels.length > 0 && labels.every((label) => typeof label === "string" && label.trim());
  if (check.measure === "label_count" && !hasLabels) {
    problems.push(`check ${check.id}: label_count needs labels`);
  }
  return problems;
}

/** The problems with a transcript rubric's own parts: its speakers, its attempt numbers and a gate it must not have. */
function findTranscriptProblems(rubric: TranscriptRubric): string[] {
  const problems: string[] = [];
  if ((rubric as { gate?: unknown }).gate !== undefined) {
    problems.push("a transcript rubric's gate is its attempt numbers, not a statement");
  }
  const speakers = rubric.speakers as Partial<Record<FieldSource, unknown>> | undefined;
  if (!FIELD_SOURCES.every((source) => typeof speakers?.[source] === "string" && (speakers[source] as string).trim())) {
    problems.push("missing speakers");
  }
  const attempt = rubric.attempt as RubricAttempt | undefined;
  const labels = attempt?.ignoreLabels;
  if (
    !attempt ||
    !isPositiveWhole(attempt.minStudentTurns) ||
    !isPositiveWhole(attempt.minStudentWords) ||
    !(Number.isInteger(attempt.retries) && attempt.retries >= 0) ||
    !(labels === undefined || (Array.isArray(labels) && labels.every((label) => typeof label === "string" && label.trim())))
  ) {
    problems.push("attempt needs positive whole minStudentTurns and minStudentWords, and whole retries of 0 or more");
  }
  return problems;
}

/** The problems with a rubric's groups: ids, shares adding up to 100, every row in a group, each group's weights adding up to 100. */
function findGroupProblems(groups: readonly RubricGroup[], rows: readonly RubricRow[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  let shareSum = 0;
  for (const group of groups) {
    if (!group.id?.trim() || ids.has(group.id) || !group.label?.trim() || !(group.share > 0)) {
      problems.push(`group ${group.id}: duplicate, unnamed or without a positive share`);
    }
    ids.add(group.id);
    shareSum += group.share;
  }
  if (groups.length === 0 || Math.abs(shareSum - RUBRIC_TOTAL_WEIGHT) > 1e-9) {
    problems.push(`group shares add up to ${shareSum}, not ${RUBRIC_TOTAL_WEIGHT}`);
  }
  for (const row of rows) {
    if (row.group === undefined || !ids.has(row.group)) {
      problems.push(`row ${row.id}: not in a group`);
    }
  }
  for (const group of groups) {
    const weightSum = rows.filter((row) => row.group === group.id).reduce((sum, row) => sum + row.weight, 0);
    if (Math.abs(weightSum - RUBRIC_TOTAL_WEIGHT) > 1e-9) {
      problems.push(`group ${group.id}: weights add up to ${weightSum}, not ${RUBRIC_TOTAL_WEIGHT}`);
    }
  }
  return problems;
}

/**
 * The problems with a rubric (empty when it is well formed): an id and version, a gate
 * with a statement (and a positive whole minWords when set), at least one row, unique row
 * and check ids (none the gate's), positive weights adding up to 100, at least one check
 * per row, a statement on every AI check, every coaching sentence and note line filled
 * in, and bands between 0 and 100 with unique ids. Such a rubric may use nothing that
 * belongs to a transcript rubric (a speaker or "must not happen" on a check, a measure
 * check, a group, attempt numbers).
 * A transcript rubric instead has its speakers and attempt numbers and no gate, a valid
 * speaker on every AI check, no check with a function, well-formed measure checks, and,
 * with groups, shares adding up to 100, every row in a group and each group's weights
 * adding up to 100.
 */
export function validateRubric(rubric: AnyRubric): string[] {
  const problems: string[] = [];
  const isTranscript = isTranscriptRubric(rubric);
  if (!rubric.id.trim() || !rubric.version.trim()) {
    problems.push("missing id or version");
  }
  if (isTranscript) {
    problems.push(...findTranscriptProblems(rubric));
  } else {
    // Checked at run time too: a rubric built from data could leave the gate out.
    const gate = rubric.gate as RubricGate | undefined;
    if (!gate || typeof gate.statement !== "string" || !gate.statement.trim()) {
      problems.push("missing gate");
    } else if (gate.minWords !== undefined && !(Number.isInteger(gate.minWords) && gate.minWords > 0)) {
      problems.push("gate minWords must be a positive whole number");
    }
    if ((rubric as { attempt?: unknown }).attempt !== undefined || (rubric as { groups?: unknown }).groups !== undefined) {
      problems.push("attempt numbers and groups are for transcript rubrics only");
    }
  }
  if (rubric.rows.length === 0) {
    problems.push("no rows");
  }
  const groups = isTranscript ? rubric.groups : undefined;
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
    if (groups === undefined && row.group !== undefined) {
      problems.push(`row ${row.id}: names a group, but the rubric has none`);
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
      if (isTranscript) {
        if (check.kind === "code") {
          problems.push(`check ${check.id}: a transcript rubric holds no function`);
        }
        if (check.kind === "ai" && !PROOF_SOURCES.includes(check.proofFrom as ProofFrom)) {
          problems.push(`check ${check.id}: must say whose lines prove it`);
        }
        if (check.kind === "ai" && check.absent !== undefined && check.absent !== true) {
          problems.push(`check ${check.id}: absent can only be true`);
        }
        if (check.kind === "measure") {
          problems.push(...findMeasureProblems(check));
        }
      } else if (check.kind === "measure" || (check.kind === "ai" && (check.proofFrom !== undefined || check.absent !== undefined))) {
        problems.push(`check ${check.id}: for transcript rubrics only`);
      }
    }
    if (!row.topic.trim() || !row.coaching.met.trim() || !row.coaching.partial.trim() || !row.coaching.missing.trim()) {
      problems.push(`row ${row.id}: missing topic or coaching`);
    }
  }
  if (groups !== undefined) {
    problems.push(...findGroupProblems(groups, rubric.rows));
  } else if (Math.abs(weightSum - RUBRIC_TOTAL_WEIGHT) > 1e-9) {
    // Weights are whole or simple numbers; the tolerance only absorbs float addition.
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
 * match the judge's submission markers (lib/server/scoring/judge.ts). A transcript
 * line keeps what is known about it (its speaker, line label and timing).
 */
export function cleanSubmission(submission: Submission): Submission {
  return {
    fields: submission.fields
      .map((field) => ({
        ...field,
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

/** The number of words in a text (runs of whitespace split words). */
export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** The number of words in every field together (runs of whitespace split words). */
export function countSubmissionWords(submission: Submission): number {
  return submission.fields.reduce((sum, field) => sum + countWords(field.value), 0);
}

/**
 * Whether a transcript meets a code-only gate: at least the attempt's student lines and
 * student words, not counting student lines whose line label is one of its ignoreLabels.
 */
export function isRealAttempt(submission: Submission, attempt: RubricAttempt): boolean {
  const ignored = new Set(attempt.ignoreLabels ?? []);
  const counted = submission.fields.filter(
    (field) => field.source === "student" && !(field.lineLabel !== undefined && ignored.has(field.lineLabel))
  );
  const words = counted.reduce((sum, field) => sum + countWords(field.value), 0);
  return counted.length >= attempt.minStudentTurns && words >= attempt.minStudentWords;
}
