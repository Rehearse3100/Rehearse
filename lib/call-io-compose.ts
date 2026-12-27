/**
 * call-io-compose.ts
 * Composes three separate plugs (a hearing part, a voice part and a face part: the types at
 * the end of lib/call-io.ts) into the one call I/O the voice hook talks to. No vendor in it.
 * Besides passing calls and events through, it does what a single vendor used to do for
 * the call:
 * - the cut-in: while the persona speaks, the student's words so far (the hearing's
 *   heardSoFar) stop its sound and raise the voice's `interrupted`, once they hold
 *   CUT_IN_MIN_WORDS words that aren't the persona's own;
 * - the echo rule: words that are a run of the line being spoken, in the same order, are
 *   the persona's own voice coming back through the microphone. They never cut in, and a
 *   finished turn made only of them is dropped;
 * - a part's final close (after its own retries) reaches the hook as the face's
 *   connectionClosed, once per call, so the hook's lost-connection rules apply as they are;
 * - the timing log: one console.info line per reply, prefix "[call-io]", with the time from
 *   the student's end of turn to the reply's text and to its first sound (numbers only,
 *   never the text).
 * lib/call-io-provider.ts builds the parts and calls composeCallIO.
 */

import type { CallIO, CallIOListeners, CallIOParts, Speech } from "@/lib/call-io";

/** A cut-in counts once the student has said this many words that aren't the persona's own. */
export const CUT_IN_MIN_WORDS = 2;
/** A line that finished this recently still counts as being spoken when a turn starts: its echo arrives late. */
export const ECHO_TAIL_MS = 1_000;

const LOG_PREFIX = "[call-io]";

/**
 * A text's words: lower-case, without punctuation or apostrophes.
 * @param text - What was said
 * @returns The words, in order
 */
export function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * True when what was heard is the persona's own voice: a run of the spoken line's words, in
 * the same order.
 * @param heard - The words heard
 * @param spoken - The words of a line the persona was speaking
 */
export function isEchoOf(heard: string[], spoken: string[]): boolean {
  if (heard.length === 0 || heard.length > spoken.length) {
    return false;
  }
  for (let start = 0; start + heard.length <= spoken.length; start += 1) {
    if (heard.every((word: string, index: number): boolean => spoken[start + index] === word)) {
      return true;
    }
  }
  return false;
}

/** A speech that went out and hasn't finished, with its line's words. */
type LineInFlight = { speech: Speech; words: string[] };

/**
 * Composes a hearing part, a voice part and a face part into one call I/O.
 * @param parts - The three plugs
 * @returns The call I/O the voice hook talks to
 */
export function composeCallIO(parts: CallIOParts): CallIO {
  let listeners: CallIOListeners | null = null;
  /** The speeches that went out and haven't finished, oldest first. */
  let speaking: LineInFlight[] = [];
  /** The line that finished last, and when (its echo can still arrive). */
  let lastFinished: { words: string[]; at: number } | null = null;
  /** The lines that were being spoken at some point in the student's current turn. */
  let spokenInTurn: string[][] = [];
  /** When the student's last turn ended, until a reply's text arrives (for the timing log). */
  let studentStoppedAt: number | null = null;
  /** A part's final close has been reported for this call. */
  let hasClosed = false;

  /** Whatever is being spoken now is part of what the student's turn may echo. */
  const noteLinesBeingSpoken = (): void => {
    for (const line of speaking) {
      if (!spokenInTurn.includes(line.words)) {
        spokenInTurn.push(line.words);
      }
    }
  };

  const isPersonasOwnVoice = (heard: string[]): boolean =>
    spokenInTurn.some((line: string[]): boolean => isEchoOf(heard, line));

  /** A part gave up on its connection: the hook hears of it once, as the face's close. */
  const reportClosed = (reason: string): void => {
    if (hasClosed || !listeners) {
      return;
    }
    hasClosed = true;
    console.info(`${LOG_PREFIX} ${reason}`);
    listeners.face.connectionClosed(reason);
  };

  const handleSpeechStarted = (): void => {
    spokenInTurn = [];
    if (lastFinished && Date.now() - lastFinished.at <= ECHO_TAIL_MS) {
      spokenInTurn.push(lastFinished.words);
    }
    noteLinesBeingSpoken();
    listeners?.hearing.speechStarted();
  };

  const handleHeardSoFar = (text: string): void => {
    noteLinesBeingSpoken();
    if (speaking.length === 0) {
      return;
    }
    const heard = wordsOf(text);
    if (heard.length < CUT_IN_MIN_WORDS || isPersonasOwnVoice(heard)) {
      return;
    }
    // The student cut in: the sound stops at once, then the hook hears of it. Once per
    // speech: nothing is being spoken after this.
    speaking = [];
    parts.voice.stopAll();
    listeners?.voice.interrupted();
  };

  const handleUtterance = (text: string): void => {
    noteLinesBeingSpoken();
    const isEcho = isPersonasOwnVoice(wordsOf(text));
    spokenInTurn = [];
    if (isEcho) {
      console.info(`${LOG_PREFIX} heard the persona's own voice: the turn is dropped`);
      return;
    }
    studentStoppedAt = Date.now();
    listeners?.hearing.utterance(text);
  };

  const speak = (text: string): Speech => {
    const textAt = Date.now();
    const stoppedAt = studentStoppedAt;
    studentStoppedAt = null;
    const speech = parts.voice.speak(text);
    const line: LineInFlight = { speech, words: wordsOf(text) };
    speaking.push(line);
    const forget = (): void => {
      speaking = speaking.filter((other: LineInFlight): boolean => other !== line);
    };
    // A speech that couldn't be sent was never spoken.
    speech.sent.catch(forget);
    void speech.finished.then((): void => {
      forget();
      lastFinished = { words: line.words, at: Date.now() };
    });
    void speech.started?.then((): void => {
      const firstSoundAt = Date.now();
      console.info(
        stoppedAt === null
          ? `${LOG_PREFIX} turn: reply text → first sound ${firstSoundAt - textAt} ms`
          : `${LOG_PREFIX} turn: student stopped → reply text ${textAt - stoppedAt} ms → first sound ${firstSoundAt - stoppedAt} ms`
      );
    });
    return speech;
  };

  return {
    hearing: {
      start: async (micStream: MediaStream): Promise<void> => {
        // A start begins afresh: nothing spoken or closed before this call counts.
        speaking = [];
        lastFinished = null;
        spokenInTurn = [];
        studentStoppedAt = null;
        hasClosed = false;
        await parts.hearing.start(micStream);
      },
      replaceInput: (micStream: MediaStream): void => parts.hearing.replaceInput(micStream),
      setMuted: (isMuted: boolean): void => parts.hearing.setMuted(isMuted),
      stop: (): void => parts.hearing.stop(),
    },
    voice: {
      speak,
      stopAll: (): void => parts.voice.stopAll(),
      inFlight: (): number => parts.voice.inFlight(),
    },
    face: parts.face,
    listen: (next: CallIOListeners): (() => void) => {
      listeners = next;
      const stopHearing = parts.hearing.listen({
        speechStarted: handleSpeechStarted,
        speechEnded: (): void => listeners?.hearing.speechEnded(),
        utterance: handleUtterance,
        heardSoFar: handleHeardSoFar,
        closed: reportClosed,
      });
      const stopVoice = parts.voice.listen({ closed: reportClosed });
      const stopFace = parts.face.listen({ connectionClosed: reportClosed });
      return (): void => {
        stopHearing();
        stopVoice();
        stopFace();
        if (listeners === next) {
          listeners = null;
        }
      };
    },
  };
}
