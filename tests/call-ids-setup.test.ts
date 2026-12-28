/**
 * call-ids-setup.test.ts
 * The split call's voice and avatar id columns in the database setup, on a local
 * in-memory Postgres (PGlite; no live database): after supabase/FULL-SETUP.sql the
 * simulations table has call_voice_ids and call_avatar_ids (JSON maps, empty by default),
 * Tempo's row holds no ids in them, and its Anam ids are as they were.
 * supabase/2026-12-27-call-voice-and-avatar-ids.sql adds the same two columns to a
 * database set up before, runs twice cleanly, and never overwrites ids already stored.
 * Neither file writes an id into those columns.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEMPO_SIMULATION_ID } from "@/lib/constants";
import { adaptFullSetupForPglite, createSetupDatabase } from "./helpers/pglite-harness";

const MIGRATION_FILE = "supabase/2026-12-27-call-voice-and-avatar-ids.sql";
const read = (file: string): string => readFileSync(join(process.cwd(), file), "utf8");
const MIGRATION = adaptFullSetupForPglite(read(MIGRATION_FILE));

type Column = { column_name: string; data_type: string; is_nullable: string; column_default: string | null };

let dataDir: string;
let db: PGlite;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "rehearse-call-ids-"));
  db = await createSetupDatabase(dataDir);
}, 60_000);

afterAll(async () => {
  await db?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function callIdColumns(): Promise<Column[]> {
  const result = await db.query<Column>(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'simulations'
        AND column_name IN ('call_voice_ids', 'call_avatar_ids')
      ORDER BY column_name`
  );
  return result.rows;
}

async function tempoRow(): Promise<Record<string, unknown>> {
  const result = await db.query<Record<string, unknown>>(
    `SELECT call_voice_ids, call_avatar_ids, anam_avatar_ids, anam_voice_ids
       FROM public.simulations WHERE id = '${TEMPO_SIMULATION_ID}'`
  );
  return result.rows[0] as Record<string, unknown>;
}

const EMPTY_MAP_COLUMNS: Column[] = [
  { column_name: "call_avatar_ids", data_type: "jsonb", is_nullable: "NO", column_default: "'{}'::jsonb" },
  { column_name: "call_voice_ids", data_type: "jsonb", is_nullable: "NO", column_default: "'{}'::jsonb" },
];

describe("FULL-SETUP.sql", () => {
  it("simulations has the two id maps, empty by default", async () => {
    expect(await callIdColumns()).toEqual(EMPTY_MAP_COLUMNS);
  });

  it("Tempo's row holds no call ids, and its Anam ids are as they were", async () => {
    const row = await tempoRow();
    expect(row.call_voice_ids).toEqual({});
    expect(row.call_avatar_ids).toEqual({});
    expect(Object.keys(row.anam_avatar_ids as object).sort()).toEqual(["discovery", "objections"]);
    expect(Object.keys(row.anam_voice_ids as object).sort()).toEqual(["discovery", "objections"]);
  });
});

describe(`${MIGRATION_FILE} on a database set up before`, () => {
  it("adds the two columns as empty maps, twice over, and leaves the Anam ids alone", async () => {
    const before = await tempoRow();
    // The state before this change.
    await db.exec("ALTER TABLE public.simulations DROP COLUMN call_voice_ids, DROP COLUMN call_avatar_ids;");
    expect(await callIdColumns()).toEqual([]);

    await db.exec(MIGRATION);
    await db.exec(MIGRATION);
    expect(await callIdColumns()).toEqual(EMPTY_MAP_COLUMNS);
    expect(await tempoRow()).toEqual(before);
  });

  it("ids stored afterwards survive the file being run again", async () => {
    await db.exec(
      `UPDATE public.simulations
          SET call_voice_ids  = '{"discovery":"voice-a","objections":"voice-b"}'::jsonb,
              call_avatar_ids = '{"discovery":"avatar-a","objections":"avatar-b"}'::jsonb
        WHERE id = '${TEMPO_SIMULATION_ID}'`
    );
    await db.exec(MIGRATION);
    const row = await tempoRow();
    expect(row.call_voice_ids).toEqual({ discovery: "voice-a", objections: "voice-b" });
    expect(row.call_avatar_ids).toEqual({ discovery: "avatar-a", objections: "avatar-b" });
  });
});

describe("no ids in the SQL", () => {
  it.each([MIGRATION_FILE, "supabase/FULL-SETUP.sql"])("%s never writes a value into the two columns", (file) => {
    // What runs: the file without its comment lines (the UPDATE to copy is a comment).
    const statements = read(file)
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(statements).toMatch(/ADD COLUMN IF NOT EXISTS call_voice_ids jsonb NOT NULL DEFAULT '\{\}'::jsonb/);
    expect(statements).toMatch(/ADD COLUMN IF NOT EXISTS call_avatar_ids jsonb NOT NULL DEFAULT '\{\}'::jsonb/);
    expect(statements).not.toMatch(/call_(?:voice|avatar)_ids\s*=/);
    // The Tempo seed row lists its columns: neither is among them.
    expect(statements).not.toMatch(/INSERT INTO public\.simulations \([^)]*call_(?:voice|avatar)_ids/);
  });
});
