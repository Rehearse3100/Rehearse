/**
 * complete-stage/route.ts
 * POST /api/student/complete-stage — saves stage score and advances attempt.
 * Uses service role because students do not have Supabase auth sessions.
 * Tempo attempts save badges as 'pending' and reply with badgesPending: true;
 * the browser then calls POST /api/student/grade-badges. Legacy attempts still
 * grade badges inline here, except Prospecting, which earns no badges outside Tempo.
 * Tempo Prospecting is scored here, on the server (lib/server/tempo-prospecting-grading.ts):
 * the ICP is graded once more if it is still pending, the opening message is graded, and
 * the Prospecting score (the weighted ICP, opening-message and target-selection marks) is
 * saved as stage_scores.score with a fixed feedback sentence; any score or feedback the
 * browser sends for it is ignored. The records and the breakdown go to attempts.stage_data
 * (icp, openingMessageReview, prospectingScore) and never into the response. Its badges
 * are decided by code from the opening-message review in the same save (badges_status
 * 'done'), with no AI badge grading; they stay 'pending' only while that review is
 * pending. Every other Tempo stage is saved as 0 with a fixed sentence until it is scored
 * on the server: the score and feedback the browser sends are ignored for Tempo.
 *
 * A stage is submitted once (docs/rate-limits-design.md): a request for a stage that
 * already has its score is answered from what is saved (the same fields as the first
 * answer), with nothing graded, written or moved, so a repeat can never replace a score;
 * a stage the attempt has not reached is 403; a second request while the first is being
 * saved is 429 and asked again by the page; and submissions are rate-limited per student
 * (429; lib/server/action-limits.ts). With the tester flag on, whose stage jumps submit
 * stages again and out of order on purpose, the first two rules are skipped.
 *
 * Only one of the attempt's simulation's own stages can be submitted: any other name is
 * 400, with the tester flag on too, before anything is graded, written or moved.
 */

import { NextResponse } from "next/server";
import { requireStudentApi } from "@/lib/api-auth";
import { readIcpNoteView } from "@/lib/icp-note";
import { stageSubject, studentSubject, takeAction } from "@/lib/server/action-limits";
import { TEMPO_PROSPECTING_SCORING } from "@/lib/server/scoring/rubrics/tempo-prospecting";
import {
  decideProspectingBadges,
  gradeTempoProspectingSubmission,
  prospectingStageScore,
  readSubmittedOpeningMessage,
  saveTempoProspectingGrades,
} from "@/lib/server/tempo-prospecting-grading";
import { getNextStage } from "@/lib/stages";
import { createServiceClient } from "@/lib/supabase/server";
import { isTempoAttempt, readJoinedSimulationTitle } from "@/lib/tempo-attempt";
import { buildTempoBadgeInputs } from "@/lib/tempo-badge-inputs";
import { detectTempoBadges } from "@/lib/tempo-badges";
import { convertLead } from "@/lib/tempo-lead-conversion";
import { TEMPO_STAGES } from "@/lib/tempo-simulation";
import { isGateBypassEnabled } from "@/lib/tempo-test-bypass";
import { STAGE_ORDER, type SimulationStage } from "@/types";

/** Tempo Prospecting's Submit waits for the AI grading (the ICP once more if pending, and the opening message). */
export const maxDuration = 60;

/** What a Tempo stage is saved with until it is scored on the server: never the browser's numbers. */
const TEMPO_UNSCORED_STAGE = { score: 0, feedback: "Submitted — scoring coming soon" } as const;
const STAGE_NOT_OPEN_ERROR = "This stage is not open on your attempt.";
const STAGE_UNKNOWN_ERROR = "Unknown stage.";

/**
 * The stages of an attempt's simulation, the only ones it can submit. Tempo's are its own
 * stage list (lib/tempo-simulation.ts). An attempt outside Tempo has no list of its own:
 * it gets the shared stage order without "results", where an attempt ends and which is
 * never submitted.
 */
function simulationStages(isTempo: boolean): readonly SimulationStage[] {
  return isTempo
    ? TEMPO_STAGES.map((definition): SimulationStage => definition.stageKey)
    : STAGE_ORDER.filter((name): boolean => name !== "results");
}

/**
 * True when `stage` comes after the stage the attempt is on (a new attempt's "lead_gen"
 * counts as Prospecting, which is submitted while the attempt still reads lead_gen).
 */
function isStageAhead(stage: SimulationStage, currentStage: unknown): boolean {
  const current = currentStage === "lead_gen" ? "prospecting" : currentStage;
  const reached = STAGE_ORDER.indexOf(current as SimulationStage);
  return reached >= 0 && STAGE_ORDER.indexOf(stage) > reached;
}

type CompleteStageBody = {
  attemptId?: string;
  stage?: SimulationStage;
  score?: number;
  feedback?: string;
  transcript?: string;
};

/** stage_scores upsert row; the grading columns are set only for Tempo stages. */
type StageScoreUpsert = {
  attempt_id: string;
  stage: SimulationStage;
  score: number;
  feedback: string;
  transcript: string;
  badges_earned: string[];
  badges_status?: "pending" | "done";
  badges_claimed_at?: null;
  badges_claim_id?: null;
};

/**
 * Upserts a stage score and updates attempt progress for the logged-in student.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const auth = await requireStudentApi();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = (await request.json()) as CompleteStageBody;
    const { attemptId, stage, score, feedback, transcript } = body;
    const clientScore = score !== undefined && feedback ? { score, feedback } : null;

    // Whether a score from the browser is needed (never for Tempo) is only known once the
    // attempt is loaded.
    if (!attemptId || !stage || transcript === undefined) {
      return NextResponse.json({ error: "Missing required fields." }, { status: 400 });
    }

    const supabase = createServiceClient();

    // Beside the attempt lookup: the stage's saved score, if it has one, and the
    // student's rate cap on submitting.
    const [{ data: attempt }, { data: savedScore, error: savedScoreError }, limit] = await Promise.all([
      supabase
        .from("attempts")
        .select("id, student_id, stage_data, class_id, simulation_id, current_stage, total_score, simulations(title)")
        .eq("id", attemptId)
        .eq("student_id", auth.session.studentId)
        .single(),
      supabase.from("stage_scores").select("badges_status").eq("attempt_id", attemptId).eq("stage", stage).maybeSingle(),
      takeAction(studentSubject(auth.session.studentId), "stage_submit"),
    ]);

    if (!attempt) {
      return NextResponse.json({ error: "Attempt not found." }, { status: 404 });
    }
    if (!limit.ok) {
      return limit.response;
    }

    // Tempo is decided from the DB row, never the request.
    const isTempo = isTempoAttempt(
      attempt.class_id,
      attempt.simulation_id,
      readJoinedSimulationTitle(attempt.simulations)
    );
    // Only the simulation's own stages can be submitted, in tester mode too. Any other
    // name is refused here, before anything is graded, written or moved.
    if (!simulationStages(isTempo).includes(stage)) {
      return NextResponse.json({ error: STAGE_UNKNOWN_ERROR }, { status: 400 });
    }

    if (savedScoreError) {
      console.error("[complete-stage] saved score lookup failed:", savedScoreError);
      return NextResponse.json({ error: "Could not save stage progress." }, { status: 500 });
    }

    // The tester flag's stage jumps submit stages again and out of order on purpose, so
    // these two rules are skipped with it on (as call-turn skips its stage check).
    if (!isGateBypassEnabled()) {
      // Once only: a stage that already has its score is answered from what is saved.
      // Nothing is graded, written or moved, so a score can never be replaced by a repeat.
      if (savedScore) {
        const totalScore = typeof attempt.total_score === "number" ? attempt.total_score : 0;
        return NextResponse.json({
          nextStage: getNextStage(stage) ?? "results",
          totalScore,
          ...(savedScore.badges_status === "pending" ? { badgesPending: true } : {}),
        });
      }
      // A stage the attempt has not reached yet is refused.
      if (isStageAhead(stage, attempt.current_stage)) {
        return NextResponse.json({ error: STAGE_NOT_OPEN_ERROR }, { status: 403 });
      }
    }

    // One save at a time per attempt and stage: a request sent while the first is still
    // being saved waits (the page asks again and then gets the stored answer above).
    const saving = await takeAction(stageSubject(attemptId, stage), "stage_saving");
    if (!saving.ok) {
      return saving.response;
    }

    let stageData = (attempt.stage_data ?? {}) as Record<string, unknown>;
    // Tempo: the score and feedback the browser sends are ignored. Until a stage is scored
    // on the server it is saved as 0 with the fixed sentence (Prospecting is scored below).
    let stageScore = isTempo ? TEMPO_UNSCORED_STAGE : clientScore;
    // Set only for Tempo stages (legacy rows keep today's six columns).
    let badgesStatus: "pending" | "done" | null = null;
    let badgesEarned: string[] = [];

    // Tempo Prospecting: graded and scored here; the browser's score is ignored.
    if (stage === "prospecting" && isTempo) {
      const grades = await gradeTempoProspectingSubmission({
        supabase,
        attemptId,
        simulationId: (attempt.simulation_id as string | null) ?? null,
        stageData,
        openingMessage: readSubmittedOpeningMessage(typeof transcript === "string" ? transcript : "", stageData),
      });
      const savedStageData = await saveTempoProspectingGrades(supabase, attemptId, grades, stageData);
      if (!savedStageData) {
        return NextResponse.json({ error: "Could not save stage progress." }, { status: 500 });
      }
      stageData = savedStageData;
      if (grades.prospectingScore.score === null) {
        console.error("[complete-stage] no Prospecting part has a mark yet; saving 0 (see stage_data.prospectingScore.missing).");
      }
      stageScore = { score: prospectingStageScore(grades.prospectingScore), feedback: TEMPO_PROSPECTING_SCORING.feedback };
      // Its badges are decided by code from the scoring results, in this same save; they
      // stay pending (for grade-badges) only while the opening-message review is pending.
      const decidedBadges = decideProspectingBadges(grades.openingMessageReview);
      badgesStatus = decidedBadges ? "done" : "pending";
      badgesEarned = decidedBadges ?? [];
    }

    if (!stageScore) {
      return NextResponse.json({ error: "Missing required fields." }, { status: 400 });
    }

    // Ensure the prospecting transcript carries the ICP review (rubric version,
    // status and the manager note) from stage_data.icp, even if the client omitted
    // it. The mark, total, rows and flags stay in stage_data only.
    let transcriptToStore = transcript;
    if (stage === "prospecting") {
      try {
        const parsed =
          typeof transcript === "string" && transcript.trim()
            ? (JSON.parse(transcript) as Record<string, unknown>)
            : {};
        const icpView = readIcpNoteView(stageData.icp);
        if (icpView && !parsed.icp) {
          const { rubricVersion } = stageData.icp as Record<string, unknown>;
          parsed.icp = {
            rubricVersion: typeof rubricVersion === "string" ? rubricVersion : "",
            status: icpView.status,
            note: icpView.note,
          };
          transcriptToStore = JSON.stringify(parsed);
        }
      } catch {
        /* keep original transcript */
      }
    }

    if (stage === "prospecting") {
      const { data: selectedLead, error: selectedError } = await supabase
        .from("crm_leads")
        .select("id")
        .eq("attempt_id", attemptId)
        .eq("status", "selected")
        .maybeSingle();

      if (selectedError) {
        console.error(
          "[complete-stage] could not load selected lead for auto-convert:",
          selectedError
        );
      } else if (!selectedLead) {
        console.error(
          "[complete-stage] prospecting completed with no selected crm_leads row — Discovery gate will block until a Lead is converted"
        );
      } else {
        try {
          const convertResult = await convertLead(supabase, attemptId, selectedLead.id as string);
          if (!convertResult.success) {
            console.error(
              "[complete-stage] auto-convert failed after wizard selection:",
              convertResult.reason,
              convertResult.managerNote
            );
          }
        } catch (err) {
          console.error("[complete-stage] auto-convert threw:", err);
        }
      }
    }

    const isAiBadgeStage =
      stage === "discovery" ||
      stage === "objections" ||
      stage === "presentation" ||
      stage === "close";
    // Prospecting never has AI badges: Tempo's are decided above by code, and Prospecting
    // outside Tempo earns none. Other Tempo stages grade badges after this save
    // (grade-badges route), so Submit never waits on the badge grader.
    if (isAiBadgeStage && isTempo) {
      badgesStatus = "pending";
    } else if (isAiBadgeStage) {
      const { crmFields, discoveryPrepPayload } = await buildTempoBadgeInputs(
        supabase,
        attemptId,
        stage,
        transcriptToStore
      );

      badgesEarned = await detectTempoBadges(
        stage,
        transcriptToStore,
        crmFields,
        discoveryPrepPayload
      );
    }

    // Legacy rows keep today's six columns; Tempo rows also reset the grading state,
    // so re-submitting a Tempo stage sends it back to pending (or done, for Prospecting
    // badges decided here) and it is graded again.
    const scoreRow: StageScoreUpsert = {
      attempt_id: attemptId,
      stage,
      score: stageScore.score,
      feedback: stageScore.feedback,
      transcript: transcriptToStore,
      badges_earned: badgesEarned,
      ...(badgesStatus
        ? { badges_status: badgesStatus, badges_claimed_at: null, badges_claim_id: null }
        : {}),
    };
    const { error: upsertError } = await supabase
      .from("stage_scores")
      .upsert(scoreRow, { onConflict: "attempt_id,stage" });

    if (upsertError) {
      console.error("[complete-stage] stage_scores upsert failed:", upsertError);
      return NextResponse.json({ error: "Could not save stage progress." }, { status: 500 });
    }

    const pendingFlag = badgesStatus === "pending" ? { badgesPending: true } : {};

    const { data: scores } = await supabase
      .from("stage_scores")
      .select("score")
      .eq("attempt_id", attemptId);

    const totalScore = (scores ?? []).reduce((sum, row) => sum + row.score, 0);
    const next = getNextStage(stage);

    if (next === "results" || next === null) {
      await supabase
        .from("attempts")
        .update({
          current_stage: "results",
          status: "completed",
          total_score: totalScore,
          completed_at: new Date().toISOString(),
        })
        .eq("id", attemptId);

      return NextResponse.json({ nextStage: "results", totalScore, ...pendingFlag });
    }

    await supabase
      .from("attempts")
      .update({ current_stage: next, total_score: totalScore })
      .eq("id", attemptId);

    return NextResponse.json({ nextStage: next, totalScore, ...pendingFlag });
  } catch {
    return NextResponse.json({ error: "Could not save stage progress." }, { status: 500 });
  }
}
