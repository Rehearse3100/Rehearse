/**
 * call-io.ts
 * The live call's I/O contracts: what a call needs from the outside world, with no vendor
 * in it. Three parts: hearing (the student's speech in), voice (the persona's speech out)
 * and face (the avatar on the page), and the composed call I/O object the voice hook talks
 * to (hooks/useSimulationVoiceSession.ts). Types only, and no vendor's imports or names: a
 * vendor implements them in a module of its own (one vendor may be all three at once), and
 * lib/call-io-provider.ts picks which one runs. The hook keeps every call rule (the clock,
 * Silence, the turns, the endings, the lost connection); an implementation only turns its
 * vendor's calls and events into the ones here.
 */

import type { RefObject } from "react";
import type { AvatarRef, SimulationStage } from "@/types";

// ── Session ───

/** The call stages that have a face and a voice. */
export type CallIOStage = Extract<SimulationStage, "discovery" | "objections">;

/** The session a call's I/O runs for: the student's attempt and the call stage (they decide whose face and voice it is). */
export type CallIOSession = {
  attemptId: string;
  stage: CallIOStage;
};

// ── Hearing: the student's speech in ───

export type Hearing = {
  /**
   * Starts hearing the student on this microphone stream; resolves once it is listening.
   * A start begins afresh: what was heard, and what was being spoken, before it is forgotten.
   */
  start: (micStream: MediaStream) => Promise<void>;
  /** Swaps the microphone stream of a call under way. */
  replaceInput: (micStream: MediaStream) => void;
  /** Mutes or unmutes what it hears, on the same stream. */
  setMuted: (isMuted: boolean) => void;
  /** Stops hearing. */
  stop: () => void;
};

export type HearingListeners = {
  /** The student started speaking: no words yet. */
  speechStarted: () => void;
  /** The student stopped speaking. */
  speechEnded: () => void;
  /** A finished student turn: its words, trimmed and never empty. Each turn is reported once. */
  utterance: (text: string) => void;
};

// ── Voice: the persona's speech out ───

/** One speak() call. */
export type Speech = {
  /** Resolves when the text has gone out to be spoken; rejects with the vendor's error when it couldn't. */
  sent: Promise<void>;
  /**
   * Resolves when this speech has ended, said in full or cut off, with a few words on how
   * the end was seen (for the log). It never settles if no end is ever reported.
   */
  finished: Promise<string>;
  /** Stops this speech if it hasn't ended. */
  cancel: () => void;
};

export type Voice = {
  /** Speaks the text: it goes out before speak() returns, and the handle tells how it went. */
  speak: (text: string) => Speech;
  /** Stops whatever is being spoken. */
  stopAll: () => void;
  /** How many speak() calls that went out haven't finished. */
  inFlight: () => number;
};

export type VoiceListeners = {
  /** The student spoke over the persona and its speech was cut off (which speech isn't said). */
  interrupted: () => void;
};

// ── Face: the avatar on the page ───

export type Face = {
  /** Tells the face which session it will show. Nothing starts; safe on every render. */
  prepare: (session: CallIOSession) => void;
  /** True while the face has its place on the page (the component that shows it is mounted). */
  isMounted: () => boolean;
  /** True once the face is connected and can be seen and heard. */
  isReady: () => boolean;
  /** Connects the face for the prepared session if it isn't connected yet; false when it couldn't. */
  waitUntilReady: () => Promise<boolean>;
  /** Starts the face's own picture and sound playing (browsers want this inside a user gesture). */
  resumePlayback: () => void;
  /** Ends the session: the face stops. */
  end: () => Promise<void>;
  /** For the student: why a call with no attempt can't start. */
  missingSessionMessage: () => string;
  /** For the student: why waitUntilReady() said no. */
  notReadyMessage: () => string;
};

export type FaceListeners = {
  /**
   * The face's connection closed and won't come back (a vendor that reconnects by itself
   * reports only the close it gave up on). `reason`: what closed, in words, for the log.
   */
  connectionClosed: (reason: string) => void;
};

// ── The composed call I/O ───

/** Who hears the three parts' events. */
export type CallIOListeners = {
  hearing: HearingListeners;
  voice: VoiceListeners;
  face: FaceListeners;
};

/** The one object the voice hook talks to. */
export type CallIO = {
  hearing: Hearing;
  voice: Voice;
  face: Face;
  /** Sets who gets the events (one set of listeners at a time); returns a function that removes them. */
  listen: (listeners: CallIOListeners) => () => void;
};

/** What the voice hook hands the call I/O it builds. */
export type CallIOHost = {
  /** The mounted face component's handle; null while it isn't on the page. */
  surface: RefObject<AvatarRef>;
  /** True while the call is active. What is heard at any other time is dropped and not kept. */
  isActive: () => boolean;
};
