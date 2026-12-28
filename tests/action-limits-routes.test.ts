/**
 * action-limits-routes.test.ts
 * The rate limiter at each route (lib/server/action-limits.ts): every route that reaches a
 * paid service, writes graded work or could be looped asks the helper once, with the
 * signed-in student (or, for sign-up, the client's address) and its own action; when the
 * helper refuses, the route answers with the helper's 429 and nothing paid is asked and
 * nothing is written. A signed-out request never reaches the helper. (The call routes'
 * caps ride inside their place check and are covered by their own route tests;
 * complete-stage's are in tests/prospecting-score.test.ts.)
 * The two tester routes under app/tester/ai-call/api have their own file
 * (tests/tester-ai-call-routes.test.ts), so that page stays removable.
 * Sign-in, the database, the models and fetch are stand-ins; nothing leaves the machine.
 */

import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as chatRoute } from "@/app/api/chat/route";
import { POST as callNotesRoute } from "@/app/api/student/call-notes/route";
import { POST as selectLeadRoute } from "@/app/api/student/crm-leads/[leadId]/select/route";
import { POST as dataRoomChatRoute } from "@/app/api/student/data-room-chat/route";
import { POST as gradeBadgesRoute } from "@/app/api/student/grade-badges/route";
import { POST as icpCheckRoute } from "@/app/api/student/icp-check/route";
import { POST as joinClassRoute } from "@/app/api/student/join-class/route";
import { POST as researchChatRoute } from "@/app/api/student/prospect-research-chat/route";
import { POST as registerRoute } from "@/app/api/student/register/route";
import { POST as restartRoute } from "@/app/api/student/simulation/restart/route";
import { DEFAULT_CLASS_ID, TEMPO_SIMULATION_ID } from "@/lib/constants";
import { clientIpHash } from "@/lib/student-login-limits";
import { ICP_FORM_FIELD_KEYS } from "@/lib/tempo-prospecting";

// ── Stand-ins ───

const state = vi.hoisted(() => ({
  /** The signed-in student, or null when signed out. */
  student: { studentId: "student-1" } as { studentId: string } | null,
  takeAction: vi.fn(),
  modelCall: vi.fn(),
  moderation: vi.fn(),
  hashPassword: vi.fn(),
  /** Every write a route sent to the database. */
  writes: [] as Array<{ table: string; op: string }>,
}));

vi.mock("@/lib/api-auth", () => ({
  requireStudentApi: async () =>
    state.student
      ? { ok: true, session: state.student }
      : { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) },
}));

vi.mock("@/lib/student-session", () => ({
  getStudentSession: async () => state.student,
  createStudentSession: vi.fn(async () => undefined),
}));

vi.mock("@/lib/server/action-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/action-limits")>()),
  takeAction: state.takeAction,
}));

vi.mock("@/lib/password", () => ({ hashPassword: state.hashPassword, verifyPassword: vi.fn(async () => false) }));

vi.mock("@/lib/revalidate-student-progress", () => ({ revalidateStudentAttemptSurfaces: vi.fn() }));

vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: state.modelCall } };
    moderations = { create: state.moderation };
  },
}));

const ATTEMPT = {
  id: "attempt-1",
  student_id: "student-1",
  simulation_id: TEMPO_SIMULATION_ID,
  class_id: DEFAULT_CLASS_ID,
  status: "in_progress",
  stage_data: {},
  simulations: { title: "Tempo" },
};

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from(table: string) {
      const answer = {
        data: table === "attempts" ? ATTEMPT : table === "students" ? { id: "student-1" } : table === "crm_leads" ? { id: "lead-1", attempt_id: "attempt-1", status: "new" } : null,
        error: null,
      };
      const write = (op: string) => (): unknown => {
        state.writes.push({ table, op });
        return builder;
      };
      const builder: Record<string, unknown> = {
        select: (): unknown => builder,
        eq: (): unknown => builder,
        insert: write("insert"),
        update: write("update"),
        upsert: write("upsert"),
        delete: write("delete"),
        maybeSingle: async () => answer,
        single: async () => answer,
        then: (resolve: (value: unknown) => unknown): unknown => Promise.resolve(answer).then(resolve),
      };
      return builder;
    },
  }),
}));

const fetchMock = vi.fn();

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://x${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** A complete customer profile, as the review route accepts it. */
const ICP_FIELDS = Object.fromEntries(
  ICP_FORM_FIELD_KEYS.map((key) => [
    key,
    key === "icpSizeMinLocations" ? "5" : key === "icpSizeMaxLocations" ? "20" : "Multi-site dental groups that are growing quickly and hiring.",
  ])
);

const CLIENT_ADDRESS = "203.0.113.9";
const REGISTER_REQUEST = (): Request =>
  post("/api/student/register", { username: "sam_1", displayName: "Sam", password: "long-enough" }, { "x-forwarded-for": CLIENT_ADDRESS });

type RouteCase = {
  name: string;
  action: string;
  /** Who the route counts: the signed-in student unless said otherwise. */
  subject?: () => string;
  call: () => Promise<Response>;
};

const ROUTES: RouteCase[] = [
  { name: "POST /api/chat", action: "chat_message", call: () => chatRoute(post("/api/chat", { attemptId: "attempt-1", persona: "tempo_negotiation_a", messages: [], newMessage: "Hi." })) },
  {
    name: "POST prospect-research-chat",
    action: "research_message",
    call: () => researchChatRoute(post("/api/student/prospect-research-chat", { attemptId: "attempt-1", companyId: "company-1", messages: [], newMessage: "Hi." })),
  },
  {
    name: "POST data-room-chat",
    action: "data_room_message",
    call: () => dataRoomChatRoute(post("/api/student/data-room-chat", { attemptId: "attempt-1", newMessage: "Who runs operations?", scope: { mode: "all" }, history: [] })),
  },
  { name: "POST icp-check", action: "icp_review", call: () => icpCheckRoute(post("/api/student/icp-check", { attemptId: "attempt-1", fields: ICP_FIELDS })) },
  { name: "POST grade-badges", action: "badge_grading", call: () => gradeBadgesRoute(post("/api/student/grade-badges", { attemptId: "attempt-1", stage: "presentation" })) },
  { name: "POST call-notes", action: "call_notes", call: () => callNotesRoute(post("/api/student/call-notes", { attemptId: "attempt-1", stage: "discovery" })) },
  {
    name: "POST crm-leads/[leadId]/select",
    action: "lead_select",
    call: () => selectLeadRoute(post("/api/student/crm-leads/lead-1/select", {}), { params: Promise.resolve({ leadId: "lead-1" }) }),
  },
  {
    name: "POST simulation/restart",
    action: "restart",
    call: () => restartRoute(post("/api/student/simulation/restart", { attemptId: "attempt-1", simulationId: TEMPO_SIMULATION_ID, classId: DEFAULT_CLASS_ID })),
  },
  { name: "POST join-class", action: "class_join", call: () => joinClassRoute(post("/api/student/join-class", { joinCode: "ABC123" })) },
];

/** The helper's refusal, as the real one builds it. */
async function refusal(action: string, windowSeconds = 60): Promise<{ ok: false; response: Response }> {
  const limits = await vi.importActual<typeof import("@/lib/server/action-limits")>("@/lib/server/action-limits");
  return {
    ok: false,
    response: limits.limitedResponse(action as Parameters<typeof limits.limitedResponse>[0], { retryAfterSeconds: 21, windowSeconds }),
  };
}

beforeEach(() => {
  state.student = { studentId: "student-1" };
  state.writes = [];
  state.takeAction.mockReset();
  state.takeAction.mockResolvedValue({ ok: true });
  state.modelCall.mockReset();
  state.modelCall.mockRejectedValue(new Error("no model calls expected"));
  state.moderation.mockReset();
  state.moderation.mockResolvedValue({ results: [{ flagged: false, categories: {} }] });
  state.hashPassword.mockReset();
  state.hashPassword.mockResolvedValue("not-a-real-hash");
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── Every capped route ───

describe.each(ROUTES)("$name", ({ action, call }) => {
  it(`asks the limiter once, for the signed-in student, as "${action}"`, async () => {
    await call();
    expect(state.takeAction.mock.calls).toEqual([["student:student-1", action]]);
  });

  it("refused: the limiter's 429, the sentence and the wait; no model is asked and nothing is written", async () => {
    state.takeAction.mockResolvedValue(await refusal(action));
    const res = await call();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("21");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "You're going a bit fast. Please wait a moment and try again.", retryAfterSeconds: 21 });
    // Nothing about the cap or the action reaches the browser.
    expect(text).not.toContain(action);
    expect(state.modelCall).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.writes).toEqual([]);
  });

  it("signed out: 401, and the limiter is never asked", async () => {
    state.student = null;
    expect((await call()).status).toBe(401);
    expect(state.takeAction).not.toHaveBeenCalled();
  });
});

// ── Sign-up: counted per client address ───

describe("POST register", () => {
  it("asks the limiter for the client's address (its hash, never the address), before anything else", async () => {
    state.takeAction.mockResolvedValue(await refusal("sign_up", 3_600));
    const res = await registerRoute(REGISTER_REQUEST());
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "You've done this a lot in the last hour. Please try again in a little while.", retryAfterSeconds: 21 });
    const hash = clientIpHash(REGISTER_REQUEST());
    expect(state.takeAction.mock.calls).toEqual([[`address:${hash}`, "sign_up"]]);
    expect(String(state.takeAction.mock.calls[0]?.[0])).not.toContain(CLIENT_ADDRESS);
    // No account work at all: nothing read, nothing hashed, nothing written.
    expect(state.hashPassword).not.toHaveBeenCalled();
    expect(state.writes).toEqual([]);
  });

  it("a request with no address is not counted (as with the login limits)", async () => {
    await registerRoute(post("/api/student/register", { username: "sam_1", displayName: "Sam", password: "long-enough" }));
    expect(state.takeAction).not.toHaveBeenCalled();
  });

  it("a request that fails its own checks is refused before the limiter is asked", async () => {
    const res = await registerRoute(post("/api/student/register", { username: "x", displayName: "Sam", password: "long-enough" }, { "x-forwarded-for": CLIENT_ADDRESS }));
    expect(res.status).toBe(400);
    expect(state.takeAction).not.toHaveBeenCalled();
  });
});

// ── The detail of an error stays on the server ───

describe("errors that used to name a setting or carry the database's text", () => {
  it.each<[string, () => Promise<Response>, string]>([
    ["POST /api/chat", ROUTES[0].call, "Failed to generate response"],
    ["POST prospect-research-chat", ROUTES[1].call, "Could not generate a research response."],
  ])("%s with the model's key missing: a generic sentence, the detail in the log only", async (_name, call, sentence) => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const res = await call();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: sentence });
    expect(text).not.toMatch(/OPENAI|API_KEY|configured/);
    expect(console.error).toHaveBeenCalled();
  });
});
