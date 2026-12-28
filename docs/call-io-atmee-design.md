# Call I/O: an Atmee face for the split call (design note)

Written as Part A of the task, before any code changed: what Atmee's and LiveKit's
documentation says (section A), then the design proposed for Part B (section B). Part B
was approved and built; section C records how it was built.

**Corrected 2026-12-28:** the lobby wake proposed in B.4 and built in Part B was removed on
2026-12-27 with the waiting line (commit f760096). `wakeCallIO` and `wakeAtmeeFace` no
longer exist. B.4, the file tables in B.10 and points 1 and 2 of section C now say what the
code does.

Goal: the tester-only split call (Deepgram hears, ElevenLabs speaks) shows an Atmee V2
avatar that lip-syncs the voice. Atmee runs avatar-only: it renders the face inside a
LiveKit room that Atmee hosts. Students keep the Anam call, unchanged, and the voice-only
call stays as it is.

---

## A. What the documentation says

Read on 2026-12-27. Sources are named in words (site, page, section). "Not stated" means
the page does not say; nothing below is filled in from memory.

### A.1 Atmee

| Question | What the documentation says | Where |
|---|---|---|
| Starting an avatar-only session | `POST /v1/avatar_sessions`. "Renders an avatar into a LiveKit room for your own voice agent." Answers 202 with status `initializing`, usually within about a second; the avatar's tracks appear a few seconds later. | Atmee docs, API reference "Start an avatar session" |
| Base address | `https://api.atmanity.us`. The API keys page says "The base URL is `https://api.atmanity.us`", every sample uses it, and LiveKit's plugin reference gives it as the default. **I found one API host, not two.** The other address a reader meets is `atmee.ai`, which is the site and the docs, not the API. A LiveKit server address (`wss://atmanity.livekit.cloud`) also appears, as an example of a room address. | "API keys", Authenticate a request; every curl sample; LiveKit reference "livekit.plugins.atmee" |
| Key header and scopes | `X-Api-Key: <key>` (keys start `sk_atmee_`). "Keep it on your server and never send it to a browser." The `sessions` scope covers this endpoint and is always included. A key can be limited: avatar access (every avatar, or one avatar only), longest session (30 s to 4 h), sessions at once (1 to 100), spend cap. | "Start an avatar session"; "API keys" |
| Request fields | `avatarId` (required). Leave out `livekitUrl` and `livekitToken` for an Atmee-hosted room. `agentIdentity` (hosted room: default `agent`). `maxDurationSeconds`: "the session's hard limit" and "the most it can bill if its end is never reported"; default 3600, range 60 to 14400. `metadata` (free-form). The `waitFor=avatar_joined` option is refused in a hosted room (400 `wait_for_unsupported`). | "Start an avatar session" |
| Response | `sessionId`, `status`, `avatarParticipantIdentity`, `agentIdentity`, `roomName`, `maxDurationSeconds`, and for a hosted room `livekitUrl` and `agentToken`: "the access token your agent joins the room with (identity agentIdentity, publish, subscribe and data). Valid for the session's ceiling plus the join timeout; treat it as a secret." | "Start an avatar session" |
| Hosted room | "Atmee creates a room, the avatar joins as `atmee-avatar-agent` on behalf of agentIdentity, and the response carries livekitUrl and agentToken for your agent." "The room is deleted when the session ends." No separate viewer token is described. | "Start an avatar session" |
| Ending, and billing | `POST /v1/avatar_sessions/{id}/end`, safe to repeat (`alreadyEnded`). "Billing runs only while both the avatar and the visitor (or your agent) are in the room." It stops when the agent leaves, the room closes, the avatar is removed, the end endpoint is called, or the limit runs out. A session nobody joins ends by itself (`no_user_joined`, "60 s after the avatar"). | "End an avatar session"; "Get an avatar session" |
| Reading a session | `GET /v1/avatar_sessions/{id}`: status, join times, `endReason`. It does not return `metadata`, and **there is no endpoint that lists sessions**, so a session can only be ended by someone who kept its id. | "Get an avatar session"; the reference's index |
| Audio in | "Your agent's audio goes to the avatar over the `lk.audio_stream` data stream, at 16 kHz PCM", "as livekit-agents' DataStreamAudioOutput does". Channels, sample format and framing are not stated. | "Start an avatar session" |
| Video and audio out | The avatar publishes lip-synced video and audio as `atmee-avatar-agent`, on behalf of the agent. "Your agent publishes no audio of its own; the avatar speaks for it." | "LiveKit Agents plugin" |
| Warm-up | "v2 avatars can take a few minutes to start after a quiet period." Meanwhile the start answers `503 avatar_warming`, to be retried after its Retry-After (no value given); nothing is billed. Atmee waits up to 4 minutes for the render and 6 for the avatar to join. No separate warm-up endpoint is documented. | "Start an avatar session"; "LiveKit Agents plugin" |
| Price | Avatar-only: 1.5 credits a minute on V2 (0.5 on V1, 2 on V2 HD). | "Models" |
| Stopping the avatar mid-speech | **Not stated.** | all pages read |
| Reporting that playback finished | **Not stated.** | all pages read |
| A browser as the audio sender | **Not stated.** The docs describe a server-side agent throughout ("Every start is called from your server"); about the agent token they say only "treat it as a secret". | "Choose your integration"; "Start an avatar session" |

### A.2 LiveKit

| Question | What the documentation or source says | Where |
|---|---|---|
| The audio stream, exactly | A byte stream on topic `lk.audio_stream`, sent to the avatar's identity only, with two attributes, `sample_rate` and `num_channels`, as decimal strings (the receiver requires both). Each frame is written as raw bytes; closing the stream ends the segment, so there is one stream per speech. | LiveKit's agents source, the data-stream audio output and receiver |
| Stopping and playback reports | The sender calls the RPC `lk.clear_buffer` on the avatar (empty payload). The avatar calls back `lk.playback_started` (empty payload) and `lk.playback_finished` (JSON with `playback_position` and `interrupted`). LiveKit's own Atmee plugin waits for the avatar's video track and for `lk.playback_started`. | same source; LiveKit's Atmee plugin source; "Virtual avatars" overview |
| Who the receiver listens to | In LiveKit's receiver: the identity it was given, or with none, the first participant of kind "agent". What Atmee's worker does is not stated. | same source |
| A browser doing this | The browser library has `streamBytes` (topic, attributes, destination identities; sent on the reliable channel), `registerRpcMethod` and `performRpc` (an unsupported method fails with code 1400). The byte-stream guide shows the incremental writer for Node only. | LiveKit docs "Byte streams", "RPC"; the browser library's source |
| Tokens | A participant's kind (standard, agent, and others) comes from its token and is "typically set by LiveKit internals". No rule against a browser using an agent token is stated. A token's expiry matters only when first connecting. | LiveKit docs "Tokens & grants" |
| Receiving the avatar | `room.connect(address, token)`; a subscribed track arrives as an event with the track and its participant; `track.attach(element)` plays it. | LiveKit docs "Connecting to LiveKit", "Subscribing to tracks" |
| Lost connection, closed tab | The library reconnects by itself (reconnecting, reconnected) and reports a final disconnect with a reason (room deleted, participant removed, and others). A participant whose tab closes "disappears after 15 seconds". | "Connecting to LiveKit" |

### A.3 Not confirmed: the risks

1. **A browser as the audio sender (the main risk).** Atmee's docs do not say whether the
   participant that joins with the agent token and sends the audio may be a browser.
   Nothing in LiveKit's docs forbids it, and the browser library has every call needed,
   but Atmee may identify "your agent" in a way a browser does not satisfy.
2. **Stopping the avatar and "playback finished".** Atmee documents neither. LiveKit's
   protocol has both, and LiveKit's Atmee plugin relies on that protocol, which suggests
   Atmee's worker speaks it. That is an inference, not a statement.
3. **The sound's exact format.** "16 kHz PCM" only. The design sends one channel of signed
   16-bit little-endian samples, which is what LiveKit's sender produces.
4. **The join window.** How long Atmee waits for our side to join before ending the
   session is stated only as `no_user_joined`, "60 s after the avatar".
5. **The start of the limit, and its end.** When `maxDurationSeconds` starts counting, and
   whether the room is deleted the moment it is reached.
6. **Waking.** Whether the request that answers `avatar_warming` has itself started the
   warm-up, which the design assumes.

---

## B. Proposal

A new provider, `"split-face"`: the split call with the Atmee face. `"split"` stays the
voice-only call, and `"anam"` stays the live call. Chosen on the server as today, with
`?callio=split-face` under the test bypass.

### 1. The Atmee face part (`lib/call-io-atmee.ts`)

It implements the `FacePart` contract that exists today, with its own `audioSink`, so the
voice writes its 16 kHz sound to the avatar and not to the speakers.

- **Ready:** `waitUntilReady()` asks our route for a room pass (section 2), joins the room
  with the LiveKit browser library, and resolves once the avatar's video is on the page.
- **Sink, per speech:** `begin()` opens one byte stream on `lk.audio_stream` to the avatar
  (`sample_rate` "16000", `num_channels` "1"). `write()` sends the samples as bytes,
  released at most one second ahead of real time. `end()` closes the stream.
- **`started`:** the avatar's `lk.playback_started` call, or the first sound measured on
  the avatar's own audio track, whichever comes first. The second needs nothing from Atmee.
- **`finished`:** the avatar's `lk.playback_finished` call. **Fallback** when it never
  comes: an estimate, the first sound plus the length of the sound sent plus a short margin.
  The speech's end is labelled as estimated in the log.
- **A cut-in (`clear()`):** the stream is closed at once and `lk.clear_buffer` is called on
  the avatar. **Fallback** when the avatar does not know that call: the avatar's audio is
  muted on the page until the sound already sent has run out. Because sound is released
  at most a second ahead, at most a second is left; the lips may move for that long.
  Either way every open playback finishes as "cleared" at once.

### 2. One server route: `app/api/student/call-face-session/route.ts`

- **`POST` starts a session.** Same checks as the other call I/O routes
  (`lib/server/call-io-access.ts`: signed in, test bypass on, own Tempo attempt, a call
  stage). It calls Atmee with the server-only key and returns only
  `{ roomUrl, roomToken }`. While the avatar is warming it answers 503 with a generic
  message and the seconds to wait, so the browser tries again.
- **`DELETE` ends it** (section 3).
- **How sensitive the room token is:** whoever holds it can join that one Atmee-hosted room
  as our side of the call (send sound, see the avatar) until the session's limit. It cannot
  call Atmee's API, start a session or reach any other room, and the room is deleted when
  the session ends. Its reach is limited by: one room per call, the hard limit below, the
  server ending the session when the call ends, and the route's checks. It is never logged.
- **The session id stays with the server.** Atmee has no way to look a session up by
  attempt, so the id must be kept to end it. Proposed: the route sets it in a cookie the
  page's JavaScript cannot read, limited to this route's path. The response body still
  carries only the address and the token. Alternatives are open question 2.

### 3. Ending the session, and the hard limit

- **Hard limit:** `maxDurationSeconds` is the call's backstop plus 60 seconds (1,140 s
  today, the margin the Anam session already uses).
- **When the call ends:** the face's `end()` leaves the room and sends `DELETE`; the server
  calls Atmee's end endpoint. The hook already calls `face.end()` on every ending.
- **When the student leaves or closes the tab:** the same `DELETE` is sent as the page
  goes away, in a way the browser lets finish. As a second line, Atmee's own rule applies:
  about 15 seconds after the tab closes our side is gone from the room, and billing stops.
- **Starting again** (a reload, a second join): `POST` first ends the session the cookie
  names, so one browser never holds two.

### 4. Waking the avatar

- **There is no lobby wake.** The proposal was to start a session when the lobby shows
  (`wakeCallIO`), keep its pass and use it at Join. That was built and then removed with
  the waiting line: a session may only be started by a student who holds a place in the
  call line, and the lobby comes before the place
  (`docs/call-waiting-line-design.md`).
- **The avatar wakes at Join.** Once the student has a place, the face sends the `POST`
  and tries again while the avatar is warming (the 503 with the seconds to wait). A
  warming answer is not billed and is not counted as a session start.
- **Still warming at Join:** the student sees the call screen's existing connecting
  overlay, with one added line for this provider ("The avatar can take a minute to wake
  up"). After 90 seconds without the avatar the call does not start and the lobby shows
  "The avatar is still waking up. Wait a minute, then join again."

### 5. Avatar ids

*Changed on 2026-12-27: the avatar ids are no longer read from the environment. Each
simulation holds its own, one per call stage, in `simulations.call_avatar_ids`, loaded by
`lib/server/call-io-access.ts` with the attempt
(`supabase/2026-12-27-call-voice-and-avatar-ids.sql`).*

A server-only module, `lib/server/call-face-config.ts`, reads `ATMEE_API_KEY` from the
environment. A missing key, or a simulation with no avatar id for the stage, is a generic
500 with the variable's name, or the stage, in the server log.

### 6. The call screen

- One new component, `components/call/VideoFace.tsx`: a video element in the Avatar's
  slot, with the initials tile behind it until the video plays, and an audio element. Same
  handle as the Avatar, so `useTempoCallSession` and the shell do not change. The two call
  sessions pick it for `"split-face"`.
- **What is heard: the avatar's own audio track, never our speakers.** The avatar's sound
  is the one in step with its lips. With this provider the speaker sink is not created.

### 7. A lost room connection

The library retries by itself. Its final disconnect that we did not ask for, or the avatar
leaving the room mid-call (the session's limit included), is reported through the face's
existing `connectionClosed`, so the hook's lost-connection rules apply unchanged.

### 8. The timing log

No change to the per-turn line: its "first sound" is the speech's `started`, which with
this face is the avatar's first sound as measured on its own audio track. One line is
added when the call connects: `[call-io] face: room joined … ms, avatar video … ms`,
which is the number that shows a cold avatar.

### 9. The LiveKit browser library

Needed. Joining a LiveKit room from a browser means LiveKit's signalling, WebRTC, data
streams and RPC, and no smaller library does that; writing it by hand is not realistic.

- **Name:** `livekit-client`, version 2.26.3, Apache-2.0. It would be the first new
  dependency. It depends directly on eleven packages; one of them, `jose`, we already have.
- **Size:** 17.4 MB unpacked on disk (three builds, types and source maps). Its
  browser build is 656 kB before compression; I could not get the compressed figure.
- **Loaded only for this provider,** by a dynamic import when a split-face call starts, so
  it is not in any student's bundle.

### 10. Files

**Add**

| File | What |
|---|---|
| `lib/call-io-atmee.ts` | the face part and its sink (the lobby wake it also held was removed) |
| `components/call/VideoFace.tsx` | the avatar's video and audio on the call screen |
| `lib/server/call-face-config.ts` | the key from the environment (the avatar ids moved to the simulations table on 2026-12-27) |
| `app/api/student/call-face-session/route.ts` | `POST` start, `DELETE` end |
| `tests/call-io-atmee.test.ts`, `tests/call-face-session-route.test.ts` | a fake room and fake streams; no network |

**Change (not locked)**

| File | Change |
|---|---|
| `lib/tempo-test-bypass.ts` | `testCallIOProvider` also accepts `split-face` |
| `DiscoveryStage.tsx`, `ObjectionHandlingStage.tsx` | nothing today: the `wakeCallIO` call made when the lobby shows was removed |
| `package.json`, `package-lock.json` | `livekit-client` (ask-first files) |
| `.env.example`, `docs/tempo-test-bypass.md` | the three names; the switch |
| `tests/call-io-split.test.ts` | the provider list and the new value |

**Unlock**

| File | Change |
|---|---|
| `lib/call-io-provider.ts` | the `"split-face"` provider (`wakeCallIO` was removed) |
| `DiscoveryCallSession.tsx`, `ObjectionHandlingCallSession.tsx` | render `VideoFace` for `"split-face"`; the extra connecting line |

**No change:** the hook, `useTempoCallSession`, `lib/call-io.ts`, the composer, the
hearing and voice plugs, the Anam plug, `Avatar.tsx`, the shell.

### 11. Open questions

**For you**

1. **Risk 1 decides the order of work.** Ask Atmee first (questions below), or build and
   let the first tester call prove it, as with the Deepgram handshake?
2. **Where the session id lives.** Proposed: a cookie the page cannot read. Or: return it
   as a third field (simplest, but more than "only the address and the token"); or keep it
   in the database (durable, but a new thing written to the attempt's row).
3. **Names:** provider `"split-face"`, `?callio=split-face`, with `"split"` left as the
   voice-only call. Or should `"split"` itself gain the face?
4. **The dependency:** may I add `livekit-client` (this changes `package.json` and the
   lockfile, and needs `npm install`)?
5. **The Atmee key:** one key allowed every avatar, or two keys each limited to one
   avatar? The docs offer "every avatar, or one avatar only".
6. **The 90-second wait at Join,** then back to the lobby. Or start voice-only and let the
   face appear when it is ready (more moving parts)?
7. **The one-second lead** on sound sent to the avatar: agreed as the safety for a cut-in
   the avatar cannot be told about?

**For Atmee's support**

1. In an Atmee-hosted room, may the participant that joins with `agentToken` and sends
   `lk.audio_stream` be a browser (the LiveKit browser library)? How does the avatar
   recognise our side: by `agentIdentity`, or by the participant's kind?
2. Does the V2 avatar handle `lk.clear_buffer`, and does it call `lk.playback_started` and
   `lk.playback_finished`?
3. The exact sound expected on `lk.audio_stream`: one channel, signed 16-bit
   little-endian, with `sample_rate` and `num_channels` attributes? Any preferred chunk
   size, and should it arrive in real time or as fast as it is made?
4. How long does a hosted-room session wait for our side to join, and is a session nobody
   joined ever billed?
5. When does `maxDurationSeconds` start counting, and is the room deleted when it is hit?
6. Does a start that answers `avatar_warming` begin the warm-up? Is there a lighter way to
   wake a V2 avatar?

---

## C. As built (Part B)

Approved with every proposal above as written, and these answers: build now and let the
first tester call prove the browser sender; the session id in a cookie the page cannot
read (to move to the database when the waiting line is built); provider `"split-face"`;
`livekit-client` loaded only when a split-face call starts; one Atmee key allowed both
avatars; 90 seconds at Join; the one-second lead.

**Confirmed since Part A.** The installed library's own type definitions (version 2.26.3)
show the browser calls the design could only read from source: `streamBytes` on the local
participant, `performRpc`, `registerRpcMethod`, and the track events. The plug is typed
against them, so their shapes are checked at compile time. Whether Atmee accepts a browser
as the sender is still unproven (risk 1).

**Details the proposal left open, as built**

1. **Removed with the lobby wake.** As first built, the lobby's pass was used for 45
   seconds after it was issued and then a new one was asked for. There is no lobby pass
   now: the pass is asked for at Join, after the student has a place in line.
2. **Removed with the lobby wake.** As first built, there was one wake-up at a time per
   attempt and stage, and a Join waited for it. Now the only request is the one Join makes.
3. **Which speech a report belongs to:** the avatar's "started" goes to the oldest speech
   whose sound has gone out, its "finished" to the oldest speech that has ended. A
   "finished" that says the speech was interrupted is ignored: a cut-in already finished it.
4. **The avatar is not told to stop when there is nothing to stop:** no sound reached it,
   or everything sent has been said.
5. **The hush also covers a stop call that fails for another reason** (a timeout), not
   only an avatar that does not know the call. Only "does not know" is remembered.
6. **With no first sound reported or measured**, a speech is taken to start half a second
   after its sound went out.
7. **`DELETE` answers `{ ended: true }` or `{ ended: false }`** (nothing of this browser's
   to end). The cookie also holds the attempt, so another attempt's cookie ends nothing.

Not provable without a browser and the vendors, and so still open: the six risks in A.3,
the avatar's video and audio playing on the page, the measured first sound on a real
track, the request that ends the session as the page closes, and that the app's bundler
accepts the library (no build was run).
