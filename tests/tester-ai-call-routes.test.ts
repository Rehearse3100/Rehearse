/**
 * tester-ai-call-routes.test.ts
 * The tester page's two routes, POST /tester/ai-call/api/chat and POST
 * /tester/ai-call/api/session. The tester flag is on in the live deployment too, so the
 * live site serves them: both need a signed-in student (401 otherwise) after the flag
 * check (404 with it off), and both are rate-limited per student through the same helper
 * as every other route (lib/server/action-limits.ts): refused is 429, and no model and no
 * vendor is asked. Signed in and under the cap, each works as it did.
 * This is the one file outside app/tester/ that imports from it
 * (tests/tester-ai-call-isolation.test.ts allows exactly this file): delete it with the page.
 * Sign-in, the limiter, the call brain and fetch are stand-ins; nothing leaves the machine.
 */

import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as testerChatRoute } from "@/app/tester/ai-call/api/chat/route";
import { POST as testerSessionRoute } from "@/app/tester/ai-call/api/session/route";

const state = vi.hoisted(() => ({
  /** The signed-in student, or null when signed out. */
  student: { studentId: "student-1" } as { studentId: string } | null,
  takeAction: vi.fn(),
  runCallTurn: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  requireStudentApi: async () =>
    state.student
      ? { ok: true, session: state.student }
      : { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) },
}));

vi.mock("@/lib/server/action-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/action-limits")>()),
  takeAction: state.takeAction,
}));

vi.mock("@/lib/server/call-brain", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/call-brain")>()),
  runCallTurn: state.runCallTurn,
}));

vi.mock("openai", () => ({ default: class {} }));

const fetchMock = vi.fn();

function post(path: string, body: unknown): Request {
  return new Request(`http://x${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const TURN = { persona: "tempo_discovery", messages: [], newMessage: "Hi Dana.", callSeconds: 5, silenceSeconds: 0 };
const chat = (): Promise<Response> => testerChatRoute(post("/tester/ai-call/api/chat", TURN));
const session = (): Promise<Response> => testerSessionRoute(post("/tester/ai-call/api/session", { stage: "discovery" }));
const CASES: Array<[string, string, () => Promise<Response>]> = [
  ["chat", "test_call_turn", chat],
  ["session", "test_call_session", session],
];

/** The helper's refusal, as the real one builds it. */
async function refusal(action: string): Promise<{ ok: false; response: Response }> {
  const limits = await vi.importActual<typeof import("@/lib/server/action-limits")>("@/lib/server/action-limits");
  return {
    ok: false,
    response: limits.limitedResponse(action as Parameters<typeof limits.limitedResponse>[0], { retryAfterSeconds: 21, windowSeconds: 60 }),
  };
}

beforeEach(() => {
  state.student = { studentId: "student-1" };
  state.takeAction.mockReset();
  state.takeAction.mockResolvedValue({ ok: true });
  state.runCallTurn.mockReset();
  state.runCallTurn.mockResolvedValue({ reply: "Hello.", endCall: false, endReason: null, label: null });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "true");
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("ANAM_API_KEY", "test-key");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://database.example");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-key");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the tester routes need a signed-in student and are capped", () => {
  it.each(CASES)("%s: with the flag off it is still 404, before the sign-in or the limiter is looked at", async (_name, _action, call) => {
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "false");
    state.student = null;
    expect((await call()).status).toBe(404);
    expect(state.takeAction).not.toHaveBeenCalled();
  });

  it.each(CASES)("%s: signed out is 401; no model, no vendor and no counter is touched", async (_name, _action, call) => {
    state.student = null;
    const res = await call();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(state.takeAction).not.toHaveBeenCalled();
    expect(state.runCallTurn).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(CASES)("%s: asks the limiter for the signed-in student as %s; refused is 429 and nothing is asked of a model or a vendor", async (_name, action, call) => {
    state.takeAction.mockResolvedValue(await refusal(action));
    const res = await call();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "You're going a bit fast. Please wait a moment and try again.", retryAfterSeconds: 21 });
    // With the flag on, the counts are kept apart from a server without it.
    expect(state.takeAction.mock.calls).toEqual([["test:student:student-1", action]]);
    expect(state.runCallTurn).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("chat: signed in and under the cap, the turn runs as before", async () => {
    const res = await chat();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reply: "Hello." });
    expect(state.runCallTurn).toHaveBeenCalledTimes(1);
  });

  it("session: signed in and under the cap, the token is asked for as before", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify([{ anam_avatar_ids: { discovery: "avatar-1" }, anam_voice_ids: { discovery: "voice-1" } }]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ sessionToken: "token-1" }), { status: 200 }));
    const res = await session();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessionToken: "token-1", avatarId: "avatar-1" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("session: a bad stage is refused before the limiter is asked", async () => {
    const res = await testerSessionRoute(post("/tester/ai-call/api/session", { stage: "presentation" }));
    expect(res.status).toBe(400);
    expect(state.takeAction).not.toHaveBeenCalled();
  });
});
