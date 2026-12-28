/**
 * action-limits.test.ts
 * The rate limiter, run for real: lib/server/action-limits.ts (the caps, the helper and
 * the refusal) against its database function take_action as supabase/FULL-SETUP.sql
 * creates it, on a local in-memory Postgres (PGlite; no live database). The service client
 * is a small stand-in that sends the helper's call to that database the way the API would.
 * Covered: up to the cap is allowed and the next is refused with the wait; a refused
 * request is not counted, in its own window or a longer one; windows start a new count and
 * old ones are cleared; subjects and actions never share a count; requests sent together
 * never pass the cap; the refusal's status, header, body and words; the caps list itself;
 * and that a counter store that cannot be reached lets the request through and logs it.
 * Time is moved by editing window_start. Windows are fixed slices of the clock, so the
 * exact-count tests use actions whose shortest window is ten minutes or longer (a test
 * never straddles one). Not proved here: two requests at the very same moment (this
 * database has one connection).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_LIMITS,
  ACTION_LIMIT_MESSAGES,
  CALL_SESSION_STARTS_PER_JOIN,
  actionCapArgs,
  addressSubject,
  limitedResponse,
  readActionRefusal,
  stageSubject,
  studentSubject,
  takeAction,
  type ActionName,
} from "@/lib/server/action-limits";
import { createSetupDatabase } from "./helpers/pglite-harness";

// ── The service client, backed by the local database ───

const service = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: (): unknown => service.client }));

type RpcAnswer = { data: unknown; error: { message: string } | null };

/** The helper's client: its function calls, on the local database, answered as the API answers. */
function localClient(db: PGlite): unknown {
  return {
    async rpc(name: string, args: Record<string, unknown>): Promise<RpcAnswer> {
      const keys = Object.keys(args);
      const sql = `SELECT * FROM public.${name}(${keys.map((key, i) => `${key} => $${i + 1}`).join(", ")})`;
      try {
        const result = await db.query<Record<string, unknown>>(sql, keys.map((key) => args[key]));
        return { data: result.rows, error: null };
      } catch (error) {
        return { data: null, error: { message: error instanceof Error ? error.message : String(error) } };
      }
    },
  };
}

let dataDir: string;
let db: PGlite;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "rehearse-action-limits-"));
  db = await createSetupDatabase(dataDir);
}, 60_000);

afterAll(async () => {
  await db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  service.client = localClient(db);
  vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "");
  await db.exec("DELETE FROM public.action_counts;");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const SAM = "student:sam";
const KIM = "student:kim";

type Counter = { subject: string; action: string; window_seconds: number; count: number };

/** Every counter row, as stored. */
async function counters(): Promise<Counter[]> {
  const result = await db.query<Counter>(
    "SELECT subject, action, window_seconds, count FROM public.action_counts ORDER BY subject, action, window_seconds"
  );
  return result.rows;
}

/** Asks `times` times; returns how many were allowed. */
async function take(subject: string, action: ActionName, times: number): Promise<number> {
  let allowed = 0;
  for (let i = 0; i < times; i += 1) {
    if ((await takeAction(subject, action)).ok) {
      allowed += 1;
    }
  }
  return allowed;
}

/** Makes every counter of one window length look as if its window started `seconds` earlier. */
async function shiftWindows(windowSeconds: number, seconds: number): Promise<void> {
  await db.query("UPDATE public.action_counts SET window_start = window_start - make_interval(secs => $1) WHERE window_seconds = $2", [
    seconds,
    windowSeconds,
  ]);
}

/** The refusal's response of an ask that must be refused. */
async function refusedResponse(subject: string, action: ActionName): Promise<Response> {
  const result = await takeAction(subject, action);
  if (result.ok) {
    throw new Error("expected a refusal");
  }
  return result.response;
}

// ── Counting ───

describe("takeAction: counting against the caps", () => {
  it("up to the cap is allowed, and the next is refused with the seconds left in the window", async () => {
    // restart: 3 an hour, 10 a day.
    expect(await take(SAM, "restart", 3)).toBe(3);
    const response = await refusedResponse(SAM, "restart");
    expect(response.status).toBe(429);
    const body = (await response.json()) as { error: string; retryAfterSeconds: number };
    expect(body.error).toBe(ACTION_LIMIT_MESSAGES.hour);
    expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(3_600);
    expect(response.headers.get("Retry-After")).toBe(String(body.retryAfterSeconds));
  });

  it("a refused request is not counted: not in the window that refused it, and never in a longer one", async () => {
    await take(SAM, "restart", 3);
    // A browser stuck in a retry loop.
    expect(await take(SAM, "restart", 25)).toBe(0);
    expect(await counters()).toEqual([
      { subject: SAM, action: "restart", window_seconds: 3_600, count: 3 },
      { subject: SAM, action: "restart", window_seconds: 86_400, count: 3 },
    ]);
  });

  it("a new window starts a new count; the longer window carries on", async () => {
    await take(SAM, "restart", 3);
    expect((await takeAction(SAM, "restart")).ok).toBe(false);
    await shiftWindows(3_600, 3_600);
    expect(await take(SAM, "restart", 3)).toBe(3);
    expect((await takeAction(SAM, "restart")).ok).toBe(false);
    const day = (await counters()).find((counter) => counter.window_seconds === 86_400);
    expect(day?.count).toBe(6);
  });

  it("the longer cap refuses with its own sentence once it is reached", async () => {
    // Three more hours of three restarts each bring the day to nine; then one more.
    for (let hour = 0; hour < 3; hour += 1) {
      expect(await take(SAM, "restart", 3)).toBe(3);
      await shiftWindows(3_600, 3_600);
    }
    expect(await take(SAM, "restart", 1)).toBe(1);
    const response = await refusedResponse(SAM, "restart");
    const body = (await response.json()) as { error: string; retryAfterSeconds: number };
    expect(body.error).toBe(ACTION_LIMIT_MESSAGES.day);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(86_400);
    expect((await counters()).find((counter) => counter.window_seconds === 86_400)?.count).toBe(10);
  });

  it("finished windows are cleared by the next request of the same subject and action", async () => {
    await take(SAM, "restart", 1);
    await take(KIM, "restart", 1);
    await shiftWindows(3_600, 3 * 3_600);
    await take(SAM, "restart", 1);
    const hourRows = (await counters()).filter((counter) => counter.window_seconds === 3_600);
    // Sam's old hour is gone and a new one has started; Kim's old row waits for Kim's next request.
    expect(hourRows).toEqual([
      { subject: KIM, action: "restart", window_seconds: 3_600, count: 1 },
      { subject: SAM, action: "restart", window_seconds: 3_600, count: 1 },
    ]);
  });

  it("two subjects never share a count, and neither do two actions", async () => {
    await take(SAM, "restart", 3);
    expect((await takeAction(SAM, "restart")).ok).toBe(false);
    expect((await takeAction(KIM, "restart")).ok).toBe(true);
    expect((await takeAction(SAM, "class_join")).ok).toBe(true);
    expect((await takeAction(stageSubject("attempt-1", "presentation"), "stage_saving")).ok).toBe(true);
  });

  it("many requests sent together: never more than the cap are allowed", async () => {
    // icp_review: 6 in ten minutes.
    const results = await Promise.all(Array.from({ length: 20 }, () => takeAction(SAM, "icp_review")));
    expect(results.filter((result) => result.ok)).toHaveLength(6);
    expect((await counters()).find((counter) => counter.window_seconds === 600)?.count).toBe(6);
  });

  it("one attempt's stage being saved: the second request within the window waits, with its own sentence", async () => {
    const subject = stageSubject("attempt-1", "prospecting");
    expect((await takeAction(subject, "stage_saving")).ok).toBe(true);
    const response = await refusedResponse(subject, "stage_saving");
    const body = (await response.json()) as { error: string; retryAfterSeconds: number };
    expect(body.error).toBe("Your work is already being saved. Please wait a moment.");
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(90);
    // Another stage, or another attempt, is not held up.
    expect((await takeAction(stageSubject("attempt-1", "discovery"), "stage_saving")).ok).toBe(true);
    expect((await takeAction(stageSubject("attempt-2", "prospecting"), "stage_saving")).ok).toBe(true);
    // After the window the same stage can be sent again: nothing is ever locked for good.
    await shiftWindows(90, 90);
    expect((await takeAction(subject, "stage_saving")).ok).toBe(true);
  });
});

// ── The database function's own edges ───

describe("take_action: caps that make no sense refuse", () => {
  const ask = async (windows: number[], max: number[]): Promise<Record<string, unknown> | undefined> =>
    (
      await db.query<Record<string, unknown>>(
        "SELECT * FROM public.take_action(p_subject => 'x', p_action => 'y', p_window_seconds => $1, p_max => $2)",
        [windows, max]
      )
    ).rows[0];

  it("a cap of 0, or a window with no cap, is refused; no caps at all is allowed", async () => {
    expect(await ask([60], [0])).toMatchObject({ is_allowed: false, refused_window_seconds: 60 });
    expect(await ask([60, 3_600], [5])).toMatchObject({ is_allowed: false, refused_window_seconds: 3_600 });
    expect(await ask([], [])).toEqual({ is_allowed: true, retry_after_seconds: null, refused_window_seconds: null });
  });

  it("the wait is the time left in the window that refused: between 1 second and the window's length", async () => {
    await ask([600], [1]);
    const refused = await ask([600], [1]);
    expect(refused?.is_allowed).toBe(false);
    expect(refused?.retry_after_seconds as number).toBeGreaterThanOrEqual(1);
    expect(refused?.retry_after_seconds as number).toBeLessThanOrEqual(600);
  });
});

// ── The refusal ───

describe("the refusal a student sees", () => {
  it.each<[ActionName, number, string]>([
    ["chat_message", 60, "You're going a bit fast. Please wait a moment and try again."],
    ["icp_review", 600, "You're going a bit fast. Please wait a moment and try again."],
    ["call_join", 3_600, "You've done this a lot in the last hour. Please try again in a little while."],
    ["call_turn", 86_400, "You've reached today's limit for this. Please try again tomorrow, or ask your instructor."],
    ["stage_saving", 90, "Your work is already being saved. Please wait a moment."],
  ])("%s, a %i-second window: 429, the sentence and the wait, and nothing else", async (action, windowSeconds, words) => {
    const response = limitedResponse(action, { retryAfterSeconds: 17, windowSeconds });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("17");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: words, retryAfterSeconds: 17 });
    // No cap, no count, no action name and no window length.
    expect(text).not.toContain(action);
    expect(text).not.toContain(String(windowSeconds));
  });

  it("the database's answer is read strictly: allowed only when it says so", () => {
    expect(readActionRefusal({ is_allowed: true, retry_after_seconds: null, refused_window_seconds: null })).toBeNull();
    expect(readActionRefusal({ is_allowed: false, retry_after_seconds: 12, refused_window_seconds: 600 })).toEqual({
      retryAfterSeconds: 12,
      windowSeconds: 600,
    });
    // Refused without readable numbers: still a refusal, with a short wait.
    expect(readActionRefusal({ is_allowed: false })).toEqual({ retryAfterSeconds: 1, windowSeconds: 60 });
    expect(readActionRefusal({})).toEqual({ retryAfterSeconds: 1, windowSeconds: 60 });
  });
});

// ── The caps ───

describe("the caps", () => {
  const actions = Object.keys(ACTION_LIMITS) as ActionName[];

  it("every action has its caps shortest window first, each a whole number of at least 1", () => {
    for (const action of actions) {
      const { p_window_seconds: windows, p_max: max } = actionCapArgs(action);
      expect(windows.length, action).toBeGreaterThan(0);
      expect(max.length, action).toBe(windows.length);
      expect([...windows].sort((a, b) => a - b), action).toEqual(windows);
      expect(new Set(windows).size, action).toBe(windows.length);
      for (const value of [...windows, ...max]) {
        expect(Number.isInteger(value) && value >= 1, `${action}: ${value}`).toBe(true);
      }
    }
  });

  it("no action is named after a simulation or a vendor", () => {
    for (const action of actions) {
      expect(action, action).toMatch(/^[a-z]+(?:_[a-z]+)*$/);
      expect(action, action).not.toMatch(/tempo|anam|atmee|deepgram|eleven|openai|supabase|livekit|dana|kim/);
    }
  });

  it("the numbers Part B was given", () => {
    expect(ACTION_LIMITS.call_join).toEqual([{ seconds: 3_600, max: 10 }, { seconds: 86_400, max: 30 }]);
    expect(ACTION_LIMITS.call_line_check).toEqual([{ seconds: 60, max: 60 }]);
    expect(ACTION_LIMITS.call_turn).toEqual([{ seconds: 60, max: 40 }, { seconds: 86_400, max: 1_500 }]);
    expect(ACTION_LIMITS.call_speech).toEqual([{ seconds: 60, max: 40 }, { seconds: 86_400, max: 1_500 }]);
    expect(ACTION_LIMITS.call_hearing_pass).toEqual([{ seconds: 60, max: 10 }, { seconds: 86_400, max: 100 }]);
    expect(ACTION_LIMITS.call_face_session).toEqual([{ seconds: 60, max: 30 }]);
    expect(ACTION_LIMITS.chat_message).toEqual([{ seconds: 60, max: 10 }, { seconds: 86_400, max: 100 }]);
    expect(ACTION_LIMITS.research_message).toEqual([{ seconds: 60, max: 20 }, { seconds: 86_400, max: 400 }]);
    expect(ACTION_LIMITS.data_room_message).toEqual([{ seconds: 60, max: 20 }]);
    expect(ACTION_LIMITS.icp_review).toEqual([{ seconds: 600, max: 6 }, { seconds: 86_400, max: 20 }]);
    expect(ACTION_LIMITS.stage_submit).toEqual([{ seconds: 600, max: 10 }, { seconds: 86_400, max: 40 }]);
    expect(ACTION_LIMITS.stage_saving).toEqual([{ seconds: 90, max: 1 }]);
    expect(ACTION_LIMITS.badge_grading).toEqual([{ seconds: 600, max: 20 }]);
    expect(ACTION_LIMITS.call_notes).toEqual([{ seconds: 600, max: 10 }]);
    expect(ACTION_LIMITS.lead_select).toEqual([{ seconds: 60, max: 20 }]);
    expect(ACTION_LIMITS.restart).toEqual([{ seconds: 3_600, max: 3 }, { seconds: 86_400, max: 10 }]);
    expect(ACTION_LIMITS.class_join).toEqual([{ seconds: 600, max: 10 }]);
    expect(ACTION_LIMITS.sign_up).toEqual([{ seconds: 3_600, max: 300 }]);
    expect(CALL_SESSION_STARTS_PER_JOIN).toBe(3);
  });

  it("who is counted: a student, a client address, one attempt's stage; apart on a server with the tester flag on", () => {
    expect(studentSubject("s-1")).toBe("student:s-1");
    expect(addressSubject("abc123")).toBe("address:abc123");
    expect(stageSubject("a-1", "discovery")).toBe("attempt:a-1:discovery");
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "true");
    expect(studentSubject("s-1")).toBe("test:student:s-1");
    expect(addressSubject("abc123")).toBe("test:address:abc123");
    expect(stageSubject("a-1", "discovery")).toBe("test:attempt:a-1:discovery");
  });
});

// ── The counters cannot be reached ───

describe("takeAction: when the counters cannot be reached", () => {
  it.each<[string, unknown]>([
    ["the database answers with an error", { rpc: async (): Promise<RpcAnswer> => ({ data: null, error: { message: "function take_action does not exist" } }) }],
    ["the call throws", { rpc: async (): Promise<RpcAnswer> => Promise.reject(new Error("network down")) }],
    ["the answer is unreadable", { rpc: async (): Promise<RpcAnswer> => ({ data: [], error: null }) }],
  ])("%s: the request is let through, and the failure is logged", async (_name, client) => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    service.client = client;
    expect(await takeAction(SAM, "chat_message")).toEqual({ ok: true });
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(String(errorLog.mock.calls[0]?.[0])).toContain("letting it through");
    errorLog.mockRestore();
  });

  it("no service client at all (the server's settings are missing): let through, never thrown", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    service.client = null;
    expect(await takeAction(SAM, "stage_submit")).toEqual({ ok: true });
    errorLog.mockRestore();
  });
});
