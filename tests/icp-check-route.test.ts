/**
 * icp-check-route.test.ts
 * /api/student/icp-check on the scoring engine, against a fake database and a mocked
 * OpenAI client (no network, no live database): the judge call then the note call, the
 * saved result record (stage_data.icp, with feedbackSeen), responses that carry only the
 * note and status, a note naming a directory company or a territory city or with a fake
 * quote replaced by the code-built note, a failed judge saved as "pending" (never a 0),
 * a graded ICP never re-graded (records saved before tempo-icp-v2 included), GET and
 * PATCH on the new and the old record shapes, and an incomplete ICP refused. Also the
 * retry after a not-an-attempt result: "retry" until a real result or the cap
 * (TEMPO_PROSPECTING_SCORING.icpRetries), counted on the saved record, Continue refused
 * meanwhile, a weak real ICP never re-graded, and only the note and status in each body.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, PATCH, POST } from "@/app/api/student/icp-check/route";
import { TEMPO_ICP_RUBRIC } from "@/lib/server/scoring/rubrics/tempo-icp";
import { TEMPO_PROSPECTING_SCORING } from "@/lib/server/scoring/rubrics/tempo-prospecting";

// ── Fakes ───

type Query = {
  table: string;
  op: "select" | "update";
  values?: Record<string, unknown>;
  eqs: Array<[string, unknown]>;
};

type CreateCall = (request: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;

const state = vi.hoisted(() => ({
  queries: [] as Query[],
  stageData: {} as Record<string, unknown>,
  companyNames: [] as string[],
  create: vi.fn<CreateCall>(),
}));

vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: state.create } };
  },
}));

vi.mock("@/lib/api-auth", () => ({
  requireStudentApi: vi.fn(async () => ({ ok: true, session: { studentId: "student-1" } })),
}));

vi.mock("@/lib/revalidate-student-progress", () => ({
  revalidateStudentAttemptSurfaces: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from(table: string) {
      const query: Query = { table, op: "select", eqs: [] };
      state.queries.push(query);
      const result = (): { data: unknown; error: null } => {
        if (table === "attempts" && query.op === "update") {
          state.stageData = (query.values?.stage_data ?? {}) as Record<string, unknown>;
          return { data: null, error: null };
        }
        if (table === "attempts") {
          return {
            data: { id: "attempt-1", student_id: "student-1", stage_data: state.stageData, class_id: "class-1", simulation_id: "sim-1" },
            error: null,
          };
        }
        return { data: state.companyNames.map((company_name) => ({ company_name })), error: null };
      };
      const builder = {
        select() {
          return builder;
        },
        update(values: Record<string, unknown>) {
          query.op = "update";
          query.values = values;
          return builder;
        },
        eq(column: string, value: unknown) {
          query.eqs.push([column, value]);
          return builder;
        },
        single() {
          return Promise.resolve(result());
        },
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(result()).then(resolve, reject);
        },
      };
      return builder;
    },
  }),
}));

// ── Fixtures ───

const FIELDS = {
  icpTargetVerticals: "Multi-location dental and veterinary groups",
  icpDecisionMakerRole: "Director of Operations who owns scheduling",
  icpSizeMinLocations: "3",
  icpSizeMaxLocations: "10",
  icpOperationalSignals: "Still books by phone; recently opened a new location",
  icpDisqualifier1: "Locked into a scheduling vendor contract",
  icpDisqualifier2: "Corporate vendor mandate",
  icpDisqualifier3: "",
};

const JUDGE_REPLY = JSON.stringify({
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
    // Not in the student's text: voided to 0 and flagged.
    { id: "disqualifier_second", level: "yes", quote: "spending freeze" },
  ],
});

const words = (count: number): string => Array.from({ length: count }, (_, i) => `word${i}`).join(" ");
const GOOD_NOTE = `You wrote "Director of Operations who owns scheduling", which is exactly who to call. ${words(70)} What would make you walk away?`;

/**
 * The code-built note for these verdicts (industry, decision maker, size and signals met;
 * disqualifiers partial): one strength, the highest-weight met row the student can be
 * quoted on (signals, with its shortest verified phrase), then the one gap.
 */
const CODE_NOTE = [
  TEMPO_ICP_RUBRIC.note.opening,
  `${TEMPO_ICP_RUBRIC.rows[3]!.coaching.met} You wrote "books by phone".`,
  TEMPO_ICP_RUBRIC.rows[4]!.coaching.partial,
].join(" ") + `\n\n${TEMPO_ICP_RUBRIC.note.closing}`;

const reply = (content: string): { choices: Array<{ message: { content: string } }> } => ({ choices: [{ message: { content } }] });

const post = (body: unknown): Promise<Response> =>
  POST(new Request("http://localhost/api/student/icp-check", { method: "POST", body: JSON.stringify(body) }));

const savedIcp = (): Record<string, unknown> => state.stageData.icp as Record<string, unknown>;

beforeEach(() => {
  state.queries = [];
  state.stageData = { currentStepId: "icp", otherKey: "kept" };
  state.companyNames = ["Summit Dental Group", "Peak Vision Partners"];
  state.create.mockReset();
  process.env.OPENAI_API_KEY = "test-key";
});

describe("POST: graded once by the engine", () => {
  it("judge call then note call; saves the result record with feedbackSeen", async () => {
    state.create.mockResolvedValueOnce(reply(JUDGE_REPLY)).mockResolvedValueOnce(reply(GOOD_NOTE));
    const res = await post({ attemptId: "attempt-1", icpText: "ignored", fields: FIELDS });
    expect(res.status).toBe(200);

    const [judgeCall, noteCall] = state.create.mock.calls;
    expect(judgeCall?.[0]).toMatchObject({
      model: "gpt-6-luna",
      reasoning_effort: "low",
      response_format: { type: "json_schema", json_schema: { strict: true } },
    });
    expect(judgeCall?.[1]).toEqual({ timeout: 20_000, maxRetries: 0 });
    expect(noteCall?.[0]).toMatchObject({ model: "gpt-6-luna" });
    expect(JSON.stringify([judgeCall, noteCall])).not.toContain("gpt-4o");

    const icp = savedIcp();
    expect(Object.keys(icp).sort()).toEqual(
      ["feedbackSeen", "flags", "gradedAt", "mark", "notAnAttemptCount", "note", "rows", "rubricId", "rubricVersion", "status", "total"].sort()
    );
    // 20 × 2.5/3 + 15 + 15 (3–10 is full credit) + 25 × 2.5/3 + 25 × 1/2 = 80.
    expect(icp).toMatchObject({
      rubricId: "tempo-icp",
      rubricVersion: "tempo-icp-v3",
      status: "graded",
      total: 80,
      mark: 8,
      flags: ["quote-not-found:disqualifier_second"],
      note: GOOD_NOTE,
      feedbackSeen: false,
      notAnAttemptCount: 0,
    });
    const rows = icp.rows as Array<{ id: string; credit: number; outcome: string; checks: Array<Record<string, unknown>> }>;
    expect(rows.map((row) => [row.id, row.credit, row.outcome])).toEqual([
      ["industry", 16.67, "met"],
      ["decision_maker", 15, "met"],
      ["size", 15, "met"],
      ["signals", 20.83, "met"],
      ["disqualifiers", 12.5, "partial"],
    ]);
    expect(rows[4]?.checks).toEqual([
      { id: "disqualifier_first", level: "yes", credit: 1, quoteVerified: true },
      { id: "disqualifier_second", level: "yes", credit: 0, quoteVerified: false },
    ]);
    expect(state.stageData.otherKey).toBe("kept");
  });

  it("the response body carries only the note and status", async () => {
    state.create.mockResolvedValueOnce(reply(JUDGE_REPLY)).mockResolvedValueOnce(reply(GOOD_NOTE));
    const body = (await (await post({ attemptId: "attempt-1", fields: FIELDS })).json()) as Record<string, unknown>;
    expect(body).toEqual({ status: "graded", note: GOOD_NOTE });
    expect(JSON.stringify(body)).not.toMatch(/mark|total|rows|flags|rubric|feedbackSeen|quote-not-found/);
  });

  it.each([
    ["a directory company name", `${GOOD_NOTE} Look at accounts like Summit Dental Group.`],
    ["a territory city", `${GOOD_NOTE} Start in Denver.`],
    ["a fake quote", `You wrote "multi-location chains with 40 clinics", which is a start. ${words(80)}`],
  ])("a note with %s is replaced by the code-built note", async (_label, badNote) => {
    state.create.mockResolvedValueOnce(reply(JUDGE_REPLY)).mockResolvedValueOnce(reply(badNote));
    const body = (await (await post({ attemptId: "attempt-1", fields: FIELDS })).json()) as { note: string };
    expect(body).toEqual({ status: "graded", note: CODE_NOTE });
    expect(savedIcp()).toMatchObject({ status: "graded", note: CODE_NOTE, total: 80 });
    expect((savedIcp().flags as string[]).some((flag) => flag.startsWith("note-code-built:"))).toBe(true);
  });

  it("the judge failing after its retry: saved pending with the neutral note and no mark; the student isn't blocked", async () => {
    state.create.mockRejectedValueOnce(new Error("rate limited")).mockRejectedValueOnce(new Error("timeout"));
    const res = await post({ attemptId: "attempt-1", fields: FIELDS });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "pending", note: TEMPO_ICP_RUBRIC.note.pending });
    expect(savedIcp()).toMatchObject({ status: "pending", mark: null, total: null, rows: [], flags: ["judge-failed"], feedbackSeen: false });
    expect(state.create).toHaveBeenCalledTimes(2);
  });

  it("no API key is pending too, without a model call", async () => {
    delete process.env.OPENAI_API_KEY;
    expect(await (await post({ attemptId: "attempt-1", fields: FIELDS })).json()).toEqual({
      status: "pending",
      note: TEMPO_ICP_RUBRIC.note.pending,
    });
    expect(state.create).not.toHaveBeenCalled();
  });

  it("a second POST returns the graded record without grading again; a pending one is graded", async () => {
    state.create.mockResolvedValueOnce(reply(JUDGE_REPLY)).mockResolvedValueOnce(reply(GOOD_NOTE));
    await post({ attemptId: "attempt-1", fields: FIELDS });
    const saved = JSON.stringify(savedIcp());
    const again = await post({ attemptId: "attempt-1", fields: { ...FIELDS, icpTargetVerticals: "Something else entirely" } });
    expect(await again.json()).toEqual({ status: "graded", note: GOOD_NOTE });
    expect(state.create).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(savedIcp())).toBe(saved);

    state.stageData = { icp: { ...savedIcp(), status: "pending", mark: null, total: null, rows: [], note: "Pending." } };
    state.create.mockResolvedValueOnce(reply(JUDGE_REPLY)).mockResolvedValueOnce(reply(GOOD_NOTE));
    expect(await (await post({ attemptId: "attempt-1", fields: FIELDS })).json()).toEqual({ status: "graded", note: GOOD_NOTE });
    expect(state.create).toHaveBeenCalledTimes(4);
  });

  it("a record graded before tempo-icp-v2 is not graded again", async () => {
    state.stageData = { icp: { rubricVersion: "tempo-icp-v1", status: "graded", note: "Old note.", score: 64, band: "developing", feedbackSeen: false } };
    expect(await (await post({ attemptId: "attempt-1", fields: FIELDS })).json()).toEqual({ status: "graded", note: "Old note." });
    expect(state.create).not.toHaveBeenCalled();
  });

  it("refuses an incomplete ICP or a missing attempt id", async () => {
    expect((await post({ attemptId: "attempt-1", fields: { ...FIELDS, icpOperationalSignals: "short" } })).status).toBe(400);
    expect((await post({ fields: FIELDS })).status).toBe(400);
    expect((await post({ attemptId: "attempt-1" })).status).toBe(400);
    expect(state.create).not.toHaveBeenCalled();
  });
});

describe("GET and PATCH", () => {
  const graded = {
    rubricId: "tempo-icp",
    rubricVersion: "tempo-icp-v2",
    status: "graded",
    mark: 6.4,
    total: 64,
    rows: [{ id: "industry", credit: 20, outcome: "met", checks: [] }],
    flags: [],
    note: "Saved note.",
    gradedAt: "2026-12-07T00:00:00.000Z",
    feedbackSeen: false,
  };

  const get = async (): Promise<unknown> =>
    (await GET(new Request("http://localhost/api/student/icp-check?attemptId=attempt-1"))).json();

  it("GET returns only the note and status (null before a review)", async () => {
    state.stageData = { icp: graded };
    expect(await get()).toEqual({ icp: { status: "graded", note: "Saved note." } });
    state.stageData = {};
    expect(await get()).toEqual({ icp: null });
  });

  it("GET reads records saved before tempo-icp-v2 without crashing", async () => {
    state.stageData = { icp: { rubricVersion: "tempo-icp-v1", status: "ungraded", note: "Keep going.", score: null, feedbackSeen: true } };
    expect(await get()).toEqual({ icp: { status: "pending", note: "Keep going." } });
    state.stageData = { icp: { originalText: "x", result: "affirmed", displayText: "Solid filter.", activeIcpText: "x", feedbackSeen: true } };
    expect(await get()).toEqual({ icp: { status: "pending", note: "Solid filter." } });
  });

  it("PATCH marks the note seen and keeps the result; the response has only the note and status", async () => {
    state.stageData = { icp: graded, otherKey: "kept" };
    const res = await PATCH(
      new Request("http://localhost/api/student/icp-check", { method: "PATCH", body: JSON.stringify({ attemptId: "attempt-1", feedbackSeen: true }) })
    );
    expect(await res.json()).toEqual({ icp: { status: "graded", note: "Saved note." } });
    expect(savedIcp()).toEqual({ ...graded, feedbackSeen: true });
    expect(state.stageData.otherKey).toBe("kept");
  });

  it("PATCH on an old record keeps its shape; with no review it is refused", async () => {
    const old = { originalText: "x", result: "corrected", displayText: "Sharper.", activeIcpText: "x", feedbackSeen: false };
    state.stageData = { icp: old };
    const patch = (): Promise<Response> =>
      PATCH(new Request("http://localhost/api/student/icp-check", { method: "PATCH", body: JSON.stringify({ attemptId: "attempt-1", feedbackSeen: true }) }));
    expect(await (await patch()).json()).toEqual({ icp: { status: "pending", note: "Sharper." } });
    expect(savedIcp()).toEqual({ ...old, feedbackSeen: true });
    state.stageData = {};
    expect((await patch()).status).toBe(400);
  });
});

describe("a not-an-attempt ICP may be sent again, at most icpRetries times", () => {
  type Check = { id: string; level: string; quote: string };
  const checksOf = (json: string): Check[] => (JSON.parse(json) as { checks: Check[] }).checks;
  /** The gate is "no" (so every check is zeroed and there is no note call). */
  const JUNK_REPLY = JSON.stringify({ checks: checksOf(JUDGE_REPLY).map((c) => ({ ...c, level: "no", quote: "" })) });
  /** A real attempt that meets nothing the AI judges: graded, weak, and final. */
  const WEAK_REPLY = JSON.stringify({ checks: checksOf(JUDGE_REPLY).map((c) => (c.id === "real_attempt" ? c : { ...c, level: "no", quote: "" })) });
  const JUNK_FIELDS = {
    icpTargetVerticals: "asdf qwer zxcv",
    icpDecisionMakerRole: "lorem ipsum dolor",
    icpSizeMinLocations: "1",
    icpSizeMaxLocations: "99",
    icpOperationalSignals: "blah blah blah blah blah blah",
    icpDisqualifier1: "asdf",
    icpDisqualifier2: "qwer",
    icpDisqualifier3: "",
  };
  const NOT_AN_ATTEMPT = TEMPO_ICP_RUBRIC.note.notAnAttempt;

  const patch = (): Promise<Response> =>
    PATCH(new Request("http://localhost/api/student/icp-check", { method: "PATCH", body: JSON.stringify({ attemptId: "attempt-1", feedbackSeen: true }) }));
  const get = async (): Promise<unknown> => (await GET(new Request("http://localhost/api/student/icp-check?attemptId=attempt-1"))).json();
  const postJunk = async (): Promise<unknown> => {
    state.create.mockResolvedValueOnce(reply(JUNK_REPLY));
    return (await post({ attemptId: "attempt-1", fields: JUNK_FIELDS })).json();
  };

  it("the cap is in the Tempo Prospecting config: two retries", () => {
    expect(TEMPO_PROSPECTING_SCORING.icpRetries).toBe(2);
  });

  it("junk then a real ICP: retry, then graded normally and final", async () => {
    expect(await postJunk()).toEqual({ status: "retry", note: NOT_AN_ATTEMPT });
    expect(savedIcp()).toMatchObject({ status: "graded", mark: 0, total: 0, flags: ["not-an-attempt"], notAnAttemptCount: 1, feedbackSeen: false });
    expect(state.create).toHaveBeenCalledTimes(1);

    state.create.mockResolvedValueOnce(reply(JUDGE_REPLY)).mockResolvedValueOnce(reply(GOOD_NOTE));
    expect(await (await post({ attemptId: "attempt-1", fields: FIELDS })).json()).toEqual({ status: "graded", note: GOOD_NOTE });
    expect(savedIcp()).toMatchObject({ status: "graded", mark: 8, total: 80, note: GOOD_NOTE, notAnAttemptCount: 1, feedbackSeen: false });
    expect(savedIcp().flags).not.toContain("not-an-attempt");
    expect(state.create).toHaveBeenCalledTimes(3);

    // Final: never graded again, and Continue is allowed.
    expect(await (await post({ attemptId: "attempt-1", fields: JUNK_FIELDS })).json()).toEqual({ status: "graded", note: GOOD_NOTE });
    expect(state.create).toHaveBeenCalledTimes(3);
    expect((await patch()).status).toBe(200);
    expect(savedIcp().feedbackSeen).toBe(true);
  });

  it("junk three times: retry, retry, then final at 0 with Continue allowed", async () => {
    expect(await postJunk()).toEqual({ status: "retry", note: NOT_AN_ATTEMPT });
    expect(await get()).toEqual({ icp: { status: "retry", note: NOT_AN_ATTEMPT } });
    expect(await postJunk()).toEqual({ status: "retry", note: NOT_AN_ATTEMPT });
    expect(savedIcp()).toMatchObject({ notAnAttemptCount: 2 });
    expect(await postJunk()).toEqual({ status: "graded", note: NOT_AN_ATTEMPT });
    expect(savedIcp()).toMatchObject({ status: "graded", mark: 0, total: 0, flags: ["not-an-attempt"], notAnAttemptCount: 3 });
    expect(state.create).toHaveBeenCalledTimes(3);

    // No fourth model call, whatever is sent; GET says graded; Continue works.
    expect(await (await post({ attemptId: "attempt-1", fields: FIELDS })).json()).toEqual({ status: "graded", note: NOT_AN_ATTEMPT });
    expect(state.create).toHaveBeenCalledTimes(3);
    expect(await get()).toEqual({ icp: { status: "graded", note: NOT_AN_ATTEMPT } });
    const res = await patch();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ icp: { status: "graded", note: NOT_AN_ATTEMPT } });
    expect(savedIcp()).toMatchObject({ mark: 0, notAnAttemptCount: 3, feedbackSeen: true });
  });

  it("PATCH is refused in the retry state and leaves the record as it was", async () => {
    await postJunk();
    const saved = JSON.stringify(savedIcp());
    const res = await patch();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Edit your ICP and send it again first." });
    expect(JSON.stringify(savedIcp())).toBe(saved);
    expect(savedIcp().feedbackSeen).toBe(false);
  });

  it("a weak real ICP is graded once and never graded again", async () => {
    state.create.mockResolvedValueOnce(reply(WEAK_REPLY)).mockResolvedValueOnce(reply(GOOD_NOTE));
    const first = (await (await post({ attemptId: "attempt-1", fields: FIELDS })).json()) as { status: string; note: string };
    expect(first.status).toBe("graded");
    expect(savedIcp()).toMatchObject({ status: "graded", notAnAttemptCount: 0 });
    expect(savedIcp().flags).not.toContain("not-an-attempt");
    expect(savedIcp().mark as number).toBeLessThan(3);
    const saved = JSON.stringify(savedIcp());
    expect(state.create).toHaveBeenCalledTimes(2);

    expect(await (await post({ attemptId: "attempt-1", fields: { ...FIELDS, icpTargetVerticals: "A much better answer now" } })).json()).toEqual(first);
    expect(state.create).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(savedIcp())).toBe(saved);
    expect(await get()).toEqual({ icp: first });
  });

  it("a not-an-attempt record saved without the count reads as the first; once continued past, it is final", async () => {
    await postJunk();
    const { notAnAttemptCount: _count, ...withoutCount } = savedIcp();
    state.stageData = { icp: withoutCount };
    expect(await get()).toEqual({ icp: { status: "retry", note: NOT_AN_ATTEMPT } });
    state.stageData = { icp: { ...withoutCount, feedbackSeen: true } };
    expect(await get()).toEqual({ icp: { status: "graded", note: NOT_AN_ATTEMPT } });
    expect(await (await post({ attemptId: "attempt-1", fields: FIELDS })).json()).toEqual({ status: "graded", note: NOT_AN_ATTEMPT });
    expect(state.create).toHaveBeenCalledTimes(1);
  });

  it("every body carries only the status and the note: no flag, mark or count", async () => {
    const bodies: unknown[] = [await postJunk(), await get(), await postJunk(), await postJunk(), await get(), await (await patch()).json()];
    for (const body of bodies) {
      const view = (body as { icp?: unknown }).icp ?? body;
      expect(Object.keys(view as Record<string, unknown>).sort()).toEqual(["note", "status"]);
      expect(JSON.stringify(body)).not.toMatch(/mark|total|rows|flags|not-an-attempt|notAnAttemptCount|feedbackSeen|rubric/);
    }
  });
});
