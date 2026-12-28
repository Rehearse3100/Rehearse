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
 * A vendor that is one part only implements that part's plug (HearingPart, VoicePart or
 * FacePart, at the end of this file), and lib/call-io-compose.ts composes three of them into
 * the call I/O. A voice plug writes its sound to an AudioSink: the speakers, or a face that
 * plays the voice itself.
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
  /** Resolves when this speech's first sound is really playing; a voice that can't tell leaves it out. */
  started?: Promise<void>;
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
   * A call I/O composed of separate parts reports any part's final close here.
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
  surface: RefObject<AvatarRef | null>;
  /** True while the call is active. What is heard at any other time is dropped and not kept. */
  isActive: () => boolean;
};

// ── Sound out: where a voice's sound goes ───

/** How a sink's playback finished: played in full after end(), or cleared before that. */
export type SinkPlaybackEnd = "played" | "cleared";

/** One speech's sound on a sink: 16 kHz, one channel, signed 16-bit samples. */
export type SinkPlayback = {
  /** Adds sound: it plays as soon as it can, after what was written before it. */
  write: (samples: Int16Array) => void;
  /** No more sound will come for this speech. */
  end: () => void;
  /** Resolves when the first sound is really playing. It never settles if none ever plays. */
  started: Promise<void>;
  /** Resolves when playback has really finished. */
  finished: Promise<SinkPlaybackEnd>;
};

/** Where a voice's sound goes: the speakers, or a face that plays the voice itself. */
export type AudioSink = {
  /** Lets sound play (browsers want this inside a user gesture). */
  resume: () => void;
  /** Starts one speech's playback. */
  begin: () => SinkPlayback;
  /** Stops at once and drops what hasn't played: every open playback finishes as "cleared". */
  clear: () => void;
};

// ── Separate parts: one plug each ───

/** What a part of its own also reports. */
export type PartListeners = {
  /**
   * This part's connection closed and won't come back (it has done its own retries).
   * `reason`: what closed, in words, for the log.
   */
  closed: (reason: string) => void;
};

/** Who hears a hearing plug. */
export type HearingPartListeners = HearingListeners &
  PartListeners & {
    /** The student's words so far in the turn they are speaking; it comes again as they go on. */
    heardSoFar: (text: string) => void;
  };

/** A hearing plug: the hearing, and its own events. */
export type HearingPart = Hearing & {
  /** Sets who gets the events (one set of listeners at a time); returns what removes them. */
  listen: (listeners: HearingPartListeners) => () => void;
};

/** A voice plug: the voice, and its own events. Being cut off isn't one: whoever composes the parts raises that. */
export type VoicePart = Voice & {
  /** Sets who gets the events (one set of listeners at a time); returns what removes them. */
  listen: (listeners: PartListeners) => () => void;
};

/** A face plug: the face, and its own events. */
export type FacePart = Face & {
  /** Sets who gets the events (one set of listeners at a time); returns what removes them. */
  listen: (listeners: FaceListeners) => () => void;
  /** Set by a face that plays the voice itself (its lips in step with it); with none, the speakers play it. */
  audioSink?: AudioSink;
};

/** The three plugs a composed call I/O is made of. */
export type CallIOParts = {
  hearing: HearingPart;
  voice: VoicePart;
  face: FacePart;
};
