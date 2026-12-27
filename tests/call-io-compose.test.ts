/**
 * call-io-compose.test.ts
 * lib/call-io-compose.ts with three fake parts: calls and events passed through (an end of
 * turn is one utterance), the cut-in (two words that aren't the persona's own stop the
 * sound and raise `interrupted`, once per speech), the echo rule (the persona's own words
 * never cut in, and a turn made only of them is dropped), a part's final close reaching
 * the hook as the face's connectionClosed once per call, and the "[call-io]" timing log
 * (numbers only). Timers and Date are fake; nothing leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CallIO,
  CallIOListeners,
  CallIOParts,
  FaceListeners,
  HearingPartListeners,
  PartListeners,
  Speech,
} from "@/lib/call-io";
import { composeCallIO, CUT_IN_MIN_WORDS, ECHO_TAIL_MS, isEchoOf, wordsOf } from "@/lib/call-io-compose";

const GREETING = "Thanks for calling Summit Dental, this is Dana.";
const STREAM = {} as MediaStream;

/** A speech the fake voice handed out, with the controls the test drives it by. */
type FakeSpeech = {
  text: string;
  speech: Speech;
  /** The first sound is playing. */
  start: () => void;
  /** The speech has ended. */
  finish: (how?: string) => void;
};

type Built = {
  io: CallIO;
  parts: CallIOParts;
  /** What the fake parts were given to report to (null once removed). */
  hearing: { listeners: HearingPartListeners | null };
  voice: { listeners: PartListeners | null; spoken: FakeSpeech[]; stopAll: ReturnType<typeof vi.fn>; failNextSend: boolean };
  face: { listeners: FaceListeners | null };
  /** What reached the hook's listeners. */
  heard: { events: string[]; utterances: string[]; closed: string[] };
  stopListening: () => void;
};

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

/** A composed call I/O on fake parts, listening. */
function build(): Built {
  const hearing: Built["hearing"] = { listeners: null };
  const face: Built["face"] = { listeners: null };
  const voice: Built["voice"] = {
    listeners: null,
    spoken: [],
    failNextSend: false,
    stopAll: vi.fn((): void => {
      for (const fake of voice.spoken) {
        fake.finish("cut off");
      }
    }),
  };
  let inFlight = 0;

  const parts: CallIOParts = {
    hearing: {
      start: vi.fn(async (): Promise<void> => undefined),
      replaceInput: vi.fn(),
      setMuted: vi.fn(),
      stop: vi.fn(),
      listen: (listeners: HearingPartListeners): (() => void) => {
        hearing.listeners = listeners;
        return (): void => {
          hearing.listeners = null;
        };
      },
    },
    voice: {
      speak: (text: string): Speech => {
        const fails = voice.failNextSend;
        voice.failNextSend = false;
        let isOver = fails;
        let start: () => void = (): void => undefined;
        let finishSpeech: (how: string) => void = (): void => undefined;
        const started = new Promise<void>((resolve) => {
          start = resolve;
        });
        const finished = new Promise<string>((resolve) => {
          finishSpeech = resolve;
        });
        if (!fails) {
          inFlight += 1;
        }
        const speech: Speech = {
          sent: fails ? Promise.reject(new Error("could not be sent")) : Promise.resolve(),
          finished,
          started,
          cancel: vi.fn(),
        };
        voice.spoken.push({
          text,
          speech,
          start,
          finish: (how = "played in full"): void => {
            if (isOver) {
              return;
            }
            isOver = true;
            inFlight -= 1;
            finishSpeech(how);
          },
        });
        return speech;
      },
      stopAll: voice.stopAll,
      inFlight: (): number => inFlight,
      listen: (listeners: PartListeners): (() => void) => {
        voice.listeners = listeners;
        return (): void => {
          voice.listeners = null;
        };
      },
    },
    face: {
      prepare: vi.fn(),
      isMounted: (): boolean => true,
      isReady: (): boolean => true,
      waitUntilReady: async (): Promise<boolean> => true,
      resumePlayback: vi.fn(),
      end: async (): Promise<void> => undefined,
      missingSessionMessage: (): string => "missing",
      notReadyMessage: (): string => "not ready",
      listen: (listeners: FaceListeners): (() => void) => {
        face.listeners = listeners;
        return (): void => {
          face.listeners = null;
        };
      },
    },
  };

  const io = composeCallIO(parts);
  const heard: Built["heard"] = { events: [], utterances: [], closed: [] };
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
  return { io, parts, hearing, voice, face, heard, stopListening };
}

/** A whole student turn from the hearing part: start, words so far, end, utterance. */
function studentTurn(built: Built, text: string): void {
  built.hearing.listeners?.speechStarted();
  built.hearing.listeners?.heardSoFar(text);
  built.hearing.listeners?.speechEnded();
  built.hearing.listeners?.utterance(text);
}

let info: ReturnType<typeof vi.spyOn>;
const infoLines = (): string[] => info.mock.calls.map((call: unknown[]) => String(call[0]));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-27T10:00:00.000Z"));
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Words and echoes ───

describe("wordsOf and isEchoOf", () => {
  it("words are lower-case, without punctuation or apostrophes", () => {
    expect(wordsOf("Thanks for calling — Summit Dental, this is Dana!")).toEqual([
      "thanks", "for", "calling", "summit", "dental", "this", "is", "dana",
    ]);
    expect(wordsOf("I'll call; we’re open 9-5.")).toEqual(["ill", "call", "were", "open", "9", "5"]);
    expect(wordsOf("  ...  ")).toEqual([]);
  });

  it("an echo is a run of the spoken line's words, in the same order", () => {
    const spoken = wordsOf(GREETING);
    expect(isEchoOf(wordsOf("calling Summit Dental"), spoken)).toBe(true);
    expect(isEchoOf(wordsOf("this is dana"), spoken)).toBe(true);
    expect(isEchoOf(spoken, spoken)).toBe(true);
    // Not a run, the wrong order, a word of the student's own, more than was spoken, nothing.
    expect(isEchoOf(wordsOf("thanks summit"), spoken)).toBe(false);
    expect(isEchoOf(wordsOf("dental summit"), spoken)).toBe(false);
    expect(isEchoOf(wordsOf("summit dental wait"), spoken)).toBe(false);
    expect(isEchoOf([...spoken, "again"], spoken)).toBe(false);
    expect(isEchoOf([], spoken)).toBe(false);
  });
});

// ── Passing through ───

describe("calls and events pass through", () => {
  it("the hearing's and the voice's calls reach the parts, and the face is the face part", async () => {
    const built = build();
    await built.io.hearing.start(STREAM);
    built.io.hearing.setMuted(true);
    built.io.hearing.replaceInput(STREAM);
    built.io.hearing.stop();
    expect(built.parts.hearing.start).toHaveBeenCalledWith(STREAM);
    expect(built.parts.hearing.setMuted).toHaveBeenCalledWith(true);
    expect(built.parts.hearing.replaceInput).toHaveBeenCalledWith(STREAM);
    expect(built.parts.hearing.stop).toHaveBeenCalledTimes(1);

    const speech = built.io.voice.speak("Hello.");
    expect(speech).toBe(built.voice.spoken[0]?.speech);
    expect(built.io.voice.inFlight()).toBe(1);
    built.io.voice.stopAll();
    expect(built.voice.stopAll).toHaveBeenCalledTimes(1);
    expect(built.io.voice.inFlight()).toBe(0);

    expect(built.io.face).toBe(built.parts.face);
    expect(Object.keys(built.io).sort()).toEqual(["face", "hearing", "listen", "voice"]);
  });

  it("an end of turn becomes one utterance, after its speech start and end", () => {
    const built = build();
    studentTurn(built, "We book everything by phone.");
    expect(built.heard.events).toEqual(["speechStarted", "speechEnded"]);
    expect(built.heard.utterances).toEqual(["We book everything by phone."]);
  });

  it("the remover takes the listeners off every part", () => {
    const built = build();
    built.stopListening();
    expect(built.hearing.listeners).toBeNull();
    expect(built.voice.listeners).toBeNull();
    expect(built.face.listeners).toBeNull();
  });
});

// ── The cut-in ───

describe("the cut-in", () => {
  it(`${CUT_IN_MIN_WORDS} words while the persona speaks stop the sound and raise interrupted, once`, () => {
    const built = build();
    built.io.voice.speak(GREETING);
    built.hearing.listeners?.speechStarted();

    built.hearing.listeners?.heardSoFar("Wait");
    expect(built.voice.stopAll).not.toHaveBeenCalled();
    expect(built.heard.events).toEqual(["speechStarted"]);

    built.hearing.listeners?.heardSoFar("Wait, hold");
    expect(built.voice.stopAll).toHaveBeenCalledTimes(1);
    expect(built.heard.events).toEqual(["speechStarted", "interrupted"]);

    // The student goes on: nothing is being spoken any more, so nothing is cut off again.
    built.hearing.listeners?.heardSoFar("Wait, hold on a second");
    expect(built.voice.stopAll).toHaveBeenCalledTimes(1);
    expect(built.heard.events.filter((event) => event === "interrupted")).toHaveLength(1);

    // Their words still arrive as their turn.
    built.hearing.listeners?.speechEnded();
    built.hearing.listeners?.utterance("Wait, hold on a second.");
    expect(built.heard.utterances).toEqual(["Wait, hold on a second."]);
  });

  it("the sound stops before the hook hears of it", () => {
    const built = build();
    const order: string[] = [];
    built.voice.stopAll.mockImplementation(() => order.push("stopAll"));
    built.stopListening();
    built.io.listen({
      hearing: { speechStarted: () => undefined, speechEnded: () => undefined, utterance: () => undefined },
      voice: { interrupted: () => order.push("interrupted") },
      face: { connectionClosed: () => undefined },
    });
    built.io.voice.speak(GREETING);
    built.hearing.listeners?.heardSoFar("no thanks");
    expect(order).toEqual(["stopAll", "interrupted"]);
  });

  it("nothing is cut off when the persona isn't speaking, or its speech has finished or couldn't be sent", async () => {
    const built = build();
    built.hearing.listeners?.heardSoFar("so we book by phone");

    built.io.voice.speak(GREETING);
    built.voice.spoken[0]?.finish();
    await flush();
    built.hearing.listeners?.heardSoFar("so we book by phone");

    built.voice.failNextSend = true;
    built.io.voice.speak("A line that never went out.");
    await flush();
    built.hearing.listeners?.heardSoFar("so we book by phone");

    expect(built.voice.stopAll).not.toHaveBeenCalled();
    expect(built.heard.events).not.toContain("interrupted");
  });
});

// ── The echo rule ───

describe("the persona's own voice", () => {
  it("its words coming back never cut in, and a turn made only of them is dropped", () => {
    const built = build();
    built.io.voice.speak(GREETING);
    built.hearing.listeners?.speechStarted();
    built.hearing.listeners?.heardSoFar("calling Summit Dental");
    built.hearing.listeners?.heardSoFar("calling Summit Dental this is Dana");
    expect(built.voice.stopAll).not.toHaveBeenCalled();

    built.hearing.listeners?.speechEnded();
    built.hearing.listeners?.utterance("Calling Summit Dental, this is Dana.");
    expect(built.heard.utterances).toEqual([]);
    expect(built.heard.events).toEqual(["speechStarted", "speechEnded"]);
    expect(infoLines().some((line) => line.includes("the turn is dropped"))).toBe(true);
    // The log never carries what was heard or said.
    expect(infoLines().join("\n")).not.toMatch(/summit|dana/i);
  });

  it("the student's own words on top of an echo do cut in, and the turn is theirs", () => {
    const built = build();
    built.io.voice.speak(GREETING);
    built.hearing.listeners?.speechStarted();
    built.hearing.listeners?.heardSoFar("Summit Dental");
    expect(built.voice.stopAll).not.toHaveBeenCalled();
    built.hearing.listeners?.heardSoFar("Summit Dental sorry wrong number");
    expect(built.voice.stopAll).toHaveBeenCalledTimes(1);
    built.hearing.listeners?.speechEnded();
    built.hearing.listeners?.utterance("Summit Dental sorry wrong number.");
    expect(built.heard.utterances).toEqual(["Summit Dental sorry wrong number."]);
  });

  it(`a line that finished up to ${ECHO_TAIL_MS} ms before the turn started still counts; later it doesn't`, async () => {
    const built = build();
    built.io.voice.speak(GREETING);
    built.voice.spoken[0]?.finish();
    await flush();

    vi.advanceTimersByTime(ECHO_TAIL_MS);
    studentTurn(built, "this is Dana");
    expect(built.heard.utterances).toEqual([]);

    built.io.voice.speak(GREETING);
    built.voice.spoken[1]?.finish();
    await flush();
    vi.advanceTimersByTime(ECHO_TAIL_MS + 1);
    studentTurn(built, "this is Dana");
    expect(built.heard.utterances).toEqual(["this is Dana"]);
  });

  it("the same words with nothing spoken are the student's turn", () => {
    const built = build();
    studentTurn(built, "this is Dana");
    expect(built.heard.utterances).toEqual(["this is Dana"]);
  });
});

// ── A part's final close ───

describe("a part's final close", () => {
  it("the hearing's, the voice's or the face's reaches the hook as the face's close, once per call", async () => {
    const built = build();
    built.hearing.listeners?.closed("hearing connection lost");
    expect(built.heard.closed).toEqual(["hearing connection lost"]);
    expect(infoLines()).toContain("[call-io] hearing connection lost");

    built.voice.listeners?.closed("voice connection lost");
    built.face.listeners?.connectionClosed("face gone");
    expect(built.heard.closed).toEqual(["hearing connection lost"]);

    // A new call (hearing.start) begins afresh.
    await built.io.hearing.start(STREAM);
    built.voice.listeners?.closed("voice connection lost");
    expect(built.heard.closed).toEqual(["hearing connection lost", "voice connection lost"]);

    await built.io.hearing.start(STREAM);
    built.face.listeners?.connectionClosed("face gone");
    expect(built.heard.closed).toEqual(["hearing connection lost", "voice connection lost", "face gone"]);
  });
});

// ── The timing log ───

describe("the timing log", () => {
  it("one line per reply: from the student's end of turn to the reply's text and to its first sound", async () => {
    const built = build();
    studentTurn(built, "We book everything by phone.");
    vi.advanceTimersByTime(840);
    built.io.voice.speak("How many offices is that across?");
    vi.advanceTimersByTime(350);
    built.voice.spoken[0]?.start();
    await flush();
    expect(infoLines()).toEqual(["[call-io] turn: student stopped → reply text 840 ms → first sound 1190 ms"]);
  });

  it("a reply with no student turn before it (the opening, a time mark) logs the last two marks only", async () => {
    const built = build();
    built.io.voice.speak(GREETING);
    vi.advanceTimersByTime(260);
    built.voice.spoken[0]?.start();
    await flush();

    // The student's mark is used once: the next reply without a turn has none.
    studentTurn(built, "Hi Dana.");
    vi.advanceTimersByTime(500);
    built.io.voice.speak("Hi there.");
    built.voice.spoken[1]?.start();
    await flush();
    built.io.voice.speak("Are you still there?");
    vi.advanceTimersByTime(120);
    built.voice.spoken[2]?.start();
    await flush();

    expect(infoLines()).toEqual([
      "[call-io] turn: reply text → first sound 260 ms",
      "[call-io] turn: student stopped → reply text 500 ms → first sound 500 ms",
      "[call-io] turn: reply text → first sound 120 ms",
    ]);
    expect(infoLines().join("\n")).not.toMatch(/dana|there|summit/i);
  });
});
