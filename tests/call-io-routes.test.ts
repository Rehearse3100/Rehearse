/**
 * call-io-routes.test.ts
 * The separate call I/O's two routes, POST /api/student/call-hearing-pass and POST
 * /api/student/call-speech, and the checks they share (lib/server/call-io-access.ts):
 * signed out is 401; with the test bypass flag off both are 404 before anything is read;
 * a bad body is 400; an attempt that isn't the student's, or isn't Tempo's, is 404; and no
 * refusal reaches a vendor. The pass route returns Deepgram's short-lived token and never
 * the key; the speech route streams ElevenLabs' sound through and never returns the key,
 * the voice id or the model. The voice id comes from the attempt's own simulation
 * (simulations.call_voice_ids, loaded by the same query as the attempt); a simulation with
 * none for the stage is refused. A vendor's failure is logged on the server and answered
 * with a generic message. Without a place in the waiting line for live calls both are 409
 * and no vendor is asked; the check, which also refreshes the place (every request is a
 * heartbeat), is made once and alongside the attempt lookup, and each route's rate cap is
 * checked inside that same call (429 past it). Sign-in, the database, the
 * waiting line (lib/server/call-places.ts) and both vendors (fetch) are mocked; nothing
 * leaves the machine.
 */

import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as hearingPassPost } from "@/app/api/student/call-hearing-pass/route";
import { POST as speechPost } from "@/app/api/student/call-speech/route";
import { TEMPO_SIMULATION_ID } from "@/lib/constants";

const DEEPGRAM_KEY = "dg-secret-key";
const ELEVENLABS_KEY = "el-secret-key";

const state = vi.hoisted(() => ({
  auth: vi.fn(),
  attempt: null as Record<string, unknown> | null,
  attemptError: null as Record<string, unknown> | null,
  queries: [] as Array<{ table: string; columns: string; eqs: Array<[string, unknown]> }>,
  /** When set, the attempt lookup answers only once this resolves. */
  attemptGate: null as Promise<void> | null,
  /** The waiting line's check (true: the student holds a place for the attempt and stage). */
  keepPlace: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({ requireStudentApi: state.auth }));

vi.mock("@/lib/server/call-places", () => ({ keepCallPlace: state.keepPlace }));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from(table: string) {
      const query = { table, columns: "", eqs: [] as Array<[string, unknown]> };
      state.queries.push(query);
      const builder = {
        select(columns: string) {
          query.columns = columns;
          return builder;
        },
        eq(column: string, value: unknown) {
          query.eqs.push([column, value]);
          return builder;
        },
        maybeSingle: async () => {
          if (state.attemptGate) {
            await state.attemptGate;
          }
          return { data: state.attempt, error: state.attemptError };
        },
      };
      return builder;
    },
  }),
}));

const fetchMock = vi.fn();

function request(path: string, body: unknown): Request {
  return new Request(`http://x/api/student/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const hearingPass = (body: unknown = { attemptId: "attempt-1", stage: "discovery" }): Promise<Response> =>
  hearingPassPost(request("call-hearing-pass", body));

const speech = (body: unknown = { attemptId: "attempt-1", stage: "discovery", text: "Thanks for calling." }): Promise<Response> =>
  speechPost(request("call-speech", body));

/** Both routes, for the checks they share. */
const ROUTES: Array<[string, (body?: unknown) => Promise<Response>]> = [
  ["call-hearing-pass", hearingPass],
  ["call-speech", speech],
];

/** The one request the route made to a vendor. */
function vendorCall(): { url: string; init: RequestInit } {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, init };
}

/** A stream of sound in two chunks, as a vendor would send it. */
function soundResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 0, 2, 0]));
      controller.enqueue(new Uint8Array([3, 0]));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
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
  state.attemptError = null;
  state.queries = [];
  state.attemptGate = null;
  state.keepPlace.mockReset();
  state.keepPlace.mockResolvedValue({ hasPlace: true, refusal: null });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "true");
  vi.stubEnv("DEEPGRAM_API_KEY", DEEPGRAM_KEY);
  vi.stubEnv("ELEVENLABS_API_KEY", ELEVENLABS_KEY);
  vi.stubEnv("ELEVENLABS_MODEL_ID", "");
  // Silenced, and cleared so each test sees only its own log lines.
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  errorLog.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ── The shared checks ───

describe.each(ROUTES)("POST /api/student/%s: the shared checks", (name, call) => {
  /** The route's action: what its rate cap is counted as. */
  const action = name.replace(/-/g, "_");

  it("401 signed out, before anything is read", async () => {
    state.auth.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    const res = await call();
    expect(res.status).toBe(401);
    expect(state.queries).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["false", "", "TRUE", "1"])("404 with the test bypass flag %j, whatever the request", async (flag) => {
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", flag);
    for (const body of [undefined, { stage: "discovery" }, "not json"]) {
      const res = await call(body);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Not found." });
    }
    expect(state.queries).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("400 for a body with no attempt, a stage that isn't a call stage, or not JSON", async () => {
    for (const body of [
      { stage: "discovery", text: "Hi." },
      { attemptId: "  ", stage: "discovery", text: "Hi." },
      { attemptId: "attempt-1", text: "Hi." },
      { attemptId: "attempt-1", stage: "presentation", text: "Hi." },
      ["attempt-1"],
      "not json",
    ]) {
      expect((await call(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(state.queries).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("404 for an attempt that isn't the student's own", async () => {
    state.attempt = null;
    const res = await call({ attemptId: "someone-elses", stage: "discovery", text: "Hi." });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Attempt not found." });
    // One query: the attempt, with its own simulation's id maps joined to it.
    expect(state.queries).toEqual([
      {
        table: "attempts",
        columns: "id, simulation_id, simulations(call_voice_ids, call_avatar_ids)",
        eqs: [["id", "someone-elses"], ["student_id", "student-1"]],
      },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("404 for an attempt that isn't Tempo's, or when the lookup fails (the error stays in the log)", async () => {
    state.attempt = { ...attemptRow(SIMULATION_IDS), simulation_id: "another-simulation" };
    expect((await call()).status).toBe(404);

    state.attempt = null;
    state.attemptError = { message: "relation attempts does not exist" };
    const res = await call();
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain("relation");
    expect(errorLog).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("409 without a place in the waiting line, and no vendor is asked", async () => {
    state.keepPlace.mockResolvedValue({ hasPlace: false });
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Your place in the call line has ended. Please join again." });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the place is checked (and so refreshed) once per request, for the student, the attempt and the stage", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ access_token: "jwt-1", expires_in: 30 }), { status: 200 }));
    await call({ attemptId: " attempt-1 ", stage: "objections", text: "Hi." });
    expect(state.keepPlace.mock.calls).toEqual([[{ studentId: "student-1", attemptId: "attempt-1", stage: "objections" }, action]]);
  });

  it("the check runs alongside the attempt lookup, not after it: the request waits for no second round trip", async () => {
    let openGate: () => void = () => undefined;
    state.attemptGate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ access_token: "jwt-1", expires_in: 30 }), { status: 200 }));
    const pending = call();
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
    // The attempt lookup has not answered yet, and the place has already been asked for.
    expect(state.queries).toHaveLength(1);
    expect(state.keepPlace).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    openGate();
    await pending;
    expect(state.keepPlace).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("past the route's rate cap: 429 with the sentence and the wait, and no vendor is asked", async () => {
    state.keepPlace.mockResolvedValue({ hasPlace: true, refusal: { retryAfterSeconds: 9, windowSeconds: 60 } });
    const res = await call();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("9");
    expect(await res.json()).toEqual({ error: "You're going a bit fast. Please wait a moment and try again.", retryAfterSeconds: 9 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("someone else's attempt is still 404, whatever the place check says; signed out or the flag off never asks for the place", async () => {
    state.attempt = null;
    state.keepPlace.mockResolvedValue({ hasPlace: false });
    expect((await call()).status).toBe(404);

    state.keepPlace.mockClear();
    state.auth.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    expect((await call()).status).toBe(401);
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "false");
    expect((await call()).status).toBe(404);
    expect((await call("not json")).status).toBe(404);
    expect(state.keepPlace).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── The hearing pass ───

describe("POST /api/student/call-hearing-pass", () => {
  it("asks Deepgram for a 30-second token with the server's key, and returns the token only", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ access_token: "jwt-1", expires_in: 30 }), { status: 200 }));
    const res = await hearingPass();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ token: "jwt-1", expiresInSeconds: 30 });
    expect(text).not.toContain(DEEPGRAM_KEY);

    const { url, init } = vendorCall();
    expect(url).toBe("https://api.deepgram.com/v1/auth/grant");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Token ${DEEPGRAM_KEY}`);
    expect(JSON.parse(String(init.body))).toEqual({ ttl_seconds: 30 });
  });

  it("Deepgram refusing, or answering with no token: 502 with a generic message, the details in the log", async () => {
    fetchMock.mockResolvedValueOnce(new Response(`{"err_code":"FORBIDDEN","err_msg":"Insufficient permissions for ${DEEPGRAM_KEY}."}`, { status: 403 }));
    const refused = await hearingPass();
    expect(refused.status).toBe(502);
    const refusedText = await refused.text();
    expect(JSON.parse(refusedText)).toEqual({ error: "Could not start the call's hearing." });
    expect(refusedText).not.toMatch(/FORBIDDEN|Insufficient|dg-secret/);
    expect(errorLog).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const empty = await hearingPass();
    expect(empty.status).toBe(502);
    expect(await empty.json()).toEqual({ error: "Could not start the call's hearing." });
  });

  it("needs no voice or avatar id: a simulation with none still gets its pass, and no id is in the answer", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ access_token: "jwt-1", expires_in: 30 }), { status: 200 }));
    state.attempt = attemptRow({ call_voice_ids: {}, call_avatar_ids: {} });
    expect((await hearingPass()).status).toBe(200);

    state.attempt = attemptRow(SIMULATION_IDS);
    const text = await (await hearingPass()).text();
    expect(text).not.toMatch(/voice-dana|voice-kim|avatar-dana|avatar-kim/);
  });

  it("no key on the server, or Deepgram unreachable: 500 with a generic message", async () => {
    vi.stubEnv("DEEPGRAM_API_KEY", "");
    const missing = await hearingPass();
    expect(missing.status).toBe(500);
    expect(await missing.json()).toEqual({ error: "Could not start the call's hearing." });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv("DEEPGRAM_API_KEY", DEEPGRAM_KEY);
    fetchMock.mockRejectedValueOnce(new Error(`connect ECONNREFUSED with ${DEEPGRAM_KEY}`));
    const down = await hearingPass();
    expect(down.status).toBe(500);
    expect(await down.text()).not.toMatch(/ECONNREFUSED|dg-secret/);
  });
});

// ── The speech ───

describe("POST /api/student/call-speech", () => {
  it("asks ElevenLabs for the text in the stage's voice as 16 kHz PCM, and passes the sound through", async () => {
    fetchMock.mockResolvedValue(soundResponse());
    const res = await speech();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([1, 0, 2, 0, 3, 0]);

    const { url, init } = vendorCall();
    expect(url).toBe("https://api.elevenlabs.io/v1/text-to-speech/voice-dana/stream?output_format=pcm_16000");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["xi-api-key"]).toBe(ELEVENLABS_KEY);
    expect(JSON.parse(String(init.body))).toEqual({ text: "Thanks for calling.", model_id: "eleven_flash_v2_5" });
    // The key travels in a header only, never in the address.
    expect(url).not.toContain(ELEVENLABS_KEY);
  });

  it("the browser gets sound only: no key, voice id or model in the response", async () => {
    fetchMock.mockResolvedValue(soundResponse());
    const res = await speech();
    const headers = JSON.stringify(Array.from(res.headers.entries()));
    const body = new TextDecoder().decode(await res.arrayBuffer());
    for (const secret of [ELEVENLABS_KEY, "voice-dana", "eleven_flash_v2_5"]) {
      expect(headers).not.toContain(secret);
      expect(body).not.toContain(secret);
    }
  });

  it("the objections stage speaks in its own voice, and another model can be named on the server", async () => {
    vi.stubEnv("ELEVENLABS_MODEL_ID", "eleven_v4_turbo");
    fetchMock.mockResolvedValue(soundResponse());
    await speech({ attemptId: "attempt-1", stage: "objections", text: "  Go on.  " });
    const { url, init } = vendorCall();
    expect(url).toBe("https://api.elevenlabs.io/v1/text-to-speech/voice-kim/stream?output_format=pcm_16000");
    expect(JSON.parse(String(init.body))).toEqual({ text: "Go on.", model_id: "eleven_v4_turbo" });
  });

  it("400 for no text, or more than 1,000 characters", async () => {
    for (const text of [undefined, "", "   ", 7, "x".repeat(1_001)]) {
      const res = await speech({ attemptId: "attempt-1", stage: "discovery", text });
      expect(res.status, String(text).slice(0, 12)).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(soundResponse());
    expect((await speech({ attemptId: "attempt-1", stage: "discovery", text: "x".repeat(1_000) })).status).toBe(200);
  });

  it("the voice is the attempt's own simulation's, read from its row", async () => {
    state.attempt = attemptRow({ call_voice_ids: { discovery: "  voice-of-this-simulation  " }, call_avatar_ids: {} });
    fetchMock.mockResolvedValue(soundResponse());
    expect((await speech()).status).toBe(200);
    expect(vendorCall().url).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/voice-of-this-simulation/stream?output_format=pcm_16000"
    );

    // The join may come back as a one-row list.
    fetchMock.mockClear();
    state.attempt = attemptRow([{ call_voice_ids: { discovery: "voice-in-a-list" }, call_avatar_ids: {} }]);
    await speech();
    expect(vendorCall().url).toContain("/voice-in-a-list/");
  });

  it("a simulation with no voice for the stage is refused: a generic 500, the stage and the column in the log only", async () => {
    for (const simulation of [
      { call_voice_ids: { objections: "voice-kim" }, call_avatar_ids: SIMULATION_IDS.call_avatar_ids },
      { call_voice_ids: {}, call_avatar_ids: SIMULATION_IDS.call_avatar_ids },
      { call_voice_ids: { discovery: "   " } },
      { call_voice_ids: { discovery: 42 } },
      { call_voice_ids: ["voice-dana"] },
      { call_voice_ids: null },
      {},
      null,
      [],
    ]) {
      errorLog.mockClear();
      state.attempt = attemptRow(simulation);
      const res = await speech();
      expect(res.status, JSON.stringify(simulation)).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: "Could not speak the reply." });
      expect(text).not.toMatch(/call_voice_ids|discovery|voice-/);
      expect(String(errorLog.mock.calls[0]?.[0])).toContain("stage 'discovery'");
      expect(String(errorLog.mock.calls[0]?.[0])).toContain("simulations.call_voice_ids");
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // The other stage of the same simulation still speaks.
    state.attempt = attemptRow({ call_voice_ids: { objections: "voice-kim" } });
    fetchMock.mockResolvedValue(soundResponse());
    expect((await speech({ attemptId: "attempt-1", stage: "objections", text: "Go on." })).status).toBe(200);
  });

  it("the key missing on the server: 500 with a generic message, the variable's name in the log only", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "");
    const res = await speech();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Could not speak the reply." });
    expect(text).not.toContain("ELEVENLABS");
    expect(String(errorLog.mock.calls[0]?.[0])).toContain("ELEVENLABS_API_KEY");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ElevenLabs refusing or unreachable: a generic message, none of its text", async () => {
    fetchMock.mockResolvedValueOnce(new Response(`{"detail":{"status":"invalid_api_key","message":"Bad key ${ELEVENLABS_KEY}"}}`, { status: 401 }));
    const refused = await speech();
    expect(refused.status).toBe(502);
    const refusedText = await refused.text();
    expect(JSON.parse(refusedText)).toEqual({ error: "Could not speak the reply." });
    expect(refusedText).not.toMatch(/invalid_api_key|el-secret/);

    fetchMock.mockRejectedValueOnce(new Error("getaddrinfo ENOTFOUND"));
    const down = await speech();
    expect(down.status).toBe(500);
    expect(await down.text()).not.toContain("ENOTFOUND");
  });
});
