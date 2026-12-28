/**
 * icp-check/route.ts
 * The Prospecting ICP review, graded once with the generic scoring engine
 * (lib/server/scoring/grade.ts) and Tempo's ICP rubric
 * (lib/server/scoring/rubrics/tempo-icp.ts), through lib/server/tempo-prospecting-grading.ts
 * (which complete-stage also uses to grade a still-pending ICP once more at submit).
 * POST: one judge call decides each check, code computes every mark, and a second call
 * writes the manager note (checked in code, with a code-built fallback). If the judge
 * fails after its retry the review is saved "pending" with a neutral note, so the student
 * is never blocked and never given a 0. The result record goes to attempts.stage_data.icp
 * with feedbackSeen (false until the student clicks Continue) and notAnAttemptCount; a
 * graded record is never re-graded, except a not-an-attempt result with retries left
 * (TEMPO_PROSPECTING_SCORING.icpRetries): the response status is then "retry", the student
 * edits the ICP and sends it again, and Continue (PATCH) is refused until a result is final.
 * GET returns the note; PATCH marks it seen. Every response carries only the note and its
 * status (lib/icp-note.ts), never the mark, total, rows, flags or count. POST is
 * rate-limited per student (429; lib/server/action-limits.ts), so a result still
 * "pending", or requests sent together, cannot grade without end.
 */

import { NextResponse } from "next/server";
import { requireStudentApi } from "@/lib/api-auth";
import type { IcpNoteView } from "@/lib/icp-note";
import { revalidateStudentAttemptSurfaces } from "@/lib/revalidate-student-progress";
import { studentSubject, takeAction } from "@/lib/server/action-limits";
import {
  countIcpNotAnAttempts,
  createScoringClient,
  gradeTempoIcp,
  readIcpFields,
  readIcpReviewView,
} from "@/lib/server/tempo-prospecting-grading";
import { createServiceClient } from "@/lib/supabase/server";

type PatchBody = {
  attemptId?: string;
  feedbackSeen?: boolean;
};

/**
 * Only the note and its status ("retry" while the ICP may be sent again) from the saved
 * record: what every response carries; null when nothing readable is saved.
 */
function toResponseView(saved: unknown): IcpNoteView | null {
  const view = readIcpReviewView(saved);
  return view ? { status: view.status, note: view.note } : null;
}

/**
 * Loads an attempt owned by the authenticated student.
 */
async function loadOwnedAttempt(
  attemptId: string,
  studentId: string
): Promise<{
  id: string;
  stage_data: Record<string, unknown> | null;
  class_id: string | null;
  simulation_id: string | null;
} | null> {
  const supabase = createServiceClient();
  const { data: attempt } = await supabase
    .from("attempts")
    .select("id, student_id, stage_data, class_id, simulation_id")
    .eq("id", attemptId)
    .eq("student_id", studentId)
    .single();

  if (!attempt) {
    return null;
  }

  return {
    id: attempt.id as string,
    stage_data: (attempt.stage_data as Record<string, unknown> | null) ?? null,
    class_id: (attempt.class_id as string | null) ?? null,
    simulation_id: (attempt.simulation_id as string | null) ?? null,
  };
}

/**
 * Writes the record to attempts.stage_data.icp, re-reading stage_data first so
 * wizard autosaves made while grading ran are kept.
 */
async function persistIcp(attemptId: string, studentId: string, icp: Record<string, unknown>): Promise<void> {
  const latest = await loadOwnedAttempt(attemptId, studentId);
  const supabase = createServiceClient();
  const { error } = await supabase
    .from("attempts")
    .update({ stage_data: { ...(latest?.stage_data ?? {}), icp } })
    .eq("id", attemptId);

  if (error) {
    throw error;
  }
}

/**
 * GET /api/student/icp-check?attemptId=… — the saved note and status, or null.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const auth = await requireStudentApi();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const attemptId = new URL(request.url).searchParams.get("attemptId")?.trim() ?? "";
    if (!attemptId) {
      return NextResponse.json({ error: "Missing attemptId." }, { status: 400 });
    }

    const attempt = await loadOwnedAttempt(attemptId, auth.session.studentId);
    if (!attempt) {
      return NextResponse.json({ error: "Attempt not found." }, { status: 404 });
    }

    return NextResponse.json({ icp: toResponseView(attempt.stage_data?.icp) });
  } catch (err) {
    console.error("[icp-check] GET failed:", err);
    return NextResponse.json({ error: "Could not load the ICP review." }, { status: 500 });
  }
}

/**
 * PATCH /api/student/icp-check — mark manager feedback as seen (Continue). The saved
 * record keeps its shape; only feedbackSeen changes. Refused while the ICP is in the
 * retry state: the student must send it again first.
 */
export async function PATCH(request: Request): Promise<NextResponse> {
  const auth = await requireStudentApi();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = (await request.json()) as PatchBody;
    const attemptId = body.attemptId?.trim() ?? "";
    if (!attemptId || body.feedbackSeen !== true) {
      return NextResponse.json({ error: "Missing attemptId or feedbackSeen." }, { status: 400 });
    }

    const attempt = await loadOwnedAttempt(attemptId, auth.session.studentId);
    if (!attempt) {
      return NextResponse.json({ error: "Attempt not found." }, { status: 404 });
    }

    const saved = attempt.stage_data?.icp;
    const view = toResponseView(saved);
    if (!view) {
      return NextResponse.json({ error: "ICP not submitted yet." }, { status: 400 });
    }
    if (view.status === "retry") {
      return NextResponse.json({ error: "Edit your ICP and send it again first." }, { status: 409 });
    }

    await persistIcp(attemptId, auth.session.studentId, { ...(saved as Record<string, unknown>), feedbackSeen: true });
    revalidateStudentAttemptSurfaces({
      classId: attempt.class_id,
      simulationId: attempt.simulation_id,
    });
    return NextResponse.json({ icp: view });
  } catch (err) {
    console.error("[icp-check] PATCH failed:", err);
    return NextResponse.json({ error: "Could not update ICP state." }, { status: 500 });
  }
}

/**
 * POST /api/student/icp-check — { attemptId, fields }. Grades the ICP once and
 * returns the note and status; a graded record is returned as is, unless it is in the
 * retry state, when the edited ICP is graded again. Any icpText in the body is ignored:
 * the route grades the validated fields.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const auth = await requireStudentApi();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = (await request.json()) as { attemptId?: unknown; fields?: unknown };
    const attemptId = typeof body.attemptId === "string" ? body.attemptId.trim() : "";
    const fields = readIcpFields(body.fields);

    if (!attemptId || !fields) {
      return NextResponse.json({ error: "Missing attemptId or a complete ICP." }, { status: 400 });
    }

    // The rate check runs beside the attempt lookup.
    const [attempt, limit] = await Promise.all([
      loadOwnedAttempt(attemptId, auth.session.studentId),
      takeAction(studentSubject(auth.session.studentId), "icp_review"),
    ]);
    if (!attempt) {
      return NextResponse.json({ error: "Attempt not found." }, { status: 404 });
    }
    if (!limit.ok) {
      return limit.response;
    }

    // Grade once: a graded record is returned without calling a model again. A record in
    // the retry state reads "retry", not "graded", so the edited ICP is graded again.
    const saved = attempt.stage_data?.icp;
    const existing = toResponseView(saved);
    if (existing?.status === "graded") {
      return NextResponse.json(existing);
    }

    // No API key means no model client, which the engine saves as "pending".
    const graded = await gradeTempoIcp({
      supabase: createServiceClient(),
      openai: createScoringClient("icp-check"),
      fields,
      simulationId: attempt.simulation_id,
      feedbackSeen: false,
    });
    const icp = countIcpNotAnAttempts(graded, saved);
    await persistIcp(attemptId, auth.session.studentId, icp);
    revalidateStudentAttemptSurfaces({
      classId: attempt.class_id,
      simulationId: attempt.simulation_id,
    });

    return NextResponse.json(toResponseView(icp));
  } catch (err) {
    console.error("[icp-check] POST failed:", err);
    return NextResponse.json({ error: "Could not review your ICP." }, { status: 500 });
  }
}
