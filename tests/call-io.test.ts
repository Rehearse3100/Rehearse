/**
 * call-io.test.ts
 * The live call's I/O layer:
 * - the neutral files stay neutral: lib/call-io.ts (the contracts) is types only, and
 *   neither it nor hooks/useSimulationVoiceSession.ts names Anam or imports its SDK, the
 *   Avatar module or the Anam implementation;
 * - lib/call-io-provider.ts: the provider is "anam", and createCallIO builds through that
 *   provider's builder;
 * - lib/call-io-anam.ts, Anam's implementation, on its own: what MESSAGE_HISTORY_UPDATED
 *   means (a finished student turn once per message id; the persona's end of speech with
 *   its message last or updated in place; each end finishing the oldest talk() in flight),
 *   nothing handled or kept while the call isn't active, hearing.start() beginning afresh, a
 *   talk() that couldn't be sent not being in flight, the other events passed on, and every
 *   call reaching the mounted Avatar's handle (or doing nothing when none is mounted).
 * The hook's own behaviour through the layer is tests/call-voice-session-hook.test.ts.
 * The Avatar module and the Anam SDK's MessageRole are mocked; nothing leaves the machine.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@anam-ai/js-sdk";
import type { AvatarVoiceCallbacks } from "@/components/Avatar";
import type { CallIO, CallIOListeners } from "@/lib/call-io";
import { createAnamCallIO } from "@/lib/call-io-anam";
import { CALL_IO_PROVIDER, CALL_IO_PROVIDERS, createCallIO } from "@/lib/call-io-provider";

// ── Avatar module and SDK mocks ───

const avatarModule = vi.hoisted(() => ({
  callbacks: {} as AvatarVoiceCallbacks,
  sessionConfigs: [] as unknown[],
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

// The real builder, watched: the provider test checks createCallIO goes through it.
vi.mock("@/lib/call-io-anam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/call-io-anam")>();
  return { ...actual, createAnamCallIO: vi.fn(actual.createAnamCallIO) };
});

const ROOT = path.resolve(__dirname, "..");
const read = (file: string): string => readFileSync(path.join(ROOT, file), "utf8");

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

type Heard = { utterances: string[]; events: string[]; closed: string[] };

/** A call I/O on Anam with a mounted fake Avatar (unless `mounted` is false), listening, on an active call. */
function build(mounted = true): {
  io: CallIO;
  avatar: Record<string, ReturnType<typeof vi.fn>>;
  surface: { current: unknown };
  call: { isActive: boolean };
  heard: Heard;
  stopListening: () => void;
} {
  const avatar = fakeAvatar();
  const surface = { current: mounted ? avatar : null } as { current: unknown };
  const call = { isActive: true };
  const io = createAnamCallIO({ surface: surface as never, isActive: () => call.isActive });
  const heard: Heard = { utterances: [], events: [], closed: [] };
  const listeners: CallIOListeners = {
    hearing: {
      speechStarted: () => heard.events.push("speechStarted"),
      speechEnded: () => heard.events.push("speechEnded"),
      utterance: (text) => heard.utterances.push(text),
    },
    voice: { interrupted: () => heard.events.push("interrupted") },
    face: { connectionClosed: (reason) => heard.closed.push(reason) },
  };
  const stopListening = io.listen(listeners);
  return { io, avatar, surface, call, heard, stopListening };
}

const message = (role: "user" | "persona", id: string, content: string): Message =>
  ({ id: `${role}::${id}`, role, content }) as unknown as Message;

/** Anam's MESSAGE_HISTORY_UPDATED with this history. */
function update(history: Message[]): void {
  avatarModule.callbacks.onMessageHistoryUpdated?.(history);
}

/** What a speech's `finished` has resolved with so far (null: not yet). */
function watch(finished: Promise<string>): { how: string | null } {
  const seen = { how: null as string | null };
  void finished.then((how) => {
    seen.how = how;
  });
  return seen;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  avatarModule.callbacks = {};
  avatarModule.sessionConfigs = [];
  avatarModule.initError = null;
  vi.mocked(createAnamCallIO).mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

// ── The neutral files ───

describe("the neutral files", () => {
  /** Every module a source text imports or re-exports from. */
  const importsOf = (source: string): string[] =>
    Array.from(source.matchAll(/^\s*(?:import|export)\s+[^;]*?\bfrom\s*["']([^"']+)["']/gm), (match) => match[1] ?? "");

  it("the checks catch what they're meant to catch", () => {
    const leaky = ['import { MessageRole, type Message } from "@anam-ai/js-sdk";', 'import {\n  setAvatarVoiceCallbacks,\n} from "@/components/Avatar";'].join("\n");
    expect(importsOf(leaky)).toEqual(["@anam-ai/js-sdk", "@/components/Avatar"]);
    expect(/anam/i.test("// Anam's end of speech")).toBe(true);
  });

  it("the voice hook and the contracts never name Anam, and import neither its SDK, the Avatar module nor an implementation", () => {
    for (const file of ["hooks/useSimulationVoiceSession.ts", "lib/call-io.ts"]) {
      const source = read(file);
      expect(/anam/i.test(source), `${file} names Anam`).toBe(false);
      const imports = importsOf(source);
      expect(imports.length, file).toBeGreaterThan(0);
      for (const spec of imports) {
        expect(spec, file).not.toMatch(/anam|components\/Avatar|call-io-(?!provider$)/i);
      }
    }
    // The hook gets its call I/O from the provider module only.
    expect(importsOf(read("hooks/useSimulationVoiceSession.ts"))).toContain("@/lib/call-io-provider");
  });

  it("the contracts file is types only: type imports, type exports, nothing that runs", () => {
    const code = read("lib/call-io.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const statements = code.match(/^(?:import|export)\b[^\n]*/gm) ?? [];
    expect(statements.length).toBeGreaterThan(10);
    for (const statement of statements) {
      expect(statement).toMatch(/^(?:import type|export type) /);
    }
    expect(code).not.toMatch(/\b(?:const|let|var|function|class|enum)\s/);
  });
});

// ── The provider setting ───

describe("the provider setting", () => {
  it("the live call's provider is \"anam\", one of the providers there are", () => {
    expect(CALL_IO_PROVIDER).toBe("anam");
    expect(CALL_IO_PROVIDERS).toContain(CALL_IO_PROVIDER);
  });

  it("createCallIO builds the call I/O through that provider's builder, with the hook's host", () => {
    const host = { surface: { current: null }, isActive: (): boolean => true };
    const io = createCallIO(host);
    expect(createAnamCallIO).toHaveBeenCalledTimes(1);
    expect(createAnamCallIO).toHaveBeenCalledWith(host);
    expect(vi.mocked(createAnamCallIO).mock.results[0]?.value).toBe(io);
    expect(Object.keys(io).sort()).toEqual(["face", "hearing", "listen", "voice"]);
  });
});

// ── Anam's implementation ───

describe("Anam: what its message history means", () => {
  it("a student message ending the history is a finished turn: trimmed, once per message id, never empty", () => {
    const { heard } = build();
    const history = [message("user", "1", "  Hello there.  ")];
    update(history);
    expect(heard.utterances).toEqual(["Hello there."]);
    // Sent again with nothing new, or still last after a longer history: not a second turn.
    update(history);
    update([message("persona", "0", "Hi."), ...history]);
    expect(heard.utterances).toEqual(["Hello there."]);
    update([...history, message("user", "2", "   ")]);
    update([...history, message("user", "3", "And you?")]);
    expect(heard.utterances).toEqual(["Hello there.", "And you?"]);
    update([]);
    expect(heard.utterances).toHaveLength(2);
  });

  it("the persona's message last is its end of speech: the oldest talk() in flight has finished, one per update", async () => {
    const { io, avatar } = build();
    const first = io.voice.speak("Hi, this is Dana.");
    const second = io.voice.speak("How can I help?");
    expect(avatar.talk.mock.calls).toEqual([["Hi, this is Dana."], ["How can I help?"]]);
    expect(io.voice.inFlight()).toBe(2);
    const firstEnd = watch(first.finished);
    const secondEnd = watch(second.finished);

    update([message("persona", "1", "Hi, this is Dana.")]);
    await flush();
    expect(firstEnd.how).toBe("last message");
    expect(secondEnd.how).toBeNull();
    expect(io.voice.inFlight()).toBe(1);

    update([message("persona", "1", "Hi, this is Dana."), message("persona", "2", "How can I help?")]);
    await flush();
    expect(secondEnd.how).toBe("last message");
    expect(io.voice.inFlight()).toBe(0);
    // An end of speech with no talk() in flight finishes nothing.
    update([message("persona", "3", "Hello?")]);
    expect(io.voice.inFlight()).toBe(0);
  });

  it("an update that adds nothing and ends on a student message already handled is the persona's end of speech, updated in place", async () => {
    const { io, heard } = build();
    const opening = message("persona", "1", "Hi, this is");
    const reply = message("user", "2", "Sorry, go on.");
    const speech = io.voice.speak("Hi, this is Dana.");
    const end = watch(speech.finished);
    // The student's words, heard over the opening and added after it: a turn, not an end of speech.
    update([opening, reply]);
    await flush();
    expect(heard.utterances).toEqual(["Sorry, go on."]);
    expect(end.how).toBeNull();
    // The opening's end of speech: its message grew in place, so nothing was added.
    update([{ ...opening, content: "Hi, this is Dana." }, reply]);
    await flush();
    expect(end.how).toBe("updated in place");
    expect(heard.utterances).toEqual(["Sorry, go on."]);
  });

  it("while the call isn't active nothing is handled or kept: the same message is still a turn once it is", async () => {
    const { io, call, heard } = build();
    const speech = io.voice.speak("Hi, this is Dana.");
    const end = watch(speech.finished);
    call.isActive = false;
    const history = [message("user", "1", "Hello?")];
    update(history);
    update([message("persona", "0", "Hi."), message("persona", "2", "Hi, this is Dana.")]);
    await flush();
    expect(heard.utterances).toEqual([]);
    expect(end.how).toBeNull();
    expect(io.voice.inFlight()).toBe(1);

    call.isActive = true;
    update(history);
    expect(heard.utterances).toEqual(["Hello?"]);
  });

  it("a talk() that couldn't be sent is not in flight: the next end of speech finishes the talk() after it", async () => {
    const { io, avatar } = build();
    avatar.talk.mockRejectedValueOnce(new Error("Anam is not streaming — cannot speak."));
    const failed = io.voice.speak("Lost.");
    const failedEnd = watch(failed.finished);
    await expect(failed.sent).rejects.toThrow("Anam is not streaming — cannot speak.");
    expect(io.voice.inFlight()).toBe(0);

    const spoken = io.voice.speak("Hi, this is Dana.");
    const spokenEnd = watch(spoken.finished);
    await expect(spoken.sent).resolves.toBeUndefined();
    update([message("persona", "1", "Hi, this is Dana.")]);
    await flush();
    expect(spokenEnd.how).toBe("last message");
    expect(failedEnd.how).toBeNull();
  });

  it("hearing.start() begins afresh, then streams and waits for the session: earlier message ids and talks in flight are forgotten", async () => {
    const { io, avatar, heard } = build();
    const history = [message("user", "1", "Hello?")];
    update(history);
    const stale = io.voice.speak("Hi.");
    const staleEnd = watch(stale.finished);
    expect(io.voice.inFlight()).toBe(1);

    await io.hearing.start(STREAM);
    expect(avatar.beginStreaming.mock.calls).toEqual([[STREAM]]);
    expect(avatar.waitForSessionReady.mock.calls).toEqual([[]]);
    expect(avatar.beginStreaming.mock.invocationCallOrder[0] ?? 0).toBeLessThan(avatar.waitForSessionReady.mock.invocationCallOrder[0] ?? 0);
    expect(io.voice.inFlight()).toBe(0);
    // The same message id is a turn again.
    update(history);
    expect(heard.utterances).toEqual(["Hello?", "Hello?"]);
    // The talk() from before the start never gets an end: the next end of speech finishes nothing.
    update([...history, message("persona", "2", "Hi.")]);
    await flush();
    expect(staleEnd.how).toBeNull();
  });
});

describe("Anam: the other events and the Avatar's handle", () => {
  it("speech starts and ends, interruptions and the closed connection are passed on; listening stops when asked", () => {
    const { heard, stopListening } = build();
    avatarModule.callbacks.onUserSpeechStarted?.("speech-1");
    avatarModule.callbacks.onTalkStreamInterrupted?.("talk-1");
    avatarModule.callbacks.onUserSpeechEnded?.("speech-1");
    expect(heard.events).toEqual(["speechStarted", "interrupted", "speechEnded"]);

    avatarModule.callbacks.onConnectionClosed?.("server_closed_connection", "session expired");
    avatarModule.callbacks.onConnectionClosed?.("closed");
    // Anam's own reason and details go to the log; the hook gets what closed, in words.
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ["[voice] Anam connection closed:", "server_closed_connection", "session expired"],
      ["[voice] Anam connection closed:", "closed", ""],
    ]);
    expect(heard.closed).toEqual(["Anam's connection closed", "Anam's connection closed"]);

    stopListening();
    expect(avatarModule.callbacks).toEqual({});
  });

  it("every call reaches the mounted Avatar: the session, readiness, playback, mute, the mic stream, stopping and the end", async () => {
    const { io, avatar } = build();
    io.face.prepare({ attemptId: "attempt-1", stage: "objections" });
    expect(avatarModule.sessionConfigs).toEqual([{ attemptId: "attempt-1", stage: "objections" }]);
    expect(io.face.isMounted()).toBe(true);
    avatar.isReady.mockReturnValueOnce(false);
    expect(io.face.isReady()).toBe(false);
    expect(io.face.isReady()).toBe(true);
    avatar.waitUntilReady.mockResolvedValueOnce(false);
    await expect(io.face.waitUntilReady()).resolves.toBe(false);
    await expect(io.face.waitUntilReady()).resolves.toBe(true);
    io.face.resumePlayback();
    expect(avatar.resumeAudioContext).toHaveBeenCalledTimes(1);

    io.hearing.setMuted(true);
    io.hearing.setMuted(false);
    expect(avatar.setInputMuted.mock.calls).toEqual([[true], [false]]);
    io.hearing.replaceInput(STREAM);
    expect(avatar.updateInputStream.mock.calls).toEqual([[STREAM]]);

    io.voice.stopAll();
    expect(avatar.stopSpeaking).toHaveBeenCalledTimes(1);
    // Anam hears through the session the face ends: stopping hearing alone touches nothing.
    io.hearing.stop();
    expect(avatar.endSession).not.toHaveBeenCalled();
    await io.face.end();
    expect(avatar.endSession).toHaveBeenCalledTimes(1);
    expect(avatar.stopSpeaking).toHaveBeenCalledTimes(1);
  });

  it("a speech's cancel interrupts the persona while that speech is in flight, and does nothing once it has ended", async () => {
    const { io, avatar } = build();
    const speech = io.voice.speak("Hi, this is Dana.");
    speech.cancel();
    expect(avatar.stopSpeaking).toHaveBeenCalledTimes(1);
    update([message("persona", "1", "Hi, this is")]);
    await flush();
    speech.cancel();
    expect(avatar.stopSpeaking).toHaveBeenCalledTimes(1);
  });

  it("the texts for the student: no attempt, and the Avatar's own error or the stock line when it didn't come up", () => {
    const { io } = build();
    expect(io.face.missingSessionMessage()).toBe("Missing attempt ID or stage for Anam session.");
    expect(io.face.notReadyMessage()).toBe("Could not connect to persona in time. Check Anam configuration and try again.");
    avatarModule.initError = "Anam did not connect within 15s.";
    expect(io.face.notReadyMessage()).toBe("Anam did not connect within 15s.");
  });

  it("with no Avatar on the page nothing is called and nothing is in flight; the face isn't ready", async () => {
    const { io, avatar, surface } = build(false);
    expect(io.face.isMounted()).toBe(false);
    expect(io.face.isReady()).toBe(false);
    await expect(io.face.waitUntilReady()).resolves.toBe(false);
    const speech = io.voice.speak("Hi.");
    await expect(speech.sent).resolves.toBeUndefined();
    speech.cancel();
    expect(io.voice.inFlight()).toBe(0);
    io.face.resumePlayback();
    io.hearing.setMuted(true);
    io.hearing.replaceInput(STREAM);
    io.voice.stopAll();
    await io.hearing.start(STREAM);
    await io.face.end();
    for (const call of Object.values(avatar)) {
      expect(call).not.toHaveBeenCalled();
    }
    // Mounted later: the same call I/O reaches it.
    surface.current = avatar;
    expect(io.face.isMounted()).toBe(true);
    io.voice.speak("Hi.");
    expect(avatar.talk).toHaveBeenCalledWith("Hi.");
  });
});
