/**
 * call-voice-session-hook.test.ts
 * hooks/useSimulationVoiceSession.ts on the live Dana / Dr. Kim path (the shared call
 * brain, POST /api/student/call-turn) and on the legacy "simulation" path (POST /api/chat,
 * unchanged): the opening start turn and its gate, the spoken turns with strikes, Anam's
 * end of speech (also when the persona's message is updated in place with the student's
 * words still last) and, with none, the reply's estimate (speechFallbackMs), the silence
 * turns and time marks from the clock, the speech pause (a speech start with no words
 * pauses Silence and never resets it: noise blips, the dropped-detection rule, no stacking,
 * muting ending it; only the student's words reset Silence), the quiet gap after a speech
 * start or end (no check-in before the student's words arrive), the 30 s dropped rule (a
 * long answer gets no check-in), endCall (mic muted, reply spoken in full, then the avatar stops
 * and onCallEnd gets the reason), the "[call]" diagnostics (no reply or student text),
 * mute (Anam's own input mute on the same stream) and the Anam session config (set at
 * render only). The review fixes: the pending ending's reason, an interruption that keeps
 * the turn in flight (and, during an ending, ends the call only when the closing line is
 * the last talk in flight), queued words flushed on unmute and by the tick, a failed silent
 * turn not counting, an earlier reply's end of speech not finishing the current one, the
 * ending fallback armed before talk() settles, and the local safety stop (the backstop).
 * The mute reminder: muted time counts as silence, the muted turn (muted: true) after 10 s
 * muted, then the check-in and the silence ending as usual; unmuting alone resets nothing.
 * The lost connection: Anam's connection closing (online: the call ends at once; offline:
 * once back online), the browser offline for 5 minutes ("connection_lost"), and back online
 * in time (the call carries on).
 * The recorded event sequences (the last two blocks) drive the hook with Anam's history as
 * its SDK keeps it (one array, added to and updated in place) and its speech and
 * interruption events in order: the persona ending normally, its end of speech with the
 * student's words still last, an interruption, a talk() still in flight, no event at all,
 * and the same on the legacy path, with the texts the student sees and the calls the Avatar
 * gets. They were written before the call I/O layer went under the hook and pin its behaviour.
 * React's hooks are replaced by a small synchronous stand-in (state, refs and effects
 * kept by call order, like one mounted component); the Avatar module, the Anam SDK's
 * MessageRole, fetch, navigator.onLine and the window's event listeners are mocked; timers
 * and Date are fake. Nothing leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@anam-ai/js-sdk";
import type { AvatarVoiceCallbacks } from "@/components/Avatar";
import { localTimeAt } from "@/lib/call-clock";
import {
  useSimulationVoiceSession,
  type SimulationVoiceConfig,
  type SimulationVoiceReturn,
} from "@/hooks/useSimulationVoiceSession";

// ── A one-component stand-in for React's hooks ───

const hooks = vi.hoisted(() => ({
  values: [] as unknown[],
  cleanups: [] as Array<(() => void) | undefined>,
  index: 0,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = hooks.index++;
      if (!(slot in hooks.values)) {
        hooks.values[slot] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const set = (update: unknown): void => {
        hooks.values[slot] = typeof update === "function" ? (update as (prev: unknown) => unknown)(hooks.values[slot]) : update;
      };
      return [hooks.values[slot], set];
    },
    useRef: (initial: unknown) => {
      const slot = hooks.index++;
      if (!(slot in hooks.values)) {
        hooks.values[slot] = { current: initial };
      }
      return hooks.values[slot];
    },
    useCallback: (fn: unknown) => fn,
    // Every effect runs on every render, after its previous cleanup (deps aren't compared).
    useEffect: (effect: () => unknown) => {
      const slot = hooks.index++;
      hooks.cleanups[slot]?.();
      const cleanup = effect();
      hooks.cleanups[slot] = typeof cleanup === "function" ? (cleanup as () => void) : undefined;
    },
  };
});

// ── Avatar, SDK and fetch mocks ───

const avatarModule = vi.hoisted(() => ({
  callbacks: {} as AvatarVoiceCallbacks,
  sessionConfigs: [] as unknown[],
  /** The Avatar's last start error (getAvatarInitError), or null. */
  initError: null as string | null,
}));

vi.mock("@/components/Avatar", () => ({
  getAvatarInitError: (): string | null => avatarModule.initError,
  setAvatarSessionConfig: (sessionConfig: unknown): void => {
    avatarModule.sessionConfigs.push(sessionConfig);
  },
  setAvatarVoiceCallbacks: (callbacks: AvatarVoiceCallbacks): void => {
    avatarModule.callbacks = callbacks;
  },
}));

vi.mock("@anam-ai/js-sdk", () => ({ MessageRole: { USER: "user", PERSONA: "persona" } }));

/** A reply body, an error status, or a promise of either (a reply that comes back later). */
type Reply = Record<string, unknown> | number | Promise<Record<string, unknown> | number>;
const replies: Reply[] = [];

const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
  const next = await (replies.shift() ?? { reply: "Mm-hm.", label: "normal" });
  const status = typeof next === "number" ? next : 200;
  return { ok: status === 200, status, json: async () => (typeof next === "number" ? {} : next) };
});

type Sent = { url: string; body: Record<string, unknown> };
const sent = (): Sent[] =>
  fetchMock.mock.calls.map(([input, init]) => ({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> }));
const lastSent = (): Sent | undefined => sent()[sent().length - 1];

function fakeAvatar(): Record<string, ReturnType<typeof vi.fn>> {
  return {
    resumeAudioContext: vi.fn(),
    waitUntilReady: vi.fn(async () => true),
    isReady: vi.fn(() => true),
    setInputMuted: vi.fn(),
    beginStreaming: vi.fn(async () => undefined),
    waitForSessionReady: vi.fn(async () => undefined),
    talk: vi.fn(async () => undefined),
    stopSpeaking: vi.fn(),
    endSession: vi.fn(async () => undefined),
    updateInputStream: vi.fn(async () => undefined),
  };
}

const STREAM = { getAudioTracks: () => [{}] } as unknown as MediaStream;

// ── The browser's offline and online events ───

/** The listeners the hook adds to window (here globalThis), by event type. */
const windowListeners = new Map<string, Set<() => void>>();
/** navigator, as the hook reads it (navigator.onLine). */
const network = { onLine: true };

/** The browser going offline or back online: navigator.onLine changes, then the event fires. */
function setBrowserOnline(isOnline: boolean): void {
  network.onLine = isOnline;
  windowListeners.get(isOnline ? "online" : "offline")?.forEach((listener) => listener());
}

/** The "[call]" diagnostics logged so far. */
const callLines = (): string[] => vi.mocked(console.info).mock.calls.map((args) => args.join(" "));

let config: SimulationVoiceConfig;
let messageCount = 0;

/** One render of the hook (state, refs and effects persist between renders). */
function render(): SimulationVoiceReturn {
  hooks.index = 0;
  return useSimulationVoiceSession(config);
}

/** Lets the fetch → json → talk chain finish. */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    await Promise.resolve();
  }
}

/** Anam's MESSAGE_HISTORY_UPDATED ending on a message from `role`. */
async function historyEndsWith(role: "user" | "persona", content: string): Promise<void> {
  messageCount += 1;
  const message = { id: `${role}::${messageCount}`, role, content } as unknown as Message;
  avatarModule.callbacks.onMessageHistoryUpdated?.([message]);
  await flush();
}

const studentSaid = (text: string): Promise<void> => historyEndsWith("user", text);
const personaFinished = (text = "(spoken)"): Promise<void> => historyEndsWith("persona", text);

/** Starts a Dana call: the start turn answers `opening`; the effects then see isActive. */
async function startDanaCall(opening = "Hi, this is Dana."): Promise<{ avatar: Record<string, ReturnType<typeof vi.fn>>; onCallEnd: ReturnType<typeof vi.fn> }> {
  const onCallEnd = vi.fn();
  config = { persona: "tempo_discovery", attemptId: "attempt-1", sessionStage: "discovery", isMutedRef: { current: false }, onCallEnd };
  const voice = render();
  const avatar = fakeAvatar();
  (voice.avatarRef as { current: unknown }).current = avatar;
  replies.push({ reply: opening });
  await voice.startCall(STREAM);
  render();
  return { avatar, onCallEnd };
}

/** The opening has been spoken and the post-speech cooldown has passed. */
async function openingSpoken(): Promise<void> {
  await personaFinished();
  await vi.advanceTimersByTimeAsync(300);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 19, 10, 0, 0));
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("fetch", fetchMock);
  windowListeners.clear();
  network.onLine = true;
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("addEventListener", (type: string, listener: () => void): void => {
    windowListeners.set(type, (windowListeners.get(type) ?? new Set()).add(listener));
  });
  vi.stubGlobal("removeEventListener", (type: string, listener: () => void): void => {
    windowListeners.get(type)?.delete(listener);
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  // The hook's "[call]" diagnostics: silenced, and read by the tests that check them.
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  fetchMock.mockClear();
  replies.length = 0;
  hooks.values = [];
  hooks.cleanups = [];
  avatarModule.callbacks = {};
  avatarModule.sessionConfigs = [];
  avatarModule.initError = null;
  messageCount = 0;
});

afterEach(() => {
  // Unmount: stop the clock tick and timers.
  hooks.cleanups.forEach((cleanup) => cleanup?.());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── The live call path ───

describe("Dana / Dr. Kim: the shared call brain", () => {
  it("the opening is the brain's start turn, spoken; the student's speech counts only once it has been spoken", async () => {
    const { avatar } = await startDanaCall();
    expect(sent()).toEqual([
      {
        url: "/api/student/call-turn",
        body: {
          attemptId: "attempt-1",
          persona: "tempo_discovery",
          messages: [],
          callSeconds: 0,
          silenceSeconds: 0,
          start: true,
          localTime: localTimeAt(new Date(2026, 10, 19, 10, 0, 0)),
          strikes: { rude: 0, breakCharacter: 0 },
        },
      },
    ]);
    expect(avatar.talk).toHaveBeenCalledWith("Hi, this is Dana.");
    // Muted before streaming, and still muted while the opening is spoken.
    expect(avatar.setInputMuted.mock.calls).toEqual([[true]]);

    // Heard before the opening was spoken: ignored.
    await vi.advanceTimersByTimeAsync(300);
    await studentSaid("Hello?");
    expect(sent()).toHaveLength(1);

    // The opening has been spoken (Anam's end of speech): the mic opens.
    await personaFinished("Hi, this is Dana.");
    expect(avatar.setInputMuted).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(300);
    await studentSaid("We help dental groups with scheduling.");
    expect(lastSent()).toEqual({
      url: "/api/student/call-turn",
      body: {
        attemptId: "attempt-1",
        persona: "tempo_discovery",
        messages: [{ role: "assistant", content: "Hi, this is Dana." }],
        newMessage: "We help dental groups with scheduling.",
        callSeconds: 0,
        silenceSeconds: 0,
        strikes: { rude: 0, breakCharacter: 0 },
      },
    });
    expect(sent().some((request) => request.url === "/api/chat")).toBe(false);
  });

  it("strikes: counted from each turn's label and sent with the next turns", async () => {
    await startDanaCall();
    await openingSpoken();
    replies.push({ reply: "Excuse me?", label: "rude" });
    await studentSaid("That's a dumb question.");
    await personaFinished();
    await vi.advanceTimersByTimeAsync(300);
    replies.push({ reply: "I'm Dana.", label: "break_character" });
    await studentSaid("Are you an AI?");
    expect(lastSent()?.body.strikes).toEqual({ rude: 1, breakCharacter: 0 });
    await personaFinished();
    await vi.advanceTimersByTimeAsync(300);
    await studentSaid("Sorry. How many offices do you have?");
    expect(lastSent()?.body.strikes).toEqual({ rude: 1, breakCharacter: 1 });
    expect(lastSent()?.body.messages).toEqual([
      { role: "assistant", content: "Hi, this is Dana." },
      { role: "user", content: "That's a dumb question." },
      { role: "assistant", content: "Excuse me?" },
      { role: "user", content: "Are you an AI?" },
      { role: "assistant", content: "I'm Dana." },
    ]);
  });

  it("callSeconds counts from the start turn; the check-in at 20 s of Silence, afterCheckIn 10 s after its reply", async () => {
    await startDanaCall();
    await personaFinished();
    await vi.advanceTimersByTimeAsync(19_900);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 20 });
    expect(lastSent()?.body).not.toHaveProperty("afterCheckIn");
    expect(lastSent()?.body).not.toHaveProperty("newMessage");
    // Not muted: no mute reminder.
    expect(sent().some((request) => request.body.muted === true)).toBe(false);

    // The check-in's reply has been spoken: Silence counts again from here.
    await personaFinished();
    await vi.advanceTimersByTimeAsync(10_200);
    expect(lastSent()?.body).toMatchObject({ silent: true, afterCheckIn: true, silenceSeconds: 10, callSeconds: 30 });
    expect(render().callSeconds).toBe(30);
  });

  it("the time marks go on the student's turn at 12:00, 14:00 and 15:00 of call time", async () => {
    await startDanaCall();
    await personaFinished();
    // No end-of-speech events from here: each reply counts as spoken after its estimate (speechFallbackMs).
    await vi.advanceTimersByTimeAsync(900_100);
    const marks = sent().filter((request) => request.body.timeMark === true);
    expect(marks.map((request) => request.body.callSeconds)).toEqual([720, 840, 900]);
    // The two silent turns, then none until the student speaks.
    expect(sent().filter((request) => request.body.silent === true)).toHaveLength(2);
  });

  it("while the student is speaking Silence pauses (no check-in mid-answer); with no words it carries on from its paused value", async () => {
    const { avatar } = await startDanaCall();
    await personaFinished();
    await vi.advanceTimersByTimeAsync(15_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sent()).toHaveLength(1);
    // Ended at 23 s with no words: Silence carries on from 15 s, so the check-in is 5 s later, at 28 s.
    avatarModule.callbacks.onUserSpeechEnded?.("speech-1");
    await vi.advanceTimersByTimeAsync(4_900);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 28 });
    expect(avatar.talk).toHaveBeenCalledTimes(2);
    expect(callLines()).toEqual(
      expect.arrayContaining(["[call] speech started: silence paused at 15 s", "[call] speech ended: silence resumed at 15 s"])
    );
  });

  it("a start with no end within 30 s is a dropped detection: Silence carries on from its paused value then; a late end only starts the quiet gap", async () => {
    await startDanaCall();
    await personaFinished();
    await vi.advanceTimersByTimeAsync(5_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    // Not dropped yet at 34.9 s.
    await vi.advanceTimersByTimeAsync(29_900);
    expect(callLines()).not.toContain("[call] speech dropped: silence resumed at 5 s");
    // Dropped at 35 s (30 s after the start): Silence carries on from 5 s.
    await vi.advanceTimersByTimeAsync(200);
    expect(callLines()).toEqual(
      expect.arrayContaining(["[call] speech started: silence paused at 5 s", "[call] speech dropped: silence resumed at 5 s"])
    );
    // The end arriving late (40 s): no pause is open, so Silence doesn't move; Silence reaches 20 s at 50 s.
    await vi.advanceTimersByTimeAsync(4_900);
    avatarModule.callbacks.onUserSpeechEnded?.("speech-1");
    await vi.advanceTimersByTimeAsync(9_900);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 50 });
    expect(callLines().filter((line) => line.includes("silence resumed"))).toHaveLength(1);
  });

  // ── The quiet gap after speech, and the 30 s dropped rule ───

  it("speaking at 19 s, stopping at 21 s: no check-in before their words arrive", async () => {
    await startDanaCall();
    await personaFinished();
    await vi.advanceTimersByTimeAsync(19_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    await vi.advanceTimersByTimeAsync(2_000);
    avatarModule.callbacks.onUserSpeechEnded?.("speech-1");
    // Silence is back to 19 s and reaches 20 s at 22 s, but the quiet gap holds the check-in.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent()).toHaveLength(1);
    // Their words arrive at 23 s: a turn, and no check-in ever went.
    await studentSaid("Sorry, I was thinking about it.");
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ newMessage: "Sorry, I was thinking about it." });
    expect(sent().some((request) => request.body.silent === true)).toBe(false);
  });

  it("speaking at 19 s, stopping at 21 s with no words: the check-in comes 5 s after the speech end", async () => {
    await startDanaCall();
    await personaFinished();
    await vi.advanceTimersByTimeAsync(19_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    await vi.advanceTimersByTimeAsync(2_000);
    avatarModule.callbacks.onUserSpeechEnded?.("speech-1");
    await vi.advanceTimersByTimeAsync(4_900);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(2);
    // Silence kept counting meanwhile (19 s + 5 s): only the turn waited.
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 24, callSeconds: 26 });
  });

  it("a 25 s answer with no speech end gets no check-in; its words then go as a turn", async () => {
    await startDanaCall();
    await personaFinished();
    await vi.advanceTimersByTimeAsync(15_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    // 25 s of talking, no USER_SPEECH_ENDED: still paused (the dropped rule is 30 s), so no check-in.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sent()).toHaveLength(1);
    expect(callLines().some((line) => line.includes("speech dropped"))).toBe(false);
    await studentSaid("So that's how our scheduling works across all twelve offices.");
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ newMessage: "So that's how our scheduling works across all twelve offices.", silenceSeconds: 15 });
  });

  it("noise blips (start then end, no words) at 5 s and 12 s: the check-in at 20 s of real silence plus the paused time, not 20 s after the last blip", async () => {
    await startDanaCall();
    await personaFinished();
    // A cough at 5 s (1 s long), a click at 12 s (1.5 s long): 2.5 s paused in all.
    await vi.advanceTimersByTimeAsync(5_000);
    avatarModule.callbacks.onUserSpeechStarted?.("cough");
    await vi.advanceTimersByTimeAsync(1_000);
    avatarModule.callbacks.onUserSpeechEnded?.("cough");
    await vi.advanceTimersByTimeAsync(6_000);
    avatarModule.callbacks.onUserSpeechStarted?.("click");
    await vi.advanceTimersByTimeAsync(1_500);
    avatarModule.callbacks.onUserSpeechEnded?.("click");
    // 20 s of real silence at 22.5 s (not at 33.5 s, 20 s after the last blip).
    await vi.advanceTimersByTimeAsync(8_900);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 22 });
    expect(callLines()).toEqual(
      expect.arrayContaining([
        "[call] speech started: silence paused at 5 s",
        "[call] speech ended: silence resumed at 5 s",
        "[call] speech started: silence paused at 11 s",
        "[call] speech ended: silence resumed at 11 s",
      ])
    );
  });

  it("a second speech start while paused keeps the original paused value (pauses don't stack)", async () => {
    await startDanaCall();
    await personaFinished();
    await vi.advanceTimersByTimeAsync(5_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    await vi.advanceTimersByTimeAsync(3_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-2");
    await vi.advanceTimersByTimeAsync(2_000);
    // Ended at 10 s: Silence carries on from 5 s (not 8 s), so the check-in is due at 25 s.
    avatarModule.callbacks.onUserSpeechEnded?.("speech-2");
    expect(callLines()).toContain("[call] speech ended: silence resumed at 5 s");
    await vi.advanceTimersByTimeAsync(14_900);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 25 });
  });

  it("the student's words still reset Silence: the check-in comes 20 s after their turn's reply", async () => {
    await startDanaCall();
    await personaFinished();
    await vi.advanceTimersByTimeAsync(15_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    await vi.advanceTimersByTimeAsync(1_000);
    avatarModule.callbacks.onUserSpeechEnded?.("speech-1");
    // The words come through (16 s): a turn, and its reply is spoken at once.
    await studentSaid("We have eight offices.");
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ newMessage: "We have eight offices.", silenceSeconds: 15 });
    await personaFinished();
    // Silence from 0 at 16 s: the check-in at 36 s, not 5 s after the speech ended.
    await vi.advanceTimersByTimeAsync(19_900);
    expect(sent()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 36 });
    expect(callLines()).toContain("[call] student words received: silence reset");
    expect(callLines().join("\n")).not.toContain("eight offices");
  });

  it("muting during an open speech start ends the pause at once: the mute reminder 10 s after the mute", async () => {
    await startDanaCall();
    await personaFinished();
    const voice = render();
    await vi.advanceTimersByTimeAsync(3_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    await vi.advanceTimersByTimeAsync(2_000);
    // Muted at 5 s with the start still open: Silence carries on from 3 s.
    voice.pauseMic();
    expect(callLines()).toContain("[call] mic muted: silence resumed at 3 s");
    // The start's end (or its dropped rule) afterwards changes nothing.
    await vi.advanceTimersByTimeAsync(3_000);
    avatarModule.callbacks.onUserSpeechEnded?.("speech-1");
    await vi.advanceTimersByTimeAsync(6_900);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ muted: true, silenceSeconds: 13, callSeconds: 15 });
    expect(callLines().filter((line) => line.includes("silence resumed"))).toHaveLength(1);
  });

  it("endCall: the mic is muted, the reply is spoken in full, then the avatar stops and onCallEnd gets the reason", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    await openingSpoken();
    replies.push({ reply: "Thanks, bye now.", endCall: true, endReason: "goodbye", label: "goodbye" });
    await studentSaid("That's all from me, bye.");
    expect(avatar.talk).toHaveBeenLastCalledWith("Thanks, bye now.");
    const muteOrder = avatar.setInputMuted.mock.invocationCallOrder[avatar.setInputMuted.mock.calls.length - 1] ?? 0;
    expect(avatar.setInputMuted).toHaveBeenLastCalledWith(true);
    expect(muteOrder).toBeLessThan(avatar.talk.mock.invocationCallOrder[1] ?? 0);
    // Still speaking: the call hasn't ended yet.
    expect(onCallEnd).not.toHaveBeenCalled();
    expect(avatar.endSession).not.toHaveBeenCalled();

    await personaFinished("Thanks, bye now.");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("goodbye");
    // The clock froze at the end: nothing more is sent, and the call time stays put.
    const seconds = render().callSeconds;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent()).toHaveLength(2);
    expect(render().callSeconds).toBe(seconds);
  });

  it("no end of speech after the closing reply: the call ends after the reply's estimate (5 words: 4 s), not 30 s", async () => {
    const { onCallEnd } = await startDanaCall();
    await openingSpoken();
    replies.push({ reply: "We're out of time, thanks.", endCall: true, endReason: "time_up" });
    await studentSaid("One more thing.");
    await vi.advanceTimersByTimeAsync(3_900);
    expect(onCallEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onCallEnd).toHaveBeenCalledWith("time_up");
  });

  it("no end-of-speech event at all: the opening counts as spoken after its estimate; an ending turn ends the call after the closing line's", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    // "Hi, this is Dana." is 4 words: 2 s + 4 × 0.4 s = 3.6 s, seen at the 3.75 s tick; then the mic opens.
    await vi.advanceTimersByTimeAsync(3_700);
    expect(avatar.setInputMuted).not.toHaveBeenCalledWith(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(avatar.setInputMuted).toHaveBeenLastCalledWith(false);

    replies.push({ reply: "Thanks, bye now.", endCall: true, endReason: "goodbye", label: "goodbye" });
    await studentSaid("That's all from me, bye.");
    expect(avatar.talk).toHaveBeenLastCalledWith("Thanks, bye now.");
    // 3 words: 2 s + 3 × 0.4 s = 3.2 s from its talk().
    await vi.advanceTimersByTimeAsync(3_100);
    expect(onCallEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onCallEnd).toHaveBeenCalledWith("goodbye");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);

    // The diagnostics: one "[call]" line per step, and never the reply's or the student's text.
    const lines = vi.mocked(console.info).mock.calls.map((args) => args.join(" "));
    expect(lines.every((line) => line.startsWith("[call] "))).toBe(true);
    expect(lines).toEqual([
      "[call] turn sent: start",
      "[call] reply received: endCall false, endReason none, label none",
      "[call] talk() sent: fallback 3600 ms, 1 talks in flight",
      "[call] turn sent: spoken",
      "[call] student words received: silence reset",
      "[call] reply received: endCall true, endReason goodbye, label goodbye",
      "[call] talk() sent: fallback 3200 ms, 2 talks in flight",
      "[call] ending finished: by fallback (goodbye)",
    ]);
    for (const text of ["Hi, this is Dana", "Thanks, bye now", "That's all from me"]) {
      expect(lines.join("\n"), text).not.toContain(text);
    }
  });

  it("no end-of-speech event at all: the check-in at 20 s of Silence, afterCheckIn 10 s after the check-in's estimate", async () => {
    await startDanaCall();
    replies.push({ reply: "Hello? Are you still there?" });
    // The opening counts as spoken at 3.75 s (its 3.6 s estimate), so the check-in is due at 23.75 s.
    await vi.advanceTimersByTimeAsync(23_700);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 23 });
    expect(lastSent()?.body).not.toHaveProperty("afterCheckIn");

    // Its reply (5 words: 4 s) counts as spoken at 27.75 s; afterCheckIn 10 s later, at 37.75 s.
    await vi.advanceTimersByTimeAsync(13_900);
    expect(sent()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(lastSent()?.body).toMatchObject({ silent: true, afterCheckIn: true, silenceSeconds: 10, callSeconds: 37 });
    expect(vi.mocked(console.info).mock.calls.map((args) => args.join(" "))).toEqual(
      expect.arrayContaining(["[call] silence turn due: checkIn", "[call] silence turn due: afterCheckIn"])
    );
  });

  it("the persona's end of speech with the student's words still last (Anam updates its message in place) counts: the closing line ends the call at once", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    // A growing history, as the SDK keeps it: a message is added at the end only when it starts.
    const opening = { id: "persona::1", role: "persona", content: "Hi, this is Dana." } as unknown as Message;
    const bye = { id: "user::2", role: "user", content: "That's all from me, bye." } as unknown as Message;
    const closingStarted = { id: "persona::3", role: "persona", content: "Thanks," } as unknown as Message;
    const closingSaid = { id: "persona::3", role: "persona", content: "Thanks, bye now." } as unknown as Message;
    const late = { id: "user::4", role: "user", content: "Oh, and one more thing." } as unknown as Message;
    const update = async (history: Message[]): Promise<void> => {
      avatarModule.callbacks.onMessageHistoryUpdated?.(history);
      await flush();
    };

    await update([opening]);
    await vi.advanceTimersByTimeAsync(300);
    replies.push({ reply: "Thanks, bye now.", endCall: true, endReason: "goodbye", label: "goodbye" });
    await update([opening, bye]);
    expect(avatar.talk).toHaveBeenLastCalledWith("Thanks, bye now.");

    // The student's late words, heard while the closing line plays: added after it, not sent.
    await update([opening, bye, closingStarted, late]);
    expect(onCallEnd).not.toHaveBeenCalled();
    // The closing line's end of speech: updated in place, so the student's message is still last.
    await update([opening, bye, closingSaid, late]);
    expect(onCallEnd).toHaveBeenCalledWith("goodbye");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(sent()).toHaveLength(2);
    expect(vi.mocked(console.info).mock.calls.map((args) => args.join(" "))).toContain("[call] ending finished: by event (goodbye)");
  });

  it("the end-call button during the closing reply stops at once; onCallEnd is not called", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    await openingSpoken();
    replies.push({ reply: "Take care.", endCall: true, endReason: "crisis", label: "crisis" });
    await studentSaid("I don't want to be here anymore.");
    render().endCall();
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    await personaFinished("Take care.");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onCallEnd).not.toHaveBeenCalled();
  });

  it("mute and unmute are Anam's own input mute on the same stream: no new stream, no restart", async () => {
    const { avatar } = await startDanaCall();
    await openingSpoken();
    avatar.setInputMuted.mockClear();
    const voice = render();

    voice.pauseMic();
    expect(config.isMutedRef?.current).toBe(true);
    expect(avatar.setInputMuted.mock.calls).toEqual([[true]]);

    voice.resumeMic();
    expect(config.isMutedRef?.current).toBe(false);
    expect(avatar.setInputMuted.mock.calls).toEqual([[true], [false]]);
    // The stream startCall was given stays the input.
    expect(avatar.updateInputStream).not.toHaveBeenCalled();
    expect(avatar.beginStreaming.mock.calls).toEqual([[STREAM]]);
  });

  it("the Anam session config is set at render (trimmed attempt id, the stage), and nowhere else", async () => {
    config = { persona: "tempo_objections", attemptId: " attempt-7 ", sessionStage: "objections", isMutedRef: { current: false } };
    const voice = render();
    expect(avatarModule.sessionConfigs).toEqual([{ attemptId: "attempt-7", stage: "objections" }]);
    (voice.avatarRef as { current: unknown }).current = fakeAvatar();
    replies.push({ reply: "Dr. Kim here." });
    await voice.startCall(STREAM);
    // startCall sets nothing itself; the next render sets the same config again.
    expect(avatarModule.sessionConfigs).toHaveLength(1);
    expect(lastSent()?.body).toMatchObject({ attemptId: "attempt-7", start: true });
    render();
    expect(avatarModule.sessionConfigs).toEqual([
      { attemptId: "attempt-7", stage: "objections" },
      { attemptId: "attempt-7", stage: "objections" },
    ]);
  });

  // ── The review fixes ───
  // No render() while an ending is under way: this stand-in re-runs every effect on every
  // render, so the effect that clears the ending's fallback timer on unmount would clear it.

  it("getPendingEndReason: none before the ending, the brain's reason while the closing line plays, none after", async () => {
    await startDanaCall();
    await openingSpoken();
    const voice = render();
    expect(voice.getPendingEndReason()).toBeNull();
    replies.push({ reply: "Take care.", endCall: true, endReason: "crisis", label: "crisis" });
    await studentSaid("I don't want to be here anymore.");
    // End pressed now saves this reason (useTempoCallSession), not "student".
    expect(voice.getPendingEndReason()).toBe("crisis");
    await personaFinished("Take care.");
    expect(voice.getPendingEndReason()).toBeNull();
  });

  it("an interruption only stops playback: the turn in flight is kept, its reply spoken, and the student's next words wait for it", async () => {
    const { avatar } = await startDanaCall();
    await openingSpoken();
    let release: (reply: Record<string, unknown>) => void = () => undefined;
    replies.push(new Promise((resolve) => (release = resolve)));
    await studentSaid("How many offices do you have?");
    expect(sent()).toHaveLength(2);

    avatarModule.callbacks.onTalkStreamInterrupted?.("talk-1");
    expect(avatar.stopSpeaking).toHaveBeenCalledTimes(1);
    // Still in flight: the student's next words are queued, not sent as a second turn.
    await studentSaid("And how many people?");
    expect(sent()).toHaveLength(2);

    release({ reply: "We have eight offices.", label: "normal" });
    await flush();
    expect(avatar.talk).toHaveBeenLastCalledWith("We have eight offices.");
    await personaFinished("We have eight offices.");
    await vi.advanceTimersByTimeAsync(700);
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ newMessage: "And how many people?" });
    expect(lastSent()?.body.messages).toEqual([
      { role: "assistant", content: "Hi, this is Dana." },
      { role: "user", content: "How many offices do you have?" },
      { role: "assistant", content: "We have eight offices." },
    ]);
  });

  it("an interruption during the ending: the call ends at once when the closing line is the only talk in flight", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    await openingSpoken();
    replies.push({ reply: "Thanks, bye now.", endCall: true, endReason: "goodbye", label: "goodbye" });
    await studentSaid("That's all from me, bye.");
    avatarModule.callbacks.onTalkStreamInterrupted?.("talk-2");
    expect(onCallEnd).toHaveBeenCalledWith("goodbye");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.info).mock.calls.map((args) => args.join(" "))).toContain("[call] ending finished: by interrupted (goodbye)");
  });

  it("an interruption during the ending with an earlier talk still in flight: the closing line's fallback stands", async () => {
    const { onCallEnd } = await startDanaCall();
    // No end of speech for the opening: its fallback finishes it at 3.75 s, but its talk is still counted.
    await vi.advanceTimersByTimeAsync(4_000);
    replies.push({ reply: "Thanks, bye now.", endCall: true, endReason: "goodbye", label: "goodbye" });
    await studentSaid("That's all from me, bye.");
    // Two talks in flight: this interruption may be the opening's, so the call doesn't end yet.
    avatarModule.callbacks.onTalkStreamInterrupted?.("talk-1");
    expect(onCallEnd).not.toHaveBeenCalled();
    // The closing line's estimate (3 words: 3.2 s from its talk()).
    await vi.advanceTimersByTimeAsync(3_100);
    expect(onCallEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("goodbye");
  });

  it("muted, the mute reminder at 10 s (muted: true), the check-in 20 s after its reply, the silence ending 10 s after that", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    replies.push(
      { reply: "You seem to be on mute." },
      { reply: "Hello? Are you still there?" },
      { reply: "I'll let you go for now.", endCall: true, endReason: "silence", label: "normal" }
    );
    await personaFinished();
    const voice = render();
    voice.pauseMic();

    // 10 s muted on the student's turn: the muted turn (no newMessage, not a silent turn).
    await vi.advanceTimersByTimeAsync(9_900);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ muted: true, silenceSeconds: 10, callSeconds: 10 });
    for (const key of ["newMessage", "silent", "afterCheckIn", "timeMark"]) {
      expect(lastSent()?.body, key).not.toHaveProperty(key);
    }
    expect(avatar.talk).toHaveBeenLastCalledWith("You seem to be on mute.");

    // Its reply has been spoken (10.1 s): still muted, so Silence counts to the check-in, at the 30.25 s tick.
    await personaFinished("You seem to be on mute.");
    await vi.advanceTimersByTimeAsync(20_100);
    expect(sent()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 30 });
    expect(lastSent()?.body).not.toHaveProperty("afterCheckIn");
    expect(lastSent()?.body).not.toHaveProperty("muted");

    // The check-in has been spoken (30.3 s): afterCheckIn 10 s later, at the 40.5 s tick; its reply ends the call.
    await personaFinished("Hello? Are you still there?");
    await vi.advanceTimersByTimeAsync(10_100);
    expect(sent()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(4);
    expect(lastSent()?.body).toMatchObject({ silent: true, afterCheckIn: true, silenceSeconds: 10, callSeconds: 40 });
    expect(onCallEnd).not.toHaveBeenCalled();
    await personaFinished("I'll let you go for now.");
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("silence");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    // One mute reminder for the muted stretch.
    expect(sent().filter((request) => request.body.muted === true)).toHaveLength(1);
    expect(callLines()).toEqual(expect.arrayContaining(["[call] mute reminder due", "[call] turn sent: muted"]));
  });

  it("unmuting alone resets nothing; the student speaking resets Silence and the silent turns as usual", async () => {
    const { avatar } = await startDanaCall();
    replies.push({ reply: "You seem to be on mute." }, { reply: "Hello? Are you still there?" });
    await personaFinished();
    const voice = render();
    voice.pauseMic();
    await vi.advanceTimersByTimeAsync(10_100);
    expect(lastSent()?.body).toMatchObject({ muted: true });
    await personaFinished("You seem to be on mute.");

    // Unmuted at 15.1 s: the check-in still comes 20 s after the reminder's reply (the 30.25 s tick).
    await vi.advanceTimersByTimeAsync(5_000);
    voice.resumeMic();
    expect(avatar.setInputMuted).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(15_100);
    expect(sent()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 30 });

    // The student speaks: Silence and the silent turns start over, so the next one is a check-in, not afterCheckIn.
    await personaFinished("Hello? Are you still there?");
    await vi.advanceTimersByTimeAsync(300);
    await studentSaid("Sorry, I was on mute.");
    expect(sent()).toHaveLength(4);
    expect(lastSent()?.body).toMatchObject({ newMessage: "Sorry, I was on mute." });
    await personaFinished();
    await vi.advanceTimersByTimeAsync(20_100);
    expect(sent()).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toHaveLength(5);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20 });
    expect(lastSent()?.body).not.toHaveProperty("afterCheckIn");
    expect(sent().filter((request) => request.body.muted === true)).toHaveLength(1);
  });

  it("words queued before muting are still answered after unmuting", async () => {
    await startDanaCall();
    await openingSpoken();
    const voice = render();
    let release: (reply: Record<string, unknown>) => void = () => undefined;
    replies.push(new Promise((resolve) => (release = resolve)));
    await studentSaid("How many offices do you have?");
    // Heard while that turn is in flight: queued.
    await studentSaid("And how many people?");
    expect(sent()).toHaveLength(2);

    voice.pauseMic();
    release({ reply: "We have eight offices." });
    await flush();
    await personaFinished("We have eight offices.");
    // Muted: the queued words wait.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent()).toHaveLength(2);

    voice.resumeMic();
    await flush();
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ newMessage: "And how many people?" });
  });

  it("words queued while muted go as soon as the mic is unmuted", async () => {
    await startDanaCall();
    await openingSpoken();
    const voice = render();
    voice.pauseMic();
    // A transcript Anam delivers while muted is queued, not sent.
    await studentSaid("Sorry, I was on mute.");
    expect(sent()).toHaveLength(1);
    voice.resumeMic();
    await flush();
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ newMessage: "Sorry, I was on mute." });
  });

  it("the clock tick sends queued words (no waiting for the next flush timer)", async () => {
    await startDanaCall();
    await personaFinished();
    // Heard during the 200 ms cooldown after the reply: queued.
    await vi.advanceTimersByTimeAsync(100);
    await studentSaid("Yes, go ahead.");
    expect(sent()).toHaveLength(1);
    // The 250 ms tick sends it, before the 600 ms flush timer.
    await vi.advanceTimersByTimeAsync(300);
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ newMessage: "Yes, go ahead." });
  });

  it("a silent turn whose request fails doesn't count: the check-in comes due again, not afterCheckIn", async () => {
    await startDanaCall();
    await personaFinished();
    replies.push(500);
    await vi.advanceTimersByTimeAsync(20_100);
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20 });
    // Silence counts again from the failure (20 s): no afterCheckIn at 30 s.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent()).toHaveLength(2);
    // The check-in again at 40 s.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 40 });
    expect(lastSent()?.body).not.toHaveProperty("afterCheckIn");
  });

  it("an earlier reply's end of speech doesn't finish the current reply; the current one's does", async () => {
    await startDanaCall();
    // No end of speech for the opening: its fallback finishes it at 3.75 s (its talk still counted).
    await vi.advanceTimersByTimeAsync(4_000);
    await studentSaid("Thanks for having me.");
    expect(sent()).toHaveLength(2);
    // At 4.1 s the opening's end of speech arrives: "Mm-hm." is still playing.
    await vi.advanceTimersByTimeAsync(100);
    await personaFinished("Hi, this is Dana.");
    // At 5 s "Mm-hm." ends: Silence counts from 5 s, so the check-in is due at 25 s.
    await vi.advanceTimersByTimeAsync(900);
    await personaFinished("Mm-hm.");
    await vi.advanceTimersByTimeAsync(19_900);
    expect(sent()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 25 });
  });

  it("a closing talk() that never settles still ends the call at its estimate (the fallback is armed first)", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    await openingSpoken();
    avatar.talk.mockImplementationOnce(() => new Promise(() => undefined));
    replies.push({ reply: "Thanks, bye now.", endCall: true, endReason: "goodbye", label: "goodbye" });
    await studentSaid("That's all from me, bye.");
    expect(avatar.talk).toHaveBeenLastCalledWith("Thanks, bye now.");
    await vi.advanceTimersByTimeAsync(3_100);
    expect(onCallEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onCallEnd).toHaveBeenCalledWith("goodbye");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
  });

  it("past the backstop (18:00 of call time) the call ends locally with \"backstop\", once", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    await personaFinished();
    // The stand-in brain never ends the call, so only the local stop can.
    await vi.advanceTimersByTimeAsync(1_079_900);
    expect(onCallEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("backstop");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    const lines = vi.mocked(console.info).mock.calls.map((args) => args.join(" "));
    expect(lines).toEqual(expect.arrayContaining(["[call] safety stop: backstop passed", "[call] ending finished: by safety stop (backstop)"]));
    const sentAtEnd = sent().length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(sent()).toHaveLength(sentAtEnd);
  });

  // ── The lost connection ───
  // No render() while the lost-connection timer runs (the same stand-in caveat as the ending's fallback).

  it("Anam's connection closing mid-call while online ends the call at once with \"connection_lost\", once", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    await openingSpoken();
    avatarModule.callbacks.onConnectionClosed?.("connection lost");
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("connection_lost");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(callLines()).toContain("[call] call ended: connection lost (Anam's connection closed)");
    // Our own endSession closing it again, or the network flickering afterwards: nothing more.
    avatarModule.callbacks.onConnectionClosed?.("closed");
    setBrowserOnline(false);
    setBrowserOnline(true);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(sent()).toHaveLength(1);
  });

  it("offline for 5 minutes: the call ends with \"connection_lost\" at 300 s, once, and the Anam session is stopped", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    await openingSpoken();
    setBrowserOnline(false);
    expect(callLines()).toContain("[call] connection lost (browser offline): the call ends in 300 s unless it comes back");
    // Offline at 0.3 s: the limit runs out at 300.3 s.
    await vi.advanceTimersByTimeAsync(299_900);
    expect(onCallEnd).not.toHaveBeenCalled();
    expect(avatar.endSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("connection_lost");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(callLines()).toContain("[call] call ended: connection lost (limit reached)");

    // Back online afterwards, and Anam's own close: nothing more, and the clock has stopped.
    setBrowserOnline(true);
    avatarModule.callbacks.onConnectionClosed?.("closed");
    const sentAtEnd = sent().length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(sent()).toHaveLength(sentAtEnd);
  });

  it("back online before 5 minutes, with Anam still connected: the call carries on", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    await openingSpoken();
    setBrowserOnline(false);
    await vi.advanceTimersByTimeAsync(240_000);
    setBrowserOnline(true);
    expect(callLines()).toContain("[call] connection back: the call carries on");
    // Well past where the 5 minutes would have run out.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onCallEnd).not.toHaveBeenCalled();
    expect(avatar.endSession).not.toHaveBeenCalled();
    // The student's words still go to the brain.
    await studentSaid("Sorry, my connection dropped.");
    expect(lastSent()?.body).toMatchObject({ newMessage: "Sorry, my connection dropped." });

    // A second drop starts a new 5 minutes.
    await personaFinished();
    setBrowserOnline(false);
    await vi.advanceTimersByTimeAsync(299_900);
    expect(onCallEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("connection_lost");
  });

  it("Anam's connection closing while offline: the call ends as soon as the browser is back online", async () => {
    const { avatar, onCallEnd } = await startDanaCall();
    await openingSpoken();
    setBrowserOnline(false);
    await vi.advanceTimersByTimeAsync(30_000);
    avatarModule.callbacks.onConnectionClosed?.("connection lost");
    // Offline: no save could get through yet, so the call waits.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onCallEnd).not.toHaveBeenCalled();
    setBrowserOnline(true);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("connection_lost");
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(callLines()).toContain("[call] call ended: connection lost (back online)");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
  });

  it("Anam's connection closing while offline, and the browser stays offline: the call ends at the 5-minute limit", async () => {
    const { onCallEnd } = await startDanaCall();
    await openingSpoken();
    network.onLine = false;
    // Anam's close comes first (no offline event yet): the 5 minutes start from it.
    avatarModule.callbacks.onConnectionClosed?.("connection lost");
    expect(callLines()).toContain("[call] connection lost (Anam's connection closed while offline): the call ends in 300 s unless it comes back");
    setBrowserOnline(false);
    await vi.advanceTimersByTimeAsync(299_900);
    expect(onCallEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("connection_lost");
  });

  it("the connection closing during the persona's ending ends it with the ending's own reason", async () => {
    const { onCallEnd } = await startDanaCall();
    await openingSpoken();
    replies.push({ reply: "We're out of time, thanks.", endCall: true, endReason: "time_up" });
    await studentSaid("One more thing.");
    avatarModule.callbacks.onConnectionClosed?.("connection lost");
    expect(onCallEnd).toHaveBeenCalledTimes(1);
    expect(onCallEnd).toHaveBeenCalledWith("time_up");
  });

  // ── The call I/O layer ───

  it("an error thrown while a reply's end of speech is handled is logged, not left unhandled", async () => {
    const { onCallEnd } = await startDanaCall();
    await openingSpoken();
    onCallEnd.mockImplementation(() => {
      throw new Error("save failed");
    });
    replies.push({ reply: "Thanks, bye now.", endCall: true, endReason: "goodbye", label: "goodbye" });
    await studentSaid("That's all from me, bye.");
    await personaFinished("Thanks, bye now.");
    expect(onCallEnd).toHaveBeenCalledWith("goodbye");
    const logged = vi.mocked(console.error).mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));
    expect(logged).toContain("save failed");
  });

  it("a reply still waiting for the avatar to be ready isn't finished by an earlier reply's end of speech", async () => {
    const { avatar } = await startDanaCall();
    // No end of speech for the opening: its estimate finishes it at the 3.75 s tick, with its talk still in flight.
    await vi.advanceTimersByTimeAsync(4_000);
    let avatarReady: (isReady: boolean) => void = () => undefined;
    avatar.isReady.mockReturnValueOnce(false);
    avatar.waitUntilReady.mockImplementationOnce(() => new Promise<boolean>((resolve) => (avatarReady = resolve)));
    await studentSaid("Thanks for having me.");
    expect(sent()).toHaveLength(2);
    expect(avatar.talk).toHaveBeenCalledTimes(1);

    // The opening's end of speech arrives while "Mm-hm." waits to go out: "Mm-hm." isn't finished by it.
    await vi.advanceTimersByTimeAsync(100);
    await personaFinished("Hi, this is Dana.");
    expect(render().statusText).toBe("Thinking...");

    avatarReady(true);
    await flush();
    expect(avatar.talk).toHaveBeenLastCalledWith("Mm-hm.");
    expect(callLines()[callLines().length - 1]).toBe("[call] talk() sent: fallback 3000 ms, 1 talks in flight");
    expect(render().statusText).toBe("Thinking...");
    await personaFinished("Mm-hm.");
    expect(render().statusText).toBe("Your turn — speak when ready.");
  });

  it("a start turn that fails: the call doesn't start and the avatar session is closed", async () => {
    config = { persona: "tempo_objections", attemptId: "attempt-1", sessionStage: "objections", isMutedRef: { current: false } };
    const voice = render();
    const avatar = fakeAvatar();
    (voice.avatarRef as { current: unknown }).current = avatar;
    replies.push(500);
    await expect(voice.startCall(STREAM)).rejects.toThrow("Could not start the call. Reload and try again.");
    expect(avatar.talk).not.toHaveBeenCalled();
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(lastSent()?.body).toMatchObject({ persona: "tempo_objections", start: true });
  });
});

// ── The legacy path ───

describe("a legacy simulation: unchanged", () => {
  it("the fixed opening line, then /api/chat with the persona key and stage; no clock and no call-turn", async () => {
    config = {
      persona: "simulation",
      chatStage: "discovery",
      openingGreeting: "Yeah? I'm Pat — what do you want to know?",
      attemptId: "attempt-1",
      sessionStage: "discovery",
      isMutedRef: { current: false },
    };
    const voice = render();
    const avatar = fakeAvatar();
    (voice.avatarRef as { current: unknown }).current = avatar;
    await voice.startCall(STREAM);
    expect(sent()).toEqual([]);
    expect(avatar.talk).toHaveBeenCalledWith("Yeah? I'm Pat — what do you want to know?");
    expect(avatar.setInputMuted.mock.calls).toEqual([[true], [false]]);

    render();
    await vi.advanceTimersByTimeAsync(300);
    replies.push({ reply: "Ovens, mostly." });
    await studentSaid("What do you sell?");
    expect(sent()).toEqual([
      {
        url: "/api/chat",
        body: {
          attemptId: "attempt-1",
          persona: "simulation",
          stage: "discovery",
          messages: [{ role: "assistant", content: "Yeah? I'm Pat — what do you want to know?" }],
          newMessage: "What do you sell?",
        },
      },
    ]);
    expect(avatar.talk).toHaveBeenLastCalledWith("Ovens, mostly.");

    // Anam's end of speech and the passing time change nothing on this path.
    await personaFinished("Ovens, mostly.");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent()).toHaveLength(1);
    expect(render().callSeconds).toBe(0);
  });
});

// ── Recorded event sequences ───
// What the hook does with Anam's events as its SDK really sends them, pinned on the hook
// as it was before the call I/O layer (lib/call-io.ts) went under it. The assertions here
// stayed exactly as they were when the layer went in.

/**
 * Anam's message history as its SDK keeps it (4.26.0, modules/MessageHistoryClient.js): one
 * array for the whole session, sent whole with MESSAGE_HISTORY_UPDATED on every end of
 * speech. The student's finished words are added at the end; the persona's message is added
 * at the end when it starts (no update then) and replaced in place as it grows.
 */
function recordedHistory(): {
  studentSaid: (id: string, content: string) => Promise<void>;
  personaStarted: (id: string, content: string) => void;
  personaEnded: (id: string, rest: string) => Promise<void>;
} {
  const messages: Message[] = [];
  const update = async (): Promise<void> => {
    avatarModule.callbacks.onMessageHistoryUpdated?.(messages);
    await flush();
  };
  return {
    /** The student's finished words: a new message at the end, with an update. */
    studentSaid: async (id, content) => {
      messages.push({ id: `user::${id}`, role: "user", content } as unknown as Message);
      await update();
    },
    /** The persona's message starts: added at the end, with no update yet. */
    personaStarted: (id, content) => {
      messages.push({ id: `persona::${id}`, role: "persona", content } as unknown as Message);
    },
    /** The persona's end of speech: its message gets the rest, in place (added now if it hadn't started), with an update. */
    personaEnded: async (id, rest) => {
      const at = messages.findIndex((message) => message.id === `persona::${id}`);
      const started = messages[at];
      if (started) {
        messages[at] = { ...started, content: `${started.content}${rest}` };
      } else {
        messages.push({ id: `persona::${id}`, role: "persona", content: rest } as unknown as Message);
      }
      await update();
    },
  };
}

describe("recorded event sequences: Dana / Dr. Kim", () => {
  it("the persona ends normally (its message is last): the reply counts as spoken at that end of speech", async () => {
    const { avatar } = await startDanaCall("Hi, this is Dana.");
    const history = recordedHistory();
    history.personaStarted("1", "Hi, this");
    // Still speaking at 1.2 s: the mic stays closed and nothing more is logged.
    await vi.advanceTimersByTimeAsync(1_200);
    expect(avatar.setInputMuted.mock.calls).toEqual([[true]]);

    await history.personaEnded("1", " is Dana.");
    expect(callLines()).toEqual([
      "[call] turn sent: start",
      "[call] reply received: endCall false, endReason none, label none",
      "[call] talk() sent: fallback 3600 ms, 1 talks in flight",
      "[call] persona end-of-speech received (last message): 1200 ms after talk(), 0 talks still in flight",
    ]);
    expect(avatar.setInputMuted.mock.calls).toEqual([[true], [false]]);
    expect(render().statusText).toBe("Your turn — speak when ready.");

    // Silence counts from that end of speech (1.2 s), so the check-in is due at 21.2 s; the
    // opening's estimate (3.6 s) passing meanwhile finishes nothing a second time.
    await vi.advanceTimersByTimeAsync(19_900);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 21 });
    expect(avatar.setInputMuted.mock.calls).toEqual([[true], [false]]);
  });

  it("the student's words heard while the persona speaks stay last: its end of speech adds nothing (updated in place) and still finishes the reply", async () => {
    const { avatar } = await startDanaCall("Hi, this is Dana.");
    const history = recordedHistory();
    await history.personaEnded("1", "Hi, this is Dana.");
    await vi.advanceTimersByTimeAsync(300);
    replies.push({ reply: "We have eight offices.", label: "normal" });
    await history.studentSaid("2", "How many offices do you have?");
    expect(avatar.talk).toHaveBeenLastCalledWith("We have eight offices.");

    // The reply starts playing (0.3 s); at 1.3 s the student's "Right." is heard over it and added after it.
    history.personaStarted("3", "We have");
    await vi.advanceTimersByTimeAsync(1_000);
    await history.studentSaid("4", "Right.");
    // Queued, not sent: the persona is still speaking.
    expect(sent()).toHaveLength(2);
    expect(callLines().filter((line) => line.includes("end-of-speech"))).toHaveLength(1);

    // 1.8 s: the reply's end of speech. Its message is updated in place, so "Right." is still last.
    await vi.advanceTimersByTimeAsync(500);
    await history.personaEnded("3", " eight offices.");
    expect(callLines()).toContain("[call] persona end-of-speech received (updated in place): 1500 ms after talk(), 0 talks still in flight");
    expect(callLines().filter((line) => line.includes("end-of-speech"))).toHaveLength(2);

    // "Right." was heard once: it goes as the next turn after the cooldown (the 2.0 s tick), not lost and not doubled.
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ newMessage: "Right.", silenceSeconds: 0, callSeconds: 2 });
    expect(lastSent()?.body.messages).toEqual([
      { role: "assistant", content: "Hi, this is Dana." },
      { role: "user", content: "How many offices do you have?" },
      { role: "assistant", content: "We have eight offices." },
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent()).toHaveLength(3);
  });

  it("the student interrupts the persona: playback stops, the reply counts as spoken there, and their words go as the next turn", async () => {
    const { avatar } = await startDanaCall("Hi, this is Dana.");
    const history = recordedHistory();
    await history.personaEnded("1", "Hi, this is Dana.");
    await vi.advanceTimersByTimeAsync(300);
    replies.push({ reply: "We have eight offices across the Front Range.", label: "normal" });
    await history.studentSaid("2", "How many offices do you have?");
    history.personaStarted("3", "We have eight");

    // 1.3 s: the student starts speaking over the reply. It's the persona's turn, so Silence has nothing to pause yet.
    await vi.advanceTimersByTimeAsync(1_000);
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    // 1.5 s: Anam cuts the reply off.
    await vi.advanceTimersByTimeAsync(200);
    avatarModule.callbacks.onTalkStreamInterrupted?.("talk-2");
    expect(avatar.stopSpeaking).toHaveBeenCalledTimes(1);
    // 1.6 s: the cut-off message's end of speech; 2.3 s: the student stops; 2.6 s: their words arrive.
    await vi.advanceTimersByTimeAsync(100);
    await history.personaEnded("3", "");
    await vi.advanceTimersByTimeAsync(700);
    avatarModule.callbacks.onUserSpeechEnded?.("speech-1");
    await vi.advanceTimersByTimeAsync(300);
    await history.studentSaid("4", "Sorry, how many again?");

    expect(callLines()).toEqual([
      "[call] turn sent: start",
      "[call] reply received: endCall false, endReason none, label none",
      "[call] talk() sent: fallback 3600 ms, 1 talks in flight",
      "[call] persona end-of-speech received (last message): 0 ms after talk(), 0 talks still in flight",
      "[call] turn sent: spoken",
      "[call] student words received: silence reset",
      "[call] reply received: endCall false, endReason none, label normal",
      "[call] talk() sent: fallback 5200 ms, 1 talks in flight",
      // The interruption finished the reply (1.5 s): the student is still speaking, so Silence pauses at 0.
      "[call] speech started: silence paused at 0 s",
      "[call] persona end-of-speech received (last message): 1300 ms after talk(), 0 talks still in flight",
      "[call] speech ended: silence resumed at 0 s",
      "[call] turn sent: spoken",
      "[call] student words received: silence reset",
      "[call] reply received: endCall false, endReason none, label normal",
      "[call] talk() sent: fallback 3000 ms, 1 talks in flight",
    ]);
    expect(avatar.stopSpeaking).toHaveBeenCalledTimes(1);
    expect(avatar.talk).toHaveBeenCalledTimes(3);
    expect(sent()).toHaveLength(3);
    // The cut-off reply stays in the history in full.
    expect(lastSent()?.body).toEqual({
      attemptId: "attempt-1",
      persona: "tempo_discovery",
      messages: [
        { role: "assistant", content: "Hi, this is Dana." },
        { role: "user", content: "How many offices do you have?" },
        { role: "assistant", content: "We have eight offices across the Front Range." },
      ],
      newMessage: "Sorry, how many again?",
      callSeconds: 2,
      silenceSeconds: 0,
      strikes: { rude: 0, breakCharacter: 0 },
    });
    expect(render().userTranscripts).toBe("Sorry, how many again?");
    expect(render().getFullTranscript()).toBe(
      [
        "Persona: Hi, this is Dana.",
        "Student: How many offices do you have?",
        "Persona: We have eight offices across the Front Range.",
        "Student: Sorry, how many again?",
        "Persona: Mm-hm.",
      ].join("\n")
    );
  });

  it("an earlier talk() still in flight when an update arrives: that update doesn't finish the current reply; the next one does", async () => {
    const { avatar } = await startDanaCall("Hi, this is Dana.");
    const history = recordedHistory();
    history.personaStarted("1", "Hi, this is");
    // No end of speech for the opening: its estimate finishes it at the 3.75 s tick (its talk() still counts).
    await vi.advanceTimersByTimeAsync(4_000);
    expect(avatar.setInputMuted.mock.calls).toEqual([[true], [false]]);
    await history.studentSaid("2", "Thanks for having me.");
    expect(sent()).toHaveLength(2);
    expect(callLines()).toContain("[call] talk() sent: fallback 3000 ms, 2 talks in flight");

    // 4.1 s: the opening's end of speech arrives late. "Mm-hm." is still playing.
    await vi.advanceTimersByTimeAsync(100);
    await history.personaEnded("1", " Dana.");
    expect(callLines()).toContain("[call] persona end-of-speech received (updated in place): 100 ms after talk(), 1 talks still in flight");
    // 5 s: "Mm-hm." ends: the reply is finished here.
    await vi.advanceTimersByTimeAsync(900);
    await history.personaEnded("3", "Mm-hm.");
    expect(callLines()).toContain("[call] persona end-of-speech received (last message): 1000 ms after talk(), 0 talks still in flight");

    // Silence counts from 5 s (not from 4.1 s): the check-in at 25 s.
    await vi.advanceTimersByTimeAsync(19_900);
    expect(sent()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 25 });
  });

  it("the end of speech arrives before talk() itself has resolved: the reply is finished there, and the turn stays in flight until talk() resolves", async () => {
    const { avatar } = await startDanaCall("Hi, this is Dana.");
    const history = recordedHistory();
    await history.personaEnded("1", "Hi, this is Dana.");
    await vi.advanceTimersByTimeAsync(300);
    let talkSent: () => void = () => undefined;
    avatar.talk.mockImplementationOnce(() => new Promise<void>((resolve) => (talkSent = resolve)));
    replies.push({ reply: "We have eight offices.", label: "normal" });
    await history.studentSaid("2", "How many offices do you have?");
    expect(avatar.talk).toHaveBeenLastCalledWith("We have eight offices.");

    // 1.1 s: the reply's end of speech, with its talk() still pending.
    await vi.advanceTimersByTimeAsync(800);
    await history.personaEnded("3", "We have eight offices.");
    expect(callLines()).toContain("[call] persona end-of-speech received (last message): 800 ms after talk(), 0 talks still in flight");
    expect(render().statusText).toBe("Your turn — speak when ready.");

    // 1.6 s: the student's next words wait, because that turn hasn't finished sending.
    await vi.advanceTimersByTimeAsync(500);
    await history.studentSaid("4", "And how many people?");
    expect(sent()).toHaveLength(2);
    talkSent();
    await flush();
    expect(sent()).toHaveLength(3);
    expect(lastSent()?.body).toMatchObject({ newMessage: "And how many people?", silenceSeconds: 0 });
  });

  it("no event arrives: the reply's estimate finishes it at the tick, and its end of speech arriving late changes nothing", async () => {
    const { avatar } = await startDanaCall("Hi, this is Dana.");
    const history = recordedHistory();
    history.personaStarted("1", "Hi, this is");
    // "Hi, this is Dana." is 4 words: 3.6 s, seen at the 3.75 s tick.
    await vi.advanceTimersByTimeAsync(3_700);
    expect(avatar.setInputMuted.mock.calls).toEqual([[true]]);
    await vi.advanceTimersByTimeAsync(100);
    expect(avatar.setInputMuted.mock.calls).toEqual([[true], [false]]);
    expect(callLines()).toEqual([
      "[call] turn sent: start",
      "[call] reply received: endCall false, endReason none, label none",
      "[call] talk() sent: fallback 3600 ms, 1 talks in flight",
    ]);

    // 6 s: the end of speech after all. Logged, and nothing else moves.
    await vi.advanceTimersByTimeAsync(2_200);
    await history.personaEnded("1", " Dana.");
    expect(callLines()).toEqual([
      "[call] turn sent: start",
      "[call] reply received: endCall false, endReason none, label none",
      "[call] talk() sent: fallback 3600 ms, 1 talks in flight",
      "[call] persona end-of-speech received (last message): 6000 ms after talk(), 0 talks still in flight",
    ]);
    expect(avatar.setInputMuted.mock.calls).toEqual([[true], [false]]);

    // Silence has counted from the tick (3.75 s), not from the late event: the check-in at 23.75 s.
    await vi.advanceTimersByTimeAsync(17_700);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({ silent: true, silenceSeconds: 20, callSeconds: 23 });
    expect(render().statusText).toBe("Your turn — speak when ready.");
  });

  it("a reply the avatar isn't ready for isn't spoken: its talk doesn't count, and the next reply is spoken as usual", async () => {
    const { avatar } = await startDanaCall("Hi, this is Dana.");
    const history = recordedHistory();
    await history.personaEnded("1", "Hi, this is Dana.");
    await vi.advanceTimersByTimeAsync(300);
    avatar.isReady.mockReturnValueOnce(false);
    avatar.waitUntilReady.mockResolvedValueOnce(false);
    replies.push({ reply: "We have eight offices.", label: "normal" });
    await history.studentSaid("2", "How many offices do you have?");
    expect(avatar.talk).toHaveBeenCalledTimes(1);
    expect(render().statusText).toBe("Voice playback failed — speak when ready.");
    expect(render().personaTranscripts).toBe("We have eight offices.");
    expect(callLines().filter((line) => line.startsWith("[call] talk() sent"))).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(300);
    await history.studentSaid("3", "Hello?");
    expect(avatar.talk).toHaveBeenCalledTimes(2);
    expect(avatar.talk).toHaveBeenLastCalledWith("Mm-hm.");
    expect(callLines()[callLines().length - 1]).toBe("[call] talk() sent: fallback 3000 ms, 1 talks in flight");
  });

  it("the end-call button: the persona is cut off, then the session ends, and what arrives afterwards is ignored", async () => {
    const { avatar, onCallEnd } = await startDanaCall("Hi, this is Dana.");
    const history = recordedHistory();
    await history.personaEnded("1", "Hi, this is Dana.");
    await vi.advanceTimersByTimeAsync(300);
    render().endCall();
    expect(avatar.stopSpeaking).toHaveBeenCalledTimes(1);
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(avatar.stopSpeaking.mock.invocationCallOrder[0] ?? 0).toBeLessThan(avatar.endSession.mock.invocationCallOrder[0] ?? 0);
    // The next render sees the call inactive: nothing heard after that is handled.
    render();
    const linesAtEnd = callLines().length;
    await history.studentSaid("2", "Hello? Are you there?");
    await history.personaEnded("3", "Still here.");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent()).toHaveLength(1);
    expect(callLines()).toHaveLength(linesAtEnd);
    expect(onCallEnd).not.toHaveBeenCalled();
  });

  it("the avatar doesn't come up: startCall fails with the avatar's own error, or the stock line; with no attempt id it doesn't try", async () => {
    config = { persona: "tempo_discovery", attemptId: "attempt-1", sessionStage: "discovery", isMutedRef: { current: false } };
    const voice = render();
    const avatar = fakeAvatar();
    avatar.waitUntilReady.mockResolvedValue(false);
    (voice.avatarRef as { current: unknown }).current = avatar;

    await expect(voice.startCall(STREAM)).rejects.toMatchObject({
      message: "Could not connect to persona in time. Check Anam configuration and try again.",
    });
    expect(render().statusText).toBe("Could not connect to persona in time. Check Anam configuration and try again.");

    avatarModule.initError = "Anam session failed (502)";
    await expect(render().startCall(STREAM)).rejects.toMatchObject({ message: "Anam session failed (502)" });
    expect(render().statusText).toBe("Anam session failed (502)");
    expect(avatar.beginStreaming).not.toHaveBeenCalled();
    expect(avatar.talk).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);

    // No attempt id: no session config at render, and the start stops before the avatar is asked for anything more.
    const askedBefore = avatar.waitUntilReady.mock.calls.length;
    avatarModule.sessionConfigs = [];
    config = { ...config, attemptId: "  " };
    await expect(render().startCall(STREAM)).rejects.toMatchObject({ message: "Missing attempt ID or stage for Anam session." });
    expect(avatarModule.sessionConfigs).toEqual([]);
    expect(avatar.waitUntilReady.mock.calls).toHaveLength(askedBefore);
    await expect(render().startCall({ getAudioTracks: () => [] } as unknown as MediaStream)).rejects.toMatchObject({
      message: "No microphone audio track available.",
    });
  });
});

describe("recorded event sequences: a legacy simulation", () => {
  /** Starts a legacy call with its fixed greeting; the next render sees it active, and the greeting's flush timers have run. */
  async function startLegacyCall(): Promise<Record<string, ReturnType<typeof vi.fn>>> {
    config = {
      persona: "simulation",
      chatStage: "discovery",
      openingGreeting: "Yeah? I'm Pat.",
      attemptId: "attempt-1",
      sessionStage: "discovery",
      isMutedRef: { current: false },
    };
    const voice = render();
    const avatar = fakeAvatar();
    (voice.avatarRef as { current: unknown }).current = avatar;
    await voice.startCall(STREAM);
    render();
    await vi.advanceTimersByTimeAsync(700);
    return avatar;
  }

  it("words heard while the persona speaks wait for talk() to resolve; the persona's own updates do nothing", async () => {
    const avatar = await startLegacyCall();
    const history = recordedHistory();
    await history.personaEnded("1", "Yeah? I'm Pat.");
    let talkSent: () => void = () => undefined;
    avatar.talk.mockImplementationOnce(() => new Promise<void>((resolve) => (talkSent = resolve)));
    replies.push({ reply: "Ovens, mostly." });
    await history.studentSaid("2", "What do you sell?");
    expect(avatar.talk).toHaveBeenLastCalledWith("Ovens, mostly.");

    // Heard over the reply, then the reply's end of speech (updated in place): neither sends anything.
    history.personaStarted("3", "Ovens,");
    await history.studentSaid("4", "Any fridges?");
    await history.personaEnded("3", " mostly.");
    expect(sent()).toHaveLength(1);
    expect(render().userTranscripts).toBe("Any fridges?");

    // talk() resolves: "speaking" is over, and the queued words go after the cooldown (the 600 ms flush).
    talkSent();
    await flush();
    expect(render().statusText).toBe("Your turn — speak when ready.");
    await vi.advanceTimersByTimeAsync(500);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toEqual([
      expect.objectContaining({ url: "/api/chat" }),
      {
        url: "/api/chat",
        body: {
          attemptId: "attempt-1",
          persona: "simulation",
          stage: "discovery",
          messages: [
            { role: "assistant", content: "Yeah? I'm Pat." },
            { role: "user", content: "What do you sell?" },
            { role: "assistant", content: "Ovens, mostly." },
          ],
          newMessage: "Any fridges?",
        },
      },
    ]);
    // No call clock and no "[call]" diagnostics on this path.
    expect(callLines()).toEqual([]);
    expect(render().callSeconds).toBe(0);
  });

  it("the student interrupts: playback stops and the reply still on its way is dropped", async () => {
    const avatar = await startLegacyCall();
    const history = recordedHistory();
    let release: (reply: Record<string, unknown>) => void = () => undefined;
    replies.push(new Promise((resolve) => (release = resolve)));
    await history.studentSaid("1", "What do you sell?");
    expect(render().statusText).toBe("Thinking...");

    avatarModule.callbacks.onTalkStreamInterrupted?.("talk-1");
    expect(avatar.stopSpeaking).toHaveBeenCalledTimes(1);
    expect(render().statusText).toBe("Your turn — speak when ready.");
    release({ reply: "Ovens, mostly." });
    await flush();
    // Dropped: not spoken, and not in the history the next turn sends.
    expect(avatar.talk).toHaveBeenCalledTimes(1);
    await history.studentSaid("2", "Hello?");
    expect(sent()).toHaveLength(2);
    expect(lastSent()?.body).toMatchObject({
      messages: [{ role: "assistant", content: "Yeah? I'm Pat." }],
      newMessage: "Hello?",
    });
  });

  it("the connection closing: logged with Anam's reason, the status says so, and nothing heard afterwards is handled", async () => {
    const avatar = await startLegacyCall();
    const history = recordedHistory();
    avatarModule.callbacks.onConnectionClosed?.("server_closed_connection", "session expired");
    expect(vi.mocked(console.warn).mock.calls).toEqual([["[voice] Anam connection closed:", "server_closed_connection", "session expired"]]);
    expect(render().statusText).toBe("Call connection ended.");
    avatarModule.callbacks.onConnectionClosed?.("closed");
    expect(vi.mocked(console.warn).mock.calls[1]).toEqual(["[voice] Anam connection closed:", "closed", ""]);
    await history.studentSaid("1", "Hello?");
    expect(sent()).toEqual([]);
    expect(avatar.endSession).not.toHaveBeenCalled();
  });

  it("the microphone stream replaced mid-call goes to the avatar; one with no audio track doesn't", async () => {
    const avatar = await startLegacyCall();
    const voice = render();
    const next = { getAudioTracks: () => [{}] } as unknown as MediaStream;
    voice.replaceAudioStream(next);
    expect(avatar.updateInputStream.mock.calls).toEqual([[next]]);
    voice.replaceAudioStream({ getAudioTracks: () => [] } as unknown as MediaStream);
    expect(avatar.updateInputStream).toHaveBeenCalledTimes(1);
  });
});
