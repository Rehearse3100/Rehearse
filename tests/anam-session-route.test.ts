/**
 * anam-session-route.test.ts
 * POST /api/student/anam-session (app/api/student/anam-session/route.ts): when Supabase or
 * Anam fails, the browser gets a generic message and none of their text; the details are
 * logged on the server. A good request still returns { sessionToken, avatarId }. A Tempo
 * session sends maxSessionLengthSeconds (1,140 s) and the voice detection options; a
 * legacy simulation's session sends neither. Without a place in the waiting line for
 * live calls, or with no session start left on it (a Join allows only a few), the route
 * answers 409 and asks Anam for nothing; the start is counted once Anam has given a token,
 * and a token that is not counted is not handed out. Sign-in,
 * the database, the waiting line (lib/server/call-places.ts) and Anam's token endpoint
 * (fetch) are mocked; nothing leaves the machine.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/student/anam-session/route";
import { TEMPO_SIMULATION_ID } from "@/lib/constants";

const state = vi.hoisted(() => ({
  auth: vi.fn(),
  attempt: null as Record<string, unknown> | null,
  simulation: null as Record<string, unknown> | null,
  simulationError: null as Record<string, unknown> | null,
}));

vi.mock("@/lib/api-auth", () => ({ requireStudentApi: state.auth }));

/**
 * The waiting line's check for a route that starts a session: `mayStart` (true: the student
 * holds a place with a session start left) is asked before Anam, `count` after it gave a token.
 */
const place = vi.hoisted(() => ({ mayStart: vi.fn(), count: vi.fn() }));
vi.mock("@/lib/server/call-places", () => ({
  mayStartCallSession: place.mayStart,
  countCallSessionStart: place.count,
}));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from(table: string) {
      const builder = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: async () =>
          table === "attempts"
            ? { data: state.attempt, error: null }
            : { data: state.simulation, error: state.simulationError },
      };
      return builder;
    },
  }),
}));

const fetchMock = vi.fn();

function request(body: unknown): Request {
  return new Request("http://x/api/student/anam-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const session = (): Promise<Response> => POST(request({ attemptId: "attempt-1", stage: "discovery" }));

/** The personaConfig the route sent to Anam's token endpoint (the one fetch call). */
function sentPersonaConfig(): Record<string, unknown> {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
  const body = JSON.parse(String(init?.body ?? "{}")) as { personaConfig?: Record<string, unknown> };
  return body.personaConfig ?? {};
}

beforeEach(() => {
  state.auth.mockReset();
  state.auth.mockResolvedValue({ ok: true, session: { studentId: "student-1" } });
  state.attempt = { id: "attempt-1", simulation_id: TEMPO_SIMULATION_ID };
  state.simulation = {
    id: TEMPO_SIMULATION_ID,
    anam_avatar_ids: { discovery: "avatar-1" },
    anam_voice_ids: { discovery: "voice-1" },
  };
  state.simulationError = null;
  place.mayStart.mockReset();
  place.mayStart.mockResolvedValue(true);
  place.count.mockReset();
  place.count.mockResolvedValue(true);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ sessionToken: "token-1" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("ANAM_API_KEY", "test-key");
  // Silenced, and cleared so each test sees only its own log lines.
  vi.spyOn(console, "error").mockImplementation(() => undefined).mockClear();
});

describe("POST /api/student/anam-session", () => {
  it("success: the session token and the avatar id", async () => {
    const res = await session();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessionToken: "token-1", avatarId: "avatar-1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["discovery", "objections"])(
    "a Tempo %s session: personaConfig sends maxSessionLengthSeconds (the backstop plus 60 s) and the voice detection options",
    async (stage) => {
      state.simulation = {
        id: TEMPO_SIMULATION_ID,
        anam_avatar_ids: { discovery: "avatar-1", objections: "avatar-2" },
        anam_voice_ids: { discovery: "voice-1", objections: "voice-2" },
      };
      const res = await POST(request({ attemptId: "attempt-1", stage }));
      expect(res.status).toBe(200);
      const sentBody = sentPersonaConfig();
      expect(sentBody.maxSessionLengthSeconds).toBe(1140);
      expect(sentBody.voiceDetectionOptions).toEqual({ speechEnhancementLevel: 1, silenceBeforeSessionEndSeconds: 180 });
    }
  );

  it("a legacy (non-Tempo) simulation's session: personaConfig keeps Anam's defaults", async () => {
    state.attempt = { id: "attempt-1", simulation_id: "legacy-simulation" };
    state.simulation = { ...state.simulation, id: "legacy-simulation" };
    const res = await session();
    expect(res.status).toBe(200);
    const sentBody = sentPersonaConfig();
    expect(sentBody).not.toHaveProperty("maxSessionLengthSeconds");
    expect(sentBody).not.toHaveProperty("voiceDetectionOptions");
  });

  it.each([
    ["a Supabase error", { message: "secret internal detail", code: "XX000" }],
    ["a missing-column error (it used to name the columns and the setup file)", { message: "column anam_avatar_ids does not exist: secret" }],
  ])("the simulation lookup fails with %s: a generic 500, logged on the server", async (_name, error) => {
    state.simulationError = error;
    const res = await session();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Could not load the simulation." });
    for (const leaked of ["secret", "anam_avatar_ids", "FULL-SETUP"]) {
      expect(text, leaked).not.toContain(leaked);
    }
    expect(console.error).toHaveBeenCalledWith("[anam-session] simulation lookup failed:", error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a JSON message", JSON.stringify({ message: "secret internal detail" })],
    ["a JSON error", JSON.stringify({ error: "secret internal detail" })],
    ["plain text", "secret internal detail"],
  ])("Anam refuses the token with %s: a generic 502, the detail logged on the server", async (_name, body) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 401 }));
    const res = await session();
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Could not create Anam session." });
    expect(text).not.toContain("secret");
    expect(console.error).toHaveBeenCalledWith("[anam-session] Anam token failure:", 401, "secret internal detail");
  });
});

describe("POST /api/student/anam-session: the place in the waiting line", () => {
  it("409 without a place (or with no session start left on it), and Anam is never asked", async () => {
    place.mayStart.mockResolvedValue(false);
    const res = await session();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Your place in the call line has ended. Please join again." });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["discovery", "objections"])(
    "the %s place is asked for a session start before Anam is asked, and the start is counted once Anam has given a token",
    async (stage) => {
      state.simulation = {
        id: TEMPO_SIMULATION_ID,
        anam_avatar_ids: { discovery: "avatar-1", objections: "avatar-2" },
        anam_voice_ids: { discovery: "voice-1", objections: "voice-2" },
      };
      const res = await POST(request({ attemptId: " attempt-1 ", stage }));
      expect(res.status).toBe(200);
      const owner = { studentId: "student-1", attemptId: "attempt-1", stage };
      expect(place.mayStart.mock.calls).toEqual([[owner]]);
      expect(place.count.mock.calls).toEqual([[owner]]);
      const tokenCall = fetchMock.mock.invocationCallOrder[0] as number;
      expect(place.mayStart.mock.invocationCallOrder[0]).toBeLessThan(tokenCall);
      expect(place.count.mock.invocationCallOrder[0]).toBeGreaterThan(tokenCall);
    }
  );

  it("someone else's attempt is 404 as before: no place is asked for or refreshed", async () => {
    state.attempt = null;
    place.mayStart.mockResolvedValue(false);
    const res = await session();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Attempt not found." });
    expect(place.mayStart).not.toHaveBeenCalled();
    expect(place.count).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/student/anam-session: session starts per Join", () => {
  it("the last start was taken by a request sent at the same moment: 409, and the token is not handed out", async () => {
    place.count.mockResolvedValue(false);
    const res = await session();
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Your place in the call line has ended. Please join again." });
    expect(text).not.toContain("token-1");
  });

  it("Anam refusing, or giving no token: nothing is counted", async () => {
    fetchMock.mockResolvedValueOnce(new Response("no", { status: 401 }));
    expect((await session()).status).toBe(502);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
    expect((await session()).status).toBe(502);
    expect(place.count).not.toHaveBeenCalled();
  });
});
