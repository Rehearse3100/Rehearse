-- =============================================================================
-- Rehearse — the split call's voice and avatar ids move into simulations, 2026-12-27
-- Run once in Supabase → SQL Editor. Idempotent: safe to run a second time.
-- The same changes are in supabase/FULL-SETUP.sql.
--
-- The separate call I/O (the tester-only split call) read its persona voice ids and avatar
-- ids from environment variables. They now belong to the simulation, like the Anam ids
-- already do: two JSON maps by call stage ("discovery", "objections"), with vendor-neutral
-- names. The server routes read them for the attempt's own simulation
-- (lib/server/call-io-access.ts); they never reach the browser. Keys stay in the
-- environment.
--
-- This file adds the columns only. It writes no ids: every existing row gets an empty map,
-- and the ids are stored afterwards with a separate UPDATE, for example for Tempo:
--
--   UPDATE public.simulations
--     SET call_voice_ids  = '{"discovery":"PASTE","objections":"PASTE"}'::jsonb,
--         call_avatar_ids = '{"discovery":"PASTE","objections":"PASTE"}'::jsonb
--   WHERE id = '00000000-0000-0000-0000-000000000002';
-- =============================================================================

ALTER TABLE public.simulations
  ADD COLUMN IF NOT EXISTS call_voice_ids jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.simulations
  ADD COLUMN IF NOT EXISTS call_avatar_ids jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.simulations.call_voice_ids IS
  'Per-stage voice ids for the separate call I/O, e.g. {"discovery":"…","objections":"…"}';

COMMENT ON COLUMN public.simulations.call_avatar_ids IS
  'Per-stage avatar ids for the separate call I/O, e.g. {"discovery":"…","objections":"…"}';

-- So the API sees the new columns at once.
NOTIFY pgrst, 'reload schema';
