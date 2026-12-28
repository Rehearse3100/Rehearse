/**
 * DiscoveryStage.tsx
 * Stage 2 of the Tempo simulation — Discovery audio call with Dana Reyes.
 * Flow: pre-call OPC prep → lobby (DiscoveryLobby) → active audio call → auto-submit.
 * The microphone is enabled by the student in the lobby and handed to the call
 * session, so no device indicator turns on automatically. After the call, the
 * Presentation handoff pop-up opens once the stage is saved; after a crisis ending the
 * 988 notice comes first (lib/tempo-post-call.ts).
 * Only used in the Tempo/Default simulation (Rehearse Essentials class).
 */

"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { HandoffModal } from "@/components/tempo/HandoffModal";
import { ReferenceLibraryDrawer } from "@/components/tempo/ReferenceLibraryDrawer";
import { TempoReferenceLibrary } from "@/components/tempo/TempoReferenceLibrary";
import { TempoTestBypassBanner } from "@/components/tempo/TempoTestBypassBanner";
import { DiscoveryCallSession } from "@/components/tempo/stages/DiscoveryCallSession";
import { DiscoveryLobby, type DiscoveryJoinStreams } from "@/components/tempo/stages/DiscoveryLobby";
import { DiscoveryPreCallPrep } from "@/components/tempo/stages/DiscoveryPreCallPrep";
import { DiscoveryStageLayout } from "@/components/tempo/stages/DiscoveryStageLayout";
import { DiscoveryTopBar } from "@/components/tempo/stages/DiscoveryTopBar";
import { resumePlaybackContext } from "@/lib/audio-playback";
import { completeStage } from "@/lib/attempt-actions";
import type { CallSessionEndReason } from "@/lib/call-config";
import { wakeCallIO, type CallIOProvider } from "@/lib/call-io-provider";
import {
  canBeginDiscoveryCall,
  clearDiscoveryPrepFromStorage,
  loadDiscoveryPrepFromStorage,
  saveDiscoveryPrepToStorage,
  type DiscoveryPhase,
  type DiscoveryPreCallPrep as DiscoveryPreCallPrepForm,
  type DiscoveryTranscriptEntry,
} from "@/lib/tempo-discovery";
import { INITIAL_POST_CALL_STATE, reducePostCall } from "@/lib/tempo-post-call";
import {
  TEMPO_HANDOFF_STAGE_META,
} from "@/lib/tempo-prospecting";
import type { ReferenceLibraryData } from "@/lib/tempo-reference-library";
import {
  applyDiscoveryPrepAutofill,
  stripDiscoveryPrepTestAutofill,
} from "@/lib/tempo-test-bypass-client";

type DiscoveryStageProps = {
  attemptId: string;
  simulationId: string;
  classId: string;
  simulationTitle: string;
  /** Built by the server page for the shared Reference Library drawer. */
  referenceLibrary: ReferenceLibraryData;
  /** Show the manager handoff on mount (student has not clicked Begin Stage 2 yet). */
  initialShowHandoff?: boolean;
  /** Skip restoring local prep (Test → Discovery jumps). */
  resetStoredPrep?: boolean;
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
 * Tempo Discovery — OPC prep gate, lobby, audio call, then auto-complete on call end.
 */
export function DiscoveryStage({
  attemptId,
  simulationId,
  classId,
  simulationTitle,
  referenceLibrary,
  initialShowHandoff = false,
  resetStoredPrep = false,
  testBypass = false,
  callIOProvider,
  handoffMessage,
  nextHandoffMessage,
}: DiscoveryStageProps): React.ReactElement {
  const [phase, setPhase] = useState<DiscoveryPhase>("prep");
  const [prepForm, setPrepForm] = useState<DiscoveryPreCallPrepForm>(() => ({
    openQuestions: ["", "", ""],
    anticipatedProbe: "",
    anticipatedConfirm: "",
  }));
  const [prepReady, setPrepReady] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [callSeconds, setCallSeconds] = useState(0);
  const [referenceLibraryOpen, setReferenceLibraryOpen] = useState(false);
  const [transcript, setTranscript] = useState<DiscoveryTranscriptEntry[]>([]);
  const [audioStream, setAudioStream] = useState<MediaStream | null>(null);
  const [videoStream, setVideoStream] = useState<MediaStream | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showHandoff, setShowHandoff] = useState(initialShowHandoff);
  /** After the call: the crisis notice and the Presentation handoff pop-up. */
  const [postCall, dispatchPostCall] = useReducer(reducePostCall, INITIAL_POST_CALL_STATE);

  const submittingRef = useRef(false);
  const prepFormRef = useRef(prepForm);

  const discoveryMeta = TEMPO_HANDOFF_STAGE_META.discovery;
  const presentationMeta = TEMPO_HANDOFF_STAGE_META.presentation;
  const isPrepNextEnabled = canBeginDiscoveryCall(prepForm, testBypass);

  useEffect(() => {
    let nextForm: DiscoveryPreCallPrepForm = {
      openQuestions: ["", "", ""],
      anticipatedProbe: "",
      anticipatedConfirm: "",
    };

    if (resetStoredPrep) {
      clearDiscoveryPrepFromStorage(attemptId);
    } else {
      const stored = loadDiscoveryPrepFromStorage(attemptId);
      if (stored) {
        nextForm = stored.form;
      }
    }

    if (testBypass) {
      nextForm = applyDiscoveryPrepAutofill(nextForm);
    } else {
      nextForm = stripDiscoveryPrepTestAutofill(nextForm);
    }

    setPrepForm(nextForm);
    prepFormRef.current = nextForm;
    saveDiscoveryPrepToStorage(attemptId, nextForm, false);
    // Always land on the prep form when entering Discovery (restore draft fields).
    setPhase("prep");
    setPrepReady(true);
  }, [attemptId, resetStoredPrep, testBypass]);

  // The lobby is showing: a call I/O that needs time to get ready (an avatar waking up)
  // starts on it now. The live call's own provider has nothing to do here.
  useEffect(() => {
    if (phase === "lobby") {
      wakeCallIO(callIOProvider, { attemptId, stage: "discovery" });
    }
  }, [phase, callIOProvider, attemptId]);

  const handlePrepChange = useCallback(
    (next: DiscoveryPreCallPrepForm): void => {
      setPrepForm(next);
      prepFormRef.current = next;
      saveDiscoveryPrepToStorage(attemptId, next, false);
    },
    [attemptId]
  );

  const handlePrepBegin = useCallback((): void => {
    let next = prepFormRef.current;
    if (testBypass) {
      next = applyDiscoveryPrepAutofill(next);
      setPrepForm(next);
      prepFormRef.current = next;
    }
    saveDiscoveryPrepToStorage(attemptId, next, true);
    setPhase("lobby");
  }, [attemptId, testBypass]);

  const handleJoinCall = useCallback((streams: DiscoveryJoinStreams): void => {
    setConnectError("");
    setCallSeconds(0);
    setTranscript([]);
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
    setAudioStream(null);
    setVideoStream(null);
    setPhase("lobby");
  }, []);

  const handleCallEnded = useCallback(
    async (
      transcriptText: string,
      seconds: number,
      entries: DiscoveryTranscriptEntry[],
      endReason: CallSessionEndReason
    ): Promise<void> => {
      if (submittingRef.current) {
        return;
      }
      submittingRef.current = true;

      setCallSeconds(seconds);
      dispatchPostCall({ type: "callEnded", endReason });
      setTranscript(entries);
      setAudioStream(null);
      setVideoStream(null);
      setPhase("summary");
      setIsSubmitting(true);

      try {
        const prep = prepFormRef.current;
        const payload = JSON.stringify({
          callDurationSeconds: seconds,
          endReason,
          transcript: transcriptText,
          transcriptEntries: entries,
          preCallPrep: {
            openQuestions: prep.openQuestions.filter((q) => q.trim().length > 0),
            anticipatedProbe: prep.anticipatedProbe,
            anticipatedConfirm: prep.anticipatedConfirm,
          },
        });

        await completeStage(attemptId, "discovery", 0, "Submitted — scoring coming soon", payload);
        // Opens the handoff pop-up, unless the crisis notice is showing (it comes first).
        dispatchPostCall({ type: "saved" });
      } finally {
        setIsSubmitting(false);
        submittingRef.current = false;
      }
    },
    [attemptId]
  );

  const handlePresentationBegin = (): void => {
    window.location.assign(
      `/student/simulation/${simulationId}?classId=${classId}&attempt=${attemptId}`
    );
  };

  const handleSkipCall = useCallback((): void => {
    void handleCallEnded("[TEST] Skipped discovery call", 0, [], "student");
  }, [handleCallEnded]);

  return (
    <>
      <TempoTestBypassBanner testBypass={testBypass} />
      <DiscoveryTopBar
        attemptId={attemptId}
        simulationId={simulationId}
        classId={classId}
        simulationTitle={simulationTitle}
        onOpenHandoff={() => setShowHandoff(true)}
        onOpenReferenceLibrary={() => setReferenceLibraryOpen(true)}
        isReferenceLibraryOpen={referenceLibraryOpen}
      />

      {!prepReady ? (
        <div className="fixed inset-x-0 bottom-0 top-16 z-[45] flex items-center justify-center bg-surface">
          <p className="text-on-surface-variant font-body-md">Loading your plan...</p>
        </div>
      ) : (
        <ErrorBoundary stageName="discovery">
          <DiscoveryStageLayout
            phase={phase}
            callSeconds={callSeconds}
            isCrisisNoticeOpen={postCall.isCrisisNoticeOpen}
            onDismissCrisisNotice={() => dispatchPostCall({ type: "crisisNoticeDismissed" })}
            transcript={transcript}
            testBypass={testBypass}
            lobbySlot={
              phase === "prep" ? (
                <DiscoveryPreCallPrep
                  key="discovery-prep"
                  form={prepForm}
                  onChange={handlePrepChange}
                />
              ) : (
                <DiscoveryLobby
                  key="discovery-lobby"
                  connectError={connectError}
                  onJoin={handleJoinCall}
                  testBypass={testBypass}
                  onSkipCall={handleSkipCall}
                />
              )
            }
            callSlot={
              (phase === "connecting" || phase === "active") && audioStream ? (
                <DiscoveryCallSession
                  attemptId={attemptId}
                  callIOProvider={callIOProvider}
                  audioStream={audioStream}
                  videoStream={videoStream}
                  onActive={handleCallActive}
                  onError={handleCallError}
                  onTranscriptChange={setTranscript}
                  onSecondsChange={setCallSeconds}
                  onEnded={(text, seconds, entries, endReason) => {
                    void handleCallEnded(text, seconds, entries, endReason);
                  }}
                />
              ) : null
            }
            isPrepNextEnabled={isPrepNextEnabled}
            onPrepNext={handlePrepBegin}
            isSubmitting={isSubmitting}
            nextStageName={presentationMeta.stageName}
            onContinueAfterCall={() => dispatchPostCall({ type: "submitted" })}
          />
        </ErrorBoundary>
      )}

      {postCall.isHandoffOpen && (
        <HandoffModal
          stageNumber={presentationMeta.stageNumber}
          stageName={presentationMeta.stageName}
          stageIcon={presentationMeta.stageIcon}
          message={nextHandoffMessage}
          hasAIRestriction={presentationMeta.hasAIRestriction}
          onBegin={handlePresentationBegin}
          onDismiss={() => dispatchPostCall({ type: "handoffDismissed" })}
          testBypass={testBypass}
        />
      )}

      {showHandoff && !postCall.isHandoffOpen && (
        <HandoffModal
          stageNumber={discoveryMeta.stageNumber}
          stageName={discoveryMeta.stageName}
          stageIcon={discoveryMeta.stageIcon}
          message={handoffMessage}
          hasAIRestriction={discoveryMeta.hasAIRestriction}
          onBegin={() => {
            setShowHandoff(false);
            void fetch("/api/student/discovery-handoff", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ attemptId }),
            }).catch(() => undefined);
          }}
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
