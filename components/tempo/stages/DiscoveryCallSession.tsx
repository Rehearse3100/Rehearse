/**
 * DiscoveryCallSession.tsx
 * Anam video call for Tempo Stage 2 Discovery with Dana Reyes, in the in-call shell it
 * shares with Objection Handling (TempoCallSessionShell: video frame, PiP, speaking
 * rings, control bar). The call itself (connect on the microphone stream the student
 * enabled in the lobby, Dana's lines from the shared call brain, the clock, mute and
 * camera, the end) is hooks/useTempoCallSession.ts; the call ends with the brain's
 * endReason, or "student" from the end-call button.
 *
 * Avatar must stay mounted for the whole call (no remount on connect) — remounting
 * tears down the Anam WebRTC session and silences Dana.
 *
 * A tester's call on the separate plugs (the server page's choice) creates no Anam
 * session: VoiceOnlyFace takes the Avatar's place for the voice-only call (callIOProvider
 * "split"), and VideoFace, which shows the avatar streamed into a room, for "split-face".
 */

"use client";

import { Avatar } from "@/components/Avatar";
import { VideoFace } from "@/components/call/VideoFace";
import { VoiceOnlyFace } from "@/components/call/VoiceOnlyFace";
import { TempoCallSessionShell } from "@/components/tempo/stages/TempoCallSessionShell";
import { useTempoCallSession } from "@/hooks/useTempoCallSession";
import type { CallSessionEndReason } from "@/lib/call-config";
import type { CallIOProvider } from "@/lib/call-io-provider";
import type { DiscoveryTranscriptEntry } from "@/lib/tempo-discovery";

const PERSONA_NAME = "Dana Reyes";

type DiscoveryCallSessionProps = {
  attemptId: string;
  /** Which call I/O runs (the server page's choice, testers only); the live call's own when absent. */
  callIOProvider?: CallIOProvider;
  /** The student's place in the waiting line is gone: the call ends as a lost connection does. */
  isPlaceLost?: boolean;
  audioStream: MediaStream;
  videoStream?: MediaStream | null;
  onActive: () => void;
  onError: (message: string) => void;
  onTranscriptChange: (entries: DiscoveryTranscriptEntry[]) => void;
  onSecondsChange: (seconds: number) => void;
  onEnded: (
    transcriptText: string,
    seconds: number,
    entries: DiscoveryTranscriptEntry[],
    endReason: CallSessionEndReason
  ) => void;
};

/**
 * Mounts the voice session on the lobby-supplied stream and renders call UI.
 */
export function DiscoveryCallSession({
  attemptId,
  callIOProvider,
  isPlaceLost,
  audioStream,
  videoStream = null,
  onActive,
  onError,
  onTranscriptChange,
  onSecondsChange,
  onEnded,
}: DiscoveryCallSessionProps): React.ReactElement {
  const call = useTempoCallSession({
    persona: "tempo_discovery",
    anamStage: "discovery",
    personaRole: "dana",
    connectErrorMessage: "Could not connect to Dana Reyes. Reload and try again.",
    attemptId,
    callIOProvider,
    isPlaceLost,
    audioStream,
    videoStream,
    onActive,
    onError,
    onSecondsChange,
    onTranscriptChange,
    onEnded,
  });

  // The face for the call I/O in use: the streamed avatar, the voice-only tile, or Anam's Avatar.
  const face =
    callIOProvider === "split-face" ? (
      <VideoFace ref={call.avatarRef} personaName={PERSONA_NAME} />
    ) : callIOProvider === "split" ? (
      <VoiceOnlyFace ref={call.avatarRef} personaName={PERSONA_NAME} />
    ) : (
      <Avatar ref={call.avatarRef} />
    );

  return (
    <TempoCallSessionShell
      {...call.shell}
      connectingMessage={
        callIOProvider === "split-face"
          ? "Connecting to Dana Reyes… The avatar can take a minute to wake up."
          : "Connecting to Dana Reyes…"
      }
      personaName={PERSONA_NAME}
      personaRole="Director of Operations"
      avatar={face}
    />
  );
}
