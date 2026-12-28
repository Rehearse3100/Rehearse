/**
 * prospecting-score.test.ts
 * Prospecting scoring, part 2, against a fake database and a mocked OpenAI client (no
 * network, no live database):
 * - the target selection (app/api/student/crm-leads/[leadId]/select): the first try's
 *   outcome and mark saved in stage_data.targetSelection, every try counted in
 *   lead_selection_attempts, later tries never changing the first outcome, and the
 *   responses unchanged (no mark);
 * - Tempo's opening-message rubric (lib/server/scoring/rubrics/tempo-opening-message.ts):
 *   well formed, the 120-word code check, and the account's keyed trigger reaching only
 *   its own check's needed fact (the judge), never the note writer;
 * - the weighted Prospecting score (combineMarks, buildProspectingScore), a missing part
 *   included;
 * - complete-stage: Tempo Prospecting graded and scored on the server (a still-pending ICP
 *   graded once more first), the browser's score ignored for every Tempo stage (the other
 *   Tempo stages are saved as 0 with a fixed sentence) and honoured only outside Tempo,
 *   and a response that carries no marks or breakdown; a stage that is not one of the
 *   simulation's own refused (400), in tester mode too, with nothing written;
 * - the Prospecting badges, decided by code from the opening-message review (each rule
 *   earned and not, the Build Your Agent badges never), saved with the score at submit
 *   and pending only while the review is pending; grade-badges grading a pending review
 *   once more with no AI badge call; and badges never changing the score.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as selectLead } from "@/app/api/student/crm-leads/[leadId]/select/route";
import { POST as completeStage } from "@/app/api/student/complete-stage/route";
import { POST as gradeBadges } from "@/app/api/student/grade-badges/route";
import { DEFAULT_CLASS_ID, TEMPO_SIMULATION_ID } from "@/lib/constants";
import { evaluateBadgeRules } from "@/lib/server/scoring/badges";
import { combineMarks, planNote, recordFirstOutcome } from "@/lib/server/scoring/marks";
import { buildCodeNote, findNoteProblems, NOTE_MAX_WORDS } from "@/lib/server/scoring/note";
import { aiChecksOf, cleanSubmission, validateRubric, type RowOutcome } from "@/lib/server/scoring/rubric";
import { TEMPO_ICP_RUBRIC } from "@/lib/server/scoring/rubrics/tempo-icp";
import {
  buildTempoOpeningRubric,
  buildTempoOpeningSubmission,
  OPENING_MESSAGE_MAX_WORDS,
} from "@/lib/server/scoring/rubrics/tempo-opening-message";
import { TEMPO_PROSPECTING_SCORING } from "@/lib/server/scoring/rubrics/tempo-prospecting";
import {
  buildProspectingScore,
  decideProspectingBadges,
  pickDirectoryRow,
  pickSelectedLead,
} from "@/lib/server/tempo-prospecting-grading";
import { detectTempoBadges, PROSPECTING_BADGES } from "@/lib/tempo-badges";
import { TEMPO_STAGES } from "@/lib/tempo-simulation";

// ── Fakes ───

type Query = {
  table: string;
  op: "select" | "update" | "upsert";
  columns?: string;
  values?: Record<string, unknown>;
  eqs: Array<[string, unknown]>;
  or?: string;
};

type ChatRequest = { messages: Array<{ role: string; content: string }>; response_format?: unknown };
type CreateCall = (request: ChatRequest, options?: Record<string, unknown>) => Promise<unknown>;

/** What the fake model answers, by call: the ICP or opening judge, the ICP or opening note (an Error fails the call). */
type Answers = { icpJudge: string | Error; openingJudge: string | Error; icpNote: string | Error; openingNote: string | Error };

const state = vi.hoisted(() => ({
  queries: [] as Query[],
  attempt: {} as Record<string, unknown>,
  /** The crm_leads row the select route loads. */
  lead: {} as Record<string, unknown>,
  /** The attempt's crm_leads rows (for the selected account's facts). */
  leads: [] as Array<Record<string, unknown>>,
  directory: [] as Array<Record<string, unknown>>,
  savedScore: 0,
  /** The stage's saved row as complete-stage's once-only lookup sees it (null: not submitted yet). */
  stageRow: null as Record<string, unknown> | null,
  /** The rate limiter (lib/server/action-limits.ts): lets everything through unless a test says otherwise. */
  takeAction: vi.fn(),
  /** The error the crm_leads "selected" update answers with, when a test needs one. */
  leadUpdateError: null as Record<string, unknown> | null,
  /** stage_scores.transcript, as grade-badges claims it. */
  savedTranscript: "",
  answers: {} as Answers,
  create: vi.fn(),
}));

vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: state.create } };
  },
}));

vi.mock("@/lib/api-auth", () => ({
  requireStudentApi: vi.fn(async () => ({ ok: true, session: { studentId: "student-1" } })),
}));

vi.mock("@/lib/server/action-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/action-limits")>()),
  takeAction: state.takeAction,
}));

vi.mock("@/lib/tempo-lead-conversion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tempo-lead-conversion")>()),
  syncLeadToAccountAndContact: vi.fn(async () => undefined),
  convertLead: vi.fn(async () => ({ success: true })),
}));

vi.mock("@/lib/tempo-badges", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tempo-badges")>()),
  detectTempoBadges: vi.fn(async () => []),
}));

vi.mock("@/lib/tempo-badge-inputs", () => ({
  buildTempoBadgeInputs: vi.fn(async () => ({ crmFields: null, discoveryPrepPayload: null })),
}));

/** The fake database's answer to one query (updates to attempts are applied to the row). */
function respond(query: Query): { data: unknown; error: unknown } {
  if (query.table === "crm_leads" && query.op === "update" && query.values?.status === "selected") {
    return { data: null, error: state.leadUpdateError };
  }
  if (query.table === "attempts" && query.op === "update") {
    state.attempt = { ...state.attempt, ...query.values };
    return { data: null, error: null };
  }
  if (query.table === "attempts") {
    return { data: state.attempt, error: null };
  }
  if (query.table === "crm_leads" && query.op === "select") {
    if (query.columns === "id") {
      return { data: { id: "lead-1" }, error: null };
    }
    return { data: query.columns?.startsWith("id, attempt_id") ? state.lead : state.leads, error: null };
  }
  if (query.table === "crm_prospect_directory") {
    return {
      data: query.columns === "company_name" ? state.directory.map((row) => ({ company_name: row.company_name })) : state.directory,
      error: null,
    };
  }
  if (query.table === "stage_scores" && query.op === "upsert") {
    state.savedScore = Number(query.values?.score);
    return { data: null, error: null };
  }
  if (query.table === "stage_scores" && query.op === "update") {
    // grade-badges: the claim returns the saved submission; the final write may carry a score.
    if (query.values?.badges_status === "grading") {
      return { data: [{ transcript: state.savedTranscript }], error: null };
    }
    if (typeof query.values?.score === "number") {
      state.savedScore = query.values.score;
    }
    return { data: null, error: null };
  }
  if (query.table === "stage_scores" && query.columns === "badges_status") {
    // complete-stage asking whether the stage is already submitted.
    return { data: state.stageRow, error: null };
  }
  if (query.table === "stage_scores") {
    return { data: [{ score: state.savedScore }], error: null };
  }
  return { data: null, error: null };
}

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from(table: string) {
      const query: Query = { table, op: "select", eqs: [] };
      state.queries.push(query);
      const builder = {
        select(columns: string) {
          query.columns = columns;
          return builder;
        },
        update(values: Record<string, unknown>) {
          query.op = "update";
          query.values = values;
          return builder;
        },
        upsert(values: Record<string, unknown>) {
          query.op = "upsert";
          query.values = values;
          return builder;
        },
        eq(column: string, value: unknown) {
          query.eqs.push([column, value]);
          return builder;
        },
        or(filter: string) {
          query.or = filter;
          return builder;
        },
        maybeSingle: () => Promise.resolve(respond(query)),
        single: () => Promise.resolve(respond(query)),
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(respond(query)).then(resolve, reject);
        },
      };
      return builder;
    },
  }),
}));

// ── Fixtures ───

const KEYED_TRIGGER = "Opened an eighth clinic last month and the phones are swamped.";
const DECOY_TRIGGER = "Signed a three-year scheduling contract in the spring.";
const OTHER_HIDDEN = ["target", "1", "strong", "Dana Reyes", "Eight sites, phone booking, a fresh opening."];

const DIRECTORY = [
  {
    company_name: "Summit Peak Physical Therapy",
    keyed_trigger: DECOY_TRIGGER,
    class: "decoy",
    subtype: "locked_vendor",
    fit_rank: 9,
    trigger_quality: "weak",
    best_contact: "Lee Park",
    why: "Locked into a vendor.",
  },
  {
    company_name: "Summit Dental Group",
    keyed_trigger: KEYED_TRIGGER,
    class: "target",
    subtype: null,
    fit_rank: 1,
    trigger_quality: "strong",
    best_contact: "Dana Reyes",
    why: "Eight sites, phone booking, a fresh opening.",
  },
];

const MESSAGE =
  "Hi Dana, congratulations on opening your eighth clinic last month. Growing that fast usually means the phones at the front desk never stop ringing. Teams in that spot often lose bookings when calls go unanswered. Tempo lets patients book online at any hour. Would you be open to a short call next week?";

const OPENING_VERDICTS = JSON.stringify({
  checks: [
    { id: "real_attempt", level: "yes", quote: "" },
    { id: "trigger_named", level: "yes", quote: "opening your eighth clinic last month" },
    { id: "trigger_reason_now", level: "yes", quote: "congratulations on opening your eighth clinic" },
    { id: "problem_first", level: "partly", quote: "the phones at the front desk never stop ringing" },
    { id: "problem_named", level: "yes", quote: "lose bookings when calls go unanswered" },
    { id: "one_capability", level: "yes", quote: "Tempo lets patients book online at any hour" },
    { id: "single_request", level: "yes", quote: "Would you be open to a short call next week?" },
    { id: "low_commitment", level: "no", quote: "" },
  ],
});
// trigger 30 + buyer problem 30 × 0.75 + no feature dump 20 + soft ask 20 × 0.5 = 82.5 → mark 8.3.
const OPENING_MARK = 8.3;

const words = (count: number): string => Array.from({ length: count }, (_, i) => `word${i}`).join(" ");
const GOOD_OPENING_NOTE = `You wrote "opening your eighth clinic last month", which gives them a reason to read on today. ${words(60)} What would make your ask even easier to say yes to?`;

const ICP_FIELDS = {
  icpTargetVerticals: "Multi-location dental and veterinary groups",
  icpDecisionMakerRole: "Director of Operations who owns scheduling",
  icpSizeMinLocations: "3",
  icpSizeMaxLocations: "10",
  icpOperationalSignals: "Still books by phone; recently opened a new location",
  icpDisqualifier1: "Locked into a scheduling vendor contract",
  icpDisqualifier2: "Corporate vendor mandate",
  icpDisqualifier3: "",
};
const ICP_VERDICTS = JSON.stringify({
  checks: [
    { id: "real_attempt", level: "yes", quote: "" },
    { id: "industry_vertical", level: "yes", quote: "dental and veterinary" },
    { id: "industry_multi_location", level: "yes", quote: "Multi-location" },
    { id: "industry_specific", level: "partly", quote: "dental and veterinary groups" },
    { id: "decision_maker_operations", level: "yes", quote: "Director of Operations" },
    { id: "decision_maker_not_wrong_contact", level: "yes", quote: "Director of Operations who owns scheduling" },
    { id: "signals_manual_scheduling", level: "yes", quote: "Still books by phone" },
    { id: "signals_current_strain", level: "yes", quote: "recently opened a new location" },
    { id: "signals_verifiable", level: "partly", quote: "books by phone" },
    { id: "disqualifier_first", level: "yes", quote: "Locked into a scheduling vendor contract" },
    { id: "disqualifier_second", level: "yes", quote: "spending freeze" },
  ],
});
const GOOD_ICP_NOTE = `You wrote "Director of Operations who owns scheduling", which is exactly who to call. ${words(70)} What would make you walk away?`;

const GRADED_ICP = {
  rubricId: "tempo-icp",
  rubricVersion: "tempo-icp-v2",
  status: "graded",
  mark: 8,
  total: 80,
  rows: [],
  flags: [],
  note: "Saved ICP note.",
  gradedAt: "2026-12-06T00:00:00.000Z",
  feedbackSeen: true,
};
const PENDING_ICP = {
  ...GRADED_ICP,
  status: "pending",
  mark: null,
  total: null,
  flags: ["judge-failed"],
  note: TEMPO_ICP_RUBRIC.note.pending,
};
const TARGET_SELECTION = { firstOutcome: "wrongContact", mark: 8, attempts: 2, recordedAt: "2026-12-06T00:00:00.000Z" };

const TEMPO = { class_id: DEFAULT_CLASS_ID, simulation_id: TEMPO_SIMULATION_ID, simulations: { title: "Tempo" } };
const LEGACY = { class_id: "another-class", simulation_id: "legacy-sim", simulations: { title: "Legacy Sales Call" } };

/** The fake model: answers each call from state.answers by what it is (judge or note, ICP or opening message). */
function answerCall(request: ChatRequest): Promise<unknown> {
  const system = request.messages[0]?.content ?? "";
  const isIcp = system.includes("Ideal Customer Profile");
  const answer = request.response_format
    ? isIcp
      ? state.answers.icpJudge
      : state.answers.openingJudge
    : isIcp
      ? state.answers.icpNote
      : state.answers.openingNote;
  return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ choices: [{ message: { content: answer } }] });
}

/** The create() calls of one kind. */
const callsOf = (kind: "icpJudge" | "openingJudge" | "icpNote" | "openingNote"): ChatRequest[] =>
  (state.create.mock.calls as Array<[ChatRequest]>)
    .map(([request]) => request)
    .filter((request) => {
      const isIcp = (request.messages[0]?.content ?? "").includes("Ideal Customer Profile");
      const isJudge = Boolean(request.response_format);
      return kind === (isJudge ? (isIcp ? "icpJudge" : "openingJudge") : isIcp ? "icpNote" : "openingNote");
    });

const textOf = (request: ChatRequest | undefined): string => (request?.messages ?? []).map((message) => message.content).join("\n");

const postComplete = (body: Record<string, unknown>): Promise<Response> =>
  completeStage(
    new Request("http://localhost/api/student/complete-stage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );

const prospectingBody = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  attemptId: "attempt-1",
  stage: "prospecting",
  transcript: JSON.stringify({ openingMessage: MESSAGE }),
  ...extra,
});

const upsertedRow = (): Record<string, unknown> | undefined =>
  state.queries.find((query) => query.table === "stage_scores" && query.op === "upsert")?.values;

const savedStageData = (): Record<string, unknown> => (state.attempt.stage_data ?? {}) as Record<string, unknown>;

beforeEach(() => {
  state.queries = [];
  state.savedScore = 0;
  state.stageRow = null;
  state.leadUpdateError = null;
  state.takeAction.mockReset();
  state.takeAction.mockResolvedValue({ ok: true });
  state.savedTranscript = "";
  vi.mocked(detectTempoBadges).mockClear();
  state.directory = DIRECTORY;
  state.leads = [
    { company_name: "Falcon Market", status: "shortlisted", updated_at: "2026-12-05T00:00:00.000Z" },
    { company_name: "Summit Dental Group", status: "selected", updated_at: "2026-12-06T00:00:00.000Z" },
  ];
  state.answers = { icpJudge: ICP_VERDICTS, openingJudge: OPENING_VERDICTS, icpNote: GOOD_ICP_NOTE, openingNote: GOOD_OPENING_NOTE };
  state.create.mockReset();
  state.create.mockImplementation(answerCall as CreateCall);
  process.env.OPENAI_API_KEY = "test-key";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

// ── Target selection ───

describe("target selection: the first try's outcome and mark", () => {
  const select = (): Promise<Response> =>
    selectLead(new Request("http://localhost/api/student/crm-leads/lead-1/select", { method: "POST" }), { params: Promise.resolve({ leadId: "lead-1" }) });

  const selectionWrite = (): Record<string, unknown> | undefined =>
    state.queries.find((query) => query.table === "attempts" && query.op === "update")?.values;

  beforeEach(() => {
    state.attempt = { id: "attempt-1", stage_data: { currentStepId: "select_lead", otherKey: "kept" }, lead_selection_attempts: 0 };
  });

  it.each([
    ["correct", "Summit Dental Group", "Dana Reyes", 10, { success: true }],
    [
      "wrongContact",
      "Summit Dental Group",
      "Pat Morgan",
      8,
      {
        success: false,
        managerNote: "I have a strong contact for us at Summit Dental Group: Dana Reyes. Update the lead with Dana as the contact and try again.",
      },
    ],
    [
      "wrongCompany",
      "Falcon Market",
      "Dana Reyes",
      5,
      {
        success: false,
        managerNote: "Let’s focus this opportunity on Summit Dental Group. That’s the account I want us to pursue. Update the company on your lead and try again.",
      },
    ],
  ])("a first try that is %s saves its mark, counts the try, and answers exactly as before", async (outcome, company, contact, mark, response) => {
    state.lead = { id: "lead-1", attempt_id: "attempt-1", status: "new", company_name: company, contact_name: contact };
    const res = await select();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(response);
    const write = selectionWrite();
    expect(write?.lead_selection_attempts).toBe(1);
    expect(write?.stage_data).toEqual({
      currentStepId: "select_lead",
      otherKey: "kept",
      targetSelection: { firstOutcome: outcome, mark, attempts: 1, recordedAt: expect.any(String) },
    });
    expect(TEMPO_PROSPECTING_SCORING.targetSelectionMarks).toMatchObject({ [outcome]: mark });
  });

  it("later tries never change the first outcome or its mark; every try is counted", async () => {
    state.attempt = {
      id: "attempt-1",
      stage_data: { targetSelection: { firstOutcome: "wrongCompany", mark: 5, attempts: 1, recordedAt: "2026-12-06T00:00:00.000Z" } },
      lead_selection_attempts: 1,
    };
    state.lead = { id: "lead-1", attempt_id: "attempt-1", status: "new", company_name: "Summit Dental Group", contact_name: "Pat Morgan" };
    await select();
    state.queries = [];
    state.lead = { ...state.lead, contact_name: "Dana Reyes" };
    expect(await (await select()).json()).toEqual({ success: true });

    expect(state.attempt.lead_selection_attempts).toBe(3);
    expect(savedStageData().targetSelection).toEqual({
      firstOutcome: "wrongCompany",
      mark: 5,
      attempts: 3,
      recordedAt: "2026-12-06T00:00:00.000Z",
    });
  });

  it("a converted lead is refused as before and is not counted as a try", async () => {
    state.lead = { id: "lead-1", attempt_id: "attempt-1", status: "converted", company_name: "Summit Dental Group", contact_name: "Dana Reyes" };
    const res = await select();
    expect(res.status).toBe(400);
    expect(selectionWrite()).toBeUndefined();
  });

  it("an unreadable saved record is replaced by this try", () => {
    const marks = TEMPO_PROSPECTING_SCORING.targetSelectionMarks;
    const now = new Date("2026-12-07T00:00:00.000Z");
    expect(recordFirstOutcome({ firstOutcome: "maybe", mark: 3 }, "correct", marks, 4, now)).toEqual({
      firstOutcome: "correct",
      mark: 10,
      attempts: 4,
      recordedAt: "2026-12-07T00:00:00.000Z",
    });
  });
});

// ── The opening-message rubric ───

describe("Tempo's opening-message rubric", () => {
  const facts = { keyedTrigger: KEYED_TRIGGER, otherHiddenValues: OTHER_HIDDEN };
  const rubric = buildTempoOpeningRubric(facts);

  it("is well formed: tempo-opening-v2, a real-attempt gate of 15 words, weights 30 / 30 / 20 / 20, one code check", () => {
    expect(validateRubric(rubric)).toEqual([]);
    expect(validateRubric(buildTempoOpeningRubric({ keyedTrigger: null, otherHiddenValues: [] }))).toEqual([]);
    expect(rubric).toMatchObject({ id: "tempo-opening-message", version: "tempo-opening-v2" });
    expect(rubric.gate).toEqual({
      statement:
        "The submission is a genuine attempt at an outreach message to a prospect, written in real sentences, even if it is weak or pushy.",
      minWords: 15,
    });
    expect(rubric.rows.map((row) => [row.id, row.topic, row.weight])).toEqual([
      ["trigger", "Anchored on the trigger event", 30],
      ["buyer_problem", "Leads with the buyer's problem", 30],
      ["no_feature_dump", "No feature dump", 20],
      ["soft_ask", "One clear, soft ask", 20],
    ]);
    expect(rubric.rows.map((row) => row.checks.map((check) => `${check.id}:${check.kind}`))).toEqual([
      ["trigger_named:ai", "trigger_reason_now:ai"],
      ["problem_first:ai", "problem_named:ai"],
      ["one_capability:ai", "length:code"],
      ["single_request:ai", "low_commitment:ai"],
    ]);
  });

  it("the length check: 120 words or fewer earns it, 121 does not", () => {
    const lengthCheck = rubric.rows[2]?.checks[1];
    if (lengthCheck?.kind !== "code") {
      throw new Error("length must be a code check");
    }
    const credit = (count: number): number => lengthCheck.evaluate(cleanSubmission(buildTempoOpeningSubmission(words(count))));
    expect(OPENING_MESSAGE_MAX_WORDS).toBe(120);
    expect(credit(20)).toBe(1);
    expect(credit(120)).toBe(1);
    expect(credit(121)).toBe(0);
    expect(lengthCheck.evaluate(cleanSubmission(buildTempoOpeningSubmission(`  ${words(60)}\n\n${words(60)}  `)))).toBe(1);
  });

  it("the keyed trigger reaches only its own check's needed fact; the hidden values are only forbidden terms", () => {
    const withNeeds = aiChecksOf(rubric).filter((check) => check.needs);
    expect(withNeeds.map((check) => check.id)).toEqual(["trigger_named"]);
    expect(withNeeds[0]?.needs).toContain(KEYED_TRIGGER);
    const elsewhere = JSON.stringify({
      ...rubric,
      forbiddenTerms: [],
      rows: rubric.rows.map((row) => ({ ...row, checks: row.checks.map((check) => (check.kind === "ai" ? { ...check, needs: undefined } : check.id)) })),
    });
    expect(elsewhere).not.toContain(KEYED_TRIGGER);
    for (const value of ["Eight sites, phone booking", "Dana Reyes", "strong"]) {
      expect(JSON.stringify({ ...rubric, forbiddenTerms: [] })).not.toContain(value);
    }
    expect(rubric.forbiddenTerms).toEqual([KEYED_TRIGGER, ...OTHER_HIDDEN]);
    // Without facts, no check has a needed fact and nothing is forbidden.
    const bare = buildTempoOpeningRubric({ keyedTrigger: null, otherHiddenValues: [] });
    expect(aiChecksOf(bare).some((check) => check.needs)).toBe(false);
    expect(bare.forbiddenTerms).toEqual([]);
  });

  it("coaching sentences, the pending note and the not-an-attempt note are safe: no digits, no check text, no hidden value", () => {
    const rules = {
      submission: { fields: [] },
      forbiddenTerms: rubric.forbiddenTerms,
      protectedTexts: aiChecksOf(rubric).flatMap((check) => [check.statement, ...(check.needs ? [check.needs] : [])]),
    };
    for (const row of rubric.rows) {
      for (const sentence of Object.values(row.coaching)) {
        expect(findNoteProblems(sentence, rules), sentence).toEqual([]);
        expect(sentence, sentence).not.toMatch(/\d/);
      }
    }
    expect(findNoteProblems(rubric.note.pending, rules)).toEqual([]);
    expect(findNoteProblems(rubric.note.notAnAttempt, rules)).toEqual([]);
    expect(rubric.note.notAnAttempt).not.toMatch(/\d/);
    // Every combination of outcomes gives a code-built note within 140 words that passes the checks.
    const submission = cleanSubmission(buildTempoOpeningSubmission(MESSAGE));
    const outcomes: RowOutcome[] = ["met", "partial", "missing"];
    let combinations: RowOutcome[][] = [[]];
    for (let i = 0; i < rubric.rows.length; i++) {
      combinations = combinations.flatMap((prefix) => outcomes.map((outcome) => [...prefix, outcome]));
    }
    for (const combination of combinations) {
      const plan = planNote(rubric, {
        rows: rubric.rows.map((row, i) => ({ id: row.id, credit: 0, outcome: combination[i]!, checks: [] })),
        quotesByRow: Object.fromEntries(rubric.rows.map((row) => [row.id, ["opening your eighth clinic last month"]])),
      });
      const note = buildCodeNote(rubric.note, plan, rubric.forbiddenTerms);
      expect(note.split(/\s+/).length, combination.join(",")).toBeLessThanOrEqual(NOTE_MAX_WORDS);
      expect(findNoteProblems(note, { ...rules, submission }), combination.join(",")).toEqual([]);
    }
  });

  it("finds the selected account's row: the selected or converted lead, then the closest company name", () => {
    expect(pickSelectedLead(state.leads)?.company_name).toBe("Summit Dental Group");
    expect(pickSelectedLead([{ company_name: "A", status: "shortlisted" }])).toBeNull();
    expect(pickDirectoryRow("Summit Dental Grp", DIRECTORY)?.keyed_trigger).toBe(KEYED_TRIGGER);
    expect(pickDirectoryRow("Falcon Market", DIRECTORY)).toBeNull();
  });
});

// ── The weighted score ───

describe("the Prospecting score: weighted marks × 10, rounded", () => {
  const weights = TEMPO_PROSPECTING_SCORING.weights;

  it("weights 3 / 2 / 1 over marks out of 10", () => {
    expect(weights).toEqual({ icp: 3, openingMessage: 2, targetSelection: 1 });
    // (3 × 8 + 2 × 7.5 + 1 × 10) / 6 = 8.1667 → 81.67 → 82.
    expect(combineMarks({ icp: 8, openingMessage: 7.5, targetSelection: 10 }, weights)).toEqual({ score: 82, missing: [] });
    // (3 × 6.4 + 2 × 5.5 + 1 × 8) / 6 = 6.3667 → 64.
    expect(combineMarks({ icp: 6.4, openingMessage: 5.5, targetSelection: 8 }, weights)).toEqual({ score: 64, missing: [] });
    expect(combineMarks({ icp: 10, openingMessage: 10, targetSelection: 10 }, weights)).toEqual({ score: 100, missing: [] });
    expect(combineMarks({ icp: 0, openingMessage: 0, targetSelection: 5 }, weights)).toEqual({ score: 8, missing: [] });
  });

  it("a part with no mark is left out, the other weights re-scaled, and it is recorded as missing", () => {
    // (3 × 8 + 1 × 10) / 4 = 8.5 → 85.
    expect(combineMarks({ icp: 8, openingMessage: null, targetSelection: 10 }, weights)).toEqual({ score: 85, missing: ["openingMessage"] });
    expect(combineMarks({ icp: null, openingMessage: null, targetSelection: 5 }, weights)).toEqual({
      score: 50,
      missing: ["icp", "openingMessage"],
    });
    expect(combineMarks({ icp: null, openingMessage: null, targetSelection: null }, weights)).toEqual({
      score: null,
      missing: ["icp", "openingMessage", "targetSelection"],
    });
  });

  it("reads only graded engine records and the first-try mark", () => {
    const now = new Date("2026-12-07T00:00:00.000Z");
    expect(
      buildProspectingScore({ icp: GRADED_ICP, openingMessageReview: { status: "graded", mark: 7.5 }, targetSelection: TARGET_SELECTION }, now)
    ).toEqual({
      score: 78, // (24 + 15 + 8) / 6 = 7.83 → 78.
      parts: { icp: 8, openingMessage: 7.5, targetSelection: 8 },
      weights: { icp: 3, openingMessage: 2, targetSelection: 1 },
      missing: [],
      computedAt: "2026-12-07T00:00:00.000Z",
    });
    // Pending, an ICP saved before tempo-icp-v2 (a score, no mark), and no selection record count as missing.
    const old = { rubricVersion: "tempo-icp-v1", status: "graded", note: "Old.", score: 64 };
    expect(buildProspectingScore({ icp: old, openingMessageReview: PENDING_ICP, targetSelection: undefined }, now)).toMatchObject({
      score: null,
      parts: { icp: null, openingMessage: null, targetSelection: null },
      missing: ["icp", "openingMessage", "targetSelection"],
    });
  });
});

// ── complete-stage ───

describe("complete-stage: Tempo Prospecting is graded and scored on the server", () => {
  beforeEach(() => {
    state.attempt = {
      id: "attempt-1",
      student_id: "student-1",
      ...TEMPO,
      stage_data: { icp: GRADED_ICP, targetSelection: TARGET_SELECTION, openingMessage: "My saved draft.", currentStepId: "agent" },
    };
  });

  it("grades the opening message, saves the score and breakdown, ignores the browser's score, and replies with no marks", async () => {
    const res = await postComplete(prospectingBody({ score: 95, feedback: "Great job!" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ nextStage: "discovery", totalScore: 81 });
    expect(JSON.stringify(body)).not.toMatch(/mark|parts|weights|missing|prospectingScore|openingMessageReview|targetSelection|8\.3/);

    // (3 × 8 + 2 × 8.3 + 1 × 8) / 6 = 8.1 → 81; the browser's 95 and feedback are ignored.
    expect(upsertedRow()).toMatchObject({ stage: "prospecting", score: 81, feedback: TEMPO_PROSPECTING_SCORING.feedback });
    const saved = savedStageData();
    expect(saved.prospectingScore).toEqual({
      score: 81,
      parts: { icp: 8, openingMessage: OPENING_MARK, targetSelection: 8 },
      weights: { icp: 3, openingMessage: 2, targetSelection: 1 },
      missing: [],
      computedAt: expect.any(String),
    });
    expect(saved.openingMessageReview).toMatchObject({
      rubricId: "tempo-opening-message",
      rubricVersion: "tempo-opening-v2",
      status: "graded",
      mark: OPENING_MARK,
      total: 82.5,
      note: GOOD_OPENING_NOTE,
      flags: [],
    });
    expect(Object.keys(saved.openingMessageReview as object).sort()).toEqual(
      ["flags", "gradedAt", "mark", "note", "rows", "rubricId", "rubricVersion", "status", "total"].sort()
    );
    // The draft, the ICP and the selection are kept as they were; the ICP is not re-graded.
    expect(saved).toMatchObject({ openingMessage: "My saved draft.", icp: GRADED_ICP, targetSelection: TARGET_SELECTION, currentStepId: "agent" });
    expect(callsOf("icpJudge")).toHaveLength(0);
  });

  it("the keyed trigger reaches the judge's trigger check only, and never the note writer", async () => {
    await postComplete(prospectingBody());
    const judge = textOf(callsOf("openingJudge")[0]);
    expect(judge.split(KEYED_TRIGGER).length - 1).toBe(1);
    expect(judge).toContain(MESSAGE);
    expect(judge).not.toContain(DECOY_TRIGGER);
    expect(judge).not.toContain("Eight sites, phone booking");
    const note = textOf(callsOf("openingNote")[0]);
    expect(note).toContain(MESSAGE);
    for (const hidden of [KEYED_TRIGGER, "eighth clinic last month and the phones", "Eight sites, phone booking", "Dana Reyes", DECOY_TRIGGER]) {
      expect(note).not.toContain(hidden);
    }
    expect(note).not.toMatch(/\b(?:strong|target)\b/i);
    for (const check of aiChecksOf(buildTempoOpeningRubric({ keyedTrigger: KEYED_TRIGGER, otherHiddenValues: [] }))) {
      expect(note).not.toContain(check.statement);
    }
  });

  it.each([
    ["the keyed trigger", `${GOOD_OPENING_NOTE} ${KEYED_TRIGGER}`],
    ["the best contact", `${GOOD_OPENING_NOTE} Ask for Dana Reyes.`],
    ["the trigger quality", `${GOOD_OPENING_NOTE} It is a strong start.`],
  ])("a note naming %s is replaced by the code-built note", async (_label, badNote) => {
    state.answers.openingNote = badNote;
    await postComplete(prospectingBody());
    const review = savedStageData().openingMessageReview as { note: string; flags: string[] };
    // The keyed trigger is also the trigger check's needed fact, so it is check text too.
    expect(review.flags).toHaveLength(1);
    expect(review.flags[0]).toMatch(/^note-code-built:forbidden term(,check text)?$/);
    expect(review.note).not.toBe(badNote);
    expect(review.note.startsWith(buildTempoOpeningRubric({ keyedTrigger: null, otherHiddenValues: [] }).note.opening)).toBe(true);
    expect(findNoteProblems(review.note, { submission: buildTempoOpeningSubmission(MESSAGE), forbiddenTerms: [KEYED_TRIGGER, ...OTHER_HIDDEN], protectedTexts: [] })).toEqual([]);
  });

  it("a still-pending ICP is graded once more first (feedbackSeen kept) and counts in the score", async () => {
    state.attempt = { ...state.attempt, stage_data: { ...ICP_FIELDS, icp: PENDING_ICP, targetSelection: TARGET_SELECTION } };
    await postComplete(prospectingBody());
    expect(callsOf("icpJudge")).toHaveLength(1);
    const saved = savedStageData();
    expect(saved.icp).toMatchObject({ rubricVersion: "tempo-icp-v3", status: "graded", mark: 8, note: GOOD_ICP_NOTE, feedbackSeen: true });
    expect(saved.prospectingScore).toMatchObject({ score: 81, parts: { icp: 8, openingMessage: OPENING_MARK, targetSelection: 8 }, missing: [] });
    // The stored transcript carries the re-graded ICP's note.
    expect(JSON.parse(String(upsertedRow()?.transcript)).icp).toEqual({ rubricVersion: "tempo-icp-v3", status: "graded", note: GOOD_ICP_NOTE });
  });

  it("a part still pending after its retry is left out, the others re-weighted, and it is recorded as missing", async () => {
    state.answers.openingJudge = new Error("timeout");
    await postComplete(prospectingBody());
    expect(callsOf("openingJudge")).toHaveLength(2);
    const saved = savedStageData();
    expect(saved.openingMessageReview).toMatchObject({ status: "pending", mark: null, flags: ["judge-failed"] });
    // (3 × 8 + 1 × 8) / 4 = 8 → 80.
    expect(saved.prospectingScore).toMatchObject({ score: 80, parts: { icp: 8, openingMessage: null, targetSelection: 8 }, missing: ["openingMessage"] });
    expect(upsertedRow()?.score).toBe(80);
  });

  it("works with no score or feedback from the browser (the page no longer sends them)", async () => {
    const res = await postComplete(prospectingBody());
    expect(res.status).toBe(200);
    expect(upsertedRow()).toMatchObject({ score: 81, feedback: TEMPO_PROSPECTING_SCORING.feedback });
  });
});

describe("complete-stage: the other stages", () => {
  it.each(["discovery", "presentation", "objections", "close"] as const)(
    "Tempo %s: the browser's score and feedback are ignored; 0 and the fixed sentence are saved, nothing is graded",
    async (stage) => {
      state.attempt = { id: "attempt-1", student_id: "student-1", ...TEMPO, stage_data: { icp: GRADED_ICP } };
      const res = await postComplete({ attemptId: "attempt-1", stage, score: 9999, feedback: "Browser feedback.", transcript: "{}" });
      expect(res.status).toBe(200);
      expect((await res.json()) as Record<string, unknown>).toMatchObject({ totalScore: 0, badgesPending: true });
      expect(upsertedRow()).toMatchObject({ score: 0, feedback: "Submitted — scoring coming soon" });
      expect(state.create).not.toHaveBeenCalled();
      expect(savedStageData()).toEqual({ icp: GRADED_ICP });
    }
  );

  it("Tempo: a request with no score or feedback at all is saved the same way", async () => {
    state.attempt = { id: "attempt-1", student_id: "student-1", ...TEMPO, stage_data: {} };
    const res = await postComplete({ attemptId: "attempt-1", stage: "presentation", transcript: "{}" });
    expect(res.status).toBe(200);
    expect(upsertedRow()).toMatchObject({ score: 0, feedback: "Submitted — scoring coming soon" });
  });

  it("legacy Prospecting: the browser's score is saved as before, nothing is graded", async () => {
    state.attempt = { id: "attempt-1", student_id: "student-1", ...LEGACY, stage_data: {} };
    const res = await postComplete(prospectingBody({ score: 42, feedback: "Browser feedback." }));
    expect(await res.json()).toEqual({ nextStage: "discovery", totalScore: 42 });
    expect(upsertedRow()).toMatchObject({ score: 42, feedback: "Browser feedback." });
    expect(state.create).not.toHaveBeenCalled();
    expect(savedStageData()).toEqual({});
  });

  it("a missing score is still refused outside Tempo", async () => {
    state.attempt = { id: "attempt-1", student_id: "student-1", ...LEGACY, stage_data: {} };
    for (const body of [prospectingBody(), { attemptId: "attempt-1", stage: "presentation", transcript: "{}" }]) {
      const res = await postComplete(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Missing required fields." });
    }
    expect(upsertedRow()).toBeUndefined();
  });
});

// ── Prospecting badges ───

type Level = "yes" | "partly" | "no";

/** A saved opening-message review with these check levels; a voided check is a yes whose quote wasn't found (no credit). */
function reviewWith(
  levels: Record<string, Level>,
  options: { status?: "graded" | "pending"; voided?: readonly string[] } = {}
): Record<string, unknown> {
  const credit: Record<Level, number> = { yes: 1, partly: 0.5, no: 0 };
  const checks = Object.entries(levels).map(([id, level]) => {
    const isVoided = options.voided?.includes(id) ?? false;
    return { id, level, credit: isVoided ? 0 : credit[level], quoteVerified: level !== "no" && !isVoided };
  });
  return {
    rubricId: "tempo-opening-message",
    rubricVersion: "tempo-opening-v2",
    status: options.status ?? "graded",
    mark: 5,
    total: 50,
    rows: [{ id: "row", credit: 0, outcome: "partial", checks }],
    flags: [],
    note: "Saved note.",
    gradedAt: "2026-12-07T00:00:00.000Z",
  };
}

const EVERY_CHECK_YES: Record<string, Level> = {
  trigger_named: "yes",
  trigger_reason_now: "yes",
  problem_first: "yes",
  problem_named: "yes",
  one_capability: "yes",
  length: "yes",
  single_request: "yes",
  low_commitment: "yes",
};

const AGENT_BADGE_IDS = ["pros_guardrails", "pros_reusable_system", "pros_directed_agent"];

/** The opening judge marking every check yes, quoting MESSAGE. */
const EVERY_CHECK_YES_VERDICTS = JSON.stringify({
  checks: [
    { id: "real_attempt", level: "yes", quote: "" },
    { id: "trigger_named", level: "yes", quote: "opening your eighth clinic last month" },
    { id: "trigger_reason_now", level: "yes", quote: "congratulations on opening your eighth clinic" },
    { id: "problem_first", level: "yes", quote: "the phones at the front desk never stop ringing" },
    { id: "problem_named", level: "yes", quote: "lose bookings when calls go unanswered" },
    { id: "one_capability", level: "yes", quote: "Tempo lets patients book online at any hour" },
    { id: "single_request", level: "yes", quote: "Would you be open to a short call next week?" },
    { id: "low_commitment", level: "yes", quote: "a short call next week" },
  ],
});

describe("Prospecting badges: the rules over the opening-message review", () => {
  it.each<[string, Record<string, Level>, string[]]>([
    ["trigger_named yes earns Found a Real Trigger", { trigger_named: "yes" }, ["pros_real_trigger"]],
    ["trigger_named partly earns nothing", { trigger_named: "partly" }, []],
    ["trigger_named no earns nothing", { trigger_named: "no", trigger_reason_now: "yes" }, []],
    ["problem_first and problem_named yes earn Led with the Business Issue", { problem_first: "yes", problem_named: "yes" }, ["pros_business_issue_led"]],
    ["problem_first partly earns nothing", { problem_first: "partly", problem_named: "yes" }, []],
    ["problem_named no earns nothing", { problem_first: "yes", problem_named: "no" }, []],
    ["problem_first alone earns nothing", { problem_first: "yes" }, []],
    ["every check yes earns both", EVERY_CHECK_YES, ["pros_real_trigger", "pros_business_issue_led"]],
  ])("%s", (_label, levels, expected) => {
    expect(decideProspectingBadges(reviewWith(levels))).toEqual(expected);
  });

  it("a yes whose quote was not found in the message does not count", () => {
    expect(decideProspectingBadges(reviewWith(EVERY_CHECK_YES, { voided: ["trigger_named", "problem_named"] }))).toEqual([]);
  });

  it("a not-an-attempt review earns no badge, even with every check yes at full credit", () => {
    const gated = { ...reviewWith(EVERY_CHECK_YES), mark: 0, total: 0, flags: ["not-an-attempt"] };
    expect(decideProspectingBadges(gated)).toEqual([]);
    expect(evaluateBadgeRules(TEMPO_PROSPECTING_SCORING.badgeRules, { openingMessageReview: gated })).toEqual([]);
  });

  it("a pending review leaves the badges pending (null); a missing or malformed review earns none", () => {
    expect(decideProspectingBadges(reviewWith(EVERY_CHECK_YES, { status: "pending" }))).toBeNull();
    expect(decideProspectingBadges(undefined)).toEqual([]);
    expect(decideProspectingBadges({ status: "graded", note: "No rows." })).toEqual([]);
    expect(decideProspectingBadges({ status: "graded", rows: [{ checks: [{ id: "trigger_named", level: "yes", credit: "1" }] }] })).toEqual([]);
  });

  it("the three Build Your Agent badges keep their definitions but are never awarded", () => {
    expect(PROSPECTING_BADGES.map((badge) => badge.id)).toEqual(expect.arrayContaining(AGENT_BADGE_IDS));
    expect(TEMPO_PROSPECTING_SCORING.badgeRules.map((rule) => rule.badgeId)).toEqual(["pros_real_trigger", "pros_business_issue_led"]);
    const earned = decideProspectingBadges(reviewWith(EVERY_CHECK_YES)) ?? [];
    for (const id of AGENT_BADGE_IDS) {
      expect(earned).not.toContain(id);
    }
  });

  it("every rule names a defined badge, the opening-message review and checks of the opening rubric", () => {
    const checkIds = new Set(
      buildTempoOpeningRubric({ keyedTrigger: KEYED_TRIGGER, otherHiddenValues: [] }).rows.flatMap((row) => row.checks.map((check) => check.id))
    );
    for (const rule of TEMPO_PROSPECTING_SCORING.badgeRules) {
      expect(PROSPECTING_BADGES.map((badge) => badge.id)).toContain(rule.badgeId);
      expect(rule.review).toBe("openingMessageReview");
      expect(rule.checks.length).toBeGreaterThan(0);
      for (const id of rule.checks) {
        expect(checkIds.has(id), id).toBe(true);
      }
    }
  });

  it("evaluateBadgeRules: a rule with no checks, or on a review that is not graded, is never earned", () => {
    const yes = reviewWith({ a: "yes" });
    expect(evaluateBadgeRules([{ badgeId: "b1", review: "r", checks: ["a"] }], { r: yes })).toEqual(["b1"]);
    expect(evaluateBadgeRules([{ badgeId: "b1", review: "r", checks: [] }], { r: yes })).toEqual([]);
    expect(evaluateBadgeRules([{ badgeId: "b1", review: "r", checks: ["a"] }], { r: { ...yes, status: "pending" } })).toEqual([]);
  });
});

describe("complete-stage: Tempo Prospecting badges are decided in the same save", () => {
  beforeEach(() => {
    state.attempt = { id: "attempt-1", student_id: "student-1", ...TEMPO, stage_data: { icp: GRADED_ICP, targetSelection: TARGET_SELECTION } };
  });

  it("saves the earned badges as done with the score: no AI badge call, no badgesPending", async () => {
    const res = await postComplete(prospectingBody());
    expect(await res.json()).toEqual({ nextStage: "discovery", totalScore: 81 });
    // OPENING_VERDICTS: trigger_named yes; problem_first only partly.
    expect(upsertedRow()).toMatchObject({
      stage: "prospecting",
      score: 81,
      badges_earned: ["pros_real_trigger"],
      badges_status: "done",
      badges_claimed_at: null,
      badges_claim_id: null,
    });
    expect(detectTempoBadges).not.toHaveBeenCalled();
    // Only the opening message's judge and note reach the model.
    expect(state.create).toHaveBeenCalledTimes(2);
  });

  it("junk under 15 words (\"asdf qwer lorem ipsum\") fails the gate in code: 0 with the fixed note, no model call, no badges", async () => {
    const res = await postComplete(prospectingBody({ transcript: JSON.stringify({ openingMessage: "asdf qwer lorem ipsum" }) }));
    // (3 × 8 + 2 × 0 + 1 × 8) / 6 = 5.33 → 53.
    expect(await res.json()).toEqual({ nextStage: "discovery", totalScore: 53 });
    expect(state.create).not.toHaveBeenCalled();
    const saved = savedStageData();
    expect(saved.openingMessageReview).toMatchObject({
      status: "graded",
      mark: 0,
      total: 0,
      flags: ["not-an-attempt"],
      note: buildTempoOpeningRubric({ keyedTrigger: null, otherHiddenValues: [] }).note.notAnAttempt,
    });
    expect(saved.prospectingScore).toMatchObject({ score: 53, parts: { icp: 8, openingMessage: 0, targetSelection: 8 }, missing: [] });
    expect(upsertedRow()).toMatchObject({ score: 53, badges_earned: [], badges_status: "done" });
  });

  it("longer junk that the judge's gate calls no: 0 whatever the checks say, no note call, no badges", async () => {
    const junk = Array.from({ length: 10 }, () => "lorem ipsum dolor").join(" ");
    state.answers.openingJudge = JSON.stringify({
      checks: [
        { id: "real_attempt", level: "no", quote: "" },
        { id: "trigger_named", level: "yes", quote: "lorem ipsum" },
        { id: "trigger_reason_now", level: "no", quote: "" },
        { id: "problem_first", level: "yes", quote: "lorem ipsum" },
        { id: "problem_named", level: "yes", quote: "dolor" },
        { id: "one_capability", level: "yes", quote: "ipsum dolor" },
        { id: "single_request", level: "no", quote: "" },
        { id: "low_commitment", level: "no", quote: "" },
      ],
    });
    await postComplete(prospectingBody({ transcript: JSON.stringify({ openingMessage: junk }) }));
    expect(callsOf("openingJudge")).toHaveLength(1);
    expect(callsOf("openingNote")).toHaveLength(0);
    const review = savedStageData().openingMessageReview as { mark: number; total: number; flags: string[]; rows: Array<{ credit: number; checks: Array<{ credit: number }> }> };
    expect(review).toMatchObject({ mark: 0, total: 0, flags: ["not-an-attempt"] });
    expect(review.rows.flatMap((row) => [row.credit, ...row.checks.map((check) => check.credit)]).every((credit) => credit === 0)).toBe(true);
    expect(upsertedRow()).toMatchObject({ score: 53, badges_earned: [], badges_status: "done" });
  });

  it("a pending opening-message review leaves the badges pending, for grade-badges", async () => {
    state.answers.openingJudge = new Error("timeout");
    const res = await postComplete(prospectingBody());
    expect(await res.json()).toEqual({ nextStage: "discovery", totalScore: 80, badgesPending: true });
    expect(upsertedRow()).toMatchObject({ score: 80, badges_earned: [], badges_status: "pending", badges_claimed_at: null, badges_claim_id: null });
    expect(detectTempoBadges).not.toHaveBeenCalled();
  });

  it("badges never alter stage_scores.score", async () => {
    const rules = TEMPO_PROSPECTING_SCORING.badgeRules;
    state.answers.openingJudge = EVERY_CHECK_YES_VERDICTS;
    try {
      await postComplete(prospectingBody());
      const withBadges = upsertedRow();
      state.queries = [];
      TEMPO_PROSPECTING_SCORING.badgeRules = [];
      await postComplete(prospectingBody());
      const withoutBadges = upsertedRow();
      expect(withBadges?.badges_earned).toEqual(["pros_real_trigger", "pros_business_issue_led"]);
      expect(withoutBadges?.badges_earned).toEqual([]);
      // (3 × 8 + 2 × 10 + 1 × 8) / 6 = 8.67 → 87 either way.
      expect(withBadges?.score).toBe(87);
      expect(withoutBadges?.score).toBe(87);
    } finally {
      TEMPO_PROSPECTING_SCORING.badgeRules = rules;
    }
  });
});

describe("grade-badges: Tempo Prospecting makes no AI badge call", () => {
  const postGradeBadges = (): Promise<Response> =>
    gradeBadges(
      new Request("http://localhost/api/student/grade-badges", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attemptId: "attempt-1", stage: "prospecting" }),
      })
    );

  const badgeSave = (): Record<string, unknown> | undefined =>
    state.queries.find((query) => query.table === "stage_scores" && query.op === "update" && query.values?.badges_status === "done")?.values;

  const PENDING_REVIEW = { ...reviewWith({}, { status: "pending" }), mark: null, total: null, rows: [], flags: ["judge-failed"] };

  /** A Tempo attempt whose Prospecting stage was saved with this opening-message review and a score of 80. */
  const savedWith = (openingMessageReview: unknown): void => {
    state.attempt = {
      id: "attempt-1",
      student_id: "student-1",
      ...TEMPO,
      total_score: 80,
      stage_data: { icp: GRADED_ICP, targetSelection: TARGET_SELECTION, openingMessageReview },
    };
    state.savedScore = 80;
    state.savedTranscript = JSON.stringify({ openingMessage: MESSAGE });
  };

  it("a graded review: the badges come from the rules, nothing is graded, and the score is left alone", async () => {
    savedWith(reviewWith({ trigger_named: "yes", problem_first: "yes", problem_named: "yes" }));
    const res = await postGradeBadges();
    expect(await res.json()).toEqual({ status: "done", badges: ["pros_real_trigger", "pros_business_issue_led"] });
    expect(state.create).not.toHaveBeenCalled();
    expect(detectTempoBadges).not.toHaveBeenCalled();
    expect(badgeSave()).toEqual({ badges_earned: ["pros_real_trigger", "pros_business_issue_led"], badges_status: "done" });
    expect(state.queries.some((query) => query.table === "attempts" && query.op === "update")).toBe(false);
  });

  it("a pending review is graded once more from the saved submission; the score is recomputed and the total re-summed", async () => {
    savedWith(PENDING_REVIEW);
    const res = await postGradeBadges();
    expect(await res.json()).toEqual({ status: "done", badges: ["pros_real_trigger"] });
    expect(detectTempoBadges).not.toHaveBeenCalled();
    expect(callsOf("openingJudge")).toHaveLength(1);
    expect(textOf(callsOf("openingJudge")[0])).toContain(MESSAGE);
    expect(callsOf("icpJudge")).toHaveLength(0);
    const saved = savedStageData();
    expect(saved.openingMessageReview).toMatchObject({ status: "graded", mark: OPENING_MARK });
    expect(saved.prospectingScore).toMatchObject({ score: 81, missing: [] });
    expect(badgeSave()).toEqual({ badges_earned: ["pros_real_trigger"], badges_status: "done", score: 81 });
    expect(state.attempt.total_score).toBe(81);
  });

  it("a review still pending after its retry: no badges, status done, the same score", async () => {
    savedWith(PENDING_REVIEW);
    state.answers.openingJudge = new Error("timeout");
    const res = await postGradeBadges();
    expect(await res.json()).toEqual({ status: "done", badges: [] });
    expect(callsOf("openingJudge")).toHaveLength(2);
    expect(detectTempoBadges).not.toHaveBeenCalled();
    expect(savedStageData().prospectingScore).toMatchObject({ score: 80, missing: ["openingMessage"] });
    expect(badgeSave()).toEqual({ badges_earned: [], badges_status: "done", score: 80 });
  });
});

// ── A stage is submitted once (docs/rate-limits-design.md) ───

describe("complete-stage: a stage is submitted once", () => {
  const PRESENTATION = { attemptId: "attempt-1", stage: "presentation", score: 9999, feedback: "Forged.", transcript: "{}" };
  /** A Tempo attempt on a stage, with the total it has so far. */
  const attemptOn = (currentStage: string, totalScore = 0): Record<string, unknown> => ({
    id: "attempt-1",
    student_id: "student-1",
    ...TEMPO,
    stage_data: { icp: GRADED_ICP },
    current_stage: currentStage,
    total_score: totalScore,
  });
  /** The 429 the limiter answers with. */
  const refused = async (action: "stage_submit" | "stage_saving"): Promise<{ ok: false; response: Response }> => {
    const limits = await vi.importActual<typeof import("@/lib/server/action-limits")>("@/lib/server/action-limits");
    return { ok: false, response: limits.limitedResponse(action, { retryAfterSeconds: 12, windowSeconds: action === "stage_saving" ? 90 : 600 }) };
  };
  const wrote = (): boolean => state.queries.some((query) => query.op !== "select");

  it("a stage that already has its score is answered from what is saved: nothing graded, written or moved", async () => {
    state.attempt = attemptOn("objections", 37);
    state.stageRow = { badges_status: "done" };
    const res = await postComplete(PRESENTATION);
    expect(res.status).toBe(200);
    // The first answer's fields, from the saved state: never the forged score.
    expect(await res.json()).toEqual({ nextStage: "objections", totalScore: 37 });
    expect(wrote()).toBe(false);
    expect(state.create).not.toHaveBeenCalled();
    expect(state.attempt.current_stage).toBe("objections");
  });

  it("its badges still pending: the stored answer says so, so the page finishes the grading", async () => {
    state.attempt = attemptOn("objections", 37);
    state.stageRow = { badges_status: "pending" };
    expect(await (await postComplete(PRESENTATION)).json()).toEqual({ nextStage: "objections", totalScore: 37, badgesPending: true });
    expect(wrote()).toBe(false);
  });

  it("Tempo Prospecting sent again: no model is called and the score stays", async () => {
    state.attempt = attemptOn("discovery", 61);
    state.stageRow = { badges_status: "done" };
    const res = await postComplete(prospectingBody());
    expect(await res.json()).toEqual({ nextStage: "discovery", totalScore: 61 });
    expect(state.create).not.toHaveBeenCalled();
    expect(wrote()).toBe(false);
  });

  it("the last stage sent again: the stored answer points at the results", async () => {
    state.attempt = attemptOn("results", 80);
    state.stageRow = { badges_status: "done" };
    expect(await (await postComplete({ ...PRESENTATION, stage: "close" })).json()).toEqual({ nextStage: "results", totalScore: 80 });
  });

  it.each([
    ["lead_gen", "discovery"],
    ["prospecting", "presentation"],
    ["discovery", "close"],
  ])("an attempt on %s cannot submit %s: 403, nothing graded or written", async (currentStage, stage) => {
    state.attempt = attemptOn(currentStage);
    const res = await postComplete({ ...PRESENTATION, stage });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "This stage is not open on your attempt." });
    expect(wrote()).toBe(false);
    expect(state.create).not.toHaveBeenCalled();
  });

  it.each([
    ["lead_gen", "prospecting"],
    ["prospecting", "prospecting"],
    ["presentation", "presentation"],
    ["objections", "presentation"],
  ])("an attempt on %s can submit %s (a new attempt's lead_gen counts as Prospecting)", async (currentStage, stage) => {
    state.attempt = attemptOn(currentStage);
    const res = await postComplete(stage === "prospecting" ? prospectingBody() : { ...PRESENTATION, stage });
    expect(res.status).toBe(200);
    expect(upsertedRow()).toMatchObject({ stage });
  });

  it("with the tester flag on, both rules are skipped: a stage is saved again, and a stage ahead is accepted", async () => {
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "true");
    try {
      state.attempt = attemptOn("objections", 37);
      state.stageRow = { badges_status: "done" };
      expect((await postComplete(PRESENTATION)).status).toBe(200);
      expect(upsertedRow()).toMatchObject({ stage: "presentation", score: 0 });

      state.queries = [];
      state.stageRow = null;
      state.attempt = attemptOn("lead_gen");
      expect((await postComplete({ ...PRESENTATION, stage: "close" })).status).toBe(200);
      expect(upsertedRow()).toMatchObject({ stage: "close" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the limiter is asked for the student's submissions, then for this attempt's stage being saved", async () => {
    const limits = await vi.importActual<typeof import("@/lib/server/action-limits")>("@/lib/server/action-limits");
    state.attempt = attemptOn("presentation");
    await postComplete(PRESENTATION);
    expect(state.takeAction.mock.calls).toEqual([
      [limits.studentSubject("student-1"), "stage_submit"],
      [limits.stageSubject("attempt-1", "presentation"), "stage_saving"],
    ]);
  });

  it("a repeat of a scored stage never asks the saving guard", async () => {
    state.attempt = attemptOn("objections", 37);
    state.stageRow = { badges_status: "done" };
    await postComplete(PRESENTATION);
    expect(state.takeAction.mock.calls.map((call) => call[1])).toEqual(["stage_submit"]);
  });

  it("a second request while the first is being saved: 429 with the wait, nothing graded or written", async () => {
    state.attempt = attemptOn("prospecting");
    state.takeAction.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(await refused("stage_saving"));
    const res = await postComplete(prospectingBody());
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("12");
    expect(await res.json()).toEqual({ error: "Your work is already being saved. Please wait a moment.", retryAfterSeconds: 12 });
    expect(state.create).not.toHaveBeenCalled();
    expect(wrote()).toBe(false);
  });

  it("too many submissions: 429 before anything is graded or written, and the saving guard is not asked", async () => {
    state.attempt = attemptOn("prospecting");
    state.takeAction.mockResolvedValueOnce(await refused("stage_submit"));
    const res = await postComplete(prospectingBody());
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "You're going a bit fast. Please wait a moment and try again.", retryAfterSeconds: 12 });
    expect(state.create).not.toHaveBeenCalled();
    expect(wrote()).toBe(false);
    expect(state.takeAction).toHaveBeenCalledTimes(1);
  });

  it("someone else's attempt is still 404, whatever the limiter says", async () => {
    state.attempt = null as unknown as Record<string, unknown>;
    state.takeAction.mockResolvedValue(await refused("stage_submit"));
    const res = await postComplete(PRESENTATION);
    expect(res.status).toBe(404);
  });
});

describe("complete-stage: only the simulation's own stages can be submitted", () => {
  /** Tempo's stages, written out here on purpose: a change to the simulation's list has to be repeated in this test. */
  const TEMPO_STAGE_NAMES = ["prospecting", "discovery", "presentation", "objections", "close"];
  /** Not a Tempo stage: made up, near misses, not text, and the two names of the shared stage order that Tempo never submits. */
  const NOT_TEMPO_STAGES: unknown[] = ["bonus_round", "results", "lead_gen", "Close", "discovery ", 7, { name: "close" }, ["close"]];
  const tempoAttempt = (currentStage: string): Record<string, unknown> => ({
    id: "attempt-1",
    student_id: "student-1",
    ...TEMPO,
    stage_data: { icp: GRADED_ICP },
    current_stage: currentStage,
    status: "in_progress",
    total_score: 12,
  });
  const bodyFor = (stage: unknown): Record<string, unknown> =>
    stage === "prospecting" ? prospectingBody() : { attemptId: "attempt-1", stage, score: 9999, feedback: "Forged.", transcript: "{}" };
  const wrote = (): boolean => state.queries.some((query) => query.op !== "select");

  it("the stages are the simulation's own list (lib/tempo-simulation.ts)", () => {
    expect(TEMPO_STAGES.map((stage) => stage.stageKey)).toEqual(TEMPO_STAGE_NAMES);
  });

  // Each case in a list of its own, so a list given as the stage is not taken apart.
  it.each(NOT_TEMPO_STAGES.map((stage) => [stage]))(
    "%j is refused: 400 with a generic sentence; nothing graded, written or moved",
    async (stage) => {
      state.attempt = tempoAttempt("close");
      const before = { ...state.attempt };
      const res = await postComplete(bodyFor(stage));
      expect(res.status).toBe(400);
      // The whole answer: the name sent is never repeated, and no real stage is named.
      expect(await res.json()).toEqual({ error: "Unknown stage." });
      expect(wrote()).toBe(false);
      expect(state.create).not.toHaveBeenCalled();
      // Not moved and not completed.
      expect(state.attempt).toEqual(before);
      // The saving guard, whose counter carries the stage's name, is never asked.
      expect(state.takeAction.mock.calls.map((call) => call[1])).toEqual(["stage_submit"]);
    }
  );

  it.each(TEMPO_STAGE_NAMES)("Tempo %s still works: saved, and the attempt moves on", async (stage) => {
    state.attempt = tempoAttempt(stage);
    const res = await postComplete(bodyFor(stage));
    expect(res.status).toBe(200);
    const next = TEMPO_STAGE_NAMES[TEMPO_STAGE_NAMES.indexOf(stage) + 1] ?? "results";
    expect((await res.json()) as Record<string, unknown>).toMatchObject({ nextStage: next });
    expect(upsertedRow()).toMatchObject({ stage });
    expect(state.attempt.current_stage).toBe(next);
  });

  it.each(["bonus_round", "results", "lead_gen"])("with the tester flag on, %s is still refused and nothing is written", async (stage) => {
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "true");
    try {
      state.attempt = tempoAttempt("lead_gen");
      const before = { ...state.attempt };
      const res = await postComplete(bodyFor(stage));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Unknown stage." });
      expect(wrote()).toBe(false);
      expect(state.attempt).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(TEMPO_STAGE_NAMES)("with the tester flag on, a new attempt can still jump to %s", async (stage) => {
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "true");
    try {
      state.attempt = tempoAttempt("lead_gen");
      const res = await postComplete(bodyFor(stage));
      expect(res.status).toBe(200);
      expect(upsertedRow()).toMatchObject({ stage });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("outside Tempo the list is the shared stage order: a made-up name and \"results\" are refused, its stages are saved as before", async () => {
    const legacyAttempt = (currentStage: string): Record<string, unknown> => ({
      id: "attempt-1",
      student_id: "student-1",
      ...LEGACY,
      stage_data: {},
      current_stage: currentStage,
      status: "in_progress",
    });
    const legacyBody = (stage: string): Record<string, unknown> => ({ attemptId: "attempt-1", stage, score: 42, feedback: "Browser feedback.", transcript: "{}" });

    for (const stage of ["bonus_round", "results"]) {
      state.queries = [];
      state.attempt = legacyAttempt("close");
      const before = { ...state.attempt };
      const res = await postComplete(legacyBody(stage));
      expect(res.status, stage).toBe(400);
      expect(await res.json()).toEqual({ error: "Unknown stage." });
      expect(wrote(), stage).toBe(false);
      expect(state.attempt).toEqual(before);
    }
    for (const stage of ["lead_gen", "prospecting", "discovery", "presentation", "objections", "close"]) {
      state.queries = [];
      state.attempt = legacyAttempt(stage);
      const res = await postComplete(legacyBody(stage));
      expect(res.status, stage).toBe(200);
      expect(upsertedRow(), stage).toMatchObject({ stage, score: 42, feedback: "Browser feedback." });
    }
  });
});

describe("select: what the browser is told when the save fails", () => {
  const select = (): Promise<Response> =>
    selectLead(new Request("http://localhost/api/student/crm-leads/lead-1/select", { method: "POST" }), { params: Promise.resolve({ leadId: "lead-1" }) });

  it("the database refuses the \"selected\" status: a generic sentence, with no file name or database text", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    state.attempt = { id: "attempt-1", stage_data: {}, lead_selection_attempts: 0 };
    state.lead = { id: "lead-1", attempt_id: "attempt-1", status: "new", company_name: "Summit Dental Group", contact_name: "Dana Reyes" };
    state.leadUpdateError = { code: "23514", message: 'new row violates check constraint "crm_leads_status_check"' };
    const res = await select();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Could not select lead." });
    for (const leaked of ["supabase/", ".sql", "check constraint", "migration"]) {
      expect(text, leaked).not.toContain(leaked);
    }
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("asks the limiter for the student as \"lead_select\"; refused, the try is not counted", async () => {
    state.attempt = { id: "attempt-1", stage_data: {}, lead_selection_attempts: 0 };
    state.lead = { id: "lead-1", attempt_id: "attempt-1", status: "new", company_name: "Summit Dental Group", contact_name: "Dana Reyes" };
    state.takeAction.mockResolvedValue({ ok: false, response: new Response(JSON.stringify({ error: "wait" }), { status: 429 }) });
    const res = await select();
    expect(res.status).toBe(429);
    expect(state.takeAction.mock.calls).toEqual([["student:student-1", "lead_select"]]);
    expect(state.attempt.lead_selection_attempts).toBe(0);
    expect(state.queries.some((query) => query.op !== "select")).toBe(false);
  });
});
