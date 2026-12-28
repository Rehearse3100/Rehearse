/**
 * call-face-session-route.test.ts
 * POST and DELETE /api/student/call-face-session (the Atmee avatar session behind the
 * separate call I/O's face). Both run the shared checks (signed out 401, test bypass off
 * 404, a bad body 400, someone else's attempt 404) before anything reaches Atmee. POST
 * starts an avatar-only session in an Atmee-hosted room with the server's key, the stage's
 * avatar (the attempt's own simulation's, from simulations.call_avatar_ids; a simulation
 * with none for the stage is refused) and the call's hard limit, and returns only the room's address and token; the
 * session id goes into a cookie the page cannot read, and an earlier session that cookie
 * names is ended first. A warming avatar is answered as 503 with the seconds to wait.
 * DELETE ends the cookie's session at Atmee. No key, avatar id or session id is ever in a
 * response body, and Atmee's errors are answered with a generic message. POST needs the
 * student's place in the waiting line for live calls (409 without one, Atmee not asked;
 * the check also refreshes the place) and is rate-limited (429); DELETE never asks for
 * either, so a session can always be ended. A Join allows only a few session starts: POST
 * asks before it asks Atmee and counts once Atmee has started one. Sign-in, the database, the waiting line (lib/server/call-places.ts) and Atmee
 * (fetch) are mocked; nothing leaves the machine.
 */

import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, POST } from "@/app/api/student/call-face-session/route";
import { TEMPO_SIMULATION_ID } from "@/lib/constants";

const ATMEE_KEY = "sk_atmee_secret_key";
const SESSION_ID = "f6567dd8-e069-418e-8893-7d22fcf12459";
const OLD_SESSION_ID = "0a1b2c3d-1111-4222-8333-444455556666";
const START_URL = "https://api.atmanity.us/v1/avatar_sessions";

const state = vi.hoisted(() => ({
  auth: vi.fn(),
  attempt: null as Record<string, unknown> | null,
  queries: [] as Array<{ table: string; eqs: Array<[string, unknown]> }>,
  /** The waiting line's check (true: the student holds a place for the attempt and stage). */
  keepPlace: vi.fn(),
  /** The place's session starts: asked before Atmee, counted after it has started one. */
  mayStart: vi.fn(),
  countStart: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({ requireStudentApi: state.auth }));

vi.mock("@/lib/server/call-places", () => ({
  keepCallPlace: state.keepPlace,
  mayStartCallSession: state.mayStart,
  countCallSessionStart: state.countStart,
}));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from(table: string) {
      const query = { table, eqs: [] as Array<[string, unknown]> };
      state.queries.push(query);
      const builder = {
        select: () => builder,
        eq(column: string, value: unknown) {
          query.eqs.push([column, value]);
          return builder;
        },
        maybeSingle: async () => ({ data: state.attempt, error: null }),
      };
      return builder;
    },
  }),
}));

const fetchMock = vi.fn();

type CallOptions = { body?: unknown; cookie?: string };

function request(method: "POST" | "DELETE", { body, cookie }: CallOptions = {}): Request {
  const payload = body === undefined ? { attemptId: "attempt-1", stage: "discovery" } : body;
  return new Request("http://x/api/student/call-face-session", {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

const start = (options?: CallOptions): Promise<Response> => POST(request("POST", options));
const end = (options?: CallOptions): Promise<Response> => DELETE(request("DELETE", options));

/** Both methods, for the checks they share. */
const METHODS: Array<[string, (options?: CallOptions) => Promise<Response>]> = [
  ["POST", start],
  ["DELETE", end],
];

/** Atmee's answer to a start. */
function started(overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      sessionId: SESSION_ID,
      status: "initializing",
      avatarParticipantIdentity: "atmee-avatar-agent",
      agentIdentity: "agent",
      roomName: "room-1",
      maxDurationSeconds: 1140,
      livekitUrl: "wss://atmee-room.example",
      agentToken: "room-token-1",
      ...overrides,
    }),
    { status: 202 }
  );
}

/** The cookie a browser would send back for this attempt, stage and session. */
const sessionCookie = (sessionId: string, attemptId = "attempt-1", stage = "discovery"): string =>
  `call_face_${stage}=${encodeURIComponent(`${attemptId}:${sessionId}`)}`;

/** The requests the route made to Atmee, in order. */
function atmeeCalls(): Array<{ url: string; init: RequestInit }> {
  return fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init: (init ?? {}) as RequestInit }));
}

/** The attempt as the database returns it, with its own simulation's id maps joined. */
function attemptRow(simulation: unknown): Record<string, unknown> {
  return { id: "attempt-1", simulation_id: TEMPO_SIMULATION_ID, simulations: simulation };
}

/** The simulation's ids for the split call, as stored. */
const SIMULATION_IDS = {
  call_voice_ids: { discovery: "voice-dana", objections: "voice-kim" },
  call_avatar_ids: { discovery: "avatar-dana", objections: "avatar-kim" },
};

let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  state.auth.mockReset();
  state.auth.mockResolvedValue({ ok: true, session: { studentId: "student-1" } });
  state.attempt = attemptRow(SIMULATION_IDS);
  state.queries = [];
  state.keepPlace.mockReset();
  state.keepPlace.mockResolvedValue({ hasPlace: true, refusal: null });
  state.mayStart.mockReset();
  state.mayStart.mockResolvedValue(true);
  state.countStart.mockReset();
  state.countStart.mockResolvedValue(true);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => started());
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "true");
  vi.stubEnv("ATMEE_API_KEY", ATMEE_KEY);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  errorLog.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ── The shared checks ───

describe.each(METHODS)("%s /api/student/call-face-session: the shared checks", (_method, call) => {
  it("401 signed out, before anything is read", async () => {
    state.auth.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    expect((await call({ cookie: sessionCookie(OLD_SESSION_ID) })).status).toBe(401);
    expect(state.queries).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("404 with the test bypass flag off, whatever the request", async () => {
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "false");
    for (const body of [undefined, { stage: "discovery" }, "not json"]) {
      const res = await call({ body, cookie: sessionCookie(OLD_SESSION_ID) });
      expect(res.status).toBe(404);
    }
    expect(state.queries).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("400 for a bad body, 404 for an attempt that isn't the student's own or isn't Tempo's", async () => {
    expect((await call({ body: { attemptId: "attempt-1", stage: "presentation" } })).status).toBe(400);

    state.attempt = null;
    expect((await call({ cookie: sessionCookie(OLD_SESSION_ID) })).status).toBe(404);
    expect(state.queries[0]).toEqual({ table: "attempts", eqs: [["id", "attempt-1"], ["student_id", "student-1"]] });

    state.attempt = { id: "attempt-1", simulation_id: "another-simulation" };
    expect((await call({ cookie: sessionCookie(OLD_SESSION_ID) })).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── The place in the waiting line ───

describe("the place in the waiting line", () => {
  it("POST without a place: 409, Atmee is not asked (an earlier session is not ended either) and no cookie is set", async () => {
    state.keepPlace.mockResolvedValue({ hasPlace: false });
    const res = await start({ cookie: sessionCookie(OLD_SESSION_ID) });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Your place in the call line has ended. Please join again." });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("POST checks (and so refreshes) the place once, for the student, the attempt and the stage", async () => {
    const res = await start({ body: { attemptId: " attempt-1 ", stage: "objections" } });
    expect(res.status).toBe(200);
    expect(state.keepPlace.mock.calls).toEqual([
      [{ studentId: "student-1", attemptId: "attempt-1", stage: "objections" }, "call_face_session"],
    ]);
  });

  it("DELETE never asks for the place: a session is still ended after the place is gone", async () => {
    state.keepPlace.mockResolvedValue({ hasPlace: false });
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ alreadyEnded: false }), { status: 200 }));
    const res = await end({ cookie: sessionCookie(SESSION_ID) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ended: true });
    expect(atmeeCalls()[0]?.url).toBe(`${START_URL}/${SESSION_ID}/end`);
    expect(state.keepPlace).not.toHaveBeenCalled();
    expect(state.mayStart).not.toHaveBeenCalled();
    expect(state.countStart).not.toHaveBeenCalled();
  });

  it("POST past its rate cap: 429 with the wait, and Atmee is not asked", async () => {
    state.keepPlace.mockResolvedValue({ hasPlace: true, refusal: { retryAfterSeconds: 7, windowSeconds: 60 } });
    const res = await start();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "You're going a bit fast. Please wait a moment and try again.", retryAfterSeconds: 7 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.mayStart).not.toHaveBeenCalled();
  });
});

// ── Session starts per Join ───

describe("a Join allows only a few session starts", () => {
  const OWNER = { studentId: "student-1", attemptId: "attempt-1", stage: "discovery" };

  it("asked before Atmee is, counted once Atmee has started a session", async () => {
    const res = await start();
    expect(res.status).toBe(200);
    expect(state.mayStart.mock.calls).toEqual([[OWNER]]);
    expect(state.countStart.mock.calls).toEqual([[OWNER]]);
    const startCall = fetchMock.mock.invocationCallOrder[0] as number;
    expect(state.mayStart.mock.invocationCallOrder[0]).toBeLessThan(startCall);
    expect(state.countStart.mock.invocationCallOrder[0]).toBeGreaterThan(startCall);
  });

  it("no start left: 409 before Atmee is asked; an earlier session is not ended and nothing is counted", async () => {
    state.mayStart.mockResolvedValue(false);
    const res = await start({ cookie: sessionCookie(OLD_SESSION_ID) });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Your place in the call line has ended. Please join again." });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.countStart).not.toHaveBeenCalled();
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("the last start was taken by a request sent at the same moment: this session is ended at Atmee and not handed out", async () => {
    state.countStart.mockResolvedValue(false);
    const res = await start();
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).not.toContain("room-token-1");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(atmeeCalls().map((call) => call.url)).toEqual([START_URL, `${START_URL}/${SESSION_ID}/end`]);
  });

  it("a warming avatar, a refusal, or an answer with no session: nothing is counted", async () => {
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ code: "avatar_warming" }), { status: 503 }));
    expect((await start()).status).toBe(503);
    fetchMock.mockImplementationOnce(async () => new Response("no", { status: 500 }));
    expect((await start()).status).toBe(502);
    fetchMock.mockImplementationOnce(async () => started({ sessionId: "" }));
    expect((await start()).status).toBe(502);
    expect(state.countStart).not.toHaveBeenCalled();
  });
});

// ── Starting ───

describe("POST: starting the avatar session", () => {
  it("asks Atmee for an avatar-only session in a room it hosts, with the key, the stage's avatar and the call's limit", async () => {
    const res = await start();
    expect(res.status).toBe(200);

    expect(atmeeCalls()).toHaveLength(1);
    const { url, init } = atmeeCalls()[0] as { url: string; init: RequestInit };
    expect(url).toBe(START_URL);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-Api-Key"]).toBe(ATMEE_KEY);
    // The backstop (1,080 s) plus a minute; no room details, so Atmee hosts the room.
    expect(JSON.parse(String(init.body))).toEqual({
      avatarId: "avatar-dana",
      maxDurationSeconds: 1140,
      metadata: { attemptId: "attempt-1", stage: "discovery" },
    });
    expect(url).not.toContain(ATMEE_KEY);
  });

  it("returns only the room's address and token: no key, avatar id or session id in the body", async () => {
    const res = await start();
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ roomUrl: "wss://atmee-room.example", roomToken: "room-token-1" });
    for (const hidden of [ATMEE_KEY, "avatar-dana", SESSION_ID, "atmee-avatar-agent", "room-1"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("keeps the session id in a cookie the page cannot read, limited to this route and the session's length", async () => {
    const res = await start();
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`call_face_discovery=${encodeURIComponent(`attempt-1:${SESSION_ID}`)}`);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=strict/i);
    expect(cookie).toMatch(/Path=\/api\/student\/call-face-session/i);
    expect(cookie).toMatch(/Max-Age=1140/i);
    expect(cookie).not.toContain(ATMEE_KEY);
  });

  it("the objections stage shows its own avatar, in its own cookie", async () => {
    const res = await start({ body: { attemptId: "attempt-1", stage: "objections" } });
    expect(JSON.parse(String(atmeeCalls()[0]?.init.body)).avatarId).toBe("avatar-kim");
    expect(res.headers.get("set-cookie")).toContain("call_face_objections=");
  });

  it("an earlier session this browser started for the attempt and stage is ended first", async () => {
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ alreadyEnded: false }), { status: 200 }));
    const res = await start({ cookie: `other=1; ${sessionCookie(OLD_SESSION_ID)}` });
    expect(res.status).toBe(200);

    expect(atmeeCalls().map((call) => call.url)).toEqual([`${START_URL}/${OLD_SESSION_ID}/end`, START_URL]);
    expect((atmeeCalls()[0]?.init.headers as Record<string, string>)["X-Api-Key"]).toBe(ATMEE_KEY);
    expect(res.headers.get("set-cookie")).toContain(encodeURIComponent(`attempt-1:${SESSION_ID}`));
  });

  it("a cookie for another attempt or stage, or one that isn't a session id, ends nothing", async () => {
    for (const cookie of [
      sessionCookie(OLD_SESSION_ID, "attempt-2"),
      sessionCookie(OLD_SESSION_ID, "attempt-1", "objections"),
      "call_face_discovery=" + encodeURIComponent("attempt-1:../../v1/keys"),
      "call_face_discovery=attempt-1",
      "call_face_discovery=%E0%A4%A",
    ]) {
      fetchMock.mockClear();
      expect((await start({ cookie })).status, cookie).toBe(200);
      expect(atmeeCalls().map((call) => call.url), cookie).toEqual([START_URL]);
    }
  });

  it("a start still goes ahead when ending the earlier session fails", async () => {
    fetchMock.mockImplementationOnce(async () => new Response("gone", { status: 404 }));
    expect((await start({ cookie: sessionCookie(OLD_SESSION_ID) })).status).toBe(200);
    fetchMock.mockReset();
    fetchMock.mockRejectedValueOnce(new Error("network down")).mockImplementationOnce(async () => started());
    expect((await start({ cookie: sessionCookie(OLD_SESSION_ID) })).status).toBe(200);
  });
});

// ── Warming and failures ───

describe("POST: a warming avatar and failures", () => {
  it.each(["avatar_warming", "avatar_start_interrupted"])(
    "503 %s: answered as 503 with the seconds to wait, and no cookie",
    async (code) => {
      fetchMock.mockImplementationOnce(
        async () => new Response(JSON.stringify({ error: { code, message: "Warming up v2 render." } }), { status: 503, headers: { "Retry-After": "12" } })
      );
      const res = await start();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "The avatar is waking up.", retryAfterSeconds: 12 });
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  );

  it("the wait is 5 s when Atmee names none, and never more than 30 s", async () => {
    const waits: unknown[] = [];
    for (const retryAfter of [null, "0", "soon", "600"]) {
      fetchMock.mockImplementationOnce(
        async () => new Response("avatar_warming", { status: 503, headers: retryAfter === null ? {} : { "Retry-After": retryAfter } })
      );
      waits.push(((await (await start()).json()) as { retryAfterSeconds: unknown }).retryAfterSeconds);
    }
    expect(waits).toEqual([5, 5, 5, 30]);
  });

  it("any other refusal: 502 with a generic message, none of Atmee's text, the details in the log", async () => {
    for (const [status, body] of [
      [503, '{"error":{"code":"no_capacity"}}'],
      [402, `{"error":{"code":"insufficient_credits","message":"Key ${ATMEE_KEY} has no credits"}}`],
      [403, '{"error":{"code":"avatar_not_allowed"}}'],
    ] as Array<[number, string]>) {
      fetchMock.mockImplementationOnce(async () => new Response(body, { status }));
      const res = await start();
      expect(res.status, body).toBe(502);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: "Could not start the avatar." });
      expect(text).not.toMatch(/no_capacity|insufficient|avatar_not_allowed|sk_atmee/);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    expect(errorLog).toHaveBeenCalledTimes(3);
  });

  it("an answer with no session id, room address or token: 502", async () => {
    for (const missing of [{ sessionId: undefined }, { livekitUrl: undefined }, { agentToken: "" }, { sessionId: "not a session id!" }]) {
      fetchMock.mockImplementationOnce(async () => started(missing));
      expect((await start()).status, JSON.stringify(missing)).toBe(502);
    }
    fetchMock.mockImplementationOnce(async () => new Response("not json", { status: 202 }));
    expect((await start()).status).toBe(502);
  });

  it("the avatar is the attempt's own simulation's, read from its row", async () => {
    state.attempt = attemptRow({ call_voice_ids: {}, call_avatar_ids: { discovery: "  avatar-of-this-simulation  " } });
    expect((await start()).status).toBe(200);
    expect(JSON.parse(String(atmeeCalls()[0]?.init.body)).avatarId).toBe("avatar-of-this-simulation");

    // The join may come back as a one-row list.
    fetchMock.mockClear();
    state.attempt = attemptRow([{ call_avatar_ids: { discovery: "avatar-in-a-list" } }]);
    await start();
    expect(JSON.parse(String(atmeeCalls()[0]?.init.body)).avatarId).toBe("avatar-in-a-list");
  });

  it("a simulation with no avatar for the stage is refused: a generic 500, the stage and the column in the log only", async () => {
    for (const simulation of [
      { call_voice_ids: SIMULATION_IDS.call_voice_ids, call_avatar_ids: { objections: "avatar-kim" } },
      { call_voice_ids: SIMULATION_IDS.call_voice_ids, call_avatar_ids: {} },
      { call_avatar_ids: { discovery: "   " } },
      { call_avatar_ids: { discovery: 42 } },
      { call_avatar_ids: null },
      {},
      null,
      [],
    ]) {
      errorLog.mockClear();
      state.attempt = attemptRow(simulation);
      const res = await start();
      expect(res.status, JSON.stringify(simulation)).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: "Could not start the avatar." });
      expect(text).not.toMatch(/call_avatar_ids|discovery|avatar-/);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(String(errorLog.mock.calls[0]?.[0])).toContain("stage 'discovery'");
      expect(String(errorLog.mock.calls[0]?.[0])).toContain("simulations.call_avatar_ids");
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // The other stage of the same simulation still starts.
    state.attempt = attemptRow({ call_avatar_ids: { objections: "avatar-kim" } });
    expect((await start({ body: { attemptId: "attempt-1", stage: "objections" } })).status).toBe(200);
  });

  it("the key missing on the server, or Atmee unreachable: 500, the variable's name in the log only", async () => {
    vi.stubEnv("ATMEE_API_KEY", "");
    const res = await start();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Could not start the avatar." });
    expect(text).not.toContain("ATMEE");
    expect(String(errorLog.mock.calls[0]?.[0])).toContain("ATMEE_API_KEY");
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv("ATMEE_API_KEY", ATMEE_KEY);
    fetchMock.mockRejectedValueOnce(new Error(`getaddrinfo ENOTFOUND with ${ATMEE_KEY}`));
    const down = await start();
    expect(down.status).toBe(500);
    expect(await down.text()).not.toMatch(/ENOTFOUND|sk_atmee/);
  });
});

// ── Ending ───

describe("DELETE: ending the avatar session", () => {
  it("ends the session the cookie names at Atmee, and clears the cookie", async () => {
    fetchMock.mockImplementationOnce(
      async () => new Response(JSON.stringify({ sessionId: SESSION_ID, status: "completed", alreadyEnded: false }), { status: 200 })
    );
    const res = await end({ cookie: sessionCookie(SESSION_ID) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ended: true });

    expect(atmeeCalls()).toHaveLength(1);
    expect(atmeeCalls()[0]?.url).toBe(`${START_URL}/${SESSION_ID}/end`);
    expect(atmeeCalls()[0]?.init.method).toBe("POST");
    expect((atmeeCalls()[0]?.init.headers as Record<string, string>)["X-Api-Key"]).toBe(ATMEE_KEY);

    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/call_face_discovery=;/);
    expect(cookie).toMatch(/Max-Age=0/i);
    expect(cookie).toMatch(/Path=\/api\/student\/call-face-session/i);
  });

  it("with no session of this browser's for the attempt and stage there is nothing to end", async () => {
    for (const cookie of [undefined, sessionCookie(SESSION_ID, "attempt-2"), sessionCookie(SESSION_ID, "attempt-1", "objections")]) {
      const res = await end({ cookie });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ended: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Atmee refusing or unreachable: a generic error, and the cookie stays for the next try", async () => {
    fetchMock.mockImplementationOnce(async () => new Response(`{"error":"internal ${ATMEE_KEY}"}`, { status: 500 }));
    const refused = await end({ cookie: sessionCookie(SESSION_ID) });
    expect(refused.status).toBe(502);
    const text = await refused.text();
    expect(JSON.parse(text)).toEqual({ error: "Could not end the avatar session." });
    expect(text).not.toContain("sk_atmee");
    expect(refused.headers.get("set-cookie")).toBeNull();

    fetchMock.mockRejectedValueOnce(new Error("network down"));
    const down = await end({ cookie: sessionCookie(SESSION_ID) });
    expect(down.status).toBe(500);
    expect(down.headers.get("set-cookie")).toBeNull();
  });

  it("no key on the server: 500, and nothing is sent", async () => {
    vi.stubEnv("ATMEE_API_KEY", "");
    expect((await end({ cookie: sessionCookie(SESSION_ID) })).status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ending needs no avatar id: a session is still ended after the simulation's ids were removed", async () => {
    state.attempt = attemptRow({ call_voice_ids: {}, call_avatar_ids: {} });
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ alreadyEnded: false }), { status: 200 }));
    const res = await end({ cookie: sessionCookie(SESSION_ID) });
    expect(await res.json()).toEqual({ ended: true });
  });
});
