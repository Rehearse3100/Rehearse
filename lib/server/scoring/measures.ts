/**
 * measures.ts — SERVER ONLY
 * The scoring engine's named measures: the fixed list of pure functions a rubric's
 * measure check can name (MeasureCheck in lib/server/scoring/rubric.ts), so a rubric
 * holds no function of its own. Each reads a transcript submission (one field per spoken
 * line, with its speaker and what is known about it) and gives a number, or null when the
 * submission has nothing to measure it from:
 * - label_count: how many of the student's lines carry one of the given line labels;
 * - talk_share: the student's speaking time as a percentage of all speaking time;
 * - pace: the student's words per minute of their own speaking time;
 * - interruptions: how many of the other speaker's lines were cut off;
 * - longest_monologue: the student's longest single line, in seconds.
 * creditForMeasure holds the number to the check's bands: inside `yes` is full credit,
 * inside `partly` half, anywhere else none; a measure with no value earns none.
 * Used by lib/server/scoring/marks.ts. Nothing here knows any simulation.
 */

import {
  countWords,
  type CheckCredit,
  type FieldSource,
  type MeasureBand,
  type MeasureCheck,
  type MeasureName,
  type MeasureParams,
  type Submission,
  type SubmissionField,
} from "@/lib/server/scoring/rubric";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/measures.ts is server-only: rubric checks must never reach the browser.");
}

// ── Reading the lines ───

const MS_PER_SECOND = 1_000;
const MS_PER_MINUTE = 60_000;

/** One speaker's lines. */
const linesOf = (submission: Submission, source: FieldSource): SubmissionField[] =>
  submission.fields.filter((field) => field.source === source);

/** A line's speaking time when it is known (a number of 0 or more), else null. */
const speakingMsOf = (field: SubmissionField): number | null =>
  typeof field.speakingMs === "number" && Number.isFinite(field.speakingMs) && field.speakingMs >= 0 ? field.speakingMs : null;

/** The speaking times of one speaker's lines that have one. */
const speakingTimes = (submission: Submission, source: FieldSource): number[] =>
  linesOf(submission, source).flatMap((field) => {
    const ms = speakingMsOf(field);
    return ms === null ? [] : [ms];
  });

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

// ── The measures ───

/** How many of the student's lines carry one of params.labels. */
function measureLabelCount(submission: Submission, params: MeasureParams | undefined): number {
  const labels = params?.labels;
  const wanted = new Set(Array.isArray(labels) ? labels : []);
  return linesOf(submission, "student").filter((field) => field.lineLabel !== undefined && wanted.has(field.lineLabel)).length;
}

/**
 * The student's speaking time as a percentage (0 to 100) of both speakers' speaking time;
 * null unless each speaker has a line with a known speaking time and the total is above 0.
 */
function measureTalkShare(submission: Submission): number | null {
  const student = speakingTimes(submission, "student");
  const persona = speakingTimes(submission, "persona");
  const total = sum(student) + sum(persona);
  if (student.length === 0 || persona.length === 0 || total <= 0) {
    return null;
  }
  return (sum(student) / total) * 100;
}

/**
 * The student's words per minute, over their lines with a known speaking time; null when
 * none has one or that time adds up to 0.
 */
function measurePace(submission: Submission): number | null {
  const timed = linesOf(submission, "student").filter((field) => speakingMsOf(field) !== null);
  const ms = sum(timed.map((field) => speakingMsOf(field) ?? 0));
  if (ms <= 0) {
    return null;
  }
  return sum(timed.map((field) => countWords(field.value))) / (ms / MS_PER_MINUTE);
}

/**
 * How many of the other speaker's lines were cut off; null when no such line says whether
 * it was (isCutOff true or false).
 */
function measureInterruptions(submission: Submission): number | null {
  const known = linesOf(submission, "persona").filter((field) => typeof field.isCutOff === "boolean");
  return known.length === 0 ? null : known.filter((field) => field.isCutOff === true).length;
}

/** The student's longest single line, in seconds; null when none has a known speaking time. */
function measureLongestMonologue(submission: Submission): number | null {
  const times = speakingTimes(submission, "student");
  return times.length === 0 ? null : Math.max(...times) / MS_PER_SECOND;
}

const MEASURES: Readonly<Record<MeasureName, (submission: Submission, params: MeasureParams | undefined) => number | null>> = {
  label_count: measureLabelCount,
  talk_share: measureTalkShare,
  pace: measurePace,
  interruptions: measureInterruptions,
  longest_monologue: measureLongestMonologue,
};

/**
 * A named measure's value for a submission, or null when the submission has nothing to
 * measure it from (the timing measures, when no line carries the timing they need).
 */
export function measureValue(name: MeasureName, submission: Submission, params?: MeasureParams): number | null {
  return MEASURES[name](submission, params);
}

// ── Bands ───

const isInBand = (value: number, band: MeasureBand): boolean =>
  (band.min === undefined || value >= band.min) && (band.max === undefined || value <= band.max);

/**
 * The credit a measured value earns under a measure check's bands: full inside `yes`,
 * half inside `partly`, otherwise none; none when there is no value.
 */
export function creditForMeasure(value: number | null, check: Pick<MeasureCheck, "yes" | "partly">): CheckCredit {
  if (value === null) {
    return 0;
  }
  if (isInBand(value, check.yes)) {
    return 1;
  }
  return check.partly !== undefined && isInBand(value, check.partly) ? 0.5 : 0;
}
