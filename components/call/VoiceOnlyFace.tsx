/**
 * VoiceOnlyFace.tsx
 * What the live call's video frame shows when its call I/O has no avatar (the tester-only
 * "split" provider, lib/call-io-provider.ts): the persona's initials, name and a
 * "Voice only (test)" note. It takes the Avatar's place in the Tempo call sessions
 * (DiscoveryCallSession, ObjectionHandlingCallSession) and offers the same handle
 * (AvatarRef) with nothing to connect, so hooks/useTempoCallSession.ts starts the call the
 * way it does with an avatar. The sound itself comes from the call I/O
 * (lib/call-io-voice-only.ts), not from here.
 */

"use client";

import { forwardRef, useImperativeHandle } from "react";
import type { AvatarRef } from "@/types";

type VoiceOnlyFaceProps = {
  /** The persona on the call, e.g. "Dana Reyes". */
  personaName: string;
};

/** The first letters of the name's first and last words. */
function initialsOf(name: string): string {
  const words = name.split(/\s+/).filter(Boolean);
  const first = words[0]?.[0] ?? "";
  const last = words.length > 1 ? (words[words.length - 1]?.[0] ?? "") : "";
  return `${first}${last}`.toUpperCase();
}

/**
 * The call screen's stand-in for the avatar on a voice-only call.
 */
export const VoiceOnlyFace = forwardRef<AvatarRef, VoiceOnlyFaceProps>(function VoiceOnlyFace(
  { personaName },
  ref
) {
  // Nothing to connect: the handle is ready as soon as this is on the page.
  useImperativeHandle(
    ref,
    (): AvatarRef => ({
      startSession: async (): Promise<boolean> => true,
      waitForMediaElements: async (): Promise<boolean> => true,
      resumeAudioContext: (): void => undefined,
      stopSpeaking: (): void => undefined,
      isReady: (): boolean => true,
      waitUntilReady: async (): Promise<boolean> => true,
    }),
    []
  );

  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-call-background">
      <div className="flex h-32 w-32 items-center justify-center rounded-full bg-white/10 text-4xl font-bold text-white">
        {initialsOf(personaName)}
      </div>
      <p className="text-lg font-semibold text-white">{personaName}</p>
      <p className="text-xs uppercase tracking-widest text-white/50">Voice only (test)</p>
    </div>
  );
});

VoiceOnlyFace.displayName = "VoiceOnlyFace";
