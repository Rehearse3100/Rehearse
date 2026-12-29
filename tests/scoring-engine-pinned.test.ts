/**
 * scoring-engine-pinned.test.ts
 * Pins what the scoring engine (lib/server/scoring/) does for the two Prospecting rubrics,
 * the ICP and the opening message, byte for byte: the judge's messages and reply schema,
 * every request sent to the model (the judge call, then the note call), and the saved
 * result record when graded, when the judge fails (pending) and when the submission is
 * not an attempt. The hashes below were taken from the engine as it was before the
 * transcript additions (docs/call-scoring-design.md, section 6), so those additions, and
 * any later change to the engine, cannot alter Prospecting scoring without failing here.
 * A mocked OpenAI client: no network.
 */

import { createHash } from "node:crypto";
import type OpenAI from "openai";
import { describe, expect, it, vi } from "vitest";
import { gradeSubmission } from "@/lib/server/scoring/grade";
import { buildJudgeMessages, buildJudgeSchema } from "@/lib/server/scoring/judge";
import { aiChecksOf, cleanSubmission, GATE_CHECK_ID, type CheckLevel, type Rubric, type Submission } from "@/lib/server/scoring/rubric";
import { buildTempoIcpSubmission, TEMPO_ICP_RUBRIC } from "@/lib/server/scoring/rubrics/tempo-icp";
import { buildTempoOpeningRubric, buildTempoOpeningSubmission } from "@/lib/server/scoring/rubrics/tempo-opening-message";

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const NOW = new Date("2026-01-01T00:00:00.000Z");

// ── The two submissions ───

const ICP_SUBMISSION = buildTempoIcpSubmission({
  icpTargetVerticals: "Dental groups with several locations",
  icpDecisionMakerRole: "Director of operations",
  icpSizeMinLocations: "3",
  icpSizeMaxLocations: "12",
  icpOperationalSignals: "Booking by phone, front desk stretched, opening new sites",
  icpDisqualifier1: "Locked into a vendor contract",
  icpDisqualifier2: "A hiring freeze",
  icpDisqualifier3: "",
});
/** A phrase that is in the ICP submission, for the judge's quotes. */
const ICP_QUOTE = "Dental groups";

const OPENING_RUBRIC = buildTempoOpeningRubric({
  keyedTrigger: "The group opened a new location this spring.",
  otherHiddenValues: ["strong fit", "operations lead"],
});
const OPENING_SUBMISSION = buildTempoOpeningSubmission(
  "Hi Sam, I saw your group opened a new location this spring. Growing that fast usually strains the front desk. Would a short call next week be worth your time?"
);
const OPENING_QUOTE = "opened a new location";

// ── A fake judge and note writer ───

const LEVELS: readonly CheckLevel[] = ["yes", "partly", "no"];

/** A judge reply covering the gate and every AI check: levels in turn (yes, partly, no), each yes or partly quoting `quote`. */
function judgeReply(rubric: Rubric, quote: string, gate: CheckLevel = "yes"): string {
  const checks = aiChecksOf(rubric).map((check, index) => {
    const level = LEVELS[index % LEVELS.length] ?? "no";
    return { id: check.id, level, quote: level === "no" ? "" : quote };
  });
  return JSON.stringify({ checks: [{ id: GATE_CHECK_ID, level: gate, quote: "" }, ...checks] });
}

type CreateCall = (request: Record<string, unknown>) => Promise<{ choices: Array<{ message: { content: string } }> }>;

/** A fake client whose create() answers from the queue, and the requests it was sent. */
function fakeOpenAi(answers: string[]): { client: OpenAI; requests: () => unknown[] } {
  const create = vi.fn<CreateCall>(async () => ({ choices: [{ message: { content: answers.shift() ?? "" } }] }));
  return {
    client: { chat: { completions: { create } } } as unknown as OpenAI,
    requests: () => create.mock.calls.map((call) => call[0]),
  };
}

/** The record and the requests of one graded submission (the judge's reply, then a note the code check refuses). */
async function gradeWithFake(rubric: Rubric, submission: Submission, quote: string): Promise<{ record: unknown; requests: unknown[] }> {
  const openai = fakeOpenAi([judgeReply(rubric, quote), "Good work on this."]);
  const record = await gradeSubmission({ rubric, submission, openai: openai.client, now: NOW });
  return { record, requests: openai.requests() };
}

// ── Pinned hashes (from the engine before the transcript additions) ───

const PINNED = {
  icpJudgeMessages: "fb189ffa510ec31fe9909ac6a4bbaf5b24729c4dc266e2ebbd98ddb318df7ecd",
  icpJudgeSchema: "3e63a2e2d951b6ce21c4a30f320f5c57211d75e8d7f3dd2975410b37546c665e",
  icpGradedRecord: "9143827734269d820fe0a68e233cfbb4a9dddd02b778bb6585f6caee7b421d4a",
  icpRequests: "efd71f3ffd61b11f55f9cd24aecb08c8d46e414803dbff1b1f5f51e1410c083c",
  icpPendingRecord: "86ee5e9e25169ae8629d2f593a7f7c8e6011569455a2bb87ec023b9a2075925a",
  icpNotAnAttemptRecord: "876cb3aa6ef8d8167105d4d6407fb9f500c9f8f0872b523136c7b5374323e7db",
  openingJudgeMessages: "315e0ae6d06631c0b2d65836c689400be47019d05338ea481876e3b7d00ed447",
  openingJudgeSchema: "ef903c3b9042abf80cb5c7e6b316a23bb738d892db60ae0665e04d74c9d58a19",
  openingGradedRecord: "6c097b2dd734b384febecc653d6d6c75388ae668c80b30b1aad8e40befa36a62",
  openingRequests: "f6aa0ac76dd2cae9f307c017e2014f0507e1a3e00c1973aedc72a1fdfbdff870",
  openingPendingRecord: "071fc46af99e82285009cdb7ba4f8caef810ccb91b25017c16a5dd61b95e2cac",
  openingTooShortRecord: "a0a797b9ea8b7f8a1bf154eb41d2f2c8fa301fc005ed1691a752cd4b776eff90",
} as const;

describe("Prospecting scoring is byte for byte what it was before the transcript additions", () => {
  it("the ICP: the judge's messages and schema, the requests sent, and the graded, pending and not-an-attempt records", async () => {
    const cleaned = cleanSubmission(ICP_SUBMISSION);
    const graded = await gradeWithFake(TEMPO_ICP_RUBRIC, ICP_SUBMISSION, ICP_QUOTE);
    const pending = await gradeSubmission({ rubric: TEMPO_ICP_RUBRIC, submission: ICP_SUBMISSION, openai: null, now: NOW });
    const refused = fakeOpenAi([judgeReply(TEMPO_ICP_RUBRIC, ICP_QUOTE, "no")]);
    const notAnAttempt = await gradeSubmission({ rubric: TEMPO_ICP_RUBRIC, submission: ICP_SUBMISSION, openai: refused.client, now: NOW });
    expect({
      icpJudgeMessages: sha256(buildJudgeMessages(TEMPO_ICP_RUBRIC, cleaned)),
      icpJudgeSchema: sha256(buildJudgeSchema(TEMPO_ICP_RUBRIC)),
      icpGradedRecord: sha256(graded.record),
      icpRequests: sha256(graded.requests),
      icpPendingRecord: sha256(pending),
      icpNotAnAttemptRecord: sha256(notAnAttempt),
    }).toEqual({
      icpJudgeMessages: PINNED.icpJudgeMessages,
      icpJudgeSchema: PINNED.icpJudgeSchema,
      icpGradedRecord: PINNED.icpGradedRecord,
      icpRequests: PINNED.icpRequests,
      icpPendingRecord: PINNED.icpPendingRecord,
      icpNotAnAttemptRecord: PINNED.icpNotAnAttemptRecord,
    });
  });

  it("the opening message: the same, and a message too short for the gate (0 in code, no model call)", async () => {
    const cleaned = cleanSubmission(OPENING_SUBMISSION);
    const graded = await gradeWithFake(OPENING_RUBRIC, OPENING_SUBMISSION, OPENING_QUOTE);
    const pending = await gradeSubmission({ rubric: OPENING_RUBRIC, submission: OPENING_SUBMISSION, openai: null, now: NOW });
    const tooShort = await gradeSubmission({
      rubric: OPENING_RUBRIC,
      submission: buildTempoOpeningSubmission("Hi Sam, call me."),
      openai: null,
      now: NOW,
    });
    expect({
      openingJudgeMessages: sha256(buildJudgeMessages(OPENING_RUBRIC, cleaned)),
      openingJudgeSchema: sha256(buildJudgeSchema(OPENING_RUBRIC)),
      openingGradedRecord: sha256(graded.record),
      openingRequests: sha256(graded.requests),
      openingPendingRecord: sha256(pending),
      openingTooShortRecord: sha256(tooShort),
    }).toEqual({
      openingJudgeMessages: PINNED.openingJudgeMessages,
      openingJudgeSchema: PINNED.openingJudgeSchema,
      openingGradedRecord: PINNED.openingGradedRecord,
      openingRequests: PINNED.openingRequests,
      openingPendingRecord: PINNED.openingPendingRecord,
      openingTooShortRecord: PINNED.openingTooShortRecord,
    });
  });
});
