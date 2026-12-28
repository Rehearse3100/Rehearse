/**
 * action-limits-setup.test.ts
 * The rate limits in the database setup, on a local in-memory Postgres (PGlite; no live
 * database): after supabase/FULL-SETUP.sql the counters table (action_counts) exists with
 * RLS on, no policies and no privileges for anon or authenticated; call_places has its
 * session_starts column; and only the service role may run the three new functions.
 * supabase/2026-12-27-action-limits.sql builds the same on a database set up before, runs
 * twice cleanly, and is safe to run BEFORE the new code is deployed: the two functions the
 * code that is live today calls (claim_call_place and keep_call_place) keep their exact
 * arguments and answers, and still work when called the way that code calls them.
 * Neither file holds a cap: the caps are in the server's code.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEMPO_SIMULATION_ID } from "@/lib/constants";
import { adaptFullSetupForPglite, createSetupDatabase } from "./helpers/pglite-harness";

const MIGRATION_FILE = "supabase/2026-12-27-action-limits.sql";
const EARLIER_FILE = "supabase/2026-12-27-call-places.sql";
const read = (file: string): string => readFileSync(join(process.cwd(), file), "utf8");
const MIGRATION = adaptFullSetupForPglite(read(MIGRATION_FILE));
const EARLIER = adaptFullSetupForPglite(read(EARLIER_FILE));

const BROWSER_ROLES = ["anon", "authenticated"];
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE"];
/** The three new functions, with their argument types (as the privilege check needs them). */
const NEW_FUNCTIONS = [
  "public.take_action(text, text, integer[], integer[])",
  "public.keep_call_place_limited(text, uuid, uuid, text, integer, text, text, integer[], integer[])",
  "public.use_call_session(text, uuid, uuid, text, integer, integer, boolean)",
];
/** The arguments of the two functions the code that is live today calls: these must never change in place. */
const LIVE_CLAIM_ARGUMENTS =
  "p_line text, p_student_id uuid, p_attempt_id uuid, p_stage text, p_holder text, p_is_ready boolean, p_is_join boolean, p_quiet_seconds integer, p_stale_seconds integer, p_waiting_stale_seconds integer, p_max_seconds integer";
const LIVE_KEEP_ARGUMENTS = "p_line text, p_student_id uuid, p_attempt_id uuid, p_stage text, p_stale_seconds integer";

const STUDENT = "00000000-0000-4000-8000-000000000001";
const ATTEMPT = "00000000-0000-4000-9000-000000000001";

let dataDir: string;
let db: PGlite;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "rehearse-action-limits-setup-"));
  db = await createSetupDatabase(dataDir);
}, 60_000);

afterAll(async () => {
  await db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function value<T>(sql: string): Promise<T> {
  const result = await db.query(sql);
  return Object.values(result.rows[0] as Record<string, unknown>)[0] as T;
}

const argumentsOf = (name: string): Promise<string> =>
  value<string>(`SELECT pg_get_function_identity_arguments(oid) FROM pg_proc WHERE proname = '${name}' AND pronamespace = 'public'::regnamespace`);
const answerOf = (name: string): Promise<string> =>
  value<string>(`SELECT pg_get_function_result(oid) FROM pg_proc WHERE proname = '${name}' AND pronamespace = 'public'::regnamespace`);
const overloads = (name: string): Promise<number> =>
  value<number>(`SELECT count(*)::int FROM pg_proc WHERE proname = '${name}' AND pronamespace = 'public'::regnamespace`);

/** Everything the setup promises about the counters, the column and the three functions. */
async function expectRateLimitsSetUp(): Promise<void> {
  expect(await value<boolean>("SELECT relrowsecurity FROM pg_class WHERE oid = 'public.action_counts'::regclass")).toBe(true);
  expect(await value<number>("SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'action_counts'")).toBe(0);
  for (const privilege of PRIVILEGES) {
    for (const role of BROWSER_ROLES) {
      expect(await value<boolean>(`SELECT has_table_privilege('${role}', 'public.action_counts', '${privilege}')`), `${role} ${privilege}`).toBe(false);
    }
    expect(await value<boolean>(`SELECT has_table_privilege('service_role', 'public.action_counts', '${privilege}')`), privilege).toBe(true);
  }
  for (const fn of NEW_FUNCTIONS) {
    for (const role of BROWSER_ROLES) {
      expect(await value<boolean>(`SELECT has_function_privilege('${role}', '${fn}', 'EXECUTE')`), `${role} ${fn}`).toBe(false);
    }
    expect(await value<boolean>(`SELECT has_function_privilege('service_role', '${fn}', 'EXECUTE')`), fn).toBe(true);
  }
  const column = await db.query(
    `SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'call_places' AND column_name = 'session_starts'`
  );
  expect(column.rows).toEqual([{ data_type: "integer", is_nullable: "NO", column_default: "0" }]);
}

/** The two functions the live code calls: same arguments, same answer, one of each, still closed to the browser. */
async function expectLiveFunctionsUnchanged(): Promise<void> {
  expect(await argumentsOf("claim_call_place")).toBe(LIVE_CLAIM_ARGUMENTS);
  expect(await answerOf("claim_call_place")).toBe("TABLE(place_status text, line_position integer)");
  expect(await overloads("claim_call_place")).toBe(1);
  expect(await argumentsOf("keep_call_place")).toBe(LIVE_KEEP_ARGUMENTS);
  expect(await answerOf("keep_call_place")).toBe("boolean");
  expect(await overloads("keep_call_place")).toBe(1);
  for (const role of BROWSER_ROLES) {
    expect(await value<boolean>(`SELECT has_function_privilege('${role}', 'public.claim_call_place(text, uuid, uuid, text, text, boolean, boolean, integer, integer, integer, integer)', 'EXECUTE')`)).toBe(false);
    expect(await value<boolean>(`SELECT has_function_privilege('${role}', 'public.keep_call_place(text, uuid, uuid, text, integer)', 'EXECUTE')`)).toBe(false);
  }
}

/** Calls the two functions exactly as the code that is live today does: by these argument names. */
async function callAsTheLiveCodeDoes(): Promise<{ claim: unknown; keep: unknown }> {
  const claim = await db.query(
    `SELECT * FROM public.claim_call_place(
       p_line => 'live', p_student_id => $1, p_attempt_id => $2, p_stage => 'discovery', p_holder => 'a-tab-key-of-16-chars',
       p_is_ready => true, p_is_join => true, p_quiet_seconds => 30, p_stale_seconds => 75,
       p_waiting_stale_seconds => 180, p_max_seconds => 1260)`,
    [STUDENT, ATTEMPT]
  );
  const keep = await db.query(
    `SELECT public.keep_call_place(
       p_line => 'live', p_student_id => $1, p_attempt_id => $2, p_stage => 'discovery', p_stale_seconds => 75) AS kept`,
    [STUDENT, ATTEMPT]
  );
  return { claim: claim.rows, keep: keep.rows };
}

describe("FULL-SETUP.sql", () => {
  it("the counters are server only, the three functions too, and call_places counts session starts", async () => {
    await expectRateLimitsSetUp();
  });

  it("the counters' key is the subject, the action and the window", async () => {
    const key = await value<string>(
      "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.action_counts'::regclass AND contype = 'p'"
    );
    expect(key).toBe("PRIMARY KEY (subject, action, window_seconds, window_start)");
  });

  it("no counter is stored by the setup", async () => {
    expect(await value<number>("SELECT count(*)::int FROM public.action_counts")).toBe(0);
  });
});

describe(`${MIGRATION_FILE}: safe to run before the new code is deployed`, () => {
  it("on a database as the live one is today: it adds what is new, twice over, and what the live code calls is unchanged and still works", async () => {
    // The state before this change: the waiting line as supabase/2026-12-27-call-places.sql built it.
    await db.exec(`
      DROP FUNCTION public.take_action(text, text, integer[], integer[]);
      DROP FUNCTION public.keep_call_place_limited(text, uuid, uuid, text, integer, text, text, integer[], integer[]);
      DROP FUNCTION public.use_call_session(text, uuid, uuid, text, integer, integer, boolean);
      DROP TABLE public.action_counts;
      ALTER TABLE public.call_places DROP COLUMN session_starts;
    `);
    await db.exec(EARLIER);
    await expectLiveFunctionsUnchanged();

    // No account rows in this test: the foreign keys to students are not checked on this connection.
    await db.exec("SET session_replication_role = 'replica';");
    await db.query("INSERT INTO public.attempts (id, student_id, simulation_id) VALUES ($1, $2, $3)", [ATTEMPT, STUDENT, TEMPO_SIMULATION_ID]);
    await db.exec("INSERT INTO public.call_lines (line, place_limit) VALUES ('live', 1)");
    const before = await callAsTheLiveCodeDoes();
    expect(before).toEqual({ claim: [{ place_status: "active", line_position: null }], keep: [{ kept: true }] });

    await db.exec(MIGRATION);
    await db.exec(MIGRATION);
    await expectRateLimitsSetUp();
    await expectLiveFunctionsUnchanged();
    // The place the live code holds is still there, and the same calls give the same answers.
    expect(await callAsTheLiveCodeDoes()).toEqual(before);
    expect(await value<number>("SELECT session_starts FROM public.call_places")).toBe(0);

    await db.exec("DELETE FROM public.call_places; DELETE FROM public.call_lines; DELETE FROM public.attempts;");
    await db.exec("SET session_replication_role = 'origin';");
  });
});

describe("the SQL itself", () => {
  it.each([MIGRATION_FILE, "supabase/FULL-SETUP.sql"])("%s creates the counters and stores no cap and no count", (file) => {
    // What runs: the file without its comment lines.
    const statements = read(file)
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(statements).toMatch(/CREATE TABLE IF NOT EXISTS public\.action_counts/);
    expect(statements).toMatch(/ADD COLUMN IF NOT EXISTS session_starts integer NOT NULL DEFAULT 0/);
    expect(statements).not.toMatch(/INSERT INTO public\.action_counts\s*\(/);
    expect(statements).not.toMatch(/keep_call_place\(\s*p_line text[^)]*p_action/);
  });

  it("both files hold the three new functions and the claim, word for word", () => {
    const fn = (file: string, name: string): string =>
      read(file).match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?\\$\\$;`))?.[0] ?? "";
    for (const name of ["take_action", "keep_call_place_limited", "use_call_session", "claim_call_place"]) {
      expect(fn(MIGRATION_FILE, name), name).not.toBe("");
      expect(fn("supabase/FULL-SETUP.sql", name), name).toBe(fn(MIGRATION_FILE, name));
    }
  });

  it("the later file never re-creates keep_call_place: the live code's check is not touched", () => {
    expect(read(MIGRATION_FILE)).not.toMatch(/CREATE OR REPLACE FUNCTION public\.keep_call_place\(/);
  });
});
