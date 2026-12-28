/**
 * ObjectionHandlingCallSession.tsx
 * Anam video call for Tempo Stage 4 with Dr. Saul Kim, in the in-call shell it shares
 * with Discovery (TempoCallSessionShell: video frame, PiP, speaking rings, control bar).
 * The call itself (connect on the lobby's microphone stream, Dr. Kim's lines from the
 * shared call brain, the clock, mute and camera, the end) is hooks/useTempoCallSession.ts;
 * this session adds the objection tracker, derived from the transcript live and at the
 * end. The call ends with the brain's endReason, or "student" from the end-call button.
 *
 * A tester's call on the separate plugs (the server page's choice) creates no Anam
 * session: VoiceOnlyFace takes the Avatar's place for the voice-only call (callIOProvider
 * "split"), and VideoFace, which shows the avatar streamed into a room, for "split-face".
 */

"use client";

import { useCallback } from "react";
import { Avatar } from "@/components/Avatar";
import { VideoFace } from "@/components/call/VideoFace";
import { VoiceOnlyFace } from "@/components/call/VoiceOnlyFace";
import { TempoCallSessionShell } from "@/components/tempo/stages/TempoCallSessionShell";
import { useTempoCallSession } from "@/hooks/useTempoCallSession";
import type { CallSessionEndReason } from "@/lib/call-config";
import type { CallIOProvider } from "@/lib/call-io-provider";
import {
  deriveObjectionTracker,
  type ObjectionTracker,
  type ObjectionTranscriptEntry,
} from "@/lib/tempo-objections";

const PERSONA_NAME = "Dr. Saul Kim";

type ObjectionHandlingCallSessionProps = {
  attemptId: string;
  /** Which call I/O runs (the server page's choice, testers only); the live call's own when absent. */
  callIOProvider?: CallIOProvider;
  /** The student's place in the waiting line is gone: the call ends as a lost connection does. */
  isPlaceLost?: boolean;
  audioStream: MediaStream;
  videoStream: MediaStream | null;
  onActive: () => void;
  onError: (message: string) => void;
  onTranscriptChange: (entries: ObjectionTranscriptEntry[]) => void;
  onTrackerChange: (tracker: ObjectionTracker) => void;
  onSecondsChange: (seconds: number) => void;
  onEnded: (
    transcriptText: string,
    seconds: number,
    entries: ObjectionTranscriptEntry[],
    tracker: ObjectionTracker,
    endReason: CallSessionEndReason
  ) => void;
};

/**
 * Mounts Anam voice session with visible video avatar and student PiP.
 */
export function ObjectionHandlingCallSession({
  attemptId,
  callIOProvider,
  isPlaceLost,
  audioStream,
  videoStream,
  onActive,
  onError,
  onTranscriptChange,
  onTrackerChange,
  onSecondsChange,
  onEnded,
}: ObjectionHandlingCallSessionProps): React.ReactElement {
  // ── Live transcript + objection tracker ───
  const handleTranscriptChange = useCallback(
    (entries: ObjectionTranscriptEntry[]): void => {
      onTranscriptChange(entries);
      onTrackerChange(deriveObjectionTracker(entries));
    },
    [onTranscriptChange, onTrackerChange]
  );

  const handleEnded = useCallback(
    (
      transcriptText: string,
      seconds: number,
      entries: ObjectionTranscriptEntry[],
      endReason: CallSessionEndReason
    ): void => {
      onEnded(transcriptText, seconds, entries, deriveObjectionTracker(entries), endReason);
    },
    [onEnded]
  );

  const call = useTempoCallSession({
    persona: "tempo_objections",
    anamStage: "objections",
    personaRole: "drKim",
    connectErrorMessage: "Could not connect to Dr. Kim. Reload and try again.",
    attemptId,
    callIOProvider,
    isPlaceLost,
    audioStream,
    videoStream,
    onActive,
    onError,
    onSecondsChange,
    onTranscriptChange: handleTranscriptChange,
    onEnded: handleEnded,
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
          ? "Connecting to Dr. Saul Kim… The avatar can take a minute to wake up."
          : "Connecting to Dr. Saul Kim…"
      }
      personaName={PERSONA_NAME}
      personaRole="Founder & Owner"
      avatar={face}
    />
  );
}
