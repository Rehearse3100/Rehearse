# Call scoring: design (Part A)

Written 28 and 29 December 2026. Design only: no code, test or setting was changed to
write it.
It covers scoring the Discovery call on the existing scoring engine
(`lib/server/scoring/`), in a way the Objections call and any later simulation's calls
can reuse.

Code was read at commit `3870930` (main, on Next.js 16). Line numbers are from that commit.

What was checked in official documentation (read 28 December 2026, in a browser; none of
the pages carried instructions addressed to AI agents):

- OpenAI's model page for gpt-6-luna: 1,050,000 token context window, 128,000 maximum
  output tokens, structured outputs supported, reasoning effort none / low / medium /
  high / xhigh / max, $0.10 per million input tokens and $0.50 per million output tokens.
- OpenAI's structured outputs guide: up to 5,000 object properties, 10 levels of nesting,
  1,000 enum values per schema.
- Vercel's functions package reference: on Next.js 15.1 or later, use `after()` from
  `next/server` to run work after the response is sent; it shares the route's
  `maxDuration`.
- Next.js's own page for `after`: usable in Route Handlers; best-effort (not retried;
  stops at `maxDuration` or when the server stops).

Not checked, because the sandbox may not reach them: how long the judge takes on a real
transcript, and the Vercel plan's function time limit. Section 9 says what to measure.

---

## 1. The design in short

1. The server saves every line of a call as it happens, in two new tables (`calls`,
   `call_turns`). The student's line is saved beside the model call; Dana's reply is saved
   after the response has gone out. A turn is no slower.
2. When a call ends, code decides from those saved lines whether it was a real attempt.
   Too little said: the summary screen shows one button, "Start the call again", and
   Submit is greyed out. Up to 2 retries; the third call counts whatever it is.
3. Submit saves the stage at once as "scoring in progress" and moves the student on.
   Grading runs afterwards under the claim that badge grading already uses.
4. The engine gains five things: a check says whose lines can prove it and code verifies
   the quote against that speaker's lines only; a check can describe something that must
   not happen; a rubric can have groups with a share each (Substance 70, Style 30); code
   checks are named measures with bands, not functions; a gate can be code-only.
5. The judge runs as two calls side by side, one for Substance and one for Style. Code
   computes every mark. Final = Substance x 0.7 + Style x 0.3.
6. One key-facts list for Dana feeds both her card and the scoring checks.
7. Rubrics are plain data, loaded by simulation and stage through one loader.
8. Discovery badges are decided by code from the checks. The AI badge grader's Discovery
   half, the score of 0 and the fake Substance / Style split go.
9. The timing meters are code checks listed under `meters`: computed and shown, not
   scored. Moving one into a row later is a change to rubric data only.
10. Three locked files are needed: the call-turn route and Dana's card file for the core,
    and the voice hook only for the meters' timing numbers. The call brain is not touched.

---

## 2. How a Discovery call ends and is saved today

### 2.1 Step by step

1. **During the call nothing is saved.** Each turn goes to `POST /api/student/call-turn`.
   The route checks the sign-in, the place in the waiting line, the stage and that no
   score is saved yet (`app/api/student/call-turn/route.ts:52-127`), runs the brain
   (`:129`) and answers with the reply, the ending and the label (`:130-135`). It writes
   nothing but the place refresh and the rate count.
2. **The browser keeps the only transcript.** The voice hook appends one text line per
   turn to a list in memory (`hooks/useSimulationVoiceSession.ts:281-283`; the student's
   line at `:612`, the persona's at `:431`) and keeps the history it sends back with
   every turn (`:594`, `:616-628`, `:655-658`).
3. **The call ends** one of these ways:
   - the brain says so (`endCall`): the reply is spoken, then `onCallEnd(endReason)`
     (`useSimulationVoiceSession.ts:486-511`, `:1202-1210`);
   - the hook's own safety stop, "backstop" (`:941-952`), or "connection_lost"
     (`:1220-1235`);
   - the end-call button: "student", or the ending already under way
     (`hooks/useTempoCallSession.ts:309-311`);
   - the place in the waiting line is lost: "connection_lost" (`:316-327`).
4. **The call hook hands the transcript up**, once
   (`hooks/useTempoCallSession.ts:289-304`): the text lines joined
   (`useSimulationVoiceSession.ts:1285`), and entries made by `parseCallTranscript`,
   which stamps each line with a made-up time, its share of the call length
   (`lib/tempo-call-transcript.ts:27-46`).
5. **The stage saves at once, with no decision by the student.**
   `DiscoveryStage.handleCallEnded` (`components/tempo/stages/DiscoveryStage.tsx:224-269`)
   gives the place back (`:237`), shows the summary (`:243`), builds a JSON payload with
   the call length, end reason, transcript text, entries and the pre-call plan
   (`:248-258`), and calls
   `completeStage(attemptId, "discovery", 0, "Submitted — scoring coming soon", payload)`
   (`:260`).
6. **The server saves a 0.** `complete-stage` ignores the browser's score for Tempo and
   uses `TEMPO_UNSCORED_STAGE`, score 0 and the sentence "Submitted — scoring coming
   soon" (`app/api/student/complete-stage/route.ts:57`, `:192`). It marks the badges
   pending (`:284-293`), saves the row with the browser's payload as the transcript
   (`:313-326`), re-sums the total (`:335-340`) and moves the attempt to Presentation
   (`:357-360`).
7. **Badges are graded by an AI call.** The browser fires `grade-badges`
   (`lib/attempt-actions.ts:60-62`, `:70-81`). The route claims the row
   (`app/api/student/grade-badges/route.ts:104-117`), loads the CRM log and the pre-call
   plan (`lib/tempo-badge-inputs.ts:24-70`) and asks the model which badge ids were
   earned (`lib/tempo-badges.ts:594-618`, the Discovery prompt at `:260-281`).
8. **The summary screen's Submit button saves nothing.** It only opens the next stage's
   handoff pop-up (`DiscoveryStage.tsx:348`,
   `components/tempo/stages/DiscoveryStageLayout.tsx:219-248`).
9. **The results page shows a 0 dressed up.** It reads `stage_scores`
   (`app/student/simulation/[id]/complete/page.tsx:184-190`) and passes the rows to
   `TempoCompetencyBreakdown`, which splits whatever score is there 60 / 40 into
   "Substance" and "Style" (`lib/tempo-results.ts:129-141`,
   `components/tempo/TempoCompetencyBreakdown.tsx:61`) and prints a fixed sentence under
   Style about an analysis that does not exist (`lib/tempo-results.ts:91-92`).
10. **After that** the Reference Library and the call notes read the saved transcript
    (`lib/tempo-reference-library.ts:169`, `app/api/student/call-notes/route.ts:79-98`).

### 2.2 Audit: everything that scores, grades or fakes a score for Discovery (hard rule A)

| # | What it is | Where | Who uses it | In this design |
| --- | --- | --- | --- | --- |
| 1 | Score 0 and the sentence "Submitted — scoring coming soon" | `complete-stage/route.ts:57`, `:192` | Every Tempo stage but Prospecting | **Replaced for Discovery.** The constant stays for Presentation, Objections and Negotiation until each is scored. |
| 2 | The browser sending a score of 0 and that sentence | `DiscoveryStage.tsx:260` | The server ignores both | **Deleted** for Discovery: the two arguments go, as Prospecting already sends none. |
| 3 | The browser's transcript saved as the stage's transcript | `DiscoveryStage.tsx:248-258`, `complete-stage/route.ts:318` | Badge grader, call notes, Reference Library | **Replaced.** The saved transcript is built by the server from `call_turns`. The browser's copy is used for nothing. |
| 4 | Made-up line times | `lib/tempo-call-transcript.ts:27-46` | The live call screen; the saved entries | **Kept for the live screen only.** Saved entries get real times. |
| 5 | The AI badge grader's Discovery half: the prompt, the id set, the CRM-dependent list, the pre-call plan input | `lib/tempo-badges.ts:12-16`, `:235-237`, `:260-281`, `:353-355`, `:368-369`, `:395-396`, `:408-421`, `:594-618` | `grade-badges`, `complete-stage` | **Deleted.** `AiBadgeStage` shrinks to objections, presentation and close. The badge definitions (`:20-51`) stay: the ids and names are final and the pages show them. |
| 6 | The badge inputs for Discovery: CRM log fields and the pre-call plan | `lib/tempo-badge-inputs.ts:32-67` | The AI badge grader | **Deleted** for Discovery (Objections keeps its CRM fields). `parseDiscoveryPreCallPrepFromTranscript` (`lib/tempo-discovery.ts:211-226`) then has no caller and goes with it, after a search confirms that. |
| 7 | "Discovery is an AI badge stage" | `complete-stage/route.ts:284-293` | Submit | **Replaced** by the call-scoring path. |
| 8 | The fake 60 / 40 Substance and Style split | `lib/tempo-results.ts:129-141`; `TempoCompetencyBreakdown.tsx:61`, `:150`, `:171` | The results page, all five stages | **Replaced for Discovery** by the real numbers. For the other four stages see open question 7. |
| 9 | The fixed Style sentence ("processing your vocal tone and pace … 12 hours") | `lib/tempo-results.ts:91-92`; `TempoCompetencyBreakdown.tsx:181` | The results page, all five stages | **Deleted for Discovery.** Others: open question 7. |
| 10 | The fallback sentence when a stage has no feedback | `TempoCompetencyBreakdown.tsx:60` | The results page | **Kept** for the unscored stages; Discovery never reaches it. |
| 11 | The tester's mock results | `lib/tempo-results.ts:292-371` | `?testresults=` previews, tester flag only | **Kept.** It gains the new display fields so the preview matches. |
| 12 | The total: a plain sum of stage scores | `complete-stage/route.ts:335-340`, `grade-badges/route.ts:39-50` | Results page, leaderboards | **Kept.** Discovery's real score joins the sum when grading finishes. |
| 13 | Tests that pin the old behaviour | `tests/badge-grading.test.ts`, `tests/badge-grading-routes.test.ts:315`, `tests/prospecting-score.test.ts:734`, `:744` | The suite | The Discovery cases are **rewritten or deleted** with what they test. |

Looked for and not found:

- **Client-side scoring of Discovery** beyond rows 2 and 8. `DiscoveryStage`,
  `DiscoveryStageLayout`, `useTempoCallSession` and `lib/tempo-discovery.ts` compute no
  mark.
- **Unused scoring columns.** `supabase/FULL-SETUP.sql` has no rubric or score column
  beyond `stage_scores.score` and `feedback`, both in use.

Outside this task, reported only:

- The Objections stage has a browser-side "handled" tracker made of word patterns
  (`lib/tempo-objections.ts:47-58`). It will need the same audit when Objections is scored.
- `complete-stage/route.ts:294-308` still grades badges inline for attempts outside
  Tempo, which no longer exist.
- The older results page and the professor's results table print the total "out of 600"
  (`complete/page.tsx:264`, `components/TeacherResultsClient.tsx:115`); Tempo's maximum
  is 500.
- `CLAUDE.local.md` lists `lib/tempo-scoring.ts` as ask-first. There is no such file.

---

## 3. Tables and SQL

Two new tables and two new columns. Nothing in them names Tempo, Dana or a vendor. Status
words are checked in app code, not by the database (the schema stays generic).

- **`calls`**: one row per call a student starts for an attempt and stage. It holds the
  try number, how it ended, the real-attempt decision and, later, the grading record.
- **`call_turns`**: one row per spoken line, in order.
- **`stage_scores.score_status`**: `done` (the default: the number is final), `pending`
  (scoring in progress) or `none` (never scored: a crisis ending, or the tester's Skip Call).
- **`stage_scores.score_view`**: what the student may see beside the number (section 12).

Both tables are for the service client only. This matters: `FULL-SETUP.sql:586` grants
SELECT on every table to signed-in professors, so each new table needs its own REVOKE, as
`call_places` has. `stage_scores` is different: professors can read it (the policy at
`FULL-SETUP.sql:543`) and the results page hands its rows to the browser, so nothing from
the rubric ever goes into it.

### 3.1 The migration (draft; the human runs it; `supabase/2026-12-28-call-scoring.sql`)

```sql
-- One row per call a student starts for an attempt and stage.
CREATE TABLE IF NOT EXISTS public.calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES public.attempts(id) ON DELETE CASCADE,
  stage text NOT NULL,
  try_number integer NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  end_reason text,
  call_seconds integer,
  outcome text,            -- 'attempt' | 'retry' | 'unscored'; set in app code when the call ends
  student_turns integer,   -- the two numbers the decision used
  student_words integer,
  review jsonb,            -- the grading record: server only
  CONSTRAINT calls_one_per_try UNIQUE (attempt_id, stage, try_number)
);

-- At most one call open per attempt and stage.
CREATE UNIQUE INDEX IF NOT EXISTS calls_one_open
  ON public.calls (attempt_id, stage) WHERE ended_at IS NULL;

-- One row per spoken line. The id is the order.
CREATE TABLE IF NOT EXISTS public.call_turns (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  call_id uuid NOT NULL REFERENCES public.calls(id) ON DELETE CASCADE,
  speaker text NOT NULL,   -- 'student' | 'persona'
  kind text NOT NULL,      -- the turn type: spoken, opening, reply, time_mark, check_in, ...
  content text NOT NULL,
  label text,              -- on a persona line: the brain's label for the student line it answers
  end_reason text,         -- on the persona line that ended the call
  call_seconds integer NOT NULL DEFAULT 0,  -- the browser's call clock when the turn was sent
  timing jsonb,            -- the browser's timing numbers (section 11); null until the hook sends them
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS call_turns_call_idx ON public.call_turns (call_id, id);

ALTER TABLE public.stage_scores ADD COLUMN IF NOT EXISTS score_status text NOT NULL DEFAULT 'done';
ALTER TABLE public.stage_scores ADD COLUMN IF NOT EXISTS score_view jsonb;

ALTER TABLE public.calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.call_turns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.calls FROM anon, authenticated;
REVOKE ALL ON public.call_turns FROM anon, authenticated;
GRANT ALL ON public.calls TO service_role;
GRANT ALL ON public.call_turns TO service_role;

-- Saves one line into the attempt's open call. On a start turn it opens the call first,
-- unless the tries are used up or a call that counts already exists. p_content NULL only
-- opens (or finds) the call. p_call_id attaches a late line to a call that has since ended.
-- Returns the call's id, or NULL when there is no call to save into.
CREATE OR REPLACE FUNCTION public.save_call_turn(
  p_attempt_id uuid, p_stage text, p_is_start boolean, p_max_tries integer,
  p_call_id uuid, p_speaker text, p_kind text, p_content text,
  p_label text, p_end_reason text, p_call_seconds integer, p_timing jsonb
) RETURNS uuid
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_call uuid := p_call_id;
  v_tries integer;
BEGIN
  IF v_call IS NULL THEN
    SELECT id INTO v_call FROM calls
      WHERE attempt_id = p_attempt_id AND stage = p_stage AND ended_at IS NULL;
  END IF;
  IF v_call IS NULL AND p_is_start THEN
    SELECT count(*) INTO v_tries FROM calls WHERE attempt_id = p_attempt_id AND stage = p_stage;
    IF v_tries >= p_max_tries OR EXISTS (
      SELECT 1 FROM calls
      WHERE attempt_id = p_attempt_id AND stage = p_stage AND outcome IN ('attempt', 'unscored')
    ) THEN
      RETURN NULL;
    END IF;
    INSERT INTO calls (attempt_id, stage, try_number)
      VALUES (p_attempt_id, p_stage, v_tries + 1)
      ON CONFLICT DO NOTHING
      RETURNING id INTO v_call;
    IF v_call IS NULL THEN  -- another request opened it at the same moment
      SELECT id INTO v_call FROM calls
        WHERE attempt_id = p_attempt_id AND stage = p_stage AND ended_at IS NULL;
    END IF;
  END IF;
  IF v_call IS NULL OR p_content IS NULL THEN
    RETURN v_call;
  END IF;
  INSERT INTO call_turns (call_id, speaker, kind, content, label, end_reason, call_seconds, timing)
    VALUES (v_call, p_speaker, p_kind, p_content, p_label, p_end_reason, p_call_seconds, p_timing);
  RETURN v_call;
END $$;

REVOKE ALL ON FUNCTION public.save_call_turn(uuid, text, boolean, integer, uuid, text, text, text, text, text, integer, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_call_turn(uuid, text, boolean, integer, uuid, text, text, text, text, text, integer, jsonb)
  TO service_role;
```

The same statements go into `supabase/FULL-SETUP.sql`, and its final check counts 22
tables, not 20. The draft is to be proven on the local PGlite harness in Part B, as
`tests/call-places-setup.test.ts` and `tests/action-limits-setup.test.ts` do for theirs.

### 3.2 Why it is safe to run before the code is deployed

- It only adds. No existing table, column, function or policy is changed or dropped.
- Today's code never reads the new tables or columns.
- `score_status` defaults to `done`, which is what every existing row means. Today's code
  inserts rows without naming the column and gets that default.
- The results page selects `*` from `stage_scores`, so the two new columns reach the
  browser at once: as `"done"` and `null`. Nothing reads them and neither says anything.
- Running it twice is harmless (`IF NOT EXISTS`, `CREATE OR REPLACE`).

If the code went out before the SQL: the transcript writer's saves would fail and be
logged, calls would carry on, and Submit for Discovery would fail. So the SQL goes first.

---

## 4. The transcript writer

It lives in the call-turn route, because every turn already passes there and the route is
where the attempt is known. The brain is not touched: `runCallTurn` gets the same input
and its answer goes back unchanged.

**One turn, in order:**

1. The route's checks, as today (`call-turn/route.ts:52-127`).
2. The student's line is saved **at the same moment the model call starts**
   (`save_call_turn`, one database call, running beside `runCallTurn`). On a start turn
   the same call opens the `calls` row. The route waits for the model call as today. The
   save is a single-row insert and the model call takes many times longer, so the save
   has finished long before the reply is ready.
3. The response goes out exactly as today.
4. Dana's reply is saved **after the response has been sent**, with `after()` from
   `next/server`: her line, the brain's label for the student's line, and the end reason
   when the call ends with it. If step 2's save is still running (a slow database), it is
   also finished here, not waited for before the response.
5. When the turn ends the call, the same after-the-response step closes the `calls` row
   and makes the real-attempt decision (section 5). The server knows a brain ending by
   itself and takes it from nobody.

So a turn waits for nothing new. The honest limit: `after()` is best-effort. If the
server stops in the instant after the response, Dana's line for that one turn is lost.
Section 14 says how that is noticed. The alternative that never loses a line is to wait
for the save before answering, which adds one database write to every turn; the prompt
rules that out.

**What is saved and what is not:**

- Dana's line is saved from the server's own reply, never from the history the browser
  sends back. A student cannot write Dana's lines.
- The student's line is the text the browser sent for that turn: what the hearing made of
  their speech. There is no other source for it.
- Lines are saved only for a student's own attempt. The tester page's route
  (`app/tester/ai-call/api/chat/route.ts`) has no attempt and saves nothing.
- A turn that finds no open call (the call was closed, or the tries are used up) is still
  answered and is not saved. It can never be graded, so it gains nothing.
- A save that fails is logged and never fails the turn. A call is never broken for the
  sake of its transcript.

**The end of a call the server did not end** (the end-call button, a lost connection, the
hook's safety stop) is reported by the page to a new small route, `POST
/api/student/call-end`. It closes the open call and returns the decision. It is not on
the turn path. A page that never reports (the tab was closed) leaves the call open; the
next time the stage page loads, the server closes it as "abandoned" by the same rule.

**The order of lines** is the row id, given by the database. No turn has to count.

---

## 5. Barely spoke: the not-an-attempt rule

### 5.1 The rule

Decided by code the moment the call ends, from the saved lines. No model.

- A call is a **real attempt** when the student's lines add up to **at least 6 turns and
  at least 75 words**. Lines the brain labelled "unclear" (garbled speech) do not count
  towards either number.
- Below that, and with a retry left: **not an attempt**. The student may start the call
  again. Up to **2 retries**, so 3 calls at most.
- The **third call counts whatever it is**. If it is also below the line, it is graded 0
  by code with a fixed note, and the judge is not asked.
- A **crisis ending** is never an attempt and never a retry: it saves no score.
- Any other early ending (rude, silence, lost connection, the button) is judged by the
  same two numbers and nothing else. Above the line, it is graded on what was said.

Why 6 turns and 75 words: at an ordinary speaking pace 75 words is about half a minute of
talking, and 6 turns is a greeting plus a handful of questions. A complete 15 minute call
has roughly 30 to 40 student turns and 600 words or more, so the line sits near a tenth of
a real call. It lets through a weak call that was really tried and catches a student who
said hello and left, a call lost in its first minute, and a silent student. The three
numbers are rubric data (`attempt`), not code. This is a proposal: open question 1.

### 5.2 The screens

| Moment | What the student sees |
| --- | --- |
| Summary, real attempt | "Call complete", the call length, the transcript. **Submit** is on. |
| Summary, not an attempt | Heading: "That call was too short to score". Line: "You said very little on this call, so it doesn't count as your Discovery call. You can start the call again." Under it: "2 tries left" or "1 try left". One button: **Start the call again**. **Submit** is greyed out, with the hint "Start the call again to continue". |
| Lobby, after pressing the button | The usual lobby, with one line above Join: "Call 2 of 3. Your last call was too short to score." (or "Call 3 of 3. This call will be scored whatever happens.") |
| Summary after the third call | As a real attempt: "Call complete" and Submit. |
| Summary after a crisis ending | The 988 notice, as today. Submit is on and saves the stage as not scored (open question 2). |
| The page is reloaded | The server decides the screen from the latest `calls` row: the lobby with its line, or the summary with Submit. A graded call can never be started again by reloading. |

Small details, made consistent:

- **The earlier transcript** of a call that did not count is kept in `calls` and
  `call_turns`, marked `retry`. It is never judged, never shown in the Reference Library
  and never part of the saved stage transcript. A professor can see it later (section 13).
- **The place in the waiting line** is given back when any call ends, as today. Starting
  again is an ordinary Join: the student asks for a place and may wait in line. The cap of
  10 joins an hour leaves room for 3 calls.
- **The limit is the server's.** Join refuses, with a sentence, when the attempt has a
  call that counts or has used its tries; `save_call_turn` never opens a fourth call.
- **A properly graded call cannot be redone.** Once a call's outcome is `attempt`, Join
  is refused for that stage. Restarting the simulation deletes the attempt's calls with
  its scores, and that is the only way to call again.
- **With the tester flag on**, the limit and the no-redo rule are skipped, as the other
  once-only rules are. The flag is on in the live deployment today, so until it is turned
  off there, real students are not held to them either. This needs to be known before the
  first class.

---

## 6. The engine extension

All in `lib/server/scoring/`. Every addition is optional, and a rubric that uses none of
them behaves exactly as today. Prospecting's two rubrics are not edited, and a test pins
their judge prompts and saved records byte for byte.

1. **Whose lines prove a check.** A submission field gains an optional `source`
   (for a call: `student` or `persona`; one field per spoken line). An AI check gains
   `proofFrom`: `student`, `persona` or `either`. The quote check (`marks.ts:96-99`) then
   looks only in fields of that source. A quote that exists only in the other speaker's
   line is voided and flagged, like a quote that is not there at all.
2. **A check about something that must not happen.** The engine asks for a quote for
   every "yes", so a statement like "the student did not pitch early" could never be
   proven. Such a check is written as the unwanted behaviour, with `absent: true`. The
   judge says whether it happened, with a quote when it did; code turns that round:
   happened = no credit, partly = half, did not happen = full credit. The saved level is
   the one the credit stands for, as code checks already do (`marks.ts:43`), so badge
   rules need no change.
3. **Groups with a share.** A rubric may list groups (`substance` 70, `style` 30). Each
   row names its group; a group's row weights add up to 100; the shares add up to 100.
   Total = the sum of each group's total times its share. A rubric without groups is one
   group of 100, as today. The note's "highest-weight rows" then compare weight times
   share, so a Substance row outranks a Style row of the same weight.
4. **Code checks as data.** Today a code check carries a function (`rubric.ts:48-52`). A
   second kind names a **measure** the engine owns (a fixed list of pure functions) and
   gives its bands. Measures for a call: how many student lines carry a given label, talk
   share, pace, interruptions, longest monologue. No rubric holds a function.
5. **A code-only gate.** Today the real-attempt gate is a statement the judge answers,
   with an optional word minimum. For a call the decision is code's alone, so the gate
   may be only the numbers (`attempt`), and the judge is then asked no gate question.
6. **A transcript prompt.** The judge's fixed instructions speak of "what the student
   wrote". A rubric of kind `transcript` gets a second fixed set of instructions: this is
   a call, each line is labelled with its speaker, each check says whose lines can prove
   it, quote from one line of that speaker, and the student's lines come from speech
   recognition so misheard words and missing punctuation are not held against them.
7. **One judge call per group, side by side** (section 9), and a part that failed can be
   judged again by itself.
8. **The judge's quotes are kept** in the grading record, per check, for the professor's
   view later. Today only whether a quote was verified is saved (`marks.ts:41-48`).
9. **The note quotes only the student.** The note writer may quote only verified quotes
   that came from the student's lines. A strength proven by Dana's words is named with
   its coaching sentence and no quote.

What does not change: the judge never returns a number; code computes every mark; a
failed judge saves "pending", never a 0; the note writer gets no statement, weight, fact
or level.

---

## 7. Dana's key facts: one list for the card and the checks

### 7.1 The list

A new server-only file, `lib/server/tempo-call-facts.ts`, holds each persona's key facts.
One fact has two halves:

- **for the card**: the exact text of a "shares freely" line or of a reveal-ladder step
  (`what`, `when`, and `ifAskedEarly` when it has one);
- **for scoring** (optional): the rubric row it belongs to and the statement the judge
  decides ("the buyer says …"), proven by the persona's lines.

The card file builds Dana's `sharesFreely` and `revealLadder` from the list, in list
order. The rubric loader builds the fact checks from the same list. A fact changed in one
place changes in both, and there is nowhere else to change it.

### 7.2 Exactly what changes in `lib/server/tempo-call-cards.ts`

1. It imports Dana's facts, and `tempo_discovery.sharesFreely` and
   `tempo_discovery.revealLadder` become a mapping of that list instead of the literal
   arrays at `:26-30` and `:31-61`. Every other field of Dana's card (`who`, `call`,
   `personality`, `reactions`, `opening`, `wrapUp`) and the whole of Dr. Kim's card stay
   as literals, untouched.
2. One corrected fact. Ladder step 1 (`:33`) today:
   "Your no show rate is around 18%. You feel it, but you have not quantified it
   precisely." It becomes: "About 1 in 6 of your appointments is a no show. You feel it,
   but you have not quantified it precisely." Its `when` and `ifAskedEarly` are unchanged.
3. Three added facts, each a new ladder step placed straight after the step it puts a
   number on. **The wording below is a draft for the human to approve word for word; it
   is the only new text Dana would be given.**

| New step | Placed after | what | when | ifAskedEarly |
| --- | --- | --- | --- | --- |
| Cost of a missed appointment | step 1 (no shows) | "A missed appointment costs you about $120." | "Only after the no show figure is out and the student asks what a missed appointment costs or is worth." | "It adds up, but you have not put a figure on it." |
| Appointments a month | the step above | "The group books about 6,400 appointments a month across the 8 locations." | "Only when the student asks how many appointments you handle, or works through the numbers with you." | "It is a lot, across eight locations." |
| Front-desk hours | step 2 (front desk drowning) | "Each location's front desk spends about 6 hours a week on scheduling and confirmation calls." | "Only after the front desk strain is out and the student asks how much time it takes, or asks you to estimate it." | "Hours, every week." |

Nothing else in the file changes. `lib/server/call-prompt.ts` (the card's shape and
rendering) is not touched.

### 7.3 How hard rule B is proven

The existing test already pins both rendered cards by hash
(`tests/call-brain.test.ts:44-50`, `:168-174`). The change is made in two commits so the
proof is mechanical:

1. **The move, with the old facts.** The list holds today's text exactly, 18% included,
   and the card reads from it. The pinned hashes of both cards do not change. This proves
   that reading from the list changes nothing by itself.
2. **The facts.** The correction and the three additions go in. The test then pins
   Dana's rendered card as full text, and a second test compares it line by line with
   the old card kept in the test file: the only differences allowed are the one changed
   line and the nine added lines (three steps of three lines). Dr. Kim's hash is still
   the old one.

The other half of rule B (no change to the brain's decisions, endings or timing) is
proven by the route's tests in section 15: the response is identical with the writer on
and off, and the model call never waits for a save.

### 7.4 A mismatch this uncovers (outside this task)

- The Presentation stage shows students a reference line with the old figure: "6,400
  appts × 18% no-shows × $120 = $138,240/month lost" (`lib/tempo-presentation.ts:31-32`).
  With 1 in 6 the sum is $128,000.
- The Objections tracker looks for "138" (`lib/tempo-objections.ts:54`).
- The Presentation handoff already says "about 1 in 6" (`lib/server/tempo-handoffs.ts:27`).
- That reference line is a constant in browser code, so 6,400 and $120 are already in the
  student's browser before the Discovery call. See open question 5.

---

## 8. The rubric: format, loader and the full draft for Discovery

### 8.1 Format

A rubric is plain data: text, numbers, lists. No function, no pattern object, nothing
that could not be stored as JSON in a database row. A test proves it by turning each
rubric into JSON and back and comparing.

```ts
type RubricData = {
  id: string;
  version: string;
  kind: "transcript";                       // picks the judge's fixed instructions
  context: string;                          // what the call is, for the judge only
  speakers: { student: string; persona: string };   // the labels the judge sees on each line
  attempt: { minStudentTurns: number; minStudentWords: number; retries: number };
  groups: { id: string; label: string; share: number }[];      // shares add up to 100
  rows: {
    id: string; group: string; topic: string; weight: number;   // weights add up to 100 per group
    coaching: { met: string; partial: string; missing: string };
    checks: CheckData[];
    takesFacts?: true;                      // the persona's facts for this row are added as checks
  }[];
  meters: CodeCheckData[];                  // computed and shown, not scored
  note: RubricNoteCopy;                     // as today
};

type CheckData =
  | { id: string; kind: "ai"; statement: string;
      proofFrom: "student" | "persona" | "either";
      absent?: true;                        // the statement describes what must not happen
      needs?: string }                      // a fact the judge needs (server only)
  | CodeCheckData;

type CodeCheckData = {
  id: string; kind: "measure";
  measure: "label_count" | "talk_share" | "pace" | "interruptions" | "longest_monologue";
  params?: Record<string, string | number | string[]>;
  yes: { min?: number; max?: number };      // inside: full credit
  partly?: { min?: number; max?: number };  // inside: half credit; otherwise none
  display?: { label: string; unit: string; sentences: { met: string; partial: string; missing: string } };
};
```

### 8.2 The loader and the three sources

One function, `loadRubric(simulationId, stage)`, in `lib/server/scoring/rubrics/index.ts`,
is the only way any code gets a call rubric. It is asynchronous today although the data
is in files, so that reading from Supabase later changes that one function and no caller.
It returns nothing for a stage that has no rubric, and such a stage is saved as it is
today. That is how Objections stays unchanged until its rubric exists.

It puts three things together:

| Source | Shared or per simulation | Holds |
| --- | --- | --- |
| Skill rows (`rubrics/discovery-skill-rows.ts`) | Shared | The Substance rows of a discovery call: topic, weight, coaching, and the checks about what the student does |
| Style rows (`rubrics/call-style-rows.ts`) | Shared | The Style rows of any call, by id; a stage's rubric picks the ones it uses and their weights |
| Persona facts (`lib/server/tempo-call-facts.ts`) and a small per-simulation entry | Per simulation | The persona's facts, each naming the row it proves; the speaker labels, the context, the note copy, the badge rules |

The loader adds each fact as a check, proven by the persona's lines, to the row it names.
The mechanism knows no simulation: a new simulation supplies a facts list and an entry.

### 8.3 The full draft Discovery rubric

`attempt`: 6 student turns, 75 student words, 2 retries.
`groups`: Substance 70, Style 30. Final = Substance x 0.7 + Style x 0.3, rounded to a
whole number out of 100.

Within a row every check counts the same: a row earns its weight times the average credit
of its checks (yes 1, partly 0.5, no 0), as the engine does today.

**Substance (share 70).** "Fact" marks a check that comes from Dana's facts list.

| Row (weight) | Check id | The statement the judge decides | Proven by |
| --- | --- | --- | --- |
| Opening and rapport (10) | `open_who_why` | Early in the call the student says who they are and why they are calling. | Student |
| | `open_reason_about_buyer` | The reason the student gives for reaching out is about the buyer's business, not about their own product. | Student |
| | `open_acknowledges` | The student responds to what the buyer says in her opening before moving on. | Student |
| Business issue (15) | `fact_why_now` (fact) | The buyer says that opening the 8th location is what made the current way of scheduling stop working. | Persona |
| | `issue_named_back` | The student says the main business issue back in their own words and checks it with the buyer. | Student |
| Problems uncovered and quantified (25) | `fact_front_desk` (fact) | The buyer says her front desk is overloaded by phone scheduling and confirmation calls. | Persona |
| | `fact_front_desk_hours` (fact) | The buyer gives the time it takes as a figure: about 6 hours a week per location. | Persona |
| | `fact_no_show_rate` (fact) | The buyer gives her no-show rate as a figure: about 1 in 6. | Persona |
| | `fact_turnover` (fact) | The buyer says two front desk staff quit in the last year. | Persona |
| | `fact_after_hours` (fact) | The buyer says they are losing bookings outside opening hours. | Persona |
| | `fact_volume` (fact) | The buyer gives how many appointments the group handles: about 6,400 a month. | Persona |
| Solution vision (10) | `vision_asked` | The student asks the buyer what a better way of working would look like for her, without describing a product. | Student |
| | `vision_stated` | The buyer describes, in her own words, a result she would want. | Persona |
| Value (15) | `fact_cost_per_miss` (fact) | The buyer gives what a missed appointment costs: about $120. | Persona |
| | `value_total` | A total cost of the missed appointments, per month or per year, is said as a figure. | Either |
| | `value_buyer_agrees` | The buyer agrees, in her own words, that the problem is costing real money or time. | Persona |
| | `fact_personal_stake` (fact) | The buyer says what is at stake for her personally: being seen by Dr. Kim to fix operations, or her worry for her staff. | Persona |
| Power (10) | `power_asked` | The student asks who else is involved in a decision like this, or how it would be decided. | Student |
| | `fact_dr_kim` (fact, scoring half only) | The buyer says Dr. Kim would need to be comfortable with, or approve, anything like this. | Persona |
| The advance (15) | `advance_proposed` | The student proposes a specific next step: what it is and roughly when. | Student |
| | `advance_agreed` | The buyer agrees to a next step. | Persona |
| | `advance_includes_power` | The next step that is agreed includes Dr. Kim. | Either |

22 checks: 13 proven by Dana's lines, 7 by the student's, 2 by either.

Two notes on this table:

- `fact_dr_kim` has no card half. Dana's remark about Dr. Kim is in her card's reactions
  and wrap-up (`tempo-call-cards.ts:68`, `:73`), which this design does not move.
- `vision_stated` rests on lines Dana makes up within her card, because the card has no
  fact about what "better" looks like to her. See open question 8.

**Style (share 30).** Proof comes from the student's lines only.

| Row (weight) | Check id | The statement, or the measure | Kind |
| --- | --- | --- | --- |
| Asks open questions (30) | `style_open_used` | The student asks at least three open questions about the buyer's situation (what, how, walk me through, tell me about). | AI |
| | `style_closed_run` | Must not happen: the student asks three or more yes-or-no questions in a row. | AI, absent |
| Listens and follows up (30) | `style_follow_up` | At least twice, the student's next question builds directly on what the buyer has just said. | AI |
| | `style_probe_number` | The student asks the buyer to put a number or an estimate on something she said. | AI |
| | `style_confirm` | The student says back what they heard and checks they have it right. | AI |
| Stays on discovery (25) | `style_pitch_early` | Must not happen: the student describes what their product does before the buyer has described a problem. | AI, absent |
| | `style_pricing` | Must not happen: the student brings up price, discounts or contract terms. | AI, absent |
| | `style_back_to_questions` | When the buyer asks what made them reach out, the student answers briefly and goes back to asking about her situation. | AI |
| Clear and professional (15) | `style_clear` | The student's questions are short and clear, one question at a time. | AI |
| | `style_professional` | Student lines the brain labelled rude or break_character: none is full credit, one is half, more is none. | Code (`label_count`) |
| | `style_on_topic` | Student lines the brain labelled off_topic: none or one is full credit, two is half, more is none. | Code (`label_count`) |

9 AI checks and 2 code checks. The two code checks use the labels the brain already gives
each student line: no model call is needed where saved data answers the question.

Each row also carries three coaching sentences (met, partial, missing) that are safe to
show a student: no fact, no figure, no list of what earns marks. They are written with the
rubric in Part B and reviewed by the human.

**Meters** (computed and shown; not in the score). The bands are drafts for the professor
to set; they never reach the browser.

| Meter | Measure | Draft bands (full / half) |
| --- | --- | --- |
| Talk share | The student's speaking time as a share of all speaking time | up to 45% / up to 60% |
| Pace | The student's words per minute of their own speaking time | 120 to 170 / 100 to 190 |
| Interruptions | How many of Dana's replies the student cut off | 0 or 1 / 2 or 3 |
| Longest monologue | The student's longest single turn, in seconds | up to 45 / up to 75 |

To put a meter into the score later: move its entry from `meters` into a Style row's
`checks` (or give it a row of its own and re-balance that group's weights to 100). That is
a change to rubric data and to the rubric's version. No code changes.

---

## 9. One judge call or two

**The context window is not the limit.** The whole of a call and every check is well
under one percent of what gpt-6-luna accepts.

| | Typical 15 minute call | The longest call the clock allows |
| --- | --- | --- |
| Words spoken (both speakers) | about 1,700 (three quarters of the time is speech, at about 150 words a minute) | about 3,060 (18 minutes to the backstop, non-stop at 170 words a minute) |
| Transcript, in tokens | about 2,750 | about 4,800 |
| Fixed instructions | about 650 (today's are 2,103 characters, `judge.ts:78-95`) | the same |
| The 22 Substance checks | about 950 | the same |
| The 9 Style checks | about 330 | the same |
| **One call for everything: input** | **about 4,700** | **about 6,750** |
| Share of the 1,050,000 token window | 0.4% | 0.6% |
| One call: the reply (31 entries with quotes) | about 1,400, plus the model's reasoning | the same |
| **Two calls: input** | Substance about 4,350; Style about 3,750 | about 6,400 and 5,800 |
| Two calls: the replies | Substance about 1,000; Style about 400, plus reasoning | the same |
| Cost of grading one call, two calls | under one cent | about one cent |

Tokens are estimated at four characters or three quarters of a word each, the usual rule
of thumb. They were not counted with a tokenizer.

**Recommendation: two calls, Substance and Style, side by side.** The reasons, in order:

1. **The reply is the real risk, not the input.** The judge's cap of 4,000 tokens
   (`judge.ts:39`) covers its reasoning and its JSON together. A reply that is cut off
   cannot be read; it is retried and then saved as pending. Thirty-one entries with quotes
   take about a third of that cap before any reasoning. Two smaller replies each leave
   room.
2. **Each call has one simple rule about proof.** Substance: mostly Dana's lines. Style:
   only the student's. A quote from the wrong speaker is voided by code and the mark is
   lost, so a simpler instruction protects real marks.
3. **A failure is contained.** If one part fails, the other is kept and only the failed
   part is judged again.
4. **The wait is the slower of the two, not the sum.**

The price is sending the transcript twice: about 2,750 tokens, a few hundredths of a cent.

**Time: not measured.** Nothing in the repository records how long the judge takes, and
the sandbox may not call the model. What can be stated is the budget:

- Today each judge try gives up after 20 s, with one retry (`judge.ts:41-43`), sized for a
  message of at most 120 words and about 8 checks.
- For a call: 25 s a try, one retry, both parts side by side: 50 s at the very worst. The
  note call is capped at 8 s, and a note that does not arrive in time is built by code, as
  today. That fits inside the 60 s the grading route already has
  (`grade-badges/route.ts:33`).
- The reply cap for a call part: 8,000 tokens, which bounds the cost of a part at under
  half a cent.

These three numbers are proposals. The first job of the grading stage in Part B is to log
each judge call's duration and token counts (numbers only, never text) and to run five
real transcripts through it, so the timeout and the cap are set from measurements.

---

## 10. Submit and the background grading

### 10.1 Submit

The summary screen's Submit becomes the real save. `complete-stage`, for a stage that has
a call rubric:

1. Refuses (409, a plain sentence) unless the attempt has a call that counts for the
   stage: outcome `attempt` or `unscored`. With the tester flag on, Skip Call still works
   and saves the stage as not scored.
2. Builds the saved transcript from `call_turns`, in the shape the Reference Library and
   the call notes already read (call length, end reason, entries with real times). The
   transcript in the request is ignored. Only the pre-call plan is still taken from the
   request, if a search in Part B shows something still reads it.
3. Saves the row with score 0, `score_status: "pending"` and the sentence "Your call is
   being scored. Your score will appear on your results page." A crisis call is saved
   with `score_status: "none"` and "This call was not scored."
4. Marks the badges pending, moves the attempt on and answers, all as today.

The student is on the next stage within the usual second or so.

### 10.2 Grading

One job grades the score and the badges together, under the claim badge grading already
uses (`badges_status`, `badges_claimed_at`, `badges_claim_id`; pending, or a claim older
than two minutes, can be claimed). No new claim columns and no new route:

- The browser already fires `grade-badges` after a Tempo Submit
  (`lib/attempt-actions.ts:60-62`).
- The results page already calls it for any stage still pending
  (`components/tempo/AchievementProgress.tsx:95-141`).

For a call stage `grade-badges` runs the call grader, as it runs Prospecting's own grader
today (`grade-badges/route.ts:149-155`):

1. Load the rubric (the loader), the call that counts and its lines.
2. Build the submission: one field per line, labelled with its speaker.
3. A call below the attempt line (only possible on the last try): 0 by code, the fixed
   note, no model call.
4. Otherwise the two judge calls side by side. A part already judged on an earlier pass
   is not judged again.
5. Both parts judged: code computes the marks, the group totals, the final score, the
   meters and the badges. Then the note call.
6. One guarded write to `stage_scores` (the claim id must still match): the score, the
   note as `feedback`, `score_status: "done"`, `score_view`, the badges and
   `badges_status: "done"`. Then the full record goes to `calls.review`, and the
   attempt's total is re-summed as today (`grade-badges/route.ts:39-50`).
7. A part failed: nothing is written to `stage_scores` but the claim is released back to
   pending. The judged part is kept in `calls.review`. The next pass tries again. A
   failed judge is never a 0.

### 10.3 Where each thing is kept

| What | Where | Who can read it |
| --- | --- | --- |
| Score, note, badges, `score_status`, `score_view` | `stage_scores` | The student's pages, professors |
| Every check's level, credit, the judge's quote, whether it was verified; flags; the meters' raw numbers; rubric id and version | `calls.review` | The server only |
| Statements, weights, bands, facts | Rubric files, later rubric rows | The server only |

---

## 11. The timing meters

Three of the four meters need times only the browser has: when the student started and
stopped speaking, and when Dana's reply started and stopped playing. The server sees only
when a turn's request arrives.

**What the browser would send**, with each turn, as one small optional object: the
student's speech start and end for this turn, and the start, end and "cut off" of Dana's
previous reply, all in milliseconds since the call started. The hook already has every
one of these moments (`useSimulationVoiceSession.ts:435` the reply goes out, `:784-804` it
finishes, `:904-924` it is cut off, `:755-781` the student's speech starts and ends). The
change records them and adds the object to the request body. Nothing in the hook reads
them back, so the call cannot behave differently.

**What the route does**: reads the object from the raw body, as it reads `attemptId`
today (`call-turn/route.ts:74-75`), checks it is a few whole numbers in a sane range, and
saves it with the line. The brain ignores fields it does not know
(`call-brain.ts:204-206`), so it is not touched.

**What code computes**, from the saved lines: the four meters of section 8.3. A turn
without timing is estimated from its words and marked as estimated.

**Two honest limits:**

- This is the one part that needs the locked voice hook. Without it everything else in
  this design works, and the meters are simply not shown.
- The numbers are the browser's own. A student who writes their own requests could send
  false ones. That is harmless while the meters are not scored. Before one is moved into
  the score, code should hold it against what the server can see for itself (the arrival
  time of each turn and the number of words), and refuse numbers that cannot be true.

---

## 12. Badges, and what the student sees

### 12.1 Badges

Indicators only, never part of the score. Decided by code from the checks, by the rules
the engine already has (`lib/server/scoring/badges.ts`): a badge is earned when every
check it names is at full credit.

| Badge | Earned when these are all at full credit |
| --- | --- |
| Earned the Right | `open_who_why`, `open_reason_about_buyer` |
| Found the Business Issue | `fact_why_now`, `fact_no_show_rate` |
| Value from the Buyer | `fact_no_show_rate`, `fact_cost_per_miss` |
| Heard What She Didn't Say | `fact_personal_stake` |
| Ran the OPC Play | `style_open_used`, `style_probe_number`, `style_confirm` |
| Held the Discovery Line | `style_pitch_early`, `style_pricing` (neither happened) |

Three of these depend on the CRM log today. In this design none does: the CRM log is not
scored for now.

### 12.2 What the student sees

| Where | What |
| --- | --- |
| Summary screen | Section 5.2. Never a score. |
| The next stages | Nothing changes; scoring runs meanwhile. |
| Results page, while scoring | Discovery's card says "Scoring in progress" with no number and no bars. The total carries the line "Discovery is still being scored." The page asks again by itself and shows the score when it is ready. |
| Results page, scored | The score out of 100; Substance out of 70 and Style out of 30 (two whole numbers that add up to the score); the manager's note (one strength, two things to work on, in the student's own words where it quotes); the four meters, each a number and one sentence; the badges. |
| Results page, not scored | "Not scored" in place of the number. |
| Reference Library | The call's transcript, now from the server with real times, and the call notes, as today. |

`score_view`, the only new thing sent to the browser:
`{ substance, style, meters: [{ id, label, value, unit, sentence }] }`.

What never reaches the browser or the note-writing model: a check's id or statement, a
weight, a band, a fact, a level, or any quote other than the student's own words inside
the note. A test walks the import graph, as `tests/persona-prompts.test.ts` does for the
cards, and another reads every response and saved browser-visible row for those words.

---

## 13. What the professor could see for a disputed score (design only; a later step)

Everything needed is saved by this design, so the view can be built later without
grading anything again:

- the transcript of the call that counted, with times and speakers, and each earlier try
  that did not count, marked as such;
- for each row: its topic and outcome;
- for each check in it: the judge's answer, the quote it gave, whose line the quote is
  from, and whether code verified it;
- the flags (a quote that was voided, a reply that is missing, grading that was retried);
- the rubric's id and version, so a later rubric change never rewrites an old score.

It would be a server-rendered page under `app/teacher/`, reading through the service
client after the professor's own sign-in check, and sending row topics and quotes, never
statements or weights. Whether the professor may change a score, and how that is
recorded, is a decision for that step.

**Recommendation: a later step**, after scores have been seen on real calls. It needs
`app/teacher/` (ask-first) and nothing from the locked list.

---

## 14. How the Objections call reuses this

| Piece | Reused as it is | New for Objections |
| --- | --- | --- |
| `calls`, `call_turns`, `save_call_turn` | Yes: the stage is a column | Nothing |
| The transcript writer in the call-turn route | Yes: it knows no persona | Nothing |
| The call-end route and the attempt rule | Yes | Its own three numbers in its rubric, if they should differ |
| Submit, the claim, the grader, the results page | Yes | Nothing |
| The engine | Yes | Nothing |
| Style rows | Picked from the shared list | Its own choice and weights (for example "holds the line" in place of "stays on discovery") |
| Skill rows | The same format | An objection-handling set: acknowledge, find the root, answer with evidence, hold value |
| Facts list | The same format and file | Dr. Kim's three concerns, each with its root and what moves him; his card reads from it, proven by the same two-commit test |
| Badges | The same rule format | Six rules for the Objection badges; the AI grader's Objections half is then deleted |
| Screens | The same summary states and lobby line | Wired into `ObjectionHandlingStage` |

A later simulation with other personas supplies a facts list and a small entry for the
loader. It adds no table, no route and no engine code.

---

## 15. Every file to add and change

**LOCKED** = on the deny list in `.claude/settings.local.json`; the human unlocks it for
that stage only. **ASK** = on the ask-first list.

### Added

| File | What it is |
| --- | --- |
| `supabase/2026-12-28-call-scoring.sql` (ASK) | The migration of section 3 |
| `lib/server/tempo-call-facts.ts` | The personas' key facts (Dana's first) |
| `lib/server/call-records.ts` | The one place that talks to `calls` and `call_turns`: save a line, close a call with the attempt decision, may a call start, read a call's lines, build the saved transcript |
| `lib/server/call-grading.ts` | The call grader of section 10.2 |
| `lib/server/scoring/measures.ts` | The engine's named measures |
| `lib/server/scoring/rubrics/index.ts` | The loader |
| `lib/server/scoring/rubrics/discovery-skill-rows.ts` | Shared Substance rows |
| `lib/server/scoring/rubrics/call-style-rows.ts` | Shared Style rows |
| `lib/server/scoring/rubrics/tempo-discovery.ts` | Tempo's entry: context, speaker labels, note copy, badge rules, the attempt numbers |
| `app/api/student/call-end/route.ts` | The page reports a call it ended itself |
| `lib/call-timing.ts` (stage 6 only) | The timing object's shape, the small recorder the hook uses, the route's sanity check |
| Tests | Section 17 |

### Changed

| File | Change | Lock |
| --- | --- | --- |
| `app/api/student/call-turn/route.ts` | Save the student's line beside the model call; save the reply and close an ended call after the response. Stage 6: read the timing object. | **LOCKED** |
| `lib/server/tempo-call-cards.ts` | Section 7.2 | **LOCKED** |
| `hooks/useSimulationVoiceSession.ts` | Stage 6 only: record five moments and add the timing object to the request body | **LOCKED** |
| `lib/server/scoring/rubric.ts`, `judge.ts`, `marks.ts`, `grade.ts`, `note.ts` | The engine extension of section 6 | |
| `app/api/student/complete-stage/route.ts` | Section 10.1 | |
| `app/api/student/grade-badges/route.ts` | Run the call grader for a call stage; release the claim when a part failed | |
| `app/api/student/call-place/route.ts` | On Join only: refuse when the attempt may not start a call | |
| `app/api/student/simulation/restart/route.ts` | Also delete the attempt's `calls` | |
| `app/student/simulation/[id]/page.tsx` | Load the latest call so the stage opens on the right screen | |
| `components/tempo/stages/DiscoveryStage.tsx`, `DiscoveryStageLayout.tsx`, `DiscoveryLobby.tsx`, `TempoCallLobby.tsx`; `components/tempo/PostCallCompletePanel.tsx`; `lib/tempo-post-call.ts` | The screens of section 5.2; Submit saves | |
| `lib/tempo-results.ts`, `components/tempo/TempoCompetencyBreakdown.tsx`, `components/tempo/AchievementProgress.tsx` | The results page of section 12.2 | |
| `lib/tempo-badges.ts` | Delete the Discovery half of the AI grader | ASK |
| `lib/tempo-badge-inputs.ts`, `lib/tempo-discovery.ts` | Delete the Discovery inputs and the function left without a caller | |
| `lib/server/action-limits.ts` | One new cap, for the call-end route | |
| `types/index.ts` | `StageScore` gains `score_status` and `score_view` | |
| `supabase/FULL-SETUP.sql`, `docs/new-supabase-project-setup.md` | The same SQL; 22 tables | ASK (the SQL file) |
| `tests/call-brain.test.ts` and the tests of audit row 13 | The pinned card; the old Discovery cases | |

### Locked files this design does **not** need

`lib/server/call-brain.ts`, `lib/server/call-prompt.ts`, `lib/call-config.ts`,
`lib/call-clock.ts`, `hooks/useTempoCallSession.ts`, `TempoCallSessionShell.tsx`,
`DiscoveryCallSession.tsx`, `ObjectionHandlingCallSession.tsx`, `CallLayout.tsx`,
`Avatar.tsx`, the three `lib/call-io` files, `lib/call-media.ts`,
`lib/server/persona-prompts.ts`. If the type check in Part B shows any of them is needed
after all, that is a stop-and-ask.

No package is added: `after` comes with `next`.

---

## 16. Failure cases

| Case | What happens |
| --- | --- |
| **The judge fails** (both tries of a part, or no model key) | Nothing is written as a score. The stage stays "scoring in progress", the claim goes back to pending, the part that did succeed is kept. The next pass judges only the failed part. Never a 0. |
| **Grading keeps failing** | It stays in progress and is tried again on every visit to the results page, within the grading rate cap. Each failure is logged and counted in `calls.review`. Open question 10. |
| **A turn is missing: Dana's reply was not saved** (the server stopped right after answering) | Seen at grading as a student line with no persona line after it. The call is graded on what is saved and flagged `reply-missing`. A fact she stated only in that line cannot be credited. Her line is not taken from the browser's history, which a student could have written. |
| **A turn is missing: the student's line was not saved** (the database refused) | The turn was still answered. Seen at grading as a reply with no student line before it; flagged `student-line-missing`. |
| **A turn saved twice** | The page never sends a turn twice: the hook has no retry (`useSimulationVoiceSession.ts:630-636`), and a failed turn is said again by the student as a new line. A request replayed on purpose is answered again and saved again, as something said twice. It is rate-limited (40 turns a minute) and earns nothing: a check is credited once however often its proof appears. |
| **The call ends mid-write** | The student's line starts saving at the start of its turn and takes a fraction of the time the model does, so it is there before the page reports the end in all but a rare race. If it loses that race the call may be counted one line short, which can only tip it towards "start the call again", never take a score away. A reply still being saved attaches to its call by id even after the call was closed. The attempt decision counts student lines only, so a late reply cannot change it. |
| **Grading claimed twice** | One conditional update takes the claim; the second request sees a fresh claim and only reports the status. A claim older than two minutes can be taken again; the earlier grader's final write names its own claim id, matches nothing and is dropped. |
| **Submit pressed twice** | The once-only rule answers the second from what is saved (`complete-stage/route.ts:165-175`). |
| **Submit with no call that counts** | 409 and a sentence. The screen's greyed-out Submit is a convenience; the server is the rule. |
| **The tab is closed during the call** | The place frees itself as today. The call stays open until the stage page next loads; the server then closes it as abandoned and applies the attempt rule. |
| **The tab is closed on the summary screen** | The call that counts is saved. The stage page opens on the summary with Submit. |
| **A fourth call** | Join is refused. A page that skips Join has no place, and the turn route answers 409 as today. |
| **Restart while grading runs** | Restart deletes the stage's score row and the calls. The grader's guarded write matches nothing. |
| **Two calls open at once** | The database allows one open call per attempt and stage. |
| **No rubric for the stage** | The stage is saved as today. |
| **Forged timing numbers** | Section 11: harmless while the meters are not scored. |
| **A forged history** | Open question 12. |

---

## 17. Tests to add

- **Engine**: a quote found only in the other speaker's line is voided; an "absent" check
  in all three outcomes; group shares and the final sum; a code-only gate; each measure
  and its bands; a rubric survives a round trip through JSON; the new validation rules;
  Prospecting's judge prompts and saved records are byte for byte what they are today.
- **Rubric and loader**: Tempo Discovery loads; an unknown stage loads nothing; every
  fact names a row that exists; ids are unique; each group's weights and the shares add
  up to 100; every badge rule names checks that exist.
- **Facts and card**: the two-commit proof of section 7.3.
- **Call-turn route**: the response body and status are identical with the writer on and
  off; the model call starts without waiting for a save; the reply is saved after the
  response; an ending turn closes the call; a failing save never fails a turn; the
  tester's route cannot reach the writer (added to `tests/tester-ai-call-isolation.test.ts`).
- **SQL, on the local PGlite harness**: the migration runs on a database that already has
  rows, and runs twice; the first line of a start turn opens a call; the tries cap; one
  open call; two starts at the same moment; a late line attaches by id; FULL-SETUP
  matches and counts 22 tables.
- **The attempt rule** (a pure function): both numbers at and around the line; unclear
  lines not counted; the last try always counts; a crisis.
- **Call-end route**: sign-in and ownership; a brain ending cannot be overwritten by the
  page; a second report changes nothing; the tries left.
- **Submit**: no call that counts is 409; the saved transcript comes from the server and
  the request's is ignored; pending and not-scored rows; the tester flag's paths.
- **Grading**: one claim; a failed part leaves pending and no 0; only the failed part is
  judged again; Substance and Style add up to the score; the total is re-summed; badges
  follow the rules; nothing of the rubric is in `stage_scores` or in any response.
- **Meters**: from fixed timing; estimates when timing is missing.
- **Hook** (stage 6): the body gains only the timing object; every existing test in
  `tests/call-voice-session-hook.test.ts` passes unchanged.
- **Screens**: both summary states, the lobby line, the results card while scoring, when
  scored and when not scored.
- **Restart**: the attempt's calls are deleted.

What tests cannot prove: that the judge reads a real call well. That needs real
transcripts and the model, which the human runs (section 9 and open question 9).

---

## 18. Suggested build stages for Part B

Each stage is one prompt, can be built and tested alone, and leaves the site working.

| Stage | What | Unlock | What the human can check afterwards |
| --- | --- | --- | --- |
| **1. Engine** | Section 6. No rubric uses the additions yet. | None | Tests only. Prospecting grades as before. |
| **2. Dana's facts** | The facts list; the card reads from it. Two commits: the move, then the facts. | `lib/server/tempo-call-cards.ts` | A call in the tester page: Dana gives the new figures only when asked the right way. |
| **3. Recording** | The SQL (run first), the writer, the call-end route, the restart clean-up. Nothing is shown and nothing is graded. | `app/api/student/call-turn/route.ts` | After a real Discovery call, the rows in `calls` and `call_turns` read like the call. Turns feel no slower. |
| **4. The attempt rule and Submit** | The rule, the screens of section 5.2, the Join check, the page opening on the right screen, the saved transcript built by the server. The score is still today's 0. | None | A ten second call offers "Start the call again"; a real call offers Submit; a reload lands where it should. |
| **5. Grading** | The rubric and loader, the call grader, the results page, badges by code. The old Discovery scoring of section 2.2 is deleted in the same stage. | None (`lib/tempo-badges.ts` is ask-first) | A finished call gets a score, a note and badges on the results page. The judge's time and token counts are in the log. |
| **6. Meters** | The timing numbers from the browser and the four meters. | `hooks/useSimulationVoiceSession.ts`, `app/api/student/call-turn/route.ts` | The meters match a call timed by hand. |
| Later | The professor's view (section 13). Objections (section 14). | | |

Stages 1 and 2 can go in either order. Stage 3 must be live before stage 4.

---

## 19. Open questions, each with a recommendation

1. **The attempt line.** Proposed: at least 6 student turns and 75 words, unclear lines
   not counted, 2 retries. **Recommendation:** start there. Both numbers are saved with
   every call, so the line can be moved after the first class from what really happened.
2. **A crisis ending.** The rule says it saves no score. Open: can the student call
   again, and what does the professor see? **Recommendation:** no second call by this
   route (otherwise a crisis phrase becomes a way to throw away a bad call); the stage is
   saved as "Not scored" and counts 0 in the total, because that column cannot be empty.
   What the professor is shown about the reason is a duty-of-care decision for the
   school, not one for this document.
3. **`after()`.** It would be the first use of this Next.js function in the code base.
   **Recommendation:** use it; it is what lets Dana's line be saved with no wait. The
   alternative is to wait for the save on every turn.
4. **Unlocking the voice hook for the timing numbers.** **Recommendation:** yes, as the
   last stage and alone, with the existing hook tests untouched as the proof. Until then
   the meters are not shown rather than guessed.
5. **Dana's new lines, and the old figure elsewhere.** The three draft steps in section
   7.2 need the human's wording. Separately, the Presentation reference line and the
   Objections tracker still use 18% and $138,240, and that reference line puts two of
   Dana's hidden figures in the browser before the call. **Recommendation:** settle the
   wording in stage 2; fix the two other places in a small task of their own before the
   first class.
6. **How much the student sees.** **Recommendation:** the score, Substance, Style, the
   note, the meters and the badges. Not each row's outcome: across restarts that would
   hand a student the map of the rubric.
7. **The fake Substance and Style bars on the other four stages.** They are fake there
   too. **Recommendation:** show the bars only for a stage that has real numbers, and
   delete the 60 / 40 function and the fixed Style sentence. It changes how four other
   stages' cards look, so it needs a yes.
8. **Solution vision has no fact behind it.** Dana's card says nothing about what
   "better" looks like to her, so `vision_stated` depends on what she makes up.
   **Recommendation:** add one fact for it to her list, in the human's words, in stage 2.
   Until that is decided, the row rests on `vision_asked` alone.
9. **Showing scores from the first day.** No test here can show that the judge reads a
   real call the way the professor would. **Recommendation:** grade real calls from the
   first day, and keep the results card on "Scoring in progress" until the professor has
   compared about ten calls with his own marks. That is one extra setting in the rubric
   data; say if it is wanted.
10. **Grading that never succeeds.** **Recommendation:** keep it in progress and keep
    trying; never turn it into a 0 automatically. The professor's view would list such
    calls.
11. **The tester flag is on in the live deployment.** While it is, the retry limit and
    the no-redo rule are not enforced for anyone. **Recommendation:** turn it off before
    the first class, or accept this knowingly.
12. **The brain trusts the history the browser sends.** Saved lines cannot be forged, but
    a student who writes their own requests could send a history in which Dana "already
    said" a figure and have her repeat it, earning Substance marks. **Recommendation:**
    do not change the call for this now. In stage 3, save a short fingerprint of the
    history with each line (one more column, no wait), so a later step can detect it at
    grading and flag the call for the professor.
13. **Prospecting's two rubrics still contain functions.** **Recommendation:** leave them;
    turning them into plain data is a separate task with no change in behaviour, and
    calls do not need it.
14. **The function time limit.** The design fits inside the 60 seconds the grading route
    already declares. Whether the Vercel plan allows more could not be checked from here.
15. **Where Dana's personal stake belongs.** Drafted under Value, as personal value. It
    could sit under Power. **Recommendation:** as drafted.

Decisions made here that the prompt did not specify (say if any should change): one row
per spoken line; one claim for the score and the badges together, reusing the badge claim
and the grade-badges route; the grading record in `calls.review` rather than in the
attempt's stage data; `score_view` as the only new thing the browser receives; the retry
limit enforced at Join and in the database function; a late reply attaching to its call
by id.
