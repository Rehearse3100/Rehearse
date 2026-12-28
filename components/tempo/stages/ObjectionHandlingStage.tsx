/**
 * ObjectionHandlingStage.tsx
 * Stage 4 of the Tempo simulation — live Anam video call with Dr. Saul Kim.
 * Flow: pre-call lobby → active video call → auto-submit (no post-call form).
 * Objection tracker is live in-call feedback derived from the transcript.
 * After the call, the Negotiation handoff pop-up opens once the stage is saved; after a
 * crisis ending the 988 notice comes first (lib/tempo-post-call.ts).
 * Only used in the Tempo/Default simulation.
 */

"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { HandoffModal } from "@/components/tempo/HandoffModal";
import { ReferenceLibraryDrawer } from "@/components/tempo/ReferenceLibraryDrawer";
import { TempoReferenceLibrary } from "@/components/tempo/TempoReferenceLibrary";
import { TempoTestBypassBanner } from "@/components/tempo/TempoTestBypassBanner";
import {
  ObjectionHandlingCallSession,
} from "@/components/tempo/stages/ObjectionHandlingCallSession";
import {
  ObjectionHandlingLobby,
  type ObjectionJoinStreams,
} from "@/components/tempo/stages/ObjectionHandlingLobby";
import { ObjectionHandlingStageLayout } from "@/components/tempo/stages/ObjectionHandlingStageLayout";
import { ObjectionHandlingTopBar } from "@/components/tempo/stages/ObjectionHandlingTopBar";
import { resumePlaybackContext } from "@/lib/audio-playback";
import { completeStage } from "@/lib/attempt-actions";
import type { CallSessionEndReason } from "@/lib/call-config";
import { wakeCallIO, type CallIOProvider } from "@/lib/call-io-provider";
import {
  EMPTY_TRACKER,
  type ObjectionHandlingPhase,
  type ObjectionTracker,
  type ObjectionTranscriptEntry,
} from "@/lib/tempo-objections";
import { INITIAL_POST_CALL_STATE, reducePostCall } from "@/lib/tempo-post-call";
import {
  TEMPO_HANDOFF_STAGE_META,
} from "@/lib/tempo-prospecting";
import type { ReferenceLibraryData } from "@/lib/tempo-reference-library";

type ObjectionHandlingStageProps = {
  attemptId: string;
  simulationId: string;
  classId: string;
  simulationTitle: string;
  /** Built by the server page for the shared Reference Library drawer. */
  referenceLibrary: ReferenceLibraryData;
  /** Server page boolean from TEMPO_TEST_BYPASS_GATES — never from client env. */
  testBypass?: boolean;
  /** Which call I/O the live call runs on: the server page's choice (testers only), passed down to the call. */
  callIOProvider?: CallIOProvider;
  /** This stage's manager handoff (from the server page; the messages are server only, lib/server/tempo-handoffs.ts). */
  handoffMessage: string;
  /** The next stage's brief, shown in the end-of-stage handoff (from the server page). */
  nextHandoffMessage: string;
};

/**
 * Tempo Objection Handling — lobby, video call, then auto-complete on call end.
 */
export function ObjectionHandlingStage({
  attemptId,
  simulationId,
  classId,
  simulationTitle,
  referenceLibrary,
  testBypass = false,
  callIOProvider,
  handoffMessage,
  nextHandoffMessage,
}: ObjectionHandlingStageProps): React.ReactElement {
  const [phase, setPhase] = useState<ObjectionHandlingPhase>("lobby");
  const [connectError, setConnectError] = useState("");
  const [callSeconds, setCallSeconds] = useState(0);
  const [transcript, setTranscript] = useState<ObjectionTranscriptEntry[]>([]);
  const [objectionTracker, setObjectionTracker] = useState<ObjectionTracker>(EMPTY_TRACKER);
  const [audioStream, setAudioStream] = useState<MediaStream | null>(null);
  const [videoStream, setVideoStream] = useState<MediaStream | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showHandoff, setShowHandoff] = useState(false);
  /** After the call: the crisis notice and the Negotiation handoff pop-up. */
  const [postCall, dispatchPostCall] = useReducer(reducePostCall, INITIAL_POST_CALL_STATE);
  const [referenceLibraryOpen, setReferenceLibraryOpen] = useState(false);

  const submittingRef = useRef(false);

  // The lobby is showing: a call I/O that needs time to get ready (an avatar waking up)
  // starts on it now. The live call's own provider has nothing to do here.
  useEffect(() => {
    if (phase === "lobby") {
      wakeCallIO(callIOProvider, { attemptId, stage: "objections" });
    }
  }, [phase, callIOProvider, attemptId]);

  const objectionsMeta = TEMPO_HANDOFF_STAGE_META.objections;
  const negotiationMeta = TEMPO_HANDOFF_STAGE_META.negotiation;

  const handleJoinCall = useCallback((streams: ObjectionJoinStreams): void => {
    setConnectError("");
    setCallSeconds(0);
    setTranscript([]);
    setObjectionTracker(EMPTY_TRACKER);
    setAudioStream(streams.audioStream);
    setVideoStream(streams.videoStream);
    void resumePlaybackContext();
    setPhase("connecting");
  }, []);

  const handleCallActive = useCallback((): void => {
    setPhase("active");
  }, []);

  const handleCallError = useCallback((message: string): void => {
    setConnectError(message);
    setAudioStream((prev) => {
      prev?.getTracks().forEach((t) => t.stop());
      return null;
    });
    setVideoStream((prev) => {
      prev?.getTracks().forEach((t) => t.stop());
      return null;
    });
    setPhase("lobby");
  }, []);

  const handleCallEnded = useCallback(
    async (
      transcriptText: string,
      seconds: number,
      entries: ObjectionTranscriptEntry[],
      tracker: ObjectionTracker,
      endReason: CallSessionEndReason
    ): Promise<void> => {
      if (submittingRef.current) {
        return;
      }
      submittingRef.current = true;

      setCallSeconds(seconds);
      dispatchPostCall({ type: "callEnded", endReason });
      setTranscript(entries);
      setObjectionTracker(tracker);
      setAudioStream(null);
      setVideoStream(null);
      setPhase("summary");
      setIsSubmitting(true);

      try {
        const payload = JSON.stringify({
          callDurationSeconds: seconds,
          endReason,
          transcript: transcriptText,
          transcriptEntries: entries,
          objectionTracker: tracker,
        });

        await completeStage(attemptId, "objections", 0, "Submitted — scoring coming soon", payload);
        // Opens the handoff pop-up, unless the crisis notice is showing (it comes first).
        dispatchPostCall({ type: "saved" });
      } finally {
        setIsSubmitting(false);
        submittingRef.current = false;
      }
    },
    [attemptId]
  );

  const handleNegotiationBegin = (): void => {
    window.location.assign(
      `/student/simulation/${simulationId}?classId=${classId}&attempt=${attemptId}`
    );
  };

  const handleSkipCall = useCallback((): void => {
    void handleCallEnded("[TEST] Skipped objections call", 0, [], EMPTY_TRACKER, "student");
  }, [handleCallEnded]);

  return (
    <>
      <TempoTestBypassBanner testBypass={testBypass} />
      <ObjectionHandlingTopBar
        attemptId={attemptId}
        simulationId={simulationId}
        classId={classId}
        simulationTitle={simulationTitle}
        onOpenHandoff={() => setShowHandoff(true)}
        onOpenReferenceLibrary={() => setReferenceLibraryOpen(true)}
        isReferenceLibraryOpen={referenceLibraryOpen}
      />

      <ErrorBoundary stageName="objections">
        <ObjectionHandlingStageLayout
          phase={phase}
          callSeconds={callSeconds}
          isCrisisNoticeOpen={postCall.isCrisisNoticeOpen}
          onDismissCrisisNotice={() => dispatchPostCall({ type: "crisisNoticeDismissed" })}
          transcript={transcript}
          objectionTracker={objectionTracker}
          testBypass={testBypass}
          lobbySlot={
            <ObjectionHandlingLobby
              connectError={connectError}
              onJoin={handleJoinCall}
              testBypass={testBypass}
              onSkipCall={handleSkipCall}
            />
          }
          callSlot={
            (phase === "connecting" || phase === "active") && audioStream ? (
                <ObjectionHandlingCallSession
                  attemptId={attemptId}
                  callIOProvider={callIOProvider}
                  audioStream={audioStream}
                videoStream={videoStream}
                onActive={handleCallActive}
                onError={handleCallError}
                onTranscriptChange={setTranscript}
                onTrackerChange={setObjectionTracker}
                onSecondsChange={setCallSeconds}
                onEnded={(text, seconds, entries, tracker, endReason) => {
                  void handleCallEnded(text, seconds, entries, tracker, endReason);
                }}
              />
            ) : null
          }
          isSubmitting={isSubmitting}
          nextStageName={negotiationMeta.stageName}
          onContinueAfterCall={() => dispatchPostCall({ type: "submitted" })}
        />
      </ErrorBoundary>

      {postCall.isHandoffOpen && (
        <HandoffModal
          stageNumber={negotiationMeta.stageNumber}
          stageName={negotiationMeta.stageName}
          stageIcon={negotiationMeta.stageIcon}
          message={nextHandoffMessage}
          hasAIRestriction={negotiationMeta.hasAIRestriction}
          onBegin={handleNegotiationBegin}
          onDismiss={() => dispatchPostCall({ type: "handoffDismissed" })}
          testBypass={testBypass}
        />
      )}

      {showHandoff && !postCall.isHandoffOpen && (
        <HandoffModal
          stageNumber={objectionsMeta.stageNumber}
          stageName={objectionsMeta.stageName}
          stageIcon={objectionsMeta.stageIcon}
          message={handoffMessage}
          hasAIRestriction={objectionsMeta.hasAIRestriction}
          onBegin={() => setShowHandoff(false)}
          onDismiss={() => setShowHandoff(false)}
          testBypass={testBypass}
        />
      )}

      <ReferenceLibraryDrawer
        open={referenceLibraryOpen}
        onClose={() => setReferenceLibraryOpen(false)}
        testBypass={testBypass}
      >
        <TempoReferenceLibrary attemptId={attemptId} data={referenceLibrary} />
      </ReferenceLibraryDrawer>
    </>
  );
}
