/**
 * call-places-claim.test.ts
 * The waiting line's rules, run for real: lib/server/call-places.ts against its two
 * database functions (claim_call_place, keep_call_place) as supabase/FULL-SETUP.sql
 * creates them, on a local in-memory Postgres (PGlite; no live database). The service
 * client is a small stand-in that sends the helper's calls to that database the way the
 * API would (a function by its argument names; a table-returning function answers with
 * its rows, a single-value function with the bare value).
 * Covered: who gets a place and who waits, in what order; a student who is away from the
 * tab; a second tab or device; places that free themselves (silent, or past the maximum);
 * the limit lowered and raised; the two lines; giving a place back; and keep_call_place
 * as the call routes' check and heartbeat, with the route's rate cap inside the same call;
 * and the session starts a Join allows.
 * Time is moved by editing last_seen_at and expires_at. This connection skips foreign-key
 * checks, so no row is ever written to the students table: the attempts and places here
 * point at student ids that exist nowhere.
 * Not proved here: two claims at the very same moment (this database has one connection,
 * so the lock is never contended), and the real API's answer shapes.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CALL_PLACE_QUIET_SECONDS,
  CALL_PLACE_STALE_SECONDS,
  CALL_PLACE_WAITING_STALE_SECONDS,
} from "@/lib/call-place";
import { TEMPO_SIMULATION_ID } from "@/lib/constants";
import { ACTION_LIMITS, CALL_SESSION_STARTS_PER_JOIN } from "@/lib/server/action-limits";
import {
  CALL_PLACE_MAX_SECONDS,
  callLineName,
  claimCallPlace,
  countCallSessionStart,
  keepCallPlace,
  mayStartCallSession,
  releaseCallPlace,
  type CallPlaceClaim,
} from "@/lib/server/call-places";
import { createPgliteSupabaseShim, createSetupDatabase } from "./helpers/pglite-harness";

// ── The service client, backed by the local database ───

const service = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: (): unknown => service.client }));

type RpcAnswer = { data: unknown; error: { message: string } | null };

/** The helper's client: its table calls and its function calls, on the local database. */
function localClient(db: PGlite): unknown {
  const tables = createPgliteSupabaseShim(db);
  return {
    from: (table: string): Record<string, unknown> => tables.from(table),
    async rpc(name: string, args: Record<string, unknown>): Promise<RpcAnswer> {
      const keys = Object.keys(args);
      const sql = `SELECT * FROM public.${name}(${keys.map((key, i) => `${key} => $${i + 1}`).join(", ")})`;
      try {
        const result = await db.query<Record<string, unknown>>(sql, keys.map((key) => args[key]));
        // As the API answers: a single-value function gives the bare value, a table-returning one its rows.
        const single = result.fields.length === 1 && result.fields[0]?.name === name;
        return { data: single ? result.rows[0]?.[name] : result.rows, error: null };
      } catch (error) {
        return { data: null, error: { message: error instanceof Error ? error.message : String(error) } };
      }
    },
  };
}

// ── Students, attempts and the helpers ───

const student = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const attempt = (n: number): string => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
/** A tab's key for student n (t: which of their tabs). */
const tab = (n: number, t = 1): string => `tab-of-student-${n}-number-${t}`;
const who = (n: number): { studentId: string; attemptId: string; stage: string } => ({
  studentId: student(n),
  attemptId: attempt(n),
  stage: "discovery",
});
const STUDENTS = 12;

type PlaceRow = {
  line: string;
  attempt_id: string;
  stage: string;
  holder: string;
  is_ready: boolean;
  joined_at: Date;
  last_seen_at: Date;
  admitted_at: Date | null;
  expires_at: Date | null;
};

let dataDir: string;
let db: PGlite;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "rehearse-call-places-claim-"));
  db = await createSetupDatabase(dataDir);
  service.client = localClient(db);
  // No account rows in this test: the foreign keys to students are not checked on this connection.
  await db.exec("SET session_replication_role = 'replica';");
  for (let n = 1; n <= STUDENTS; n += 1) {
    await db.query("INSERT INTO public.attempts (id, student_id, simulation_id) VALUES ($1, $2, $3)", [
      attempt(n),
      student(n),
      TEMPO_SIMULATION_ID,
    ]);
  }
}, 60_000);

afterAll(async () => {
  await db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function setLimit(line: string, limit: number): Promise<void> {
  await db.query(
    `INSERT INTO public.call_lines (line, place_limit) VALUES ($1, $2)
     ON CONFLICT (line) DO UPDATE SET place_limit = EXCLUDED.place_limit`,
    [line, limit]
  );
}

beforeEach(async () => {
  vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "");
  await db.exec("DELETE FROM public.call_places; DELETE FROM public.call_lines; DELETE FROM public.action_counts;");
  await setLimit("live", 2);
  await setLimit("test", 1);
});

/** Student n's page asks (a poll or a beat unless it says isJoin). */
function ask(
  n: number,
  options: Partial<{ holder: string; isReady: boolean; isJoin: boolean; stage: string }> = {}
): Promise<CallPlaceClaim> {
  return claimCallPlace({ ...who(n), holder: tab(n), isReady: true, isJoin: false, ...options });
}

const release = (n: number, holder = tab(n)): Promise<void> => releaseCallPlace({ studentId: student(n), holder });

/** The call routes' check for an owner: whether they hold a place (the rate cap is far away here). */
const keeps = async (owner: { studentId: string; attemptId: string; stage: string }): Promise<boolean> =>
  (await keepCallPlace(owner, "call_turn")).hasPlace;

/** Student n's row on a line, or undefined when they have none. */
async function row(n: number, line = "live"): Promise<PlaceRow | undefined> {
  const result = await db.query<PlaceRow>(
    `SELECT line, attempt_id, stage, holder, is_ready, joined_at, last_seen_at, admitted_at, expires_at
       FROM public.call_places WHERE student_id = $1 AND line = $2`,
    [student(n), line]
  );
  return result.rows[0];
}

/** Makes student n's row look as if it was last heard from `seconds` earlier than it was. */
async function age(n: number, seconds: number, line = "live"): Promise<void> {
  await db.query(
    "UPDATE public.call_places SET last_seen_at = last_seen_at - make_interval(secs => $1) WHERE student_id = $2 AND line = $3",
    [seconds, student(n), line]
  );
}

/** How many rows a line holds: in a call, and waiting. */
async function counts(line = "live"): Promise<{ inCall: number; waiting: number }> {
  const result = await db.query<{ in_call: number; waiting: number }>(
    `SELECT count(*) FILTER (WHERE admitted_at IS NOT NULL)::int AS in_call,
            count(*) FILTER (WHERE admitted_at IS NULL)::int AS waiting
       FROM public.call_places WHERE line = $1`,
    [line]
  );
  return { inCall: result.rows[0]?.in_call ?? 0, waiting: result.rows[0]?.waiting ?? 0 };
}

const ACTIVE = { status: "active" };
const waiting = (position: number): CallPlaceClaim => ({ status: "waiting", position });

/** Limit 2: students 1 and 2 in a call, 3 and 4 in line in that order. */
async function fillLine(): Promise<void> {
  expect(await ask(1, { isJoin: true })).toEqual(ACTIVE);
  expect(await ask(2, { isJoin: true })).toEqual(ACTIVE);
  expect(await ask(3, { isJoin: true })).toEqual(waiting(1));
  expect(await ask(4, { isJoin: true })).toEqual(waiting(2));
}

// ── Who gets a place, and in what order ───

describe("the limit and the order of the line", () => {
  it("up to the limit get a place; the rest wait with their number, first come first served", async () => {
    await fillLine();
    expect(await counts()).toEqual({ inCall: 2, waiting: 2 });
    expect((await row(1))?.admitted_at).not.toBeNull();
    expect((await row(3))?.admitted_at).toBeNull();
    expect((await row(3))?.expires_at).toBeNull();
    // Asking again changes nobody's status or number.
    expect(await ask(4)).toEqual(waiting(2));
    expect(await ask(1)).toEqual(ACTIVE);
    expect(await ask(3)).toEqual(waiting(1));
  });

  it("one place freed: the second in line is not let in ahead of the first", async () => {
    await fillLine();
    await release(1);
    expect(await ask(4)).toEqual(waiting(2));
    expect(await ask(3)).toEqual(ACTIVE);
    expect(await ask(4)).toEqual(waiting(1));
    expect(await counts()).toEqual({ inCall: 2, waiting: 1 });
  });

  it("two places freed: the second in line gets in even before the first has asked", async () => {
    await fillLine();
    await release(1);
    await release(2);
    expect(await ask(4)).toEqual(ACTIVE);
    expect(await ask(3)).toEqual(ACTIVE);
  });

  it("the number in line counts down as the line moves", async () => {
    await setLimit("live", 1);
    expect(await ask(1, { isJoin: true })).toEqual(ACTIVE);
    for (const [n, position] of [[3, 1], [4, 2], [5, 3]] as const) {
      expect(await ask(n, { isJoin: true })).toEqual(waiting(position));
    }
    await release(1);
    expect(await ask(3)).toEqual(ACTIVE);
    expect(await ask(5)).toEqual(waiting(2));
    expect(await ask(4)).toEqual(waiting(1));
  });

  it("many students pressing Join together: never more calls than the limit, and a line with no gaps", async () => {
    await setLimit("live", 3);
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => ask(i + 1, { isJoin: true })));
    expect(answers.filter((answer) => answer.status === "active")).toHaveLength(3);
    const positions = answers.flatMap((answer) => (answer.status === "waiting" ? [answer.position] : []));
    expect(positions.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(await counts()).toEqual({ inCall: 3, waiting: 7 });
  });

  it("a limit of 0 lets nobody in", async () => {
    await setLimit("live", 0);
    expect(await ask(1, { isJoin: true })).toEqual(waiting(1));
  });
});

// ── A student who is away from the tab ───

describe("a place is only given while the tab is in front", () => {
  it("a student away from their tab is not given a free place", async () => {
    await setLimit("live", 1);
    expect(await ask(3, { isJoin: true, isReady: false })).toEqual(waiting(1));
    expect(await counts()).toEqual({ inCall: 0, waiting: 1 });
    expect(await ask(3)).toEqual(ACTIVE);
  });

  it("they are skipped, hold nobody up, keep their turn, and get in when they are back", async () => {
    await setLimit("live", 1);
    expect(await ask(1, { isJoin: true })).toEqual(ACTIVE);
    expect(await ask(3, { isJoin: true })).toEqual(waiting(1));
    expect(await ask(4, { isJoin: true })).toEqual(waiting(2));
    const joinedAt = (await row(3))?.joined_at.getTime();

    // Student 3 looks at another tab: student 4 is now next.
    expect(await ask(3, { isReady: false })).toEqual(waiting(1));
    expect(await ask(4)).toEqual(waiting(1));
    await release(1);
    expect(await ask(3, { isReady: false })).toEqual(waiting(1));
    expect(await ask(4)).toEqual(ACTIVE);

    // Back at the tab: first in line again, with the turn they had.
    expect(await ask(3)).toEqual(waiting(1));
    expect((await row(3))?.joined_at.getTime()).toBe(joinedAt);
    await release(4);
    expect(await ask(3)).toEqual(ACTIVE);
  });

  it("a waiting page not heard from for the quiet time no longer counts as ahead, and still keeps its turn", async () => {
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await ask(3, { isJoin: true });
    await ask(4, { isJoin: true });
    const joinedAt = (await row(3))?.joined_at.getTime();

    await age(3, CALL_PLACE_QUIET_SECONDS - 5);
    expect(await ask(4)).toEqual(waiting(2));
    await age(3, 6);
    expect(await ask(4)).toEqual(waiting(1));

    expect(await ask(3)).toEqual(waiting(1));
    expect((await row(3))?.joined_at.getTime()).toBe(joinedAt);
    expect(await ask(4)).toEqual(waiting(2));
  });
});

// ── One call per student ───

describe("one place per student: a second tab or device", () => {
  it("is told the student is elsewhere, and changes nothing", async () => {
    await ask(1, { isJoin: true });
    const before = await row(1);
    expect(await ask(1, { holder: tab(1, 2), isJoin: true })).toEqual({ status: "elsewhere" });
    expect(await row(1)).toEqual(before);
    expect(await counts()).toEqual({ inCall: 1, waiting: 0 });

    // The same for a student who is in line.
    await ask(2, { isJoin: true });
    await ask(3, { isJoin: true });
    expect(await ask(3, { holder: tab(3, 2), isJoin: true })).toEqual({ status: "elsewhere" });
    expect((await row(3))?.holder).toBe(tab(3));
  });

  it("takes the place over once the first tab has been silent for the quiet time; the first tab is then the one elsewhere", async () => {
    await ask(1, { isJoin: true });
    const joinedAt = (await row(1))?.joined_at.getTime();
    await age(1, CALL_PLACE_QUIET_SECONDS - 5);
    expect(await ask(1, { holder: tab(1, 2), isJoin: true })).toEqual({ status: "elsewhere" });

    await age(1, 6);
    expect(await ask(1, { holder: tab(1, 2), isJoin: true })).toEqual(ACTIVE);
    expect((await row(1))?.holder).toBe(tab(1, 2));
    expect((await row(1))?.joined_at.getTime()).toBe(joinedAt);
    expect(await counts()).toEqual({ inCall: 1, waiting: 0 });
    expect(await ask(1)).toEqual({ status: "elsewhere" });
  });

  it("taking over a row in line keeps its turn", async () => {
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await ask(3, { isJoin: true });
    await ask(4, { isJoin: true });
    await age(3, CALL_PLACE_QUIET_SECONDS + 1);
    expect(await ask(3, { holder: tab(3, 2), isJoin: true })).toEqual(waiting(1));
    expect(await ask(4)).toEqual(waiting(2));
  });

  it("the row follows the tab's attempt and stage", async () => {
    await ask(1, { isJoin: true });
    await claimCallPlace({ studentId: student(1), attemptId: attempt(1), stage: "objections", holder: tab(1), isReady: true, isJoin: true });
    expect((await row(1))?.stage).toBe("objections");
    expect(await counts()).toEqual({ inCall: 1, waiting: 0 });
  });
});

// ── Places that free themselves ───

describe("a place nobody is behind any more frees itself", () => {
  it("a call not heard from for the stale time loses its place to the next in line", async () => {
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await ask(3, { isJoin: true });

    await age(1, CALL_PLACE_STALE_SECONDS - 5);
    expect(await ask(3)).toEqual(waiting(1));
    await age(1, 6);
    expect(await ask(3)).toEqual(ACTIVE);
    expect(await row(1)).toBeUndefined();
  });

  it("a call past its hard maximum loses its place even while it keeps beating", async () => {
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await ask(3, { isJoin: true });
    await db.query("UPDATE public.call_places SET expires_at = clock_timestamp() - interval '1 second' WHERE student_id = $1", [student(1)]);
    expect(await ask(3)).toEqual(ACTIVE);
    expect(await row(1)).toBeUndefined();
    // Its next beat finds no place and no free one: the page ends the call.
    expect(await ask(1)).toEqual(waiting(1));
  });

  it("a row in line not heard from for the longer waiting time is removed", async () => {
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await ask(3, { isJoin: true });
    await age(3, CALL_PLACE_WAITING_STALE_SECONDS - 5);
    await ask(1);
    expect(await row(3)).toBeDefined();
    await age(3, 6);
    await ask(1);
    expect(await row(3)).toBeUndefined();
  });

  it("after a long drop the call gets its place back when one is free, and otherwise goes to the back of the line", async () => {
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await age(1, CALL_PLACE_STALE_SECONDS + 1);
    expect(await ask(1)).toEqual(ACTIVE);

    await ask(3, { isJoin: true });
    await age(1, CALL_PLACE_STALE_SECONDS + 1);
    expect(await ask(1)).toEqual(waiting(2));
    expect(await ask(3)).toEqual(ACTIVE);
  });

  it("the hard maximum is the longest call's last stop plus the connect allowance, and starts again at Join only", async () => {
    expect(CALL_PLACE_MAX_SECONDS).toBe(1080 + 180);
    await ask(1, { isJoin: true });
    const first = await row(1);
    expect((first?.expires_at?.getTime() ?? 0) - (first?.admitted_at?.getTime() ?? 0)).toBe(CALL_PLACE_MAX_SECONDS * 1000);

    // Ten seconds left on the place.
    await db.query(
      `UPDATE public.call_places
          SET admitted_at = clock_timestamp() - interval '20 minutes', expires_at = clock_timestamp() + interval '10 seconds'
        WHERE student_id = $1`,
      [student(1)]
    );
    const short = await row(1);
    expect(await ask(1)).toEqual(ACTIVE);
    expect((await row(1))?.expires_at?.getTime()).toBe(short?.expires_at?.getTime());

    // A new call on the same place: the full maximum again.
    expect(await ask(1, { isJoin: true })).toEqual(ACTIVE);
    const again = await row(1);
    expect((again?.expires_at?.getTime() ?? 0) - (again?.admitted_at?.getTime() ?? 0)).toBe(CALL_PLACE_MAX_SECONDS * 1000);
    expect(again?.admitted_at?.getTime()).toBeGreaterThan(short?.admitted_at?.getTime() ?? 0);
  });
});

// ── The limit ───

describe("the limit, changed while calls are running", () => {
  it("lowered: nobody is cut off, and nobody new gets in until the calls fall below it", async () => {
    await fillLine();
    await setLimit("live", 1);
    expect(await ask(3)).toEqual(waiting(1));
    expect(await ask(1)).toEqual(ACTIVE);
    expect(await ask(2)).toEqual(ACTIVE);
    expect(await counts()).toEqual({ inCall: 2, waiting: 2 });

    await release(1);
    expect(await ask(3)).toEqual(waiting(1));
    await release(2);
    expect(await ask(3)).toEqual(ACTIVE);
    expect(await ask(4)).toEqual(waiting(1));
  });

  it("raised: the front of the line gets in at its next check", async () => {
    await fillLine();
    await setLimit("live", 3);
    expect(await ask(4)).toEqual(waiting(2));
    expect(await ask(3)).toEqual(ACTIVE);
    expect(await ask(4)).toEqual(waiting(1));
  });

  it("a line with no limit set: every claim fails and nothing is written", async () => {
    await db.exec("DELETE FROM public.call_lines WHERE line = 'live'");
    await expect(ask(1, { isJoin: true })).rejects.toThrow(/claim_call_place failed.*has no limit/);
    expect(await counts()).toEqual({ inCall: 0, waiting: 0 });
  });
});

// ── Whose attempt, and which line ───

describe("the attempt and the line", () => {
  it("an attempt that isn't the student's own is refused and nothing is written", async () => {
    expect(
      await claimCallPlace({ studentId: student(1), attemptId: attempt(2), stage: "discovery", holder: tab(1), isReady: true, isJoin: true })
    ).toEqual({ status: "refused" });
    expect(await counts()).toEqual({ inCall: 0, waiting: 0 });
  });

  it.each(["", "false", "TRUE", "1"])("the tester flag %j: the live line", (flag) => {
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", flag);
    expect(callLineName()).toBe("live");
  });

  it("a server with the tester flag on has a line and a limit of its own: it never touches the live line", async () => {
    await setLimit("live", 1);
    expect(await ask(1, { isJoin: true })).toEqual(ACTIVE);
    expect(await ask(3, { isJoin: true })).toEqual(waiting(1));

    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "true");
    expect(callLineName()).toBe("test");
    // The test line's limit is 1 and it is empty, whatever the live line holds.
    expect(await ask(3, { isJoin: true })).toEqual(ACTIVE);
    expect(await ask(4, { isJoin: true })).toEqual(waiting(1));
    expect(await counts("test")).toEqual({ inCall: 1, waiting: 1 });
    expect(await counts("live")).toEqual({ inCall: 1, waiting: 1 });
    expect(await keeps(who(3))).toBe(true);
    expect(await keeps(who(1))).toBe(false);
    await release(3);
    expect(await row(3, "test")).toBeUndefined();
    expect(await row(3, "live")).toBeDefined();

    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "");
    expect(await keeps(who(3))).toBe(false);
    expect(await keeps(who(1))).toBe(true);
  });
});

// ── Giving the place back ───

describe("releaseCallPlace", () => {
  it("removes the tab's own row only: another tab's key, or nothing to give back, changes nothing", async () => {
    await ask(1, { isJoin: true });
    await release(1, tab(1, 2));
    expect(await row(1)).toBeDefined();
    await release(2);
    expect(await counts()).toEqual({ inCall: 1, waiting: 0 });
    await release(1);
    expect(await row(1)).toBeUndefined();
    await release(1);
  });

  it("a student who leaves the line moves everyone behind up", async () => {
    await fillLine();
    await ask(5, { isJoin: true });
    await release(3);
    expect(await ask(5)).toEqual(waiting(2));
    expect(await ask(4)).toEqual(waiting(1));
  });
});

// ── The call routes' check, which is also a heartbeat ───

describe("keepCallPlace: the check every call route makes", () => {
  it("true for the student's own place in a call; false while only in line, for another attempt or another stage", async () => {
    await fillLine();
    expect(await keeps(who(1))).toBe(true);
    expect(await keeps(who(3))).toBe(false);
    expect(await keeps(who(5))).toBe(false);
    expect(await keeps({ ...who(1), attemptId: attempt(2) })).toBe(false);
    expect(await keeps({ ...who(1), stage: "objections" })).toBe(false);
  });

  it("it is a heartbeat: a true answer moves last_seen_at forward, in the same statement", async () => {
    await ask(1, { isJoin: true });
    await age(1, 40);
    const before = (await row(1))?.last_seen_at.getTime() ?? 0;
    expect(await keeps(who(1))).toBe(true);
    const after = (await row(1))?.last_seen_at.getTime() ?? 0;
    expect(after - before).toBeGreaterThanOrEqual(39_000);
    expect(Math.abs(Date.now() - after)).toBeLessThan(10_000);
  });

  it("a call kept alive only by its own requests is not swept, however quiet its timer", async () => {
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await ask(3, { isJoin: true });
    // The page's timer has been silent for almost the stale time; a turn comes in.
    await age(1, CALL_PLACE_STALE_SECONDS - 5);
    expect(await keeps(who(1))).toBe(true);
    await age(1, CALL_PLACE_STALE_SECONDS - 5);
    expect(await ask(3)).toEqual(waiting(1));
    expect(await row(1)).toBeDefined();
    // Without that turn the place would have gone.
    await age(1, 6);
    expect(await ask(3)).toEqual(ACTIVE);
  });

  it("a false answer changes nothing: it never brings back a stale or expired place, and never gives one", async () => {
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await ask(3, { isJoin: true });

    await age(1, CALL_PLACE_STALE_SECONDS + 1);
    const stale = await row(1);
    expect(await keeps(who(1))).toBe(false);
    expect(await row(1)).toEqual(stale);

    const inLine = await row(3);
    expect(await keeps(who(3))).toBe(false);
    expect(await row(3)).toEqual(inLine);

    await db.exec("DELETE FROM public.call_places");
    await ask(1, { isJoin: true });
    await db.query("UPDATE public.call_places SET expires_at = clock_timestamp() - interval '1 second' WHERE student_id = $1", [student(1)]);
    const expired = await row(1);
    expect(await keeps(who(1))).toBe(false);
    expect(await row(1)).toEqual(expired);
  });

  it("a database failure counts as no place: it is logged and never thrown", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await keeps({ ...who(1), attemptId: "not-an-id" })).toBe(false);
    expect(errorLog).toHaveBeenCalledWith("[call-place] the place check failed:", expect.anything());
    errorLog.mockRestore();
  });
});

// ── The rate check inside the place check ───

describe("keepCallPlace: the route's rate cap rides in the same database call", () => {
  /** The counter rows of an action, as stored. */
  async function counted(action: string): Promise<Array<{ subject: string; window_seconds: number; count: number }>> {
    const result = await db.query<{ subject: string; window_seconds: number; count: number }>(
      "SELECT subject, window_seconds, count FROM public.action_counts WHERE action = $1 ORDER BY window_seconds",
      [action]
    );
    return result.rows;
  }
  const PASS_CAP = ACTION_LIMITS.call_hearing_pass[0].max;

  it("a student with no place is refused as before, and nothing is counted", async () => {
    expect(await keepCallPlace(who(1), "call_turn")).toEqual({ hasPlace: false });
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await ask(3, { isJoin: true });
    expect(await keepCallPlace(who(3), "call_turn")).toEqual({ hasPlace: false });
    expect(await counted("call_turn")).toEqual([]);
  });

  it("with a place: allowed and counted once per window, under the student", async () => {
    await ask(1, { isJoin: true });
    expect(await keepCallPlace(who(1), "call_turn")).toEqual({ hasPlace: true, refusal: null });
    expect(await keepCallPlace(who(1), "call_turn")).toEqual({ hasPlace: true, refusal: null });
    expect(await counted("call_turn")).toEqual([
      { subject: `student:${student(1)}`, window_seconds: 60, count: 2 },
      { subject: `student:${student(1)}`, window_seconds: 86_400, count: 2 },
    ]);
  });

  it("at the cap the request is refused with the wait, the place is still refreshed, and the count stops at the cap", async () => {
    await ask(1, { isJoin: true });
    for (let i = 0; i < PASS_CAP; i += 1) {
      expect((await keepCallPlace(who(1), "call_hearing_pass")), `request ${i + 1}`).toEqual({ hasPlace: true, refusal: null });
    }
    await age(1, 40);
    const before = (await row(1))?.last_seen_at.getTime() ?? 0;
    const refused = await keepCallPlace(who(1), "call_hearing_pass");
    expect(refused.hasPlace).toBe(true);
    const refusal = refused.hasPlace ? refused.refusal : null;
    expect(refusal?.windowSeconds).toBe(60);
    expect(refusal?.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(refusal?.retryAfterSeconds).toBeLessThanOrEqual(60);
    // Still a heartbeat.
    expect(((await row(1))?.last_seen_at.getTime() ?? 0) - before).toBeGreaterThanOrEqual(39_000);
    // The refused request is not counted, and never reaches the day's count.
    expect(await counted("call_hearing_pass")).toEqual([
      { subject: `student:${student(1)}`, window_seconds: 60, count: PASS_CAP },
      { subject: `student:${student(1)}`, window_seconds: 86_400, count: PASS_CAP },
    ]);
  });

  it("each action has its own count, and so has each student", async () => {
    await ask(1, { isJoin: true });
    await ask(2, { isJoin: true });
    for (let i = 0; i < PASS_CAP; i += 1) {
      await keepCallPlace(who(1), "call_hearing_pass");
    }
    expect((await keepCallPlace(who(1), "call_hearing_pass"))).toMatchObject({ hasPlace: true, refusal: { windowSeconds: 60 } });
    expect(await keepCallPlace(who(1), "call_turn")).toEqual({ hasPlace: true, refusal: null });
    expect(await keepCallPlace(who(2), "call_hearing_pass")).toEqual({ hasPlace: true, refusal: null });
  });

  it("a server with the tester flag on counts apart", async () => {
    vi.stubEnv("TEMPO_TEST_BYPASS_GATES", "true");
    await ask(1, { isJoin: true });
    await keepCallPlace(who(1), "call_turn");
    expect((await counted("call_turn")).map((counter) => counter.subject)).toEqual([
      `test:student:${student(1)}`,
      `test:student:${student(1)}`,
    ]);
  });
});

// ── Session starts per Join ───

describe("a Join allows only a few vendor session starts", () => {
  const starts = async (n: number): Promise<number | undefined> =>
    (await db.query<{ session_starts: number }>("SELECT session_starts FROM public.call_places WHERE student_id = $1", [student(n)]))
      .rows[0]?.session_starts;

  it("asking counts nothing; counting adds one; the number allowed is the cap", async () => {
    expect(CALL_SESSION_STARTS_PER_JOIN).toBe(3);
    await ask(1, { isJoin: true });
    expect(await mayStartCallSession(who(1))).toBe(true);
    expect(await mayStartCallSession(who(1))).toBe(true);
    expect(await starts(1)).toBe(0);
    for (let i = 1; i <= CALL_SESSION_STARTS_PER_JOIN; i += 1) {
      expect(await mayStartCallSession(who(1)), `ask ${i}`).toBe(true);
      expect(await countCallSessionStart(who(1)), `count ${i}`).toBe(true);
      expect(await starts(1)).toBe(i);
    }
    // No start left: asking says no, and a count that lost the race is refused.
    expect(await mayStartCallSession(who(1))).toBe(false);
    expect(await countCallSessionStart(who(1))).toBe(false);
    expect(await starts(1)).toBe(CALL_SESSION_STARTS_PER_JOIN);
    // The place itself is still good for its turns.
    expect(await keeps(who(1))).toBe(true);
  });

  it("counts sent together never pass the cap", async () => {
    await ask(1, { isJoin: true });
    const answers = await Promise.all(Array.from({ length: 8 }, () => countCallSessionStart(who(1))));
    expect(answers.filter(Boolean)).toHaveLength(CALL_SESSION_STARTS_PER_JOIN);
    expect(await starts(1)).toBe(CALL_SESSION_STARTS_PER_JOIN);
  });

  it("a new Join starts them again; a beat does not", async () => {
    await ask(1, { isJoin: true });
    for (let i = 0; i < CALL_SESSION_STARTS_PER_JOIN; i += 1) {
      await countCallSessionStart(who(1));
    }
    expect(await ask(1)).toEqual(ACTIVE);
    expect(await mayStartCallSession(who(1))).toBe(false);
    expect(await ask(1, { isJoin: true })).toEqual(ACTIVE);
    expect(await starts(1)).toBe(0);
    expect(await mayStartCallSession(who(1))).toBe(true);
  });

  it("it is the place check too: no place, only in line, another stage, stale or expired all say no", async () => {
    expect(await mayStartCallSession(who(1))).toBe(false);
    await setLimit("live", 1);
    await ask(1, { isJoin: true });
    await ask(3, { isJoin: true });
    expect(await mayStartCallSession(who(3))).toBe(false);
    expect(await countCallSessionStart(who(3))).toBe(false);
    expect(await mayStartCallSession({ ...who(1), stage: "objections" })).toBe(false);
    await age(1, CALL_PLACE_STALE_SECONDS + 1);
    expect(await mayStartCallSession(who(1))).toBe(false);
    expect(await starts(1)).toBe(0);
  });

  it("asking and counting both refresh the place, as a heartbeat", async () => {
    await ask(1, { isJoin: true });
    await age(1, 40);
    const before = (await row(1))?.last_seen_at.getTime() ?? 0;
    expect(await mayStartCallSession(who(1))).toBe(true);
    expect(((await row(1))?.last_seen_at.getTime() ?? 0) - before).toBeGreaterThanOrEqual(39_000);
  });

  it("a database failure counts as no: logged, never thrown", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await mayStartCallSession({ ...who(1), attemptId: "not-an-id" })).toBe(false);
    expect(await countCallSessionStart({ ...who(1), attemptId: "not-an-id" })).toBe(false);
    expect(errorLog).toHaveBeenCalledWith("[call-place] the session check failed:", expect.anything());
    errorLog.mockRestore();
  });
});
