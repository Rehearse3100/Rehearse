# Tempo — test gate bypass (all 5 stages)

Shortcut for faster Tempo testing across Prospecting → Discovery →
Presentation → Objections → Negotiation. **It is not local only: the flag is also on in
the live Vercel deployment** (see "The flag is on in the live deployment" below). **Gate logic is not weakened** — each
gate keeps its normal condition and gains one short-circuit when the bypass is on.

## How to enable

Add exactly this line to **`.env.local` only** (not committed):

```bash
TEMPO_TEST_BYPASS_GATES=true
```

Restart the Next.js dev server after changing the file. Next only loads `.env.local` at process start — editing the file without a restart leaves the bypass off.

## How to disable

Delete that line from `.env.local` and restart the dev server. No code change and no revert commit — every gate returns to exact current behavior.

Any value other than the exact string `true` (including `false`, empty, or absent) leaves bypass **off**.

## Prop chain (server → client) — do not re-break this

`TEMPO_TEST_BYPASS_GATES` is **not** `NEXT_PUBLIC_`. Client bundles never see it. The flag is read once on the server and passed as ordinary data named `testBypass`:

1. **`app/student/simulation/[id]/page.tsx`** (SERVER)
   `const testBypass = process.env.TEMPO_TEST_BYPASS_GATES === "true"`
   → every Tempo stage component + `<CrmAccess testBypass={testBypass} />`

2. **Stage components** (CLIENT) — ProspectingWizard, DiscoveryStage, PresentationStage, ObjectionHandlingStage, NegotiationStage
   Accept `testBypass`. Render `<TempoTestBypassBanner testBypass={…} />`.
   Pass it into hooks, prep/forms, lobbies, and `HandoffModal`.

3. **Shared gate helpers** (`lib/tempo-*.ts`)
   Optional `testBypass = false` short-circuits only. **Never read `process.env`.**

4. **`components/tempo/HandoffModal.tsx`**
   Short-circuits CRM log + Prospecting Account/Contact Begin Stage 2 disable.
   Also readable from `CrmAccess` context as a fallback.

5. **Autofill**
   - Prospecting: server `GET /api/student/prospecting-wizard` via `isGateBypassEnabled()`
   - Discovery / Presentation / Negotiation: client helpers in `lib/tempo-test-bypass-client.ts` (prop-driven; no env reads)

If the amber banner is missing and gates still block: confirm `.env.local` has the exact line, then **restart** the dev server.

## The flag is on in the live deployment

This note used to say the flag must never be set in production. In fact
`TEMPO_TEST_BYPASS_GATES=true` **is set in the live Vercel deployment** (corrected
2026-12-28). While it is, on the live site and for every signed-in student:

- every gate in the table below is bypassed, and the amber banner shows;
- `?teststage=` jumps and `?callio=split` / `split-face` work;
- **Skip Call (test)** completes a call stage without a call;
- `call-turn` skips its stage check, and `complete-stage` skips its once-only and
  stage-order rules (a stage can be sent again and replaces its score);
- the Data Room's 300-question cap is skipped (its 20-a-minute cap still applies);
- the tester page `/tester/ai-call` is served. Its two routes need a signed-in student
  and are rate-limited (they used to need no sign-in at all);
- live calls are on the waiting line named `test`, and the rate-limit counters carry the
  prefix `test:`. A local server with the flag on shares both with the live site.

The rate limits and the waiting line themselves apply with the flag on or off.

To turn it off on the live site: remove the variable in Vercel and redeploy. Before that,
set the limit of the `live` line (`public.call_lines`), because the live site's calls
move to it.

**Do not** put `TEMPO_TEST_BYPASS_GATES` in `.env.example`, committed env files, or deployment scripts.

## Gates affected

| Stage | Gate | Bypass behavior |
|-------|------|-----------------|
| Prospecting | Welcome Briefing | Opens first on a new sim (autofill must not skip it); Next unlocked without watching |
| Prospecting | ICP / shortlist / opening / CRM profile | Advance/submit allowed; empty fields auto-filled with `[TEST]` |
| Prospecting | Select Target Lead | Summit/Dana pre-seeded; **wrong company/contact still shows manager-note modal** (identity check is never bypassed) |
| Prospecting → Discovery | CRM Account + Contact before Stage 2 | Begin Stage 2 unlocked |
| Discovery | OPC prep (`canBeginDiscoveryCall`) | Begin unlocked; empty prep auto-filled with `[TEST]` |
| Discovery | Live call | Lobby shows **Skip Call (test)** — completes stage without Anam |
| Presentation | All 6 fields (`canSubmitPresentation`) | Submit unlocked; empty fields auto-filled with `[TEST]` |
| Objections | Live call | Lobby shows **Skip Call (test)** — completes stage without Anam |
| Negotiation | Scenario complete + AI work (`canSubmitNegotiation`) | Submit unlocked; scenarios + AI work seeded with `[TEST]` |
| Negotiation | 40-word Send Response | Send unlocked; empty reply uses a `[TEST]` placeholder |
| All handoffs | CRM activity log before Begin | Begin unlocked when bypass is on |

Auto-fill **never overwrites** non-empty student text.

`discoveryHandoffSeen` still requires clicking **Begin Stage 2** (now unblocked by CRM bypass); acknowledgement is still persisted.

## Visible indicator

When the server page passes `testBypass={true}`, every Tempo stage shows a persistent amber banner: **TEST MODE: gates bypassed**.

## Voice-only test call (`?callio=split`)

With the bypass on, adding `callio=split` to the simulation page's address runs the
Discovery and Objection Handling calls on the separate call I/O plugs instead of Anam:
Deepgram hears, ElevenLabs speaks, and there is no avatar (the call screen shows the
persona's initials and "Voice only (test)"). Combine it with a stage jump, for example
`?teststage=discovery&callio=split`.

- **Decided on the server.** `app/student/simulation/[id]/page.tsx` calls
  `testCallIOProvider(testBypass, searchParams.callio)` (`lib/tempo-test-bypass.ts`) and
  passes the answer down as the `callIOProvider` prop: stage component, call session,
  `useTempoCallSession`, the voice hook, `createCallIO`. With the bypass off the parameter
  is ignored and every call runs on Anam.
- **The routes are closed without the bypass.** `POST /api/student/call-hearing-pass` and
  `POST /api/student/call-speech` answer 404 unless the bypass is on, whatever the request.
- **Needs three local variables** (names in `.env.example`, values in `.env.local` only):
  `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`, and optionally `ELEVENLABS_MODEL_ID`. Restart
  the dev server after adding them.
- **Needs the simulation's voice ids in the database.** Each simulation brings its own
  persona voices: `simulations.call_voice_ids`, a JSON map by call stage
  (`{"discovery":"…","objections":"…"}`). The column comes from
  `supabase/2026-12-27-call-voice-and-avatar-ids.sql` (also in `FULL-SETUP.sql`), which
  stores no ids; they are set with a separate `UPDATE`. A stage with no voice id gets a
  generic error, and the server log names the stage. The ids never reach the browser.
- **In the browser console**, each reply logs one `[call-io] turn:` line with the time from
  the student's end of turn to the reply's text and to its first sound.

Design and what was confirmed in the vendors' documentation: `docs/call-io-split-design.md`.

## The same call with an avatar (`?callio=split-face`)

With the bypass on, `callio=split-face` runs the split call with an Atmee avatar as the
persona's face: Deepgram hears, ElevenLabs speaks, and the voice's sound goes to the avatar,
whose own audio (in step with its lips) is what is heard. `callio=split` stays voice-only.

- **Decided on the server**, the same way: `testCallIOProvider` accepts `split-face` only
  with the bypass on.
- **One more route, closed without the bypass:** `POST /api/student/call-face-session`
  starts the avatar session and returns only the room's address and token; `DELETE` ends it.
  The session id is kept in a cookie the page cannot read. The session's hard limit is the
  call's backstop plus a minute.
- **The avatar is asked for once the student has a place in the call line** (see "The
  waiting line" below), not before. A V2 avatar can take minutes to start after a quiet
  period. If it has not arrived 90 seconds after that, the call does not start and the
  lobby shows "The avatar is still waking up. Wait a minute, then join again."
- **Needs one more local variable** (name in `.env.example`, value in `.env.local` only):
  `ATMEE_API_KEY` (one key with the sessions scope, allowed every avatar the simulations
  use), besides the three above.
- **Needs the simulation's avatar ids in the database:** `simulations.call_avatar_ids`, a
  JSON map by call stage, from the same SQL file and set the same way as the voice ids. A
  stage with no avatar id gets a generic error, and the server log names the stage.
- **In the browser console**, connecting logs
  `[call-io] face: room joined … ms, avatar video … ms`, and a speech whose end the avatar
  did not report logs `[call-io] face: speech end estimated`.

Design, what was confirmed in Atmee's and LiveKit's documentation, and what is still
unproven: `docs/call-io-atmee-design.md`.

## The waiting line (testing it with a limit of 1)

Every live call needs a place in the waiting line (`docs/call-waiting-line-design.md`):
Join asks `POST /api/student/call-place`, and the call starts when the answer is a place.
This is the same with the bypass on and for every `callio` choice; the bypass does not
skip it.

- **Every server running with the bypass on uses the line `test`;** a server without it
  uses `live`. Each line has its own limit, a row in `public.call_lines`. The live
  deployment has the bypass on, so today the live site is on `test` too: a local test
  with the bypass on shares that line and its limit with the live site.
- **Set the test line's limit to 1** (in the Supabase SQL Editor):
  `INSERT INTO public.call_lines (line, place_limit) VALUES ('test', 1) ON CONFLICT (line) DO UPDATE SET place_limit = EXCLUDED.place_limit;`
  A line with no row lets nobody in: Join shows "We couldn't check the call line. Please
  try again."
- **Two students, two browsers** (one student holds one place, so two tabs of the same
  student are not two calls). Both on `?teststage=discovery`.
  1. Student A joins: the call starts.
  2. Student B joins: "You're in line for your call … You're next."
  3. A ends the call (or closes the tab): B's call starts by itself within about 5 seconds.
     If A's tab is killed so that it cannot say goodbye, B gets in after about 75 seconds.
  4. While A is in a call, open the same page as A in a second tab and join: "You already
     have a call open".
- **To see the line** (read only):
  `SELECT line, count(*) FILTER (WHERE admitted_at IS NOT NULL) AS in_call, count(*) FILTER (WHERE admitted_at IS NULL) AS in_line FROM public.call_places GROUP BY line;`
- **Skip Call (test)** takes no place.
- The tester tool `/tester/ai-call` is outside the line: its sessions are not counted.

## Related

`?teststage=` (`hasTestStageJump`) is a separate stage-jump helper and is **not** reused by this bypass.
