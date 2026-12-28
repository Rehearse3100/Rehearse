# Rate limits and once-only actions: design (Part A) and what was built (Part B)

Status: sections 1 to 10 are the design as written in Part A, before anything was built.
The open questions were answered on 2026-12-28 (section 11) and Part B is built (section
12, which also says what differs from the design and why). Nothing is committed, and no
SQL has been run on the live database.

**One thing in Part A was wrong:** it called the tester flag "local only". It is on in
the live Vercel deployment. Section 11 says what that changes.

Scope: server-side protection against repeated requests, per student. The call brain, the
prompts, the rubric and the scoring rules are not changed.

---

## 1. The design in short

- One small table of counters in Supabase, `action_counts`, and one database function,
  `take_action`, that counts and checks in a single atomic statement per cap. Only the
  server's service role can read or write either.
- One helper every route calls with an action name: `takeAction(subject, "chat_message")`.
  It answers "go ahead" or the ready-made refusal.
- All caps live in one server-only file. Nothing in the mechanism names a simulation or a
  vendor.
- Routes whose action repeats in normal use get a rate cap, well above normal use.
- Routes whose action should happen once become idempotent: a repeat does nothing and
  gets the same answer the first request got. No score is replaced.
- The call routes already make one database call for the place. The rate check rides
  inside that same call, so a turn or a spoken reply waits no longer than today.
- The two gaps the waiting line left open are closed: a place allows a small fixed number
  of vendor session starts, and Join is capped per student per hour and per day.
- A refused request gets HTTP 429 with a short friendly sentence and the seconds to wait.
  Pages that already retry or poll recover by themselves.
- If the counters cannot be reached, call routes refuse (they already depend on that same
  database call) and every other route lets the request through and logs it.

---

## 2. What I confirmed in official documentation

Sources are named in words.

**PostgreSQL documentation, the INSERT page (the "current" pages, version 19)**
- "`ON CONFLICT DO UPDATE` guarantees an atomic `INSERT` or `UPDATE` outcome; provided
  there is no independent error, one of those two outcomes is guaranteed, even under high
  concurrency."
- With a `WHERE` on the update, a conflicting row for which it is false is locked but not
  updated, and "the row will not be returned" by `RETURNING`.
- In `DO UPDATE`, the existing row is reached by the table's name or alias and the
  proposed row by `excluded`.

  Together these make one statement both the count and the check: "add one if the count
  is still below the cap, and tell me whether you did".

**PostgreSQL documentation, date and time functions**
- `to_timestamp(double precision)` turns seconds since 1970 into a timestamp, and
  `extract(epoch from …)` gives those seconds. The design uses only these two for the
  windows. (`date_bin` would be neater, but the page does not say which version added it,
  and I did not check the live project's version.)

**MDN, the 429 status and the Retry-After header**
- 429 "indicates the client has sent too many requests in a given amount of time", and "a
  `Retry-After` header may be included to this response to indicate how long a client
  should wait".
- `Retry-After` may be a number of seconds.

**PostgREST documentation (the API layer Supabase runs), functions**
- A function with an array parameter is called with a JSON array in the body. The caps
  for one action go to the database function as two arrays.

Already confirmed for the waiting line and relied on again (see
`docs/call-waiting-line-design.md`, section 2): every API request runs in one transaction;
any role can run a new function until `EXECUTE` is revoked; RLS on with no policies closes
a table to the browser's roles.

---

## 3. What exists today

The brief says there is no protection today. Most routes have none, but four things
already exist and the design keeps them:

| What | Where | How it works |
| --- | --- | --- |
| Failed-login limit | `lib/student-login-limits.ts`, used by `app/api/student/login/route.ts:42-45` | 10 failures per username and 30 per client address in 15 minutes, then 429. Counts rows, then inserts (not atomic). Lets the login through if the table cannot be read. |
| Data Room question cap | `lib/data-room-chat-guard.ts:61-78`, used at `app/api/student/data-room-chat/route.ts:512` and `:522` | 300 questions per attempt. Counts rows, then inserts (not atomic). Skipped in tester mode. Lets the question through if the count fails. No cap per minute. |
| Badge grading claim | `app/api/student/grade-badges/route.ts:98-108` | One conditional update claims a pending stage; a repeat gets the stored result (`:116-131`). |
| Call place | `lib/server/call-places.ts` | Every call route refuses a student with no place. |

### Three findings that matter more than any rate cap

These came out of reading the routes. Each is a way to change a score today.

1. **`complete-stage` takes any stage, any number of times, and replaces the score.**
   - It never checks that the stage is the one the attempt is on, or that the stage is
     not already scored. The save is an upsert on attempt and stage
     (`app/api/student/complete-stage/route.ts:234-236`).
   - For every stage but Tempo Prospecting, **the score and feedback saved are the ones in
     the request** (`:74`, `:102`, `:226-227`). The pages send 0 today, but a hand-made
     request can save any number.
   - Each repeat of Tempo Prospecting grades again with the AI (`:108-116`) and the new
     score replaces the old one.
   - Each repeat also moves the attempt to the stage after the one named (`:251`,
     `:267-270`), wherever the attempt was.
2. **Restart wipes every score, as often as the student likes.**
   `app/api/student/simulation/restart/route.ts:89-92` deletes the attempt's scores and
   `:163-183` clears its saved work, for any in-progress attempt. This is a feature, but
   it means "once per attempt" really means "once per restart". A script can loop restart,
   ICP review and submit.
3. **The failed-login cap per address may be too low for a class.** 30 failures per
   address in 15 minutes locks that address out. If the whole class reaches the site
   through one campus address, 30 mistyped passwords across 100 students would lock all
   of them out. I do not know how the campus network presents its addresses. Open
   question 9.

---

## 4. The routes

"Normal use" is my estimate from reading the code. It is not measured.

### 4.1 Routes that reach a paid service or write a score

| Route (file and line) | Reaches | One request costs | Normal use | A hand-made repeat today | Protection |
| --- | --- | --- | --- | --- | --- |
| `POST call-turn` (`app/api/student/call-turn/route.ts:124`) | OpenAI | Two model calls, a label and a reply (`lib/server/call-brain.ts:462`, `:478`, `:512`). History comes from the request. | Every turn of a 15-minute call; I estimate under 8 a minute, 100 to 200 per attempt. | Runs every time while the student holds a place. | **Rate limit**, in the same database call as the place check. |
| `POST call-speech` (`app/api/student/call-speech/route.ts:62`) | ElevenLabs | One speech request of up to 1,000 characters. | One per reply; tester call only today. | Runs every time while the student holds a place. | **Rate limit**, same database call. |
| `POST call-hearing-pass` (`app/api/student/call-hearing-pass/route.ts:42`) | Deepgram | A 30-second pass; each pass can open one listening stream. | One per call, plus up to three per reconnect (`lib/call-io-deepgram.ts:47`). | A new pass every time. | **Rate limit**, same database call. |
| `POST call-face-session` (`app/api/student/call-face-session/route.ts:142`) | Atmee | One avatar session of up to 19 minutes. | One per call, plus retries while the avatar warms up. | A new session every time; the earlier one in the same browser is ended first (`:136`). | **Rate limit** and **session starts per place** (5.6). |
| `POST anam-session` (`app/api/student/anam-session/route.ts:151`) | Anam | One session token, good for one session of up to 19 minutes. | One per call. `components/Avatar.tsx` starts a session from two places (`:406`, `:430`). | A new token every time while the student holds a place. | **Session starts per place** (5.6). |
| `POST call-place` (`app/api/student/call-place/route.ts`) | Database only | One short locked database call. | Join twice per attempt; a check every 5 s in line, every 15 s in a call. | Unlimited joins and checks. | **Rate limit**: joins per hour and day; checks per minute. |
| `POST /api/chat` (`app/api/chat/route.ts:127`) | OpenAI | One model call. Up to 60 history messages of 2,000 characters from the request (`:11-12`). | Negotiation: 3 turns in each of 2 scenarios, so 6 per attempt (`hooks/useNegotiationStage.ts:214`). | Runs every time. It checks only that the attempt is the student's (`:81-89`), not that it is on Negotiation. | **Rate limit**. |
| `POST prospect-research-chat` (`app/api/student/prospect-research-chat/route.ts:172`) | OpenAI | One model call. Up to 50 history messages of 8,000 characters from the request (`:51-55`): the largest prompt a student can cause. | Unknown; called from `hooks/useProspectingWizard.ts:488`. | Runs every time. No stage check. | **Rate limit**. |
| `POST data-room-chat` (`app/api/student/data-room-chat/route.ts:358`, `:390`, `:428`) | OpenAI | Up to three model calls and one moderation call. | Up to 300 per attempt. | Capped at 300 per attempt; no cap per minute. | Keep the 300. Add a **rate limit** per minute (open question 7; the file is locked). |
| `POST icp-check` (`app/api/student/icp-check/route.ts:201`) | OpenAI | A judge call, tried up to twice, and a note call (`lib/server/scoring/judge.ts:184`, `lib/server/scoring/note.ts:209`). | Once per attempt, plus up to 2 retries for an ICP that was not a real attempt (`lib/server/scoring/rubrics/tempo-prospecting.ts:60`). | A graded ICP is returned without a model call (`:196-198`) and cannot be re-graded. While the saved result is "pending", every request grades again. Requests sent together each grade. | **Rate limit**. The fixed number of retries stays as it is. |
| `POST complete-stage` (`app/api/student/complete-stage/route.ts:109`, `:234`) | OpenAI (Tempo Prospecting), and writes the score | Tempo Prospecting: up to two gradings (the ICP if still pending, and the opening message). | Once per stage: 5 per attempt. | See finding 1. **A score can be replaced.** | **Once-only** (5.5) and a **rate limit**. |
| `POST grade-badges` (`app/api/student/grade-badges/route.ts:154`) | OpenAI, and writes badges | The badge grader, which may call the model twice (`lib/tempo-badges.ts:513`). | Once per stage, plus the results page for a stage still pending. | Already once-only through its claim. A re-submitted stage is graded again, which once-only on `complete-stage` stops. | **Rate limit** only. |
| `POST call-notes` (`app/api/student/call-notes/route.ts:98`) | OpenAI | One model call. | Once per call: 2 per attempt. | Stored notes are returned with no model call (`:81-84`). Until notes are stored, each request calls the model. | **Rate limit** only. |
| `POST crm-leads/[leadId]/select` (`app/api/student/crm-leads/[leadId]/select/route.ts:133`) | Nothing paid; records a scored outcome | A few database writes. | A few tries. | Every try is counted; the first try's outcome and mark are kept (`:48-54`). **The mark cannot be replaced.** | **Rate limit** only. |
| `POST simulation/restart` (`app/api/student/simulation/restart/route.ts`) | Nothing paid; deletes scores | Five deletes and an update. | Rare. | See finding 2. | **Rate limit**. |

### 4.2 Sign-in, sign-up and joining a class

| Route | Risk | Today | Protection |
| --- | --- | --- | --- |
| `POST login` (`app/api/student/login/route.ts`) | Password guessing. | Limited (section 3). | Keep as it is. No change proposed; see open question 9. |
| `POST register` (`app/api/student/register/route.ts:113-117`) | Accounts made in a loop; each hashes a password. | None. | **Rate limit** per client address, set high enough for a whole class behind one address. Needs your decision: it is account code (open question 8). |
| `POST join-class` (`app/api/student/join-class/route.ts:57-59`) | Guessing 6-character class codes. | None. | **Rate limit** per student. |

### 4.3 Every other route

None reaches a paid service or writes a score. Each costs one or a few database calls, and
a counter check would cost as much as the request it protects, so no cap is proposed.

- Student, sign-in needed: `crm-account`, `crm-contact`, `crm-leads` (list, add, edit,
  delete), `crm-log`, `data-room`, `discovery-handoff`, `icp-check` (`GET`, `PATCH`),
  `presentation-stage`, `prospect-directory`, `prospecting-wizard`, `me`, `logout`,
  `call-place` (`DELETE`), `call-face-session` (`DELETE`).
- Teacher, teacher sign-in needed: the four files under `app/api/professor/classes/`.
- Tester tool, only when the tester flag is on: `app/tester/ai-call/api/chat` and
  `app/tester/ai-call/api/session`. They reach OpenAI and Anam with no sign-in and no cap.
  Part A said here that the flag is local only and proposed no cap. That was wrong (the
  flag is on in the live deployment): see section 11, decision 11.

---

## 5. The design

### 5.1 One mechanism

- **A counter** is one row: who, which action, which window, how many.
- **A cap** is "at most N in each window of S seconds". An action can have more than one
  cap (a short one for bursts, a long one for the day).
- **A window** is a fixed slice of the clock: every minute on the minute, every hour on
  the hour, every day at midnight UTC (5 pm in Boulder in winter).
- **Who** is a short text, the "subject": `student:<id>` for almost everything. Two other
  forms exist so the same mechanism covers everything: `attempt:<id>:<stage>` for the
  "already being saved" guard on a submission, and `address:<hash>` for sign-up, where
  there is no student yet.
- **The check** is one statement per cap: add one if the count is still below the cap.
  If it did not add, the request is refused. Two requests at the same instant can never
  both take the last allowed slot (section 2).
- **A refused request is not counted** in the window that refused it, and is never
  counted in a longer window. A browser stuck in a retry loop therefore cannot use up the
  student's allowance for the day.

### 5.2 The SQL

A new dated file `supabase/<date>-action-limits.sql`, for you to run, and the same in
`supabase/FULL-SETUP.sql`. Safe to run twice. It holds no caps.

```sql
-- One row per subject, action and window: how many times it happened in that window.
CREATE TABLE IF NOT EXISTS public.action_counts (
  subject text NOT NULL,
  action text NOT NULL,
  window_seconds integer NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL,
  PRIMARY KEY (subject, action, window_seconds, window_start)
);

-- Server only: RLS on, no policies, nothing for the browser's roles.
ALTER TABLE public.action_counts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.action_counts FROM anon, authenticated;
GRANT ALL ON public.action_counts TO service_role;

-- Counts one action against its caps (shortest window first). Each cap is one atomic
-- statement: add one only while the count is below the cap.
CREATE OR REPLACE FUNCTION public.take_action(
  p_subject text,
  p_action text,
  p_window_seconds integer[],
  p_max integer[]
)
RETURNS TABLE (is_allowed boolean, retry_after_seconds integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_epoch numeric := extract(epoch FROM v_now);
  v_window integer;
  v_start timestamptz;
  v_count integer;
BEGIN
  -- The caller's own finished windows for this action are cleared as it goes.
  DELETE FROM public.action_counts c
  WHERE c.subject = p_subject AND c.action = p_action
    AND c.window_start < v_now - make_interval(secs => 2 * c.window_seconds);

  FOR i IN 1 .. COALESCE(array_length(p_window_seconds, 1), 0) LOOP
    v_window := p_window_seconds[i];
    v_start := to_timestamp((floor(v_epoch / v_window) * v_window)::double precision);
    v_count := NULL;
    IF p_max[i] >= 1 THEN
      INSERT INTO public.action_counts AS c (subject, action, window_seconds, window_start, count)
      VALUES (p_subject, p_action, v_window, v_start, 1)
      ON CONFLICT (subject, action, window_seconds, window_start)
      DO UPDATE SET count = c.count + 1 WHERE c.count < p_max[i]
      RETURNING c.count INTO v_count;
    END IF;
    IF v_count IS NULL THEN
      -- At the cap: refused, with the seconds until this window ends.
      RETURN QUERY SELECT false,
        GREATEST(1, ceil(extract(epoch FROM v_start) + v_window - v_epoch)::integer);
      RETURN;
    END IF;
  END LOOP;

  RETURN QUERY SELECT true, NULL::integer;
END;
$$;

-- The place check for a call route, with the rate check in the same call (section 5.4).
CREATE OR REPLACE FUNCTION public.keep_call_place_limited(
  p_line text,
  p_student_id uuid,
  p_attempt_id uuid,
  p_stage text,
  p_stale_seconds integer,
  p_subject text,
  p_action text,
  p_window_seconds integer[],
  p_max integer[]
)
RETURNS TABLE (has_place boolean, is_allowed boolean, retry_after_seconds integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.keep_call_place(p_line, p_student_id, p_attempt_id, p_stage, p_stale_seconds) THEN
    RETURN QUERY SELECT false, false, NULL::integer;
    RETURN;
  END IF;
  RETURN QUERY
    SELECT true, t.is_allowed, t.retry_after_seconds
    FROM public.take_action(p_subject, p_action, p_window_seconds, p_max) t;
END;
$$;

-- Session starts per place (section 5.6): how many vendor sessions this Join has started.
ALTER TABLE public.call_places
  ADD COLUMN IF NOT EXISTS session_starts integer NOT NULL DEFAULT 0;

-- The place check for a route that starts a vendor session. With p_is_start false it only
-- asks "may one more start?"; with true it also counts the start. One statement either way,
-- and like keep_call_place it refreshes the place.
CREATE OR REPLACE FUNCTION public.use_call_session(
  p_line text,
  p_student_id uuid,
  p_attempt_id uuid,
  p_stage text,
  p_stale_seconds integer,
  p_max_starts integer,
  p_is_start boolean
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH used AS (
    UPDATE public.call_places c
    SET last_seen_at = clock_timestamp(),
        session_starts = c.session_starts + CASE WHEN p_is_start THEN 1 ELSE 0 END
    WHERE c.line = p_line
      AND c.student_id = p_student_id
      AND c.attempt_id = p_attempt_id
      AND c.stage = p_stage
      AND c.admitted_at IS NOT NULL
      AND c.expires_at > clock_timestamp()
      AND c.last_seen_at >= clock_timestamp() - make_interval(secs => p_stale_seconds)
      AND c.session_starts < p_max_starts
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM used);
$$;

-- claim_call_place: one line changes. Where a Join starts a new call on a place already
-- held ("IF p_is_join THEN ... SET admitted_at = v_now, expires_at = ..."), the same
-- UPDATE also sets session_starts = 0. The whole function is re-created in the file.

-- Only the server may call them.
REVOKE EXECUTE ON FUNCTION public.take_action FROM public;
REVOKE EXECUTE ON FUNCTION public.take_action FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.take_action TO service_role;
-- (the same three lines for keep_call_place_limited and use_call_session)

NOTIFY pgrst, 'reload schema';
```

Notes on the SQL:

- No lock is needed. Each cap's statement is atomic by itself (section 2). Two different
  students never touch the same row.
- The table cleans itself: each call removes that subject's finished windows for that
  action. A student who stops using the site leaves a handful of old rows behind; they do
  no harm.
- The table holds ids, action names and numbers. No message text, no scores.

### 5.3 The caps, and where they live

**One server-only file, `lib/server/action-limits.ts`.** It holds the list below, the
helper, and the refusal's words. It has the same "server only" guard as the other files
in `lib/server/`, and no client file imports it.

Why in code and not in the database: there are about twenty numbers, they should be
reviewed and tested together, and a missing row must never be able to switch a cap off.
The call line's limit is different: it is one number that may need changing in the middle
of a class. Open question 1 gives the alternative.

| Action name | Caps | Normal use (estimate) | Used by |
| --- | --- | --- | --- |
| `call_join` | 10 an hour, 30 a day | 2 per attempt | `call-place` `POST` with `isJoin` |
| `call_line_check` | 60 a minute | 12 a minute in line, 4 in a call | `call-place` `POST` without `isJoin` |
| `call_turn` | 40 a minute, 1,500 a day | under 8 a minute, 100 to 200 per attempt | `call-turn` |
| `call_speech` | 40 a minute, 1,500 a day | one per turn | `call-speech` |
| `call_hearing_pass` | 10 a minute, 100 a day | 1 per call plus reconnects | `call-hearing-pass` |
| `call_face_session` | 30 a minute | 1 per call plus warm-up retries | `call-face-session` `POST` |
| session starts per Join | 3 | 1 | `anam-session`, `call-face-session` `POST` |
| `chat_message` | 10 a minute, 100 a day | 6 per attempt | `/api/chat` |
| `research_message` | 20 a minute, 400 a day | unknown | `prospect-research-chat` |
| `data_room_message` | 20 a minute | up to 300 per attempt (that cap stays) | `data-room-chat` |
| `icp_review` | 6 in 10 minutes, 20 a day | 1 to 3 per attempt | `icp-check` `POST` |
| `stage_submit` | 10 in 10 minutes, 40 a day | 5 per attempt | `complete-stage` |
| `stage_saving` | 1 in 90 seconds, per attempt and stage | 1 | `complete-stage` (5.5) |
| `badge_grading` | 20 in 10 minutes | 5 per attempt | `grade-badges` |
| `call_notes` | 10 in 10 minutes | 2 per attempt | `call-notes` |
| `lead_select` | 20 a minute | a few | `crm-leads/[leadId]/select` |
| `restart` | 3 an hour, 10 a day | rare | `simulation/restart` |
| `class_join` | 10 in 10 minutes | once per class | `join-class` |
| `sign_up` | 300 an hour, per client address | once per student | `register` |

The action names say what the student does, not which simulation or vendor is behind it.

What the caps mean for cost, in the worst case of one student's sign-in used by a script
for a whole day:

- Calls: 30 joins, and at most 1,500 turns, so 3,000 model calls and 1,500 speech
  requests.
- Chats: 100 Negotiation replies and 400 research replies.
- Grading: 20 ICP reviews and 40 submissions.

I did not look up prices, so there are no dollar figures here (open question 12).

### 5.4 The helper, and no added wait

```ts
// lib/server/action-limits.ts (server only)
takeAction(subject: string, action: ActionName): Promise<ActionResult>
// ActionResult: { ok: true } | { ok: false; response: NextResponse }   (the ready 429)

studentSubject(studentId: string): string   // "student:<id>", with the line's name in tester mode
```

- A route calls it with the signed-in student's subject and an action name. That is all
  a route needs to know.
- **Where in a route.** After the request is known to be well formed, and beside the
  attempt lookup the route already makes (`Promise.all`), not after it. No route gains a
  database round trip in sequence. A request that is refused for another reason (not the
  student's attempt, a bad body) may still have been counted; that is harmless.
- **Call routes (requirement 4): yes, the rate check rides in the same round trip.**
  `call-turn`, `call-speech` and `call-hearing-pass` make one database call for the place
  today (`keep_call_place`). They will call `keep_call_place_limited` instead: one call,
  which keeps the place and then counts the action. Inside the database that is two or
  three more small statements; there is no extra trip over the network. On `call-turn`
  it still runs beside the attempt lookup, exactly as now.
  - In code: `keepCallPlace(owner, "call_turn")` in `lib/server/call-places.ts` gains the
    action name and returns "no place", "refused" or "go ahead".
- A student with no place is not counted.

### 5.5 Once-only: `complete-stage`

The fix is to make a repeat harmless, not to answer it with an error. This is how
`grade-badges` and `call-notes` already behave.

1. **A stage that already has a saved score is answered from what is saved.** The route
   reads the stage's row beside the attempt. If it exists, the route answers 200 with the
   same shape as the first answer (`nextStage` from the attempt, `totalScore` from the
   attempt, `badgesPending` when the row's badges are still pending). It grades nothing,
   writes nothing and moves nothing. **The score cannot be replaced.**
2. **Two requests for the same stage at the same moment.** Both would find no row and
   both would grade. The `stage_saving` cap stops the second: one per attempt and stage in
   90 seconds (the route may run for 60). The second gets 429 "Your work is already being
   saved"; the page waits the seconds it is told and asks again, and then gets the stored
   answer from point 1. If the first request failed, the student can submit again after
   90 seconds: nothing is ever locked for good.
3. **Restart still clears a stage**, because it deletes the score rows. That is the
   feature working, and `restart` has its own cap.
4. **Tester mode.** Stage jumps re-submit stages on purpose, so with the tester flag on
   point 1 is skipped, as `call-turn` skips its stage check today.

Two more checks belong here but change behaviour beyond "repeat", so they are open
questions, not part of the proposal:

- Refusing a stage the attempt has not reached (open question 4).
- Ignoring the score and feedback sent by the browser (open question 3).

The other "once" routes need nothing new: `icp-check` already returns a graded ICP
unchanged and counts its retries; `call-notes` and `grade-badges` already return what is
stored; the lead selection already keeps the first outcome. Each gets a rate cap for the
window before its first result is stored.

### 5.6 The two gaps the waiting line left open

**Gap 1: one vendor session per place.** A place allows a fixed number of session starts
per Join: 3.

- The place row counts them (`call_places.session_starts`). Join sets the count back to 0.
- `anam-session` and `call-face-session` `POST` ask twice, each time in one statement
  that also checks and refreshes the place:
  1. Before asking the vendor: "may one more start?" If not, 409 with the existing
     sentence "Your place in the call line has ended. Please join again."
  2. After the vendor answered with a session: "count it". If a request sent at the same
     moment took the last start, this one is refused: the face route ends the session it
     just started, and the token route does not hand out the token it was given (a token
     that never reaches the browser never becomes a session).
- A warm-up answer (the avatar is not ready, nothing started) is never counted.
- This is one more database call at the start of a call. It is not on a turn or a reply.
- Why 3 and not 1: `components/Avatar.tsx` can start a session from two places (`:406`,
  `:430`), and I have not traced every path that could ask for a second token during one
  call. 3 keeps a real call safe; a script gets at most 3 sessions per Join instead of
  any number. Open question 5.

**Gap 2: a student re-joining forever.** Join is an action: `call_join`, 10 an hour and
30 a day per student.

- The `call-place` route counts it when `isJoin` is true, before the claim.
- At the cap the answer is 429 and the lobby shows the sentence in 5.7.
- The checks between joins are capped too (`call_line_check`, 60 a minute), so a script
  cannot hammer the one database call that runs for a single caller at a time.

### 5.7 What the student sees

Every refusal is HTTP **429** with a `Retry-After` header in seconds and this body:

```json
{ "error": "<one of the sentences below>", "retryAfterSeconds": 23 }
```

The sentence depends only on how long the window is, never on the action or the cap:

| Window | Exact words |
| --- | --- |
| Up to 10 minutes | `You're going a bit fast. Please wait a moment and try again.` |
| One hour | `You've done this a lot in the last hour. Please try again in a little while.` |
| One day | `You've reached today's limit for this. Please try again tomorrow, or ask your instructor.` |
| A submission already being saved | `Your work is already being saved. Please wait a moment.` |

Other answers:

- A repeat of a finished stage: **200** with the stored result. No message.
- No more session starts on this place: **409**, `Your place in the call line has ended. Please join again.` (the existing sentence).

How each page recovers:

| Where | What happens at 429 |
| --- | --- |
| A call turn | The call's own failed-turn path runs: "Could not get a reply — speak when ready." (`hooks/useSimulationVoiceSession.ts:692`). The student speaks again. Nothing to change. |
| A spoken reply (tester call) | The existing failed-speech path runs. Nothing to change. |
| The check while in line or in a call | The page already asks again on its timer. Nothing to change. |
| Join | The lobby shows the sentence under Join. `hooks/useCallPlace.ts` must pass the server's sentence on for a 429; today it shows "We couldn't check the call line." for any refusal. |
| Submit, when already being saved | `lib/attempt-actions.ts` waits the seconds given and asks once more, then gets the stored answer. |
| Restart | The button already shows the route's sentence as a toast (`components/simulation/RestartSimulationButton.tsx:67-77`). Nothing to change. |
| Negotiation chat | The hook already passes the route's sentence on (`hooks/useNegotiationStage.ts:227-229`). I did not trace where it is shown; see "Not verified". |
| Research chat, ICP review | Each shows its own fixed line today ("Could not review your ICP right now. Try again."). Small change to show the route's sentence instead. |
| Call notes, badge grading | Both already retry or fall back quietly. Nothing to change. |

With the caps in 5.3, a real student should never reach any of these.

### 5.8 If the counters cannot be reached

| Routes | Then | Why |
| --- | --- | --- |
| `call-turn`, `call-speech`, `call-hearing-pass`, `call-face-session`, `anam-session` | **Refuse** | The rate check is inside the place check. If that database call fails, the place is unknown, and the waiting line's rule is already "no place, no call". |
| `call-place` (Join and checks) | **Let through** to the claim | The claim itself already refuses when the database is down. If only the counter fails, a student must still be able to join their graded call. |
| `complete-stage`, `icp-check`, `grade-badges`, `call-notes`, lead selection | **Let through** | This is the student's graded work. A broken counter must never block a submission. |
| `/api/chat`, `prospect-research-chat`, `data-room-chat` | **Let through** | Negotiation is graded work too. Cost is at risk only if the counter is down and someone is abusing it at the same moment. |
| `restart`, `join-class`, `register` | **Let through** | Same reasoning; none costs money. |

Every "let through" writes one line to the server log, so a broken counter is seen. The
two limits that exist today (login, Data Room) already let requests through when their
table cannot be read.

### 5.9 What never reaches the browser

- The caps file is server only. No response carries a cap, a count or an action name.
- A refusal carries one sentence and the seconds to wait. The seconds say when the window
  ends, not how large it is.
- Nothing about the rubric or a score is added to any response. The idempotent answer of
  `complete-stage` has exactly the fields its first answer has today.

---

## 6. Files

**LOCKED** means the file is on the edit-deny list in `.claude/settings.local.json` and
must be unlocked for Part B. **Ask-first** means a permission prompt.

### 6.1 To add

| File | What |
| --- | --- |
| `supabase/<date>-action-limits.sql` | The SQL in 5.2. (`supabase/` is ask-first.) |
| `lib/server/action-limits.ts` | The caps, `takeAction`, the subject helpers, the refusal and its words. |
| `tests/action-limits-setup.test.ts` | The table, RLS, grants, the dated file run twice. |
| `tests/action-limits.test.ts` | The counting rules, against the real SQL in the local database. |
| `tests/action-limits-routes.test.ts` | Each route calls the helper with its action; the refusal's shape. |

### 6.2 To change

| File | Change | Lock |
| --- | --- | --- |
| `app/api/student/call-turn/route.ts` | Pass the action name to the place check; 429 when refused. | **LOCKED** |
| `app/api/student/anam-session/route.ts` | Session starts per place: ask before, count after. | **LOCKED** |
| `app/api/chat/route.ts` | `chat_message`, beside the attempt lookup. | **LOCKED** |
| `app/api/student/data-room-chat/route.ts` | `data_room_message` (only if you want it; open question 7). | **LOCKED** |
| `app/api/student/register/route.ts` | `sign_up` per address (only if you want it; open question 8). | Ask-first; account code |
| `supabase/FULL-SETUP.sql` | The same table, functions, column and grants; the final check's list. | Ask-first |
| `lib/server/call-places.ts` | `keepCallPlace` takes an action; `useCallSession` for session starts. | No |
| `lib/server/call-io-access.ts` | Pass each route's action to the place check. | No |
| `app/api/student/call-speech/route.ts`, `call-hearing-pass/route.ts` | Name their action. | No |
| `app/api/student/call-face-session/route.ts` | Its action; session starts: ask before, count after, end the session if not counted. | No |
| `app/api/student/call-place/route.ts` | `call_join` and `call_line_check`. | No |
| `app/api/student/complete-stage/route.ts` | Once-only (5.5), `stage_submit`, `stage_saving`. | No |
| `app/api/student/icp-check/route.ts` | `icp_review`. | No |
| `app/api/student/grade-badges/route.ts` | `badge_grading`. | No |
| `app/api/student/call-notes/route.ts` | `call_notes`. | No |
| `app/api/student/crm-leads/[leadId]/select/route.ts` | `lead_select`. | No |
| `app/api/student/prospect-research-chat/route.ts` | `research_message`. | No |
| `app/api/student/simulation/restart/route.ts` | `restart`. | No |
| `app/api/student/join-class/route.ts` | `class_join`. | No |
| `hooks/useCallPlace.ts`, `lib/call-place.ts` | Carry the server's sentence for a refused Join. | No |
| `components/tempo/stages/DiscoveryStage.tsx`, `ObjectionHandlingStage.tsx` | Show that sentence under Join. | No |
| `lib/attempt-actions.ts` | Wait and ask once more when a submission is already being saved. | No |
| `hooks/useProspectingWizard.ts` | Show the route's sentence for the research chat and the ICP review. | No |
| `tests/call-places-setup.test.ts`, `tests/call-places-claim.test.ts` | The new column, the changed claim, session starts. | No |
| `tests/data-room-integrity.test.ts` | The final check's table count, 19 to 20. | No |
| The route tests of every route above | The helper is called; the refusal; nothing changes when allowed. | No |
| `docs/tempo-test-bypass.md` | How the caps behave in tester mode. | No |

Read but not changed: `lib/call-config.ts`, `lib/api-auth.ts`, `lib/tempo-test-bypass.ts`,
`lib/student-login-limits.ts`, `app/api/student/login/route.ts`.

Not touched at all: the call brain, the prompts, the rubric and scoring files, the voice
hook, `hooks/useNegotiationStage.ts`, `components/Avatar.tsx`.

**The locked files Part B needs:** `call-turn/route.ts`, `anam-session/route.ts` and
`app/api/chat/route.ts`. Two more only if you say yes to their questions:
`data-room-chat/route.ts` and `register/route.ts`.

---

## 7. What happens when things go wrong

| Case | What happens |
| --- | --- |
| A browser bug retries a chat request in a loop | The first 10 in the minute run, the rest get 429. Refused requests are not counted, so the day's allowance is not used up. When the loop stops, the next minute is normal. |
| A script uses a student's sign-in all day | It is held to the day's caps in 5.3. Other students are not affected: every counter is per student. |
| A hand-made request re-submits a finished stage | 200 with the stored result. Nothing is graded, written or moved. |
| A double click on Submit | The second request gets "already being saved", waits, asks again and gets the stored result. |
| A submission fails halfway | No score row was saved, so the student can submit again after 90 seconds at most. |
| A real student reaches a cap | They see one sentence and can carry on after the wait. A cap that real students reach is a cap set wrong: it is one number in one file. |
| Two requests at the same instant, one slot left | Exactly one is counted and allowed (section 2). |
| The counters cannot be reached | Section 5.8. |
| The code is deployed before the SQL is run | The call routes refuse (their database function does not exist yet), so no call can start. Every other route lets requests through and logs it. The SQL must go first. |
| A cap is changed | A deploy. The counters keep their numbers; the new cap applies from the next request. |
| The clock passes midnight UTC during a class | The day's counters start again. Nobody is refused because of it. |
| A script asks for a second and third vendor session on one place | Three starts per Join at most, then 409. |
| A script joins, leaves and joins again | 10 joins an hour, 30 a day, then 429. |
| A student restarts to redo a stage | Works as today, up to 3 times an hour and 10 a day. |
| A tester's server and the live site share the database | The subject carries the line's name in tester mode, so a tester's counts and a real student's counts never mix (open question 10). |

---

## 8. Tests to add

All in the local test setup; nothing leaves the machine.

**`tests/action-limits-setup.test.ts`** (the in-memory Postgres, `FULL-SETUP.sql` twice)
- `action_counts` exists with RLS on, no policies, and no privilege for `anon` or
  `authenticated`.
- Only `service_role` may run `take_action`, `keep_call_place_limited` and
  `use_call_session`.
- The dated file on a database set up before: the same, twice over.
- Neither file holds a cap.

**`tests/action-limits.test.ts`** (the real helper against the real SQL)
- Up to the cap is allowed; the next is refused with the seconds left in the window.
- A refused request is not counted: after the window, the full cap is there again.
- Two caps: a request refused by the short one does not count against the long one.
- A new window starts a new count; the old window's row is removed.
- Two subjects, or two actions, never share a count.
- Many requests together: never more than the cap allowed.
- A cap of 0, or caps of unequal length: refused.
- A database failure: the helper lets through and logs, or refuses, as 5.8 says for that
  kind of route.
- `keep_call_place_limited`: no place means not counted; a place means counted; at the
  cap the place is still refreshed and the request refused.
- `use_call_session`: allowed up to the number; counted only with the start flag; Join
  sets it back to 0; never without a place.

**Route tests**
- Each route in 5.3 calls the helper once, with its action and the signed-in student.
- At the cap: 429, the sentence for that window, `Retry-After`, and the paid service is
  never asked.
- When allowed: the route answers exactly as it does today.
- `call-turn` and the split routes: one database call for place and rate together, and
  it starts before the attempt lookup has answered.
- `complete-stage`: a second request for a scored stage gets the first answer's shape,
  with no grading, no write and no stage move; a different score in the request changes
  nothing; a request while the first is being saved gets 429; after a restart the stage
  can be submitted again.
- `anam-session` and `call-face-session`: the fourth start on a Join is 409 and the
  vendor is not asked; a start that lost the race is not handed out and, for the face,
  is ended.
- No response of any route contains a cap, a count or an action name.

**What these tests cannot prove**
- Two requests truly at the same instant (the test database has one connection).
- The real API's handling of array arguments.
- How each page looks at a 429.

---

## 9. Going live, in order

1. Run `supabase/<date>-action-limits.sql` in the Supabase SQL Editor.
2. Deploy the code. In the other order no call can start until step 1 is done.

To see the counters at any time (read only):

```sql
SELECT action, window_seconds, count(*) AS subjects, max(count) AS highest
FROM public.action_counts
GROUP BY action, window_seconds
ORDER BY action, window_seconds;
```

---

## 10. Open questions, and what I am unsure about

### Questions for you

Each has my recommendation where I have one. None is decided.

1. **Where the caps live.** In one server-only file (recommended: reviewed and tested
   together; a missing row can never switch a cap off; a change needs a deploy), or in a
   database table like the call line's limit (instant to change, but about twenty rows to
   set by hand before the first deploy)?
2. **The numbers in 5.3.** They are set from my reading of the code, not from real use.
   Do you have real numbers (turns per call, research chat messages per student)? If not,
   I recommend starting with these and reading the counters after the first class.
3. **The score the browser sends.** For every stage but Tempo Prospecting,
   `complete-stage` saves the score and feedback from the request. I recommend the server
   ignores them for Tempo and saves 0 with the fixed sentence the pages send today, until
   those stages are scored on the server. This touches how a score is written, so it is
   your decision; it is not in the proposal.
4. **Submitting a stage the attempt has not reached.** `complete-stage` accepts any stage
   name and moves the attempt to the stage after it. I recommend refusing a stage ahead
   of the attempt (403), as `call-turn` already does for calls, with the tester flag
   skipping it. Prospecting is saved while the attempt's stage reads `lead_gen`, so the
   rule must treat that as Prospecting. Yes or no?
5. **Session starts per Join: 3 or 1?** I recommend 3 for now, and 1 once someone has
   confirmed that a real Anam call never asks for a second token.
6. **Restart: 3 an hour and 10 a day.** Restart is what makes every score replaceable.
   Is unlimited restart wanted at all, or should a completed stage's score survive a
   restart? I recommend only the cap for now.
7. **The Data Room chat.** It has its 300 per attempt but no cap per minute, and the file
   is locked as finished. Add `data_room_message` (20 a minute)? I recommend yes; it is
   two lines beside the checks that already run together there.
8. **Sign-up.** It has no limit. A cap per client address is the only one possible
   before a student exists, and it must be high enough for a whole class behind one
   address (300 an hour proposed). The route is account code. Do you want it in Part B?
   I recommend yes, with you reading that diff line by line.
9. **The login cap per address** (30 failures in 15 minutes, existing). Could a whole
   class share one address on the campus network? If so I recommend raising it or
   dropping the per-address part, in a task of its own.
10. **Tester mode.** I propose the caps apply with the tester flag on too, with the line's
    name in the subject so local tests never use a real student's allowance. The Data
    Room's own cap is skipped in tester mode today; should these be skipped too?
11. **The tester tool** (`/tester/ai-call`). No sign-in and no cap, but only when the
    flag is on. Leave it? (The flag is on in the live deployment: see section 11,
    decision 11.)
12. **Prices.** I did not look up what a model call, a speech request or an avatar minute
    costs, so the note has no dollar figures. Do you want them added?
13. **A cap on the whole class.** Per-student caps do not limit the total. The shared
    OpenAI allowance could still be used up by 100 students at once in normal use. A cap
    with one subject for everyone is possible with the same table, but every request
    would then touch one row. I recommend not adding it now.
14. **The words** in 5.7. Any you want changed?

### Not verified

- **The SQL has not been run.**
- **Normal use.** Every "normal use" figure is an estimate from the code.
- **Where the Negotiation page shows a refused reply.** The hook passes the sentence on;
  I did not trace where it appears.
- **Why `components/Avatar.tsx` can start a session from two places.** This is why the
  session-start number is 3 and not 1.
- **The live project's Postgres version.** The functions used are long-standing, but I
  did not check them against it.
- **How the campus network presents addresses** (questions 8 and 9).
- **Array arguments through the Supabase client.** The API layer's own documentation
  shows a JSON array; the first real call proves it.

### Known limits of this design

- **Fixed windows.** A student can do up to twice a cap across the edge of two windows
  (the end of one minute and the start of the next). The caps are far above normal use,
  so this does not matter for cost, and it keeps the check to one statement.
- **A sign-in shared on purpose.** Caps are per student. Two people using one sign-in
  share one allowance.
- **Large requests.** A cap counts requests, not their size. The research chat accepts up
  to 50 history messages of 8,000 characters. Lowering that is a change to the route,
  not to the limiter.
- **Counting before the work.** A request is counted when it is let through, even if the
  paid service then fails. A student whose requests keep failing can reach a cap sooner.
- **The existing login and Data Room limits stay as they are**, on their own tables and
  not atomic. Moving them onto this mechanism is possible later.

### Outside this task (found while reading, not part of the proposal)

- `app/api/student/simulation/restart/route.ts` returns the database's own error text to
  the browser (`:97`, `:110`, `:123`, `:136`, `:151`, `:188`, `:201`).
- `app/api/student/crm-leads/[leadId]/select/route.ts:173` names a SQL file in an error
  sent to the browser.
- `app/api/chat/route.ts:47` and `prospect-research-chat/route.ts:86` name the missing
  server setting in an error sent to the browser.

---

## 11. Decisions (2026-12-28)

| # | Decision |
| --- | --- |
| 1 | The caps live in one server-only file, `lib/server/action-limits.ts`. |
| 2 | The numbers in 5.3 as proposed. |
| 3 | For Tempo the server ignores the score and feedback sent by the browser and saves 0 with the fixed sentence ("Submitted — scoring coming soon"), until a stage is scored on the server. |
| 4 | A stage ahead of the attempt is refused (403); the tester flag skips this. |
| 5 | Three session starts per Join. |
| 6 | Restart: only a cap (3 an hour, 10 a day). |
| 7 | The Data Room chat gets `data_room_message`, 20 a minute. |
| 8 | Sign-up gets `sign_up`, 300 an hour per client address. |
| 9 | The login cap per address goes from 30 to 300 failures in 15 minutes. Nothing else in the login code changes. |
| 10 | The caps apply in tester mode too, with a prefix on the counter's subject. |
| 11 | **Part A was wrong: the tester flag is on in the live deployment**, so the two routes under `app/tester/ai-call/api` were reachable by anyone, with no sign-in. Both now need a signed-in student (401) after the flag check, and each has a cap through the same helper. |
| 12 | No prices in this note. |
| 13 | No cap on the whole class. |
| 14 | The words in 5.7 as written. |

Also decided for Part B:

- The routes that sent the database's own text, a file name or a setting's name to the
  browser (restart, lead selection, `/api/chat`, `prospect-research-chat`) send a generic
  sentence and log the detail on the server.
- The SQL must be safe to run before the new code is deployed.

---

## 12. As built (Part B, 2026-12-28)

Built as sections 5 to 8 describe, with the decisions above.

### How the SQL is safe to run before the code

- Everything in `supabase/2026-12-27-action-limits.sql` is added beside what the live code
  uses: one new table, three new functions the live code never calls, and one new column
  with a default that the live code never names.
- `keep_call_place` is not in the file at all.
- `claim_call_place` is re-created with the same eleven arguments and the same answer.
  The only change is that a Join on a place already held also sets the new column to 0.
- A test proves it (`tests/action-limits-setup.test.ts`): it rebuilds the database as the
  live one is today, calls the two functions exactly as the live code does, runs the new
  file twice, checks the two functions' arguments and answers are unchanged, and makes the
  same calls again with the same result.

### What differs from the design, and why

1. **`take_action` answers with a third column**, the length of the window that refused.
   The sentence a student sees depends on it (5.7), and it cannot be worked out from the
   seconds to wait.
2. **The session-start helpers are `mayStartCallSession` and `countCallSessionStart`**
   (the SQL function is `use_call_session`, as designed). A TypeScript function whose name
   starts with "use" is read as a React hook by the linter.
3. **A 429 on a check while in line or in a call counts as "no answer"**, not as a
   refusal. Otherwise a rate refusal could cost a student their turn or end their call.
   Only a 429 at the Join click fails the Join, with the server's sentence.
4. **Submit asks again only after a short wait** (95 seconds at most: the "already being
   saved" case). A longer wait is a rate limit and is shown as an error at once.
5. **The tester routes** (decision 11) have two actions of their own, `test_call_turn`
   (40 a minute, 1,500 a day) and `test_call_session` (6 in 10 minutes, 30 a day). Their
   tests are in `tests/tester-ai-call-routes.test.ts`, the one file outside `app/tester/`
   allowed to import from it, so the page stays removable.
6. **The Data Room chat's moderation call still runs for a question that is then refused.**
   The rate check runs beside the other checks (no added wait), and moderation is one of
   them. The three answer-writing model calls do not run.
7. **`complete-stage` asks for the browser's score only outside Tempo.** The "missing
   fields" check for the score moved to after the attempt is loaded, since Tempo no
   longer needs it.

### What the tester flag being on in the live deployment means

- **`complete-stage`'s once-only rule and its stage-order rule are skipped on the live
  site while the flag is on** (5.5 point 4, and decision 4). A stage sent again is saved
  again and replaces its score there. The rate caps, the "already being saved" guard and
  decision 3 (the browser's score is ignored) do apply.
- The live site's counters carry the `test:` prefix, and its calls are on the `test`
  line. A local server with the flag on shares both with the live site, so the separation
  decision 10 intended does not exist while the flag is on.
- The Data Room's own 300-question cap is skipped on the live site (it always was in
  tester mode); the new 20-a-minute cap applies.

### Not done, and why

- **An unknown stage name is not refused by `complete-stage`.** Decision 4 covers a stage
  ahead of the attempt. A made-up stage name is saved as its own row and, having no next
  stage, completes the attempt. It was not among the decisions, so it is not changed.
- **No test covers the two stage components** (the lobby showing the server's sentence for
  a refused Join). The repo has no component tests.

### Tests

- New: `tests/action-limits-setup.test.ts` (8), `tests/action-limits.test.ts` (24),
  `tests/action-limits-routes.test.ts` (32), `tests/tester-ai-call-routes.test.ts` (9).
- Updated: the route, hook and database tests of everything touched.

### Outside this task (not changed)

- The tester routes' own error sentences still name server settings
  (`app/tester/ai-call/api/chat/route.ts`, `api/session/route.ts`). They now need a
  sign-in to reach.
- `docs/call-io-atmee-design.md` still describes the lobby wake;
  `docs/new-supabase-project-setup.md` says the final check shows 15 tables (it shows 20).
