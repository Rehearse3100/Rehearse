/**
 * complete-stage/route.ts
 * POST /api/student/complete-stage — saves stage score and advances attempt.
 * Uses service role because students do not have Supabase auth sessions.
 * Tempo attempts save badges as 'pending' and reply with badgesPending: true;
 * the browser then calls POST /api/student/grade-badges. Legacy attempts still
 * grade badges inline here.
 * Tempo Prospecting is scored here, on the server (lib/server/tempo-prospecting-grading.ts):
 * the ICP is graded once more if it is still pending, the opening message is graded, and
 * the Prospecting score (the weighted ICP, opening-message and target-selection marks) is
 * saved as stage_scores.score with a fixed feedback sentence; any score or feedback the
 * browser sends for it is ignored. The records and the breakdown go to attempts.stage_data
 * (icp, openingMessageReview, prospectingScore) and never into the response. Every other
 * stage keeps the browser's score and feedback as before.
 */

import { NextResponse } from "next/server";
import { requireStudentApi } from "@/lib/api-auth";
import { readIcpNoteView } from "@/lib/icp-note";
import { TEMPO_PROSPECTING_SCORING } from "@/lib/server/scoring/rubrics/tempo-prospecting";
import { gradeTempoProspectingSubmission } from "@/lib/server/tempo-prospecting-grading";
import { getNextStage } from "@/lib/stages";
import { createServiceClient } from "@/lib/supabase/server";
import { isTempoAttempt, readJoinedSimulationTitle } from "@/lib/tempo-attempt";
import { buildTempoBadgeInputs } from "@/lib/tempo-badge-inputs";
import { detectTempoBadges } from "@/lib/tempo-badges";
import { convertLead } from "@/lib/tempo-lead-conversion";
import type { SimulationStage } from "@/types";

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
  badges_status?: "pending";
  badges_claimed_at?: null;
  badges_claim_id?: null;
};

/**
 * The opening message that was submitted: the transcript's openingMessage, else the
 * draft saved in stage_data, else "".
 */
function readSubmittedOpeningMessage(transcript: string, stageData: Record<string, unknown>): string {
  try {
    const parsed = transcript.trim() ? (JSON.parse(transcript) as unknown) : null;
    if (parsed && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).openingMessage === "string") {
      return (parsed as Record<string, string>).openingMessage;
    }
  } catch {
    /* not JSON: fall back to the saved draft */
  }
  return typeof stageData.openingMessage === "string" ? stageData.openingMessage : "";
}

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

    // Score and feedback come from the browser for every stage but Tempo Prospecting,
    // which is only known once the attempt is loaded.
    if (!attemptId || !stage || transcript === undefined || (stage !== "prospecting" && !clientScore)) {
      return NextResponse.json({ error: "Missing required fields." }, { status: 400 });
    }

    const supabase = createServiceClient();

    const { data: attempt } = await supabase
      .from("attempts")
      .select("id, student_id, stage_data, class_id, simulation_id, simulations(title)")
      .eq("id", attemptId)
      .eq("student_id", auth.session.studentId)
      .single();

    if (!attempt) {
      return NextResponse.json({ error: "Attempt not found." }, { status: 404 });
    }

    // Tempo is decided from the DB row, never the request.
    const isTempo = isTempoAttempt(
      attempt.class_id,
      attempt.simulation_id,
      readJoinedSimulationTitle(attempt.simulations)
    );
    let stageData = (attempt.stage_data ?? {}) as Record<string, unknown>;
    let stageScore = clientScore;

    // Tempo Prospecting: graded and scored here; the browser's score is ignored.
    if (stage === "prospecting" && isTempo) {
      const grades = await gradeTempoProspectingSubmission({
        supabase,
        attemptId,
        simulationId: (attempt.simulation_id as string | null) ?? null,
        stageData,
        openingMessage: readSubmittedOpeningMessage(typeof transcript === "string" ? transcript : "", stageData),
      });
      const gradesPatch: Record<string, unknown> = {
        ...(grades.regradedIcp ? { icp: grades.regradedIcp } : {}),
        openingMessageReview: grades.openingMessageReview,
        prospectingScore: grades.prospectingScore,
      };
      // Re-read stage_data so wizard autosaves made while grading ran are kept.
      const { data: latest } = await supabase.from("attempts").select("stage_data").eq("id", attemptId).single();
      const latestStageData = ((latest?.stage_data as Record<string, unknown> | null) ?? stageData) as Record<string, unknown>;
      const { error: gradesError } = await supabase
        .from("attempts")
        .update({ stage_data: { ...latestStageData, ...gradesPatch } })
        .eq("id", attemptId);
      if (gradesError) {
        console.error("[complete-stage] could not save the Prospecting grades:", gradesError);
        return NextResponse.json({ error: "Could not save stage progress." }, { status: 500 });
      }
      stageData = { ...latestStageData, ...gradesPatch };
      if (grades.prospectingScore.score === null) {
        console.error("[complete-stage] no Prospecting part has a mark yet; saving 0 (see stage_data.prospectingScore.missing).");
      }
      stageScore = { score: grades.prospectingScore.score ?? 0, feedback: TEMPO_PROSPECTING_SCORING.feedback };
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

    const isBadgeStage =
      stage === "discovery" ||
      stage === "objections" ||
      stage === "prospecting" ||
      stage === "presentation" ||
      stage === "close";
    // Tempo attempts grade badges after this save (grade-badges route), so Submit
    // never waits on the badge grader.
    const defersBadges = isBadgeStage && isTempo;

    let badgesEarned: string[] = [];
    if (isBadgeStage && !defersBadges) {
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
    // so re-submitting a Tempo stage sends it back to pending and it is graded again.
    const scoreRow: StageScoreUpsert = {
      attempt_id: attemptId,
      stage,
      score: stageScore.score,
      feedback: stageScore.feedback,
      transcript: transcriptToStore,
      badges_earned: badgesEarned,
      ...(defersBadges
        ? { badges_status: "pending", badges_claimed_at: null, badges_claim_id: null }
        : {}),
    };
    const { error: upsertError } = await supabase
      .from("stage_scores")
      .upsert(scoreRow, { onConflict: "attempt_id,stage" });

    if (upsertError) {
      console.error("[complete-stage] stage_scores upsert failed:", upsertError);
      return NextResponse.json({ error: "Could not save stage progress." }, { status: 500 });
    }

    const pendingFlag = defersBadges ? { badgesPending: true } : {};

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
