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
 * A tester's voice-only call (callIOProvider "split", the server page's choice) has no
 * avatar: VoiceOnlyFace takes its place, and no Anam session is created.
 */

"use client";

import { Avatar } from "@/components/Avatar";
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
    audioStream,
    videoStream,
    onActive,
    onError,
    onSecondsChange,
    onTranscriptChange,
    onEnded,
  });

  return (
    <TempoCallSessionShell
      {...call.shell}
      connectingMessage="Connecting to Dana Reyes…"
      personaName={PERSONA_NAME}
      personaRole="Director of Operations"
      avatar={
        callIOProvider === "split" ? (
          <VoiceOnlyFace ref={call.avatarRef} personaName={PERSONA_NAME} />
        ) : (
          <Avatar ref={call.avatarRef} />
        )
      }
    />
  );
}
