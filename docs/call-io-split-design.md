# Call I/O: separate hearing and voice plugs (design note)

Written as Part A of the task, before any code changed: what the vendors' documentation
says (section A), then the design proposed for Part B (section B). Part B was approved and
built; section C records how it was built.

Goal: a working voice-only live call on three independent plugs (Deepgram Flux hears,
ElevenLabs speaks, no avatar yet) that only testers can switch on. Students keep the Anam
call, unchanged. The next task adds an Atmee face that receives the voice's sound as
16 kHz PCM, so the sound path is built for that now.

---

## A. What the documentation says

Read on 2026-12-27. Sources are named in words (site, page, section). "Not stated" means
the page does not say; nothing below is filled in from memory.

### A.1 Deepgram

| Question | What the documentation says | Where |
|---|---|---|
| Short-lived token | `POST api.deepgram.com/v1/auth/grant`, header `Authorization: Token <key>`, optional body `ttl_seconds` (default 30, max 3600). Returns `access_token` (a JWT) and `expires_in`. The token has usage::write for the voice APIs and no access to the management APIs. The key that mints it needs the Member role or higher. | Deepgram developer docs: API reference "Token-based authentication"; guide "Token-Based Auth" and its FAQ |
| How long it must live | Only for the WebSocket handshake: "You only need the temporary token to be valid during the initial websocket connection." | Guide "Token-Based Auth", FAQ |
| Passing it from a browser | A browser cannot set a header on a WebSocket. The docs say client-side connections use the `Sec-WebSocket-Protocol` header, and show `token, <API key>` for a key. The browser SDK page says it passes "the token as a Sec-WebSocket-Protocol value". **The exact pair for a temporary token is not in the prose docs.** Deepgram's official JavaScript SDK source builds `["bearer", <token>]` (and `["token", <key>]` for a key). | Docs "Using the Sec-WebSocket-Protocol", "Browser Agent SDK: Authentication"; the SDK repository's `src/CustomClient.ts` |
| The Flux stream | `wss://api.deepgram.com/v2/listen` with `model` (`flux-general-en`, `flux-general-multi`, and dated versions), and for raw audio `encoding` and `sample_rate`. Optional: `eot_threshold`, `eager_eot_threshold`, `eot_timeout_ms`, `keyterm`, `mip_opt_out`, `tag`. | API reference "Turn-based audio (Flux STT)"; "Flux quickstart" |
| Audio it accepts | Raw: `linear16`, `linear32`, `mulaw`, `alaw`, `opus`, `ogg-opus` at 8000, 16000 (recommended), 24000, 44100 or 48000 Hz; mono only. Containers (WAV, Ogg Opus, WebM Opus) with `encoding` and `sample_rate` left out. Sent as binary WebSocket messages; "80ms audio chunks strongly recommended" (2,560 bytes of 16 kHz linear16). | "Flux quickstart", audio format table; "Migrating from Nova-3 to Flux" |
| Messages from the server | `Connected`, `TurnInfo`, `ConfigureSuccess`, `ConfigureFailure`, `Warning`, `Error` (fatal, with `code` and `description`). `TurnInfo.event` is one of `StartOfTurn`, `Update`, `EagerEndOfTurn`, `TurnResumed`, `EndOfTurn`, with `transcript`, `words`, `turn_index`, `end_of_turn_confidence`, `trigger`. By default only `Update`, `StartOfTurn` and `EndOfTurn` are sent. | API reference; "Migrating from Nova-3 to Flux"; Flux "State" page |
| Start of turn | "The user has begun speaking for the first time in the turn", and "every StartOfTurn is guaranteed to contain a non-empty transcript". It is the recommended trigger for cutting the agent off. | API reference; guide "Audio preprocessing and barge-in" |
| End of turn | `EndOfTurn` carries the turn's transcript. `Update` comes about every 0.25 s while the student speaks. | Flux "State" page |
| Eager end of turn | Off unless `eager_eot_threshold` is set (0.3 to 0.9, must not exceed `eot_threshold`). It adds `EagerEndOfTurn` and `TurnResumed` so a reply can be prepared early, at the cost of 50 to 70% more model calls. | "End-of-Turn Detection Parameters"; "Flux quickstart" |
| End-of-turn settings | `eot_threshold` 0.5 to 1.0, default 0.7 (higher waits for more certainty). `eot_timeout_ms` 500 to 60000, default 5000: ends the turn after that much silence whatever the confidence. Presets: simple 0.7; high reliability 0.85 with an 8000 ms timeout. | "End-of-Turn Detection Parameters" |
| Messages from the client | Audio as binary frames. Text frames: `{"type":"CloseStream"}`, `{"type":"ForceEndTurn"}`, `Configure` (thresholds and keyterms mid-stream). | API reference; "Bring your own turn detection" |
| Keep-alive | `/v2/listen` does **not** accept `KeepAlive`: it answers `UNPARSABLE_CLIENT_MESSAGE` and closes. It uses WebSocket pings instead. With no audio and no pings for 60 s the server sends `Error` with code `INACTIVE_CLIENT` and closes. | "Audio Keep Alive", Purpose; "Flux STT feature overview", Connection management |
| Closing and drops | Reconnect at once on a new connection with the same query, with backoff and jitter. Close codes for Flux are not listed; for streaming in general 1006 (reset) and 1011 (timeouts) are named. No maximum session length is stated. | "Recovering From Connection Errors & Timeouts When Live Streaming"; "STT Troubleshooting" |
| Echo | Use the platform's echo cancellation, let the agent greet first so it calibrates, and compare what was heard with the text the agent just spoke, discarding a match. | Guide "Audio preprocessing and barge-in" |

### A.2 ElevenLabs

| Question | What the documentation says | Where |
|---|---|---|
| Fastest model for live speech | Two are given the same figure, "~100ms" median: Eleven v4 Turbo (`eleven_v4_turbo`, 90+ languages) and Flash v2.5 (`eleven_flash_v2_5`, 32 languages, 40,000 characters). The latency guide recommends "Eleven v4 Turbo or Flash v2.5". Slower: `eleven_flash_v2` (English, ~135 ms), `eleven_v3_conversational` (~165 ms). `eleven_turbo_v2_5` and `eleven_turbo_v2` are deprecated. | ElevenLabs docs "Models"; "Latency optimization" |
| 16 kHz PCM | The streaming endpoint's `output_format` includes `pcm_16000`. PCM is "PCM (S16LE)", 16-bit. Only 44.1 kHz PCM is said to need the Pro tier. Mono is not stated in words. | API reference "Stream speech"; "Text to Speech" capabilities, Supported output formats |
| Single-use tokens | `POST api.elevenlabs.io/v1/single-use-token/{token_type}` with the `xi-api-key` header; types `realtime_scribe`, `batch_scribe`, `tts_websocket`; returns `token`; expires after 15 minutes; "consumed on use". | API reference "Create Single Use Token"; "Authentication" |
| Does one cover text-to-speech | Only the WebSocket: its reference lists a `single_use_token` query parameter. The HTTP streaming endpoint documents the `xi-api-key` header only. | API reference "WebSocket" (stream-input); "Stream speech" |
| WebSocket or HTTP streaming | The WebSocket suits text that arrives in pieces; it "may not be the best choice when the entire input text is available upfront", because buffering "could potentially result in slightly higher latency compared to a standard HTTP request". "Use HTTP streaming when input text is available up-front." | API reference "WebSocket", introduction; guide "Generate audio in real-time"; "Latency optimization" |
| HTTP streaming | `POST api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream?output_format=pcm_16000`, body `text`, `model_id`, optional `voice_settings`, `language_code`. Returns the audio as a stream. | API reference "Stream speech" |
| WebSocket details | `wss://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream-input`; first message `{"text":" "}`, text messages, `{"text":""}` to close; audio comes back as base64 in JSON, then `{"isFinal":true}`. It closes after 20 s idle (180 s at most). Whether one connection can serve several speeches is not stated. | API reference "WebSocket"; guide "Generate audio in real-time" |

### A.3 Not confirmed in the documentation

1. Deepgram: the `["bearer", <token>]` WebSocket pair comes from the SDK's source, not the
   prose docs, and I did not read the line that shows the Flux client using it.
2. Deepgram: whether silent audio alone holds a Flux connection open past 60 s. The docs
   say "silent audio also counts" only for the older endpoint. A browser cannot send
   WebSocket pings, so the design keeps audio flowing and treats `INACTIVE_CLIENT` as a
   drop to recover from.
3. ElevenLabs: neither real-time model is named as supported (or not) on the HTTP
   streaming endpoint; where a chunk of the stream ends is not documented, so a chunk may
   split a 16-bit sample.

---

## B. Proposal

### 1. Contract additions (`lib/call-io.ts`, types only, no vendor)

The hook-facing contracts (`Hearing`, `Voice`, `Face`, `CallIO`, the listeners) stay as
they are. Added:

```ts
/** One speech's sound on a sink: 16 kHz, one channel, signed 16-bit samples. */
export type SinkPlayback = {
  write: (samples: Int16Array) => void;      // plays as soon as it can, in order
  end: () => void;                           // no more sound for this speech
  started: Promise<void>;                    // the first sound is really playing
  finished: Promise<"played" | "cleared">;   // really finished, or cleared
};

/** Where a voice's sound goes: the speakers now, a face later. */
export type AudioSink = {
  resume: () => void;                        // lets sound play (a user gesture)
  begin: () => SinkPlayback;
  clear: () => void;                         // stops at once, drops what is queued
};

/** What a separate part also reports: its connection closed for good, after its own retries. */
export type PartListeners = { closed: (reason: string) => void };

export type HearingPart = Hearing & {
  listen: (
    listeners: HearingListeners & PartListeners & { heardSoFar: (text: string) => void }
  ) => () => void;
};
export type VoicePart = Voice & { listen: (listeners: PartListeners) => () => void };
export type FacePart = Face & {
  listen: (listeners: FaceListeners) => () => void;
  audioSink?: AudioSink;                     // a face that plays the voice itself
};
export type CallIOParts = { hearing: HearingPart; voice: VoicePart; face: FacePart };
```

Two small edits to existing types: `Speech` gains an optional `started?: Promise<void>`
(its first sound is playing; a voice that cannot tell leaves it out, as Anam does), and the
comment on `FaceListeners.connectionClosed` gains one sentence: a composed call I/O reports
any part's final close there.

Composing is code, so it lives in a new vendor-free file, `lib/call-io-compose.ts`:
`composeCallIO(parts): CallIO`. It owns the cut-in rule (section 4), the routing of a
part's close (section 5) and the timing log (section 8). Hearing knows nothing about
voice, and voice nothing about hearing.

For Atmee: its face part will carry `audioSink`. The builder picks `face.audioSink` when
there is one, else the speakers. Voice, hearing, the composer and the hook do not change.

### 2. Server routes

Both routes run the same checks, in one server-only helper
(`lib/server/call-io-access.ts`), in this order: signed-in student (`requireStudentApi`);
a body with `attemptId` and a call stage (`discovery` or `objections`); the attempt is the
student's own; the attempt is Tempo's; **and the server-side test bypass flag is on**.
With the flag off both routes answer 404, so students cannot reach them at all. Errors are
generic; a vendor's error text is logged on the server and never returned.

| Route | Returns | Never returns |
|---|---|---|
| `POST /api/student/call-hearing-pass` | `{ token, expiresInSeconds }`: Deepgram's 30-second token, used once to open the stream | the Deepgram key |
| `POST /api/student/call-speech` with `text` | the speech itself, streamed: 16 kHz, 16-bit, mono PCM | the ElevenLabs key, the voice id, the model |

**Speech goes through our server, by choice.** A browser-safe pass does exist, but only for
the WebSocket, and ElevenLabs' own docs say the WebSocket is the wrong endpoint when the
whole text is known, which is our case (the brain returns a whole reply). The HTTP
streaming endpoint is the documented fit and takes the key only. Going through our server
also means no credential, voice id or model in the browser, one request per reply instead
of a token request plus a new socket, and stopping a speech is just cancelling the request.
The cost is one extra hop. Text is capped (1,000 characters; a reply is capped at 200
tokens by the brain). If you prefer the pass, see open question 1: it replaces this route
with a pass route and changes only the voice plug.

No key reaches any response, client code or `NEXT_PUBLIC_` variable.

### 3. Persona voice ids

*Changed on 2026-12-27: the voice ids are no longer read from the environment. Each
simulation holds its own, one per call stage, in `simulations.call_voice_ids`, loaded by
`lib/server/call-io-access.ts` with the attempt
(`supabase/2026-12-27-call-voice-and-avatar-ids.sql`).*

A server-only module, `lib/server/call-voice-config.ts`, reads the rest from the
environment:

- `ELEVENLABS_MODEL_ID`, optional; the default is the open question 2
- keys: `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`

A missing value makes the route answer a generic 500 and log which name, or which stage's
voice id, is missing. Nothing is hard-coded and nothing is read in the browser.

### 4. Interruptions

Anam did this inside its service. Here the composer does it, from two things it can see:
the hearing's words so far (`heardSoFar`, from Flux's `StartOfTurn` and `Update`) and
whether the voice has a speech in flight.

- **A cut-in counts** when, while a speech is playing, the student's words so far hold at
  least 2 words that are not an echo of the line being spoken. Flux's start of turn already
  guarantees words, not just noise; 2 words keeps a cough or "mm" from stopping the persona.
- **Then:** `voice.stopAll()` (the request is cancelled and the sink cleared at once, so the
  speech's `finished` resolves) and the existing `voice.interrupted` event is raised, once
  per speech. The hook already handles that event; nothing in it changes.
- **The persona's own voice:** the call keeps using the lobby's echo-cancelled microphone
  stream. On top, as Deepgram's guide recommends, words that match the line being spoken
  (the same words in the same order) are treated as echo: they do not cut in, and a
  finished turn that is wholly such an echo is dropped and not sent as the student's turn.
- **Muted means unheard:** while muted the hearing sends silence in place of the
  microphone, so nothing is heard and nothing can cut in. The hook already mutes during
  the opening and during an ending, so those cannot be cut off, as today.
- Not used: eager end of turn (it needs early replies the hook would have to cancel),
  `ForceEndTurn`, a second voice detector.

Known limit: a one-word interruption ("wait") does not stop the persona; it arrives as the
student's turn once the persona finishes.

### 5. A dropped connection

No new hook logic. Each part retries by itself and reports only the close it gave up on;
the composer passes that to the event the hook already handles, `face.connectionClosed`.

- **Hearing:** an unexpected close, an `Error` message (including `INACTIVE_CLIENT`), or no
  `Connected`: it asks for a new pass and opens a new stream, up to 3 times over about
  5 seconds. Recovered: the call carries on (one `[call-io]` line). Not recovered:
  `closed("hearing connection lost")`. Audio during the gap is not replayed; the student
  repeats themselves.
- **Voice:** a speech that fails before any sound rejects `sent` (the hook's existing
  "could not be spoken" path; the call carries on). One that fails midway plays what
  arrived, then finishes. Two failed speeches in a row: `closed("voice connection lost")`.
- **The hook's rules then apply as written:** online, the call ends at once with
  "connection_lost"; offline, when the browser is back or at the limit.
- A hearing that cannot connect at the start rejects `hearing.start()`, which is the hook's
  existing "could not start" path back to the lobby.

### 6. The tester-only switch

- `CALL_IO_PROVIDER` stays `"anam"`. The provider list gains `"split"` (three separate
  plugs), and `createCallIO(host, provider)` takes the provider, defaulting to the constant.
- The server page (`app/student/simulation/[id]/page.tsx`) decides:
  `"split"` only when the test bypass flag is on **and** the address has `?callio=split`;
  otherwise `"anam"`. It passes the result down as a prop, the same way `testBypass`
  travels: page, stage component, call session, `useTempoCallSession`, the voice hook.
- The browser alone cannot switch: with the flag off the parameter is ignored, and the two
  new routes answer 404.

### 7. The call screen with no face

One new component, `components/call/VoiceOnlyFace.tsx`: the persona's initials in a circle,
the name, and "Voice only (test)". It fills the same slot and offers the same handle as the
Avatar (always ready, nothing to connect), so the connect steps in `useTempoCallSession`
and the shell need no change. The two call sessions render it in place of `<Avatar>` when the provider is not
`"anam"`. The Avatar is not mounted, so no Anam session is ever created. The shell's
existing gold ring still shows when the persona speaks.

### 8. The timing log

One `console.info` line per reply, prefix `[call-io]`, numbers only (never the text):

```
[call-io] turn: student stopped → reply text 840 ms → first sound 1190 ms
```

The composer takes the three marks from what passes through it: the hearing's end of turn,
the `voice.speak()` call (the reply's text has arrived), and the speech's `started`.
A reply with no student turn before it (the opening, a time mark, a check-in) logs the
last two marks only.

Anam: its plug could log the first two marks with no change in behaviour (it already sees
the student's end of speech and `speak()`). It cannot log "first sound playing": Anam plays
inside its own stream, and nothing the Avatar exposes marks the start of one speech's
sound. I recommend leaving `lib/call-io-anam.ts` untouched in this task (open question 6).

### 9. Files

**Add**

| File | What |
|---|---|
| `lib/call-io-compose.ts` | `composeCallIO`: cut-in and echo rules, close routing, timing log |
| `lib/call-io-deepgram.ts` | the hearing plug: pass, Flux stream, turn events, reconnect |
| `lib/call-io-elevenlabs.ts` | the voice plug: the speech request, PCM into the sink, the speech handle |
| `lib/call-io-voice-only.ts` | the speakers as an `AudioSink`, and the face part with no avatar |
| `lib/call-io-mic.ts` | microphone stream to 16 kHz PCM in 80 ms frames; silence while muted |
| `public/call-io-mic-worklet.js` | the few lines that hand microphone samples to the page |
| `lib/server/call-io-access.ts` | the routes' shared checks |
| `lib/server/call-voice-config.ts` | the key and model from the environment (the voice ids moved to the simulations table on 2026-12-27) |
| `app/api/student/call-hearing-pass/route.ts` | the Deepgram pass |
| `app/api/student/call-speech/route.ts` | the streamed speech |
| `components/call/VoiceOnlyFace.tsx` | the screen with no face |
| `tests/call-io-compose.test.ts`, `call-io-deepgram.test.ts`, `call-io-elevenlabs.test.ts`, `call-io-voice-only.test.ts`, `call-io-mic.test.ts`, `call-io-routes.test.ts` | fake sockets, fake audio, no network |

**Change (not locked)**

| File | Change |
|---|---|
| `app/student/simulation/[id]/page.tsx` | reads `callio`, decides the provider, passes the prop |
| `components/tempo/stages/DiscoveryStage.tsx`, `ObjectionHandlingStage.tsx` | pass the prop to the call session |
| `lib/audio-playback.ts` | export the shared sound context (the speakers use it; it is already resumed at connect) |
| `docs/tempo-test-bypass.md` | the `?callio=split` switch |
| `.env.example` | the five names (needs your OK: `.env*` is normally off-limits to me) |

**Unlock (locked today)**

| File | Change |
|---|---|
| `lib/call-io.ts` | the additions in section 1 |
| `lib/call-io-provider.ts` | the `"split"` provider and its builder; `createCallIO` takes the provider |
| `hooks/useSimulationVoiceSession.ts` | one optional config field, passed to `createCallIO`; one type import. No rule changes |
| `hooks/useTempoCallSession.ts` | one optional option, passed to the voice hook |
| `components/tempo/stages/DiscoveryCallSession.tsx`, `ObjectionHandlingCallSession.tsx` | take the prop; render `VoiceOnlyFace` or `Avatar` |

**Stay locked and untouched:** `lib/call-io-anam.ts`, `components/Avatar.tsx`,
`components/call/CallLayout.tsx`, `TempoCallSessionShell.tsx`, `lib/call-config.ts`,
`lib/call-clock.ts`, `lib/call-media.ts`, the call brain and its route, the Anam session
route. The existing call tests pass unchanged.

No new npm dependency: the browser's WebSocket, fetch and Web Audio, and the server's fetch.

### 10. Open questions

1. **Speech through our server (proposed) or a single-use pass and the WebSocket?** The
   pass keeps sound off our server but uses the endpoint the docs advise against for whole
   text, needs a token per connection, and puts the voice id in the browser.
2. **Which model by default:** `eleven_flash_v2_5` or `eleven_v4_turbo`? The docs give both
   about 100 ms. I propose Flash v2.5 as the default and the environment variable to try
   the other, with the timing log to compare.
3. **End-of-turn values:** start both personas on Deepgram's defaults (`eot_threshold` 0.7,
   `eot_timeout_ms` 5000, model `flux-general-en`) and tune after tester calls?
4. **Cut-in rule:** 2 words, and the echo match against the line being spoken. Agreed?
5. **The Deepgram browser handshake** rests on the SDK's source (A.3, item 1). The first
   tester call proves it. If it fails, there is no documented browser alternative.
6. **Anam timing log:** leave the Anam plug untouched (proposed), or add its two marks?
7. **Names:** provider `"split"`, address parameter `?callio=split`. Agreed?
8. **`.env.example`:** may I add the five names, or will you?
9. **Scope of "testers":** the bypass flag is local-only today, so this call is reachable
   only on a machine with that flag. Opening it wider is a later decision and a different
   switch.
   **Correction (2026-12-28):** that was wrong. The flag is on in the live Vercel
   deployment, so `?callio=split` and `?callio=split-face` work on the live site for every
   signed-in student (`docs/tempo-test-bypass.md`).

---

## C. As built (Part B)

Approved with every proposal above as written: speech through our server, Flash v2.5 by
default, Deepgram's default end-of-turn values, the two-word cut-in with the echo match,
the Anam plug untouched, provider `"split"` and `?callio=split`.

Two details differ from the wording in section B:

1. **The order of the routes' checks (section 2).** The test bypass flag is checked right
   after sign-in, before the body is read, not last. That is what makes "with the flag off
   both routes answer 404" true for every request, and it keeps the database out of it.
2. **Where the switch is decided (section 6).** The decision is a small function,
   `testCallIOProvider` in `lib/tempo-test-bypass.ts`, which the server page calls, so that
   it has a test. `lib/tempo-test-bypass.ts` is therefore one more changed file.

Not provable without a browser and the vendors, and so still open: the items in A.3, the
microphone capture (the worklet and the 16 kHz frames on a real device), the speakers'
playback, and how well the browser's echo cancellation keeps the persona's voice out of
the hearing.
