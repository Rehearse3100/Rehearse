/**
 * call-place-route.test.ts
 * POST and DELETE /api/student/call-place (app/api/student/call-place/route.ts), a
 * student's place in the waiting line for live calls. POST is the claim, the poll and the
 * heartbeat: signed out is 401, a bad body is 400, an attempt that isn't the student's
 * own is 404, and the answer is only the student's own status (with their number in line
 * while waiting). Nothing else about the line is ever in an answer: not the limit, not a
 * count of calls, not a database error. The route is not behind the tester flag. DELETE
 * gives the place back for the tab's key. Joins are capped per hour and day and the
 * page's own checks per minute (429 past either; lib/server/action-limits.ts), so nobody
 * can re-join for ever or hammer the line. Sign-in, the waiting line
 * (lib/server/call-places.ts) and the limiter are mocked; nothing leaves the machine.
 */

import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, POST } from "@/app/api/student/call-place/route";

const ATTEMPT_ID = "0a1b2c3d-1111-4222-8333-444455556666";
const HOLDER = "5f0c1d2e3a4b5c6d7e8f9a0b1c2d3e4f";

const state = vi.hoisted(() => ({
  auth: vi.fn(),
  claim: vi.fn(),
  release: vi.fn(),
  /** The rate limiter (lib/server/action-limits.ts). */
  takeAction: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({ requireStudentApi: state.auth }));

vi.mock("@/lib/server/call-places", () => ({ claimCallPlace: state.claim, releaseCallPlace: state.release }));

vi.mock("@/lib/server/action-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/action-limits")>()),
  takeAction: state.takeAction,
}));

function request(method: "POST" | "DELETE", body: unknown): Request {
  return new Request("http://x/api/student/call-place", {
    method,
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const GOOD_CLAIM = { attemptId: ATTEMPT_ID, stage: "discovery", holder: HOLDER, isReady: true, isJoin: true };
const claim = (changes: Record<string, unknown> = {}): Promise<Response> => POST(request("POST", { ...GOOD_CLAIM, ...changes }));
const giveBack = (body: unknown = { holder: HOLDER }): Promise<Response> => DELETE(request("DELETE", body));

const signedOut = (): { ok: false; response: NextResponse } => ({
  ok: false,
  response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
});

let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  state.auth.mockReset();
  state.auth.mockResolvedValue({ ok: true, session: { studentId: "student-1" } });
  state.claim.mockReset();
  state.claim.mockResolvedValue({ status: "active" });
  state.release.mockReset();
  state.release.mockResolvedValue(undefined);
  state.takeAction.mockReset();
  state.takeAction.mockResolvedValue({ ok: true });
  // The tester flag is off here; the route is the same with it on (every student uses it).
  vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "");
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  errorLog.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/student/call-place", () => {
  it("401 signed out, before the line is asked anything", async () => {
    state.auth.mockResolvedValueOnce(signedOut());
    const res = await claim();
    expect(res.status).toBe(401);
    expect(state.claim).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ["a body that isn't JSON", "not json"],
    ["a JSON list", [GOOD_CLAIM]],
    ["no attempt", { ...GOOD_CLAIM, attemptId: undefined }],
    ["an attempt id that isn't an id", { ...GOOD_CLAIM, attemptId: "attempt-1" }],
    ["a stage that isn't a call stage", { ...GOOD_CLAIM, stage: "presentation" }],
    ["no stage", { ...GOOD_CLAIM, stage: undefined }],
    ["no tab key", { ...GOOD_CLAIM, holder: undefined }],
    ["a tab key that is too short", { ...GOOD_CLAIM, holder: "short" }],
    ["a tab key with other characters", { ...GOOD_CLAIM, holder: "0123456789abcdef; DROP" }],
    ["a tab key that is too long", { ...GOOD_CLAIM, holder: "a".repeat(65) }],
    ["isReady that isn't true or false", { ...GOOD_CLAIM, isReady: "yes" }],
    ["no isJoin", { ...GOOD_CLAIM, isJoin: undefined }],
  ])("400 for %s, and the line is not asked", async (_name, body) => {
    const res = await POST(request("POST", body));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid request." });
    expect(state.claim).not.toHaveBeenCalled();
  });

  it("claims for the signed-in student, with exactly what the page sent", async () => {
    await claim({ attemptId: ` ${ATTEMPT_ID} `, stage: "objections", isReady: false, isJoin: false });
    expect(state.claim.mock.calls).toEqual([
      [{ studentId: "student-1", attemptId: ATTEMPT_ID, stage: "objections", holder: HOLDER, isReady: false, isJoin: false }],
    ]);
  });

  it("a student id in the body is ignored: the place is always the signed-in student's", async () => {
    await claim({ studentId: "someone-else" });
    expect(state.claim.mock.calls[0]?.[0]).toMatchObject({ studentId: "student-1" });
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["a place", { status: "active" }, { status: "active" }],
    ["in line", { status: "waiting", position: 3 }, { status: "waiting", position: 3 }],
    ["another tab or device", { status: "elsewhere" }, { status: "elsewhere" }],
  ])("%s: 200 with the student's own status and nothing more", async (_name, answer, body) => {
    // Whatever else the helper might carry, only the status and the number go out.
    state.claim.mockResolvedValue({ ...answer, limit: 15, inCall: 15, line: "live" });
    const res = await claim();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
  });

  it("the attempt isn't the student's own: 404", async () => {
    state.claim.mockResolvedValue({ status: "refused" });
    const res = await claim();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Attempt not found." });
  });

  it("the line cannot be checked (a database error, a line with no limit): a generic 500, the details in the log only", async () => {
    state.claim.mockRejectedValue(new Error('claim_call_place failed: call line "live" has no limit'));
    const res = await claim();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Could not check the call line." });
    for (const leaked of ["limit", "live", "claim_call_place"]) {
      expect(text, leaked).not.toContain(leaked);
    }
    expect(errorLog).toHaveBeenCalled();
  });

  it("is open with the tester flag off and on: it is not a tester route", async () => {
    for (const flag of ["", "false", "true"]) {
      vi.stubEnv("TEMPO_TEST_BYPASS_GATES", flag);
      expect((await claim()).status, flag).toBe(200);
    }
    expect(state.claim).toHaveBeenCalledTimes(3);
  });
});

describe("DELETE /api/student/call-place", () => {
  it("gives the signed-in student's place back for that tab's key", async () => {
    const res = await giveBack();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(state.release.mock.calls).toEqual([[{ studentId: "student-1", holder: HOLDER }]]);
  });

  it("401 signed out; 400 without a usable tab key", async () => {
    state.auth.mockResolvedValueOnce(signedOut());
    expect((await giveBack()).status).toBe(401);
    for (const body of [{}, { holder: "short" }, "not json", [HOLDER]]) {
      const res = await giveBack(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid request." });
    }
    expect(state.release).not.toHaveBeenCalled();
  });

  it("a database error: a generic 500, none of its text", async () => {
    state.release.mockRejectedValue(new Error("releasing the call place failed: secret internal detail"));
    const res = await giveBack();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Could not leave the call line." });
    expect(text).not.toContain("secret");
  });
});

describe("POST /api/student/call-place: joins and checks are capped", () => {
  const refused = (error: string): { ok: false; response: Response } => ({
    ok: false,
    response: new Response(JSON.stringify({ error, retryAfterSeconds: 240 }), { status: 429, headers: { "Retry-After": "240" } }),
  });

  it("a Join is counted as a join, a later check as a check, each for the signed-in student and before the claim", async () => {
    await claim({ isJoin: true });
    await claim({ isJoin: false });
    expect(state.takeAction.mock.calls).toEqual([
      ["student:student-1", "call_join"],
      ["student:student-1", "call_line_check"],
    ]);
    expect(state.takeAction.mock.invocationCallOrder[0]).toBeLessThan(state.claim.mock.invocationCallOrder[0] as number);
  });

  it("one Join too many: 429 with the limiter's sentence and wait, and no place is claimed", async () => {
    state.takeAction.mockResolvedValue(refused("You've done this a lot in the last hour. Please try again in a little while."));
    const res = await claim({ isJoin: true });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("240");
    expect(await res.json()).toEqual({ error: "You've done this a lot in the last hour. Please try again in a little while.", retryAfterSeconds: 240 });
    expect(state.claim).not.toHaveBeenCalled();
  });

  it("checks sent too fast: 429, and the line's one-at-a-time claim is not run", async () => {
    state.takeAction.mockResolvedValue(refused("You're going a bit fast. Please wait a moment and try again."));
    expect((await claim({ isJoin: false })).status).toBe(429);
    expect(state.claim).not.toHaveBeenCalled();
  });

  it("signed out or a bad body: the limiter is never asked; giving a place back is never capped", async () => {
    state.auth.mockResolvedValueOnce(signedOut());
    expect((await claim()).status).toBe(401);
    expect((await claim({ holder: "short" })).status).toBe(400);
    expect((await giveBack()).status).toBe(200);
    expect(state.takeAction).not.toHaveBeenCalled();
  });
});
