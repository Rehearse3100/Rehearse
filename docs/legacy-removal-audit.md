# Legacy removal audit (Part A)

Date: 2026-12-27. Code as of commit `1cf2e6d` on `main`. Read-only: this file is the only
thing written. Part B has not started and waits for "approved".

## How this was traced

- A script kept outside the repository read every `.ts`, `.tsx`, `.js` and `.mjs` file in
  `app`, `components`, `hooks`, `lib`, `types`, `tests`, `scripts` and the root config
  files (387 files) and recorded every import: normal, type-only, re-export, side-effect,
  `import()`, `require()` and `vi.mock` (1,213 links; the only one it could not resolve is
  `app/globals.css`).
- Entry points: every page, layout, loading file and route under `app/`, `middleware.ts`,
  the root config files and the tools in `scripts/` (80 files).
- "Used only by the non-Tempo path" means: reachable from an entry point today, and no
  longer reachable once `app/api/tts`, `app/api/score` and the simulation page's import of
  `SimulationRunner` are gone. Tests do not count as users.
- Second check, by plain text: every file that stays was searched for the path of every
  file to delete. It found 7 places, and all 7 are on the EDIT list below.
- Not done: a type check of the result. I tried a dry run in a scratch copy and the safety
  hook blocked the command, because its text named two key variables. I did not retry.
  Part B's `npx tsc --noEmit`, tests and lint will be the first real check.
- This session has no separate search tool. Variable names were found by searching for
  `process.env` and by reading files; no shell command named a key, apart from the blocked one.

## Decisions for you

A bare "approved" means the answer marked **default** for each. Strike or change any.

| # | Question | Default | The other choice |
|---|---|---|---|
| D0 | Most files to delete are on the edit-deny list (`components/call/**`, `components/stages/**`, `SimulationRunner.tsx`, `hooks/useVideoCall.ts`, `hooks/useProspectingVoice.ts`). | Delete them with `git rm`, one path at a time (the hook blocks recursive deletes). If a delete is blocked I stop and report. | You unlock them first. |
| D1 | `lib/audio.ts` is on your delete list, but `lib/audio-playback.ts` imports it, and Tempo imports `lib/audio-playback.ts`. | Trim `lib/audio-playback.ts` to the one function Tempo uses (`resumePlaybackContext`, unchanged) and delete `lib/audio.ts`. This is the only change to a module Tempo imports, apart from the page. | Keep both files as they are. Four comment lines then still name Deepgram and ElevenLabs. |
| D2 | `simli_face_id` in code: the `Simulation` type and one database select. Nothing reads the value. | Remove both lines. The database column stays (it has a default). | Leave both; the search then still finds 2 lines. |
| D3 | `public/pcm-worker.js` is not on your list. It dates from the first commit, says "used by Avatar.tsx", and nothing references it. | Delete it. | Leave it and list it as orphaned. |
| D4 | Four files that stay keep exports whose only callers are deleted (`lib/stages.ts`, `lib/grades.ts`, `lib/score-display.ts`, `components/ui/CallIcons.tsx`). They are not on your EDIT list. | Remove those exports (section 3.10). | Leave them and list them as orphaned. |
| D5 | `tests/chat-tts-score-routes.test.ts` will test only `/api/chat`. | Keep the file name (no rename). | Rename it to `tests/chat-route.test.ts` and fix the one comment that names it. |
| D6 | The simulation page: where the not-found check goes. | Option A in section 3.1: before an attempt is created. | Option B: only in the fall-through. |
| D7 | Rule 6 says never edit `.env*`; your prompt lists `.env.example`. | Edit `.env.example` (3 lines, no variable is added or removed). | Leave it. |

## 1. DELETE

29 files. Every importer of each one is itself on this list, except the three cases marked
EDIT, which are changed in section 3.

### From your starting list (17)

| File | Imported by |
|---|---|
| `components/SimulationRunner.tsx` | `app/student/simulation/[id]/page.tsx:13` (EDIT: the fall-through) |
| `components/stages/CloseStage.tsx` | `SimulationRunner.tsx` |
| `components/stages/DiscoveryStage.tsx` | `SimulationRunner.tsx` |
| `components/stages/LeadGenStage.tsx` | `SimulationRunner.tsx` |
| `components/stages/ObjectionsStage.tsx` | `SimulationRunner.tsx` |
| `components/stages/PresentationStage.tsx` | `SimulationRunner.tsx` |
| `components/stages/ProspectingStage.tsx` | `SimulationRunner.tsx` |
| `components/call/PhoneCallStage.tsx` | `stages/CloseStage.tsx`, `stages/ProspectingStage.tsx` |
| `components/call/PhoneCallLobby.tsx` | `PhoneCallStage.tsx` |
| `components/call/PhoneCallLayout.tsx` | `PhoneCallStage.tsx` |
| `hooks/useProspectingVoice.ts` | `PhoneCallStage.tsx` |
| `lib/deepgram.ts` | `useProspectingVoice.ts` |
| `lib/voice-utterance-buffer.ts` | `useProspectingVoice.ts` |
| `lib/elevenLabsTimings.ts` | `app/api/tts/route.ts` |
| `app/api/tts/route.ts` | By URL: `useProspectingVoice.ts:102`. By import: `tests/chat-tts-score-routes.test.ts:16` (EDIT) |
| `app/api/score/route.ts` | By URL: `fetchStageScore` in `lib/attempt-actions.ts:82` (EDIT; its four callers are all on this list). By import: `tests/chat-tts-score-routes.test.ts:15` (EDIT) |
| `lib/scoring.ts` | `app/api/score/route.ts` |

### Found by the trace (12)

| File | Imported by |
|---|---|
| `components/call/AvatarCallStage.tsx` | `stages/DiscoveryStage.tsx`, `stages/ObjectionsStage.tsx`. Tempo does not reach it. |
| `hooks/useVideoCall.ts` | `AvatarCallStage.tsx`, `PhoneCallStage.tsx`. Tempo does not use it (its lobbies get the microphone themselves). |
| `components/call/CallContainer.tsx` | `SimulationRunner.tsx` |
| `components/call/CallLobby.tsx` | `AvatarCallStage.tsx` |
| `components/call/CallTranscript.tsx` | `PhoneCallLayout.tsx` |
| `components/call/EndCallModal.tsx` | `AvatarCallStage.tsx`, `PhoneCallStage.tsx` |
| `components/StageCard.tsx` | `stages/LeadGenStage.tsx`, `stages/PresentationStage.tsx` |
| `components/StageShell.tsx` | `stages/LeadGenStage.tsx`, `stages/PresentationStage.tsx` |
| `components/StageScoreReveal.tsx` | `StageShell.tsx`, `AvatarCallStage.tsx`, `PhoneCallStage.tsx` |
| `components/ui/CallControlPill.tsx` | `PhoneCallLayout.tsx` |
| `components/ui/PersonaInitials.tsx` | `PhoneCallLayout.tsx`, `PhoneCallLobby.tsx` |
| `hooks/useAudioWaveform.ts` | `PhoneCallStage.tsx` |

### On your list but not deletable as it stands

- `lib/audio.ts`: imported by `lib/audio-playback.ts:6` (`base64ToArrayBuffer`), and Tempo
  imports `lib/audio-playback.ts`. See D1.

### Only with your yes

- `lib/audio.ts` (D1) and `public/pcm-worker.js` (D3).

### Tests

No test file is only about deleted code. One is edited (section 3.8). No other test
imports or names a file on this list.

## 2. KEEP

Files that look old but Tempo needs.

| File | Tempo file that needs it | What in it only the old path used |
|---|---|---|
| `lib/audio-playback.ts` | `hooks/useTempoCallSession.ts:26`, `components/tempo/stages/DiscoveryStage.tsx`, `ObjectionHandlingStage.tsx` (`resumePlaybackContext`) | `playBase64Speech`, `stopBase64Speech` (D1) |
| `components/call/CallLayout.tsx` | `components/Avatar.tsx:21-25` (three class-name constants) | The `CallLayout` component and three other constants (locked; section 4) |
| `components/ui/CallIcons.tsx` | `CallLayout.tsx` (`PhoneEndIcon`) | `MicIcon`, `MicMutedIcon`, `CameraIcon` (D4) |
| `hooks/useSimulationVoiceSession.ts` | `hooks/useTempoCallSession.ts` | Its legacy branch (locked; section 4) |
| `app/api/chat/` | `hooks/useNegotiationStage.ts:216` (Tempo Negotiation) | The `"simulation"` persona branch (locked) |
| `lib/chat-personas.ts` | `hooks/useNegotiationStage.ts`, `lib/call-config.ts`, `app/api/chat/route.ts` | `"simulation"` and the legacy stage list (locked) |
| `lib/persona.ts` | `app/api/chat/route.ts` (`CHAT_SYSTEM_PROMPT`) | `buildDefaultOpeningGreeting` (locked) |
| `lib/server/persona-prompts.ts`, `lib/persona-voice.ts` | `app/api/chat/route.ts` | The legacy simulation prompt (locked) |
| `lib/stages.ts` | `app/api/student/complete-stage/route.ts` (`getNextStage`) | `getStageCallLabel` (D4) |
| `lib/grades.ts`, `lib/score-display.ts` | The results page and the teacher pages | `stageScoreToLetter`, `letterGradePillClass` (D4) |
| `components/ErrorBoundary.tsx` | Four Tempo stage components | Nothing |
| `components/simulation/RestartSimulationButton.tsx`, `lib/simulation-restart.ts` | `components/tempo/TempoEntryInProgress.tsx`, `TempoStageMenu.tsx` | Nothing |
| `components/PipelineProgress.tsx`, `BackButton.tsx`, `StudentLeaderboard.tsx` | `app/student/simulation/[id]/complete/page.tsx` | Nothing |
| `lib/string-similarity.ts` | `lib/server/tempo-prospecting-grading.ts`, `lib/tempo-lead-conversion.ts` | Nothing |
| `types/index.ts`: `SimulationStage` with `lead_gen` and `close`, `STAGE_ORDER` | Tempo attempts start at `lead_gen`; Negotiation is saved as `close` | Nothing |

`app/tester/ai-call/` imports none of the files to delete and is not touched.

## 3. EDIT

Line numbers are as of `1cf2e6d`.

### 3.1 `app/student/simulation/[id]/page.tsx`

**Option A (default).** A non-Tempo simulation is not found before any attempt is created.

- Line 3: `Starts or resumes an attempt and renders SimulationRunner.` becomes
  `Starts or resumes a Tempo attempt and renders its stage. Any other simulation is not found.`
- Line 6: `import { redirect }` becomes `import { notFound, redirect }`.
- Line 13: delete the `SimulationRunner` import.
- Lines 70 and 81: delete `{ data: classRow },` and the `classes` read. The class name was
  passed only to `SimulationRunner`. This removes one database read from the page.
- After line 114 (the "not published" redirect), add:

  ```ts
  // Tempo is the only simulation: any other one is not found.
  const isTempoDefault =
    classId === DEFAULT_CLASS_ID && isTempoDefaultSimulation(simulation.id, simulation.title);
  if (!isTempoDefault) {
    notFound();
  }
  ```

  and delete lines 163-164, where that same constant is declared today.
- Lines 342-356: the `else { stageView = <SimulationRunner … /> }` branch and the
  `if (!isTempoDefault) { return stageView; }` after it become `else { notFound(); }`.

Nothing else in the file changes. `notFound()` is what the Tempo entry page already uses.

**Option B.** Only lines 6, 13, 70, 81 and 342-356 change. A non-Tempo visit then still
creates an attempt row before the not-found page, and a finished non-Tempo attempt still
redirects to its old results page.

**One Tempo case changes either way.** A Tempo attempt whose stage is `lead_gen` or
`prospecting` but which already has a Prospecting score matches no Tempo view. Today it
falls through to the old runner; afterwards it shows not-found. It needs the two saves in
`complete-stage` to half-fail, so it should not occur.

### 3.2 `lib/attempt-actions.ts`

- Delete lines 63-92: `fetchStageScore` and its comment.

### 3.3 `lib/constants.ts` (ask-first: you will get a permission prompt)

Delete these; every user of each one is on the DELETE list.

| Lines | Constants |
|---|---|
| 10-21 | `ENDPOINTING_MS`, `UTTERANCE_END_MS`, `VOICE_ENDPOINTING_MS`, `VOICE_UTTERANCE_END_MS`, `POST_SPEAK_COOLDOWN_MS` |
| 24-27 | `DEEPGRAM_MODEL`, `DEEPGRAM_LANGUAGE`, `MEDIA_RECORDER_TIMESLICE_MS` |
| 36-43 | `TTS_MAX_TEXT_CHARS`, `SCORE_MAX_TEXT_CHARS`, `SCORE_MAX_SHORT_TEXT_CHARS`, `MAX_SCORE_TOKENS`, `DEBOUNCE_MS` |
| 50-51 | `CALL_SCORE_DELAY_MS` |
| 53-59 | The ElevenLabs section: `ELEVENLABS_MODEL_ID`, `ELEVENLABS_STABILITY`, `ELEVENLABS_SIMILARITY_BOOST` |
| 90-91 | `PRESENTATION_MIN_WORDS` |
| 162-169 | `CALL_CONTROL_BAR_BOTTOM_PX`, `CALL_TRANSCRIPT_MAX_HEIGHT_PX`, `CALL_TRANSCRIPT_VIDEO_COMPACT_MAX_HEIGHT_PX`, `PHONE_INITIALS_SIZE_PX`, `PHONE_WAVEFORM_BAR_COUNT`, `PHONE_WAVEFORM_MAX_HEIGHT_PX`, `PHONE_WAVEFORM_MIN_HEIGHT_PX` |

- Line 8: the section heading `Deepgram` becomes `Voice calls`. Line 22-23
  (`SIMULATION_POST_SPEAK_COOLDOWN_MS`, used by the locked voice hook) stays under it.
- Stay, because locked code still imports them: `OBJECTIONS_COUNT` (line 92) and
  `PERSONA_LISTENING_RULES` (lines 178-183).

### 3.4 `types/index.ts`

| Lines | Types |
|---|---|
| 45 | `simli_face_id` on `Simulation` (D2) |
| 187-227 | `LipSyncTiming`, `DeepgramTranscriptMeta`, `DeepgramConnection`, `DeepgramStreamOptions`, `ElevenLabsAlignment` |
| 240-296 | `TtsRequestBody`, `TtsResponseBody`, `LeadGenAnswers`, `SimulationContext`, `ScoringContext`, `ScoreRequestBody`, `ScoreResponseBody` |

`SimulationContext` has no importer; only `ScoreRequestBody` names it. `ChatRequestBody`
(lines 228-238) stays.

### 3.5 `.env.example` (D7)

- Delete lines 21-23: the two comment lines about the dormant phone stages and the blank
  line after them. The file has no Deepgram or ElevenLabs variable today.

### 3.6 `README.md`

- Line 11 becomes: `- Prospecting is structured/text — no voice stack.`

### 3.7 `CODE_GUIDELINES.md`

| Line | Change |
|---|---|
| 12 | Drop the last sentence ("A parallel **legacy** stage runner exists … not dead code."). "The shipped simulation today is" becomes "The only simulation is". |
| 19 | `(student/, professor/, chat, score, tts)` becomes `(student/, professor/, chat)` |
| 25 | Delete the `stages/` line |
| 27-28 | Delete the `SimulationRunner.tsx` line; `Avatar.tsx` becomes the last entry of the list |
| 53 | Item 6 becomes: "**Tempo is the only simulation** — the legacy stage runner and its phone-call stages are gone (the git tag `archived-anam-version` has them). Do not rebuild them." |
| 88 | Becomes `` `lib/audio-playback.ts` — call audio helper `` (with D1; otherwise only `lib/deepgram.ts` is dropped) |
| 89 | Becomes `` `lib/stages.ts`, `lib/persona.ts` — stage order and persona helpers `` |
| 138 | Delete the "Legacy foundation" bullet |
| 152 | Becomes "Do not change the `/api/chat` path without an explicit product decision." |
| 159 | Becomes "See `.env.example` for OpenAI, Anam (`ANAM_API_KEY` — server only), Supabase, and `STUDENT_SESSION_SECRET`." |

Line 56 (item 9, "Confirm Anam, OpenAI, ElevenLabs, Deepgram, Supabase…") is left as it
is: it is about checking vendor documentation, not about the old code.

### 3.8 `tests/chat-tts-score-routes.test.ts`

- Lines 2-8: the header is reworded to cover `/api/chat` only.
- Delete lines 15-16 (the two route imports), 101-102 (the two ElevenLabs test values) and
  226-281 (the `POST /api/tts` and `POST /api/score` blocks).
- The 11 `/api/chat` tests stay exactly as they are.

### 3.9 `lib/audio-playback.ts` (only with D1)

- Lines 1-4: the header no longer says "ElevenLabs".
- Delete line 6 (the import from `lib/audio`), lines 9-10 (`activeSource`, `playQueue`)
  and lines 32-94 (`stopActiveSource`, `playOnce`, `playBase64Speech`, `stopBase64Speech`).
- Lines 12-30 (`resumePlaybackContext`, `getPlaybackContext`) are not touched.

### 3.10 Exports with no caller left (only with D4)

| File | Lines | What goes |
|---|---|---|
| `lib/stages.ts` | 10-30 | `PLAYABLE_STAGES`, `getStageOrdinal`, `getStageCallLabel` |
| `lib/grades.ts` | 31-41 | `stageScoreToLetter` |
| `lib/score-display.ts` | 53-63 | `letterGradePillClass` |
| `components/ui/CallIcons.tsx` | 10-49 | `MicIcon`, `MicMutedIcon`, `CameraIcon` |

### 3.11 `lib/student-class-data.ts` (only with D2)

- Line 143: `simli_face_id` is taken out of the select list.

## 4. LOCKED OR OUT OF SCOPE (report only; Part B touches none of this)

### Legacy branches inside locked live-call files

After Part B nothing calls these, because the only caller of the voice hook left is
`useTempoCallSession`, with Dana or Dr. Kim.

- `hooks/useSimulationVoiceSession.ts`: the whole "every other persona" path. Header lines
  59-62; `chatStage` and `openingGreeting` (111-114); `replaceAudioStream` (139-140,
  1234-1239); `speakPersona` (from 322); the `/api/chat` branch (around 831); the legacy
  opening in `startCall` (1148-1152).
- `lib/call-io.ts` and `lib/call-io-anam.ts`: `replaceInput`, used only by that
  `replaceAudioStream`.
- `components/call/CallLayout.tsx`: the `CallLayout` component (from line 113) and
  `CALL_STAGE_MIN_HEIGHT_CLASS`, `CALL_STAGE_MIN_HEIGHT_VH`, `CALL_VIDEO_BOTTOM_DOCK_PX`
  (lines 14, 17, 20).
- `app/api/chat/route.ts`: the `"simulation"` persona branch (lines 64-67, 88-112).
- `lib/chat-personas.ts`: `"simulation"`, `LEGACY_CHAT_STAGES`, `LegacyChatStage`,
  `parseLegacyChatStage`.
- `lib/server/persona-prompts.ts`: the legacy stage hints and the `"simulation"` case
  (lines 52-70, 76-80, 99-103).
- `lib/persona-voice.ts` (all 19 lines) and `buildDefaultOpeningGreeting` in `lib/persona.ts`.
- `app/api/student/anam-session/route.ts`: the "not Tempo" case (around line 138).
- Their tests stay with them: `tests/persona-prompts.test.ts`, the legacy cases in
  `tests/chat-tts-score-routes.test.ts` (lines 135-152, 200-206) and the legacy blocks in
  `tests/call-voice-session-hook.test.ts`.

### Student files with a non-Tempo branch (not on your EDIT list)

- `app/student/simulation/[id]/complete/page.tsx`: lines 244-310, the old 600-point
  results table. A finished non-Tempo attempt can still be opened there.
- `app/student/classes/[classId]/page.tsx:188-190` and
  `app/student/simulations/page.tsx:129-131`: still build links to
  `/student/simulation/{id}` for non-Tempo simulations. After Part B those links lead to
  not-found.
- `app/student/simulation/[id]/entry/page.tsx:76-78`, `lib/simulation-restart.ts:21`,
  `lib/tempo-attempt.ts:48-62`.
- `app/api/student/complete-stage/route.ts`: still accepts a browser-sent score for
  non-Tempo attempts.

### Teacher pages and professor routes

All 17 files under `app/teacher/` and the 4 routes under `app/api/professor/`, plus
`components/shared/Sidebar.tsx` (the create, edit and delete simulation forms) and the
teacher result views. A professor can still create, publish and assign a simulation; a
student who opens it will get not-found. A professor can assign only their own
simulations, so Tempo itself lives only in the Rehearse Essentials class.

### Database

- `supabase/FULL-SETUP.sql:51`: `simli_face_id text NOT NULL DEFAULT ''`; line 577 lists it
  in the Tempo seed insert.
- `supabase/archive/default-class-migration.sql`, `schema.sql`, `tempo-simulation-seed.sql`
  mention Simli. No SQL file mentions Deepgram or ElevenLabs.
- The `simulations` columns `persona_name`, `persona_role`, `persona_system_prompt` and
  `product_context` (lines 47-50) were for teacher-made simulations; the Tempo row fills
  them with placeholders.
- The live database may hold professor-made simulations, their class links, attempts and
  scores. I did not look and cannot.

### Other things left behind

- `app/globals.css`: 16 classes are used only by files on the DELETE list:
  `btn-call-join`, `call-container-root`, `call-control-btn`, `call-control-btn-default`,
  `call-control-btn-end`, `call-control-btn-muted`, `call-control-pill`, `call-screen-root`,
  `call-stage-badge`, `call-stage-slot`, `call-timer-badge`, `call-transcript-strip`,
  `phone-initials`, `simulation-pipeline-bar`, `stage-content-card`, `stage-content-fade`.
- Docs that describe the old path: `docs/legacy-simulation-path-status.md`,
  `docs/structure-audit.md`, `docs/tempo-backend-audit.md` and three files in
  `docs/archive/`. `CLAUDE.local.md` lists the first under "Current references".
- `CLAUDE.local.md` and `.claude/settings.local.json` name files that will no longer exist.
- `next.config.mjs` has `transpilePackages: ['three']`; `three` is not installed.
- Files that nothing imports today, before any change (not part of this task):
  `app/student-login/StudentLoginForm.tsx`, `components/ClassManagementClient.tsx`,
  `components/SimulationForm.tsx`, `components/TeacherClassesSection.tsx`,
  `components/TeacherDashboardClient.tsx`, `components/TeacherLeaderboard.tsx`,
  `components/TeacherResultsClient.tsx`, `components/crm/GoToCrmButton.tsx`,
  `components/professor/skeletons/FormSkeleton.tsx`, `components/ui/AuthSplitLayout.tsx`,
  and the two deliberately kept Tempo helpers `ProspectingCompanyDirectory.tsx` and
  `ProspectingScopedChat.tsx`.
- Packages: none can be removed. The deleted files import only `react`, `next` and
  `openai`, and all three are used elsewhere.

## 5. Environment variables the deleted code reads

| Variable | Read by | Read by anything that stays? |
|---|---|---|
| `NEXT_PUBLIC_DEEPGRAM_API_KEY` | `lib/deepgram.ts:52` | No. Remove from Vercel. |
| `ELEVENLABS_API_KEY` | `app/api/tts/route.ts:56` | No. Remove from Vercel. |
| `ELEVENLABS_VOICE_ID` | `app/api/tts/route.ts:55` | No. Remove from Vercel. |
| `OPENAI_API_KEY` | `app/api/score/route.ts:98` | Yes, by eight routes and modules. Keep. |

None of the first three is in `.env.example` or in `.github/workflows/test.yml`. No Simli
variable is read anywhere in the code.

## 6. What the search will find after Part B

A search for `deepgram`, `elevenlabs` and `simli` in `app`, `components`, `hooks`, `lib`,
`tests` and `types`:

- With every default above: nothing.
- If D1 is "keep both": `lib/audio.ts` (2 comment lines) and `lib/audio-playback.ts` (2).
- If D2 is "leave": `types/index.ts:45` and `lib/student-class-data.ts:143`.

## 7. Part B, in order

1. `git rm` the 29 files (31 with D1 and D3), one path at a time.
2. Make the edits in section 3.
3. `npx tsc --noEmit`, the full test suite, lint. No build, no commit.
4. Run the search in section 6 and report what remains.
