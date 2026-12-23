/**
 * call-io-anam.ts
 * Anam as the live call's I/O (the contracts in lib/call-io.ts): one vendor for all three
 * parts, hearing, voice and face. Anam's SDK client itself stays in components/Avatar.tsx
 * (the session token, the WebRTC stream into the video element, talk, the input mute, the
 * session's end); this module drives the mounted Avatar's handle and turns Anam's events
 * into the neutral ones, so the voice hook (hooks/useSimulationVoiceSession.ts) never sees
 * Anam. lib/call-io-provider.ts builds it.
 *
 * ── What Anam's events mean (SDK 4.26.0) ───
 * MESSAGE_HISTORY_UPDATED comes on every end of speech, with the whole history. The SDK
 * adds a message at the end only when the message starts, and updates a persona message in
 * place. So an update that:
 * - ends on a student message not handled before (each id is handled once) is a finished
 *   student turn: utterance(text), unless it's empty;
 * - ends on the persona's message is the persona's end of speech (said in full or cut off);
 * - adds nothing (the history is as long as at the last update) and ends on a student
 *   message already handled is the persona's end of speech too: its message was updated in
 *   place, and words heard while it spoke are still last.
 * Anam doesn't say which talk() an end of speech belongs to. One end of speech per talk(),
 * said in full or cut off, is assumed (as on the tester page; Anam's server side, not
 * confirmed), so each one finishes the oldest talk() still in flight: a speech's `finished`
 * resolves only once every talk() before it has had its end. A talk() that couldn't be sent
 * is not in flight.
 * While the host says the call isn't active nothing is handled (only the history's length
 * is kept). hearing.start() forgets the handled ids, the length and the talks in flight.
 * USER_SPEECH_STARTED and USER_SPEECH_ENDED are speechStarted and speechEnded.
 * TALK_STREAM_INTERRUPTED (the student cut the persona off) is interrupted; it names no
 * talk() the hook could match, and the cut-off talk's own end of speech still follows.
 * CONNECTION_CLOSED is final (the SDK retries by itself first and has no public
 * "reconnecting" event): connectionClosed, after Anam's own reason and details are logged.
 * Mute is Anam's own input mute on the stream it was given. Anam hears through the session
 * the face ends, so hearing.stop() has nothing of its own to stop; and it has no way to
 * stop one talk(), so a speech's cancel() interrupts the persona, as stopAll() does.
 */

import { MessageRole, type Message } from "@anam-ai/js-sdk";
import {
  getAvatarInitError,
  setAvatarSessionConfig,
  setAvatarVoiceCallbacks,
  type ExtendedAvatarRef,
} from "@/components/Avatar";
import type { CallIO, CallIOHost, CallIOListeners, CallIOSession, Face, Hearing, Speech, Voice } from "@/lib/call-io";

/** What the log says closed (the hook adds what it did about it). */
const CONNECTION_CLOSED_REASON = "Anam's connection closed";
/** Shown to the student when a call has no attempt to start a session for. */
const MISSING_SESSION_MESSAGE = "Missing attempt ID or stage for Anam session.";
/** Shown to the student when the Avatar didn't come up and gave no error of its own. */
const NOT_READY_MESSAGE = "Could not connect to persona in time. Check Anam configuration and try again.";

/** A talk() whose end of speech hasn't come; `finish` resolves its speech's `finished`. */
type TalkInFlight = { finish: (how: string) => void };

/**
 * Builds the call I/O on Anam for one voice hook.
 * @param host - The hook's Avatar ref and its "is the call active" check
 * @returns The composed call I/O: hearing, voice and face, all Anam
 */
export function createAnamCallIO(host: CallIOHost): CallIO {
  /** The ids of the student messages already handled. */
  const handledStudentMessageIds = new Set<string>();
  /** The history's length at Anam's last MESSAGE_HISTORY_UPDATED. */
  let historyLength = 0;
  /** The talk() calls sent whose end of speech hasn't come yet, oldest first. */
  let talksInFlight: TalkInFlight[] = [];

  /** The mounted Avatar's handle (null while it isn't on the page). */
  const avatar = (): ExtendedAvatarRef | null => host.surface.current as ExtendedAvatarRef | null;

  /** The persona's end of speech (`how`: how the history showed it): the oldest talk() in flight has finished. */
  const finishOldestTalk = (how: string): void => {
    talksInFlight.shift()?.finish(how);
  };

  const handleMessageHistoryUpdated = (history: Message[], listeners: CallIOListeners): void => {
    const previousLength = historyLength;
    historyLength = history.length;
    if (!host.isActive() || history.length === 0) {
      return;
    }

    const last = history[history.length - 1];
    if (last.role === MessageRole.PERSONA) {
      finishOldestTalk("last message");
      return;
    }
    if (last.role !== MessageRole.USER) {
      return;
    }
    if (handledStudentMessageIds.has(last.id)) {
      // Nothing added since the last update: the persona's message ended in place.
      if (history.length === previousLength) {
        finishOldestTalk("updated in place");
      }
      return;
    }
    handledStudentMessageIds.add(last.id);

    const trimmed = last.content.trim();
    if (trimmed) {
      listeners.hearing.utterance(trimmed);
    }
  };

  const hearing: Hearing = {
    start: async (micStream: MediaStream): Promise<void> => {
      handledStudentMessageIds.clear();
      historyLength = 0;
      talksInFlight = [];
      const surface = avatar();
      await surface?.beginStreaming(micStream);
      await surface?.waitForSessionReady();
    },
    replaceInput: (micStream: MediaStream): void => {
      void avatar()?.updateInputStream(micStream);
    },
    setMuted: (isMuted: boolean): void => {
      avatar()?.setInputMuted(isMuted);
    },
    stop: (): void => undefined,
  };

  const voice: Voice = {
    speak: (text: string): Speech => {
      const surface = avatar();
      if (!surface) {
        // No Avatar on the page: nothing goes out, so nothing is in flight.
        return { sent: Promise.resolve(), finished: new Promise<string>(() => undefined), cancel: (): void => undefined };
      }
      let finish: (how: string) => void = (): void => undefined;
      const finished = new Promise<string>((resolve: (how: string) => void): void => {
        finish = resolve;
      });
      const talk: TalkInFlight = { finish };
      talksInFlight.push(talk);
      const sent = surface.talk(text);
      // A talk() that couldn't be sent has no end of speech to wait for.
      sent.catch((): void => {
        talksInFlight = talksInFlight.filter((inFlight: TalkInFlight): boolean => inFlight !== talk);
      });
      return {
        sent,
        finished,
        cancel: (): void => {
          if (talksInFlight.includes(talk)) {
            surface.stopSpeaking();
          }
        },
      };
    },
    stopAll: (): void => {
      avatar()?.stopSpeaking();
    },
    inFlight: (): number => talksInFlight.length,
  };

  const face: Face = {
    prepare: (session: CallIOSession): void => setAvatarSessionConfig(session),
    isMounted: (): boolean => avatar() !== null,
    isReady: (): boolean => avatar()?.isReady() ?? false,
    waitUntilReady: (): Promise<boolean> => avatar()?.waitUntilReady() ?? Promise.resolve(false),
    resumePlayback: (): void => {
      avatar()?.resumeAudioContext();
    },
    end: (): Promise<void> => avatar()?.endSession() ?? Promise.resolve(),
    missingSessionMessage: (): string => MISSING_SESSION_MESSAGE,
    notReadyMessage: (): string => getAvatarInitError() ?? NOT_READY_MESSAGE,
  };

  return {
    hearing,
    voice,
    face,
    listen: (listeners: CallIOListeners): (() => void) => {
      setAvatarVoiceCallbacks({
        onMessageHistoryUpdated: (history: Message[]): void => handleMessageHistoryUpdated(history, listeners),
        onTalkStreamInterrupted: (): void => listeners.voice.interrupted(),
        onConnectionClosed: (reason: string, details?: string): void => {
          console.warn("[voice] Anam connection closed:", reason, details ?? "");
          listeners.face.connectionClosed(CONNECTION_CLOSED_REASON);
        },
        onUserSpeechStarted: (): void => listeners.hearing.speechStarted(),
        onUserSpeechEnded: (): void => listeners.hearing.speechEnded(),
      });
      return (): void => setAvatarVoiceCallbacks({});
    },
  };
}
