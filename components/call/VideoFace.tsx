/**
 * VideoFace.tsx
 * What the live call's video frame shows when its face is an avatar streamed into a room
 * (the tester-only "split-face" provider, lib/call-io-provider.ts): a video element for
 * the avatar and an audio element for its voice, with the persona's initials behind until
 * the video plays. It takes the Avatar's place in the Tempo call sessions
 * (DiscoveryCallSession, ObjectionHandlingCallSession) and offers the same handle
 * (AvatarRef) plus its two media elements, which the face plug (lib/call-io-atmee.ts)
 * attaches the avatar's tracks to. It connects nothing itself, so
 * hooks/useTempoCallSession.ts starts the call the way it does with the Avatar.
 */

"use client";

import { forwardRef, useImperativeHandle, useRef, useState } from "react";
import {
  CALL_PERSONA_VIDEO_CLASS,
  CALL_PERSONA_VIDEO_FRAME_CLASS,
  CALL_PERSONA_VIDEO_GRADIENT_CLASS,
} from "@/components/call/CallLayout";
import type { FaceMediaElements, VideoFaceRef } from "@/lib/call-io-atmee";
import type { AvatarRef } from "@/types";

type VideoFaceProps = {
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
 * The call screen's face when the avatar arrives as a room's video and audio tracks.
 */
export const VideoFace = forwardRef<AvatarRef, VideoFaceProps>(function VideoFace({ personaName }, ref) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isVideoPlaying, setIsVideoPlaying] = useState(false);

  // Nothing to connect here: the handle is ready as soon as the elements are on the page.
  useImperativeHandle(
    ref,
    (): VideoFaceRef => ({
      startSession: async (): Promise<boolean> => true,
      waitForMediaElements: async (): Promise<boolean> => videoRef.current !== null && audioRef.current !== null,
      // Browsers want playback started inside a user gesture: the Join click reaches here.
      resumeAudioContext: (): void => {
        void videoRef.current?.play().catch((): void => undefined);
        void audioRef.current?.play().catch((): void => undefined);
      },
      stopSpeaking: (): void => undefined,
      isReady: (): boolean => true,
      waitUntilReady: async (): Promise<boolean> => true,
      mediaElements: (): FaceMediaElements => ({ video: videoRef.current, audio: audioRef.current }),
    }),
    []
  );

  return (
    <div className="absolute inset-0 bg-call-background">
      {/* Behind the video until it plays. */}
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-4">
        <div className="flex h-32 w-32 items-center justify-center rounded-full bg-white/10 text-4xl font-bold text-white">
          {initialsOf(personaName)}
        </div>
        <p className="text-lg font-semibold text-white">{personaName}</p>
      </div>
      <div className={`${CALL_PERSONA_VIDEO_FRAME_CLASS} ${isVideoPlaying ? "" : "opacity-0"}`}>
        <video
          ref={videoRef}
          className={CALL_PERSONA_VIDEO_CLASS}
          autoPlay
          playsInline
          muted
          onPlaying={(): void => setIsVideoPlaying(true)}
          onEmptied={(): void => setIsVideoPlaying(false)}
        />
        <div className={CALL_PERSONA_VIDEO_GRADIENT_CLASS} aria-hidden />
      </div>
      {/* The avatar's own voice: the sound in step with its lips. */}
      <audio ref={audioRef} autoPlay />
    </div>
  );
});

VideoFace.displayName = "VideoFace";
