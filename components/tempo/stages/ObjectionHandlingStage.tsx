/**
 * ObjectionHandlingStage.tsx
 * Stage 4 of the Tempo simulation — live Anam video call with Dr. Saul Kim.
 * Flow: pre-call lobby → active video call → auto-submit (no post-call form).
 * Join asks for a place in the waiting line for live calls first (hooks/useCallPlace.ts):
 * the call starts when the student has one, and until then the waiting screen
 * (CallWaitingRoom) shows in the lobby's place. The place is given back when the call
 * ends or fails.
 * Objection tracker is live in-call feedback derived from the transcript.
 * After the call, the Negotiation handoff pop-up opens once the stage is saved; after a
 * crisis ending the 988 notice comes first (lib/tempo-post-call.ts).
 * Only used in the Tempo/Default simulation.
 */

"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { CallWaitingRoom } from "@/components/call/CallWaitingRoom";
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
import { useCallPlace } from "@/hooks/useCallPlace";
import { resumePlaybackContext } from "@/lib/audio-playback";
import { completeStage } from "@/lib/attempt-actions";
import type { CallSessionEndReason } from "@/lib/call-config";
import type { CallIOProvider } from "@/lib/call-io-provider";
import { CALL_PLACE_FAILED_MESSAGE, isInCallLine } from "@/lib/call-place";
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

  /** The student's place in the waiting line for live calls. */
  const place = useCallPlace({ attemptId, stage: "objections" });
  const { join: joinCallLine, leave: leaveCallLine } = place;
  const placeStatus = place.view.status;
  /** The server's own sentence when it refused the Join (one too many in a short time). */
  const placeRefusal = place.view.status === "failed" ? place.view.message : undefined;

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
    // The call starts once the waiting line gives this student a place (the effect below).
    joinCallLine();
  }, [joinCallLine]);

  /** Out of the line and back to the lobby: the place goes back and the lobby's streams stop. */
  const handleLeaveCallLine = useCallback((): void => {
    leaveCallLine();
    setAudioStream((prev) => {
      prev?.getTracks().forEach((t) => t.stop());
      return null;
    });
    setVideoStream((prev) => {
      prev?.getTracks().forEach((t) => t.stop());
      return null;
    });
  }, [leaveCallLine]);

  // The waiting line answered. A place: the call starts, as it did at Join before. The
  // first check failed: back to the lobby with the message (the server's own, if it sent one).
  useEffect(() => {
    if (phase !== "lobby") {
      return;
    }
    if (placeStatus === "active" && audioStream) {
      setPhase("connecting");
    } else if (placeStatus === "failed") {
      handleLeaveCallLine();
      setConnectError(placeRefusal ?? CALL_PLACE_FAILED_MESSAGE);
    }
  }, [phase, placeStatus, placeRefusal, audioStream, handleLeaveCallLine]);

  const handleCallActive = useCallback((): void => {
    // Only a call that is still connecting becomes active (not one already sent back to the lobby).
    setPhase((current) => (current === "connecting" ? "active" : current));
  }, []);

  const handleCallError = useCallback((message: string): void => {
    leaveCallLine();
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
  }, [leaveCallLine]);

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

      // The call is over: its place in the waiting line goes to the next student.
      leaveCallLine();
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
    [attemptId, leaveCallLine]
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
            isInCallLine(place.view) ? (
              <CallWaitingRoom view={place.view} onLeave={handleLeaveCallLine} />
            ) : (
              <ObjectionHandlingLobby
                connectError={connectError}
                onJoin={handleJoinCall}
                testBypass={testBypass}
                onSkipCall={handleSkipCall}
              />
            )
          }
          callSlot={
            (phase === "connecting" || phase === "active") && audioStream ? (
                <ObjectionHandlingCallSession
                  attemptId={attemptId}
                  callIOProvider={callIOProvider}
                  isPlaceLost={placeStatus === "lost"}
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
