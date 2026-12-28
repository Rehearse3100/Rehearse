/**
 * call-places-setup.test.ts
 * The waiting line for live calls in the database setup, on a local in-memory Postgres
 * (PGlite; no live database): after supabase/FULL-SETUP.sql the two tables call_lines and
 * call_places exist with RLS on, no policies and no privileges for anon or authenticated;
 * one student can hold one place per line; and only the service role may run the two
 * functions, claim_call_place and keep_call_place. supabase/2026-12-27-call-places.sql
 * builds the same on a database set up before, runs twice cleanly and keeps what is
 * stored. Neither file sets a limit.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adaptFullSetupForPglite, createSetupDatabase } from "./helpers/pglite-harness";

const MIGRATION_FILE = "supabase/2026-12-27-call-places.sql";
const read = (file: string): string => readFileSync(join(process.cwd(), file), "utf8");
const MIGRATION = adaptFullSetupForPglite(read(MIGRATION_FILE));

const TABLES = ["call_lines", "call_places"];
const BROWSER_ROLES = ["anon", "authenticated"];
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE"];
/** The two functions, with their argument types (as the privilege check needs them). */
const FUNCTIONS = [
  "public.claim_call_place(text, uuid, uuid, text, text, boolean, boolean, integer, integer, integer, integer)",
  "public.keep_call_place(text, uuid, uuid, text, integer)",
];

let dataDir: string;
let db: PGlite;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "rehearse-call-places-setup-"));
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

/** Everything the setup promises about the two tables and the two functions. */
async function expectWaitingLineSetUp(): Promise<void> {
  for (const table of TABLES) {
    expect(await value<boolean>(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.${table}'::regclass`), table).toBe(true);
    expect(
      await value<number>(`SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = '${table}'`),
      `${table} policies`
    ).toBe(0);
    for (const privilege of PRIVILEGES) {
      for (const role of BROWSER_ROLES) {
        expect(
          await value<boolean>(`SELECT has_table_privilege('${role}', 'public.${table}', '${privilege}')`),
          `${role} ${privilege} ${table}`
        ).toBe(false);
      }
      expect(
        await value<boolean>(`SELECT has_table_privilege('service_role', 'public.${table}', '${privilege}')`),
        `service_role ${privilege} ${table}`
      ).toBe(true);
    }
  }
  for (const fn of FUNCTIONS) {
    for (const role of BROWSER_ROLES) {
      expect(await value<boolean>(`SELECT has_function_privilege('${role}', '${fn}', 'EXECUTE')`), `${role} ${fn}`).toBe(false);
    }
    expect(await value<boolean>(`SELECT has_function_privilege('service_role', '${fn}', 'EXECUTE')`), fn).toBe(true);
  }
}

describe("FULL-SETUP.sql", () => {
  it("the two tables are server only (RLS on, no policies, nothing for anon or authenticated) and so are the two functions", async () => {
    await expectWaitingLineSetUp();
  });

  it("one place per student per line is a rule of the table itself", async () => {
    const constraints = await db.query<{ conname: string; definition: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        WHERE conrelid = 'public.call_places'::regclass AND contype = 'u'`
    );
    expect(constraints.rows).toEqual([{ conname: "call_places_one_per_student", definition: "UNIQUE (line, student_id)" }]);
  });

  it("the stage is plain text with no list of allowed values: the schema stays generic", async () => {
    const checks = await value<number>(
      "SELECT count(*)::int FROM pg_constraint WHERE conrelid = 'public.call_places'::regclass AND contype = 'c'"
    );
    expect(checks).toBe(0);
  });

  it("no line has a limit until one is stored", async () => {
    expect(await value<number>("SELECT count(*)::int FROM public.call_lines")).toBe(0);
  });
});

describe(`${MIGRATION_FILE} on a database set up before`, () => {
  it("builds the tables and functions, twice over, with the same locks", async () => {
    // The state before this change.
    await db.exec(`
      DROP FUNCTION public.claim_call_place(text, uuid, uuid, text, text, boolean, boolean, integer, integer, integer, integer);
      DROP FUNCTION public.keep_call_place(text, uuid, uuid, text, integer);
      DROP TABLE public.call_places;
      DROP TABLE public.call_lines;
    `);
    expect(await value<number>("SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'call\\_%'")).toBe(0);

    await db.exec(MIGRATION);
    await db.exec(MIGRATION);
    await expectWaitingLineSetUp();
    expect(await value<number>("SELECT count(*)::int FROM public.call_lines")).toBe(0);
  });

  it("a limit stored afterwards survives the file being run again", async () => {
    await db.exec("INSERT INTO public.call_lines (line, place_limit) VALUES ('live', 15)");
    await db.exec(MIGRATION);
    const lines = await db.query("SELECT line, place_limit FROM public.call_lines");
    expect(lines.rows).toEqual([{ line: "live", place_limit: 15 }]);
    await db.exec("DELETE FROM public.call_lines");
  });
});

describe("no limit in the SQL", () => {
  it.each([MIGRATION_FILE, "supabase/FULL-SETUP.sql"])("%s creates the line's tables and never stores a limit", (file) => {
    // What runs: the file without its comment lines (the INSERT to copy is a comment).
    const statements = read(file)
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(statements).toMatch(/CREATE TABLE IF NOT EXISTS public\.call_lines/);
    expect(statements).toMatch(/CREATE TABLE IF NOT EXISTS public\.call_places/);
    expect(statements).not.toMatch(/INSERT INTO public\.call_lines/);
    expect(statements).not.toMatch(/place_limit\s*=/);
  });

  it("FULL-SETUP.sql holds keep_call_place word for word; its claim is the later file's (the same arguments and answer, one more column set at Join)", () => {
    const fn = (file: string, name: string): string =>
      read(file).match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?\\$\\$;`))?.[0] ?? "";
    const LATER_FILE = "supabase/2026-12-27-action-limits.sql";
    expect(fn(MIGRATION_FILE, "keep_call_place")).not.toBe("");
    expect(fn("supabase/FULL-SETUP.sql", "keep_call_place")).toBe(fn(MIGRATION_FILE, "keep_call_place"));
    expect(fn(LATER_FILE, "claim_call_place")).not.toBe("");
    expect(fn("supabase/FULL-SETUP.sql", "claim_call_place")).toBe(fn(LATER_FILE, "claim_call_place"));
    // The later claim differs from the first in exactly one way: a Join on a held place also resets the session starts.
    const withoutReset = fn(LATER_FILE, "claim_call_place")
      .replace("its maximum length and its session starts\n      -- begin again.", "its maximum length starts again.")
      .replace("p_max_seconds),\n          session_starts = 0", "p_max_seconds)");
    expect(withoutReset).toBe(fn(MIGRATION_FILE, "claim_call_place"));
  });
});
