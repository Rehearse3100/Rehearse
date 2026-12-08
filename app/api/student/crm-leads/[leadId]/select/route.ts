/**
 * crm-leads/[leadId]/select/route.ts
 * POST — fuzzy-validate Lead identity and mark it as the selected target.
 * Returns a manager note tailored to a wrong company or wrong contact.
 * Every selection try (one that reaches the identity check) adds one to
 * attempts.lead_selection_attempts, and the first try's outcome is saved once in
 * attempts.stage_data.targetSelection with its mark from
 * lib/server/scoring/rubrics/tempo-prospecting.ts (later tries only update the count).
 * The responses carry no mark.
 */

import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireStudentApi } from "@/lib/api-auth";
import { recordFirstOutcome } from "@/lib/server/scoring/marks";
import { TEMPO_PROSPECTING_SCORING, type TargetSelectionOutcome } from "@/lib/server/scoring/rubrics/tempo-prospecting";
import { createServiceClient } from "@/lib/supabase/server";
import {
  syncLeadToAccountAndContact,
  validateLeadIdentity,
  type LeadValidationResult,
} from "@/lib/tempo-lead-conversion";

type RouteContext = {
  params: { leadId: string };
};

/** The scoring outcome of one selection try. */
function selectionOutcome(validation: LeadValidationResult): TargetSelectionOutcome {
  if (validation.success) {
    return "correct";
  }
  return validation.reason === "company" ? "wrongCompany" : "wrongContact";
}

/**
 * Counts this try and saves stage_data.targetSelection: the first try's outcome and mark
 * stay as first recorded; attempts is the new count. A failed write is logged, not
 * returned, so the response stays as it was.
 */
async function recordSelectionTry(
  supabase: SupabaseClient,
  attempt: { id: string; stage_data: unknown; lead_selection_attempts: unknown },
  outcome: TargetSelectionOutcome
): Promise<void> {
  const count = (typeof attempt.lead_selection_attempts === "number" ? attempt.lead_selection_attempts : 0) + 1;
  const stageData = attempt.stage_data && typeof attempt.stage_data === "object" ? (attempt.stage_data as Record<string, unknown>) : {};
  const targetSelection = recordFirstOutcome(
    stageData.targetSelection,
    outcome,
    TEMPO_PROSPECTING_SCORING.targetSelectionMarks,
    count,
    new Date()
  );
  try {
    const { error } = await supabase
      .from("attempts")
      .update({ lead_selection_attempts: count, stage_data: { ...stageData, targetSelection } })
      .eq("id", attempt.id);
    if (error) {
      console.error("[crm-leads/select] could not record the selection try:", error);
    }
  } catch (err) {
    console.error("[crm-leads/select] could not record the selection try:", err);
  }
}

const WRONG_COMPANY_NOTE =
  "Let’s focus this opportunity on Summit Dental Group. That’s the account I want us to pursue. Update the company on your lead and try again.";

const WRONG_CONTACT_NOTE =
  "I have a strong contact for us at Summit Dental Group: Dana Reyes. Update the lead with Dana as the contact and try again.";

/**
 * POST /api/student/crm-leads/:leadId/select
 */
export async function POST(
  _request: Request,
  context: RouteContext
): Promise<NextResponse> {
  const auth = await requireStudentApi();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const leadId = context.params.leadId?.trim();
    if (!leadId) {
      return NextResponse.json({ error: "Missing leadId." }, { status: 400 });
    }

    const supabase = createServiceClient();

    const { data: lead, error: loadError } = await supabase
      .from("crm_leads")
      .select(
        "id, attempt_id, status, company_name, contact_name, contact_title, why_fit, trigger_event"
      )
      .eq("id", leadId)
      .maybeSingle();

    if (loadError) {
      console.error("[crm-leads/select] load failed:", loadError);
      return NextResponse.json({ error: "Could not select lead." }, { status: 500 });
    }
    if (!lead) {
      return NextResponse.json({ error: "Lead not found." }, { status: 404 });
    }

    const attemptId = lead.attempt_id as string;
    const { data: attempt } = await supabase
      .from("attempts")
      .select("id, stage_data, lead_selection_attempts")
      .eq("id", attemptId)
      .eq("student_id", auth.session.studentId)
      .maybeSingle();

    if (!attempt) {
      return NextResponse.json({ error: "Lead not found." }, { status: 404 });
    }

    if (lead.status === "converted") {
      return NextResponse.json(
        { error: "Converted leads cannot be selected again." },
        { status: 400 }
      );
    }

    const validation = validateLeadIdentity(
      String(lead.company_name ?? ""),
      String(lead.contact_name ?? "")
    );
    await recordSelectionTry(
      supabase,
      {
        id: attempt.id as string,
        stage_data: attempt.stage_data,
        lead_selection_attempts: attempt.lead_selection_attempts,
      },
      selectionOutcome(validation)
    );

    if (!validation.success) {
      const managerNote =
        validation.reason === "company" ? WRONG_COMPANY_NOTE : WRONG_CONTACT_NOTE;
      return NextResponse.json({ success: false, managerNote });
    }

    const updatedAt = new Date().toISOString();

    const { error: clearError } = await supabase
      .from("crm_leads")
      .update({ status: "new", updated_at: updatedAt })
      .eq("attempt_id", attemptId)
      .eq("status", "selected");

    if (clearError) {
      console.error("[crm-leads/select] clear previous selected failed:", clearError);
      return NextResponse.json({ error: "Could not select lead." }, { status: 500 });
    }

    const { error: selectError } = await supabase
      .from("crm_leads")
      .update({ status: "selected", updated_at: updatedAt })
      .eq("id", leadId);

    if (selectError) {
      console.error("[crm-leads/select] update failed:", selectError);
      return NextResponse.json(
        {
          error:
            selectError.message?.includes("check") || selectError.code === "23514"
              ? "Could not select lead. Run supabase/crm-leads-selected-status-migration.sql if status 'selected' is not allowed yet."
              : "Could not select lead.",
        },
        { status: 500 }
      );
    }

    try {
      // Early autofill: Account + Contact records mirror the selected lead so
      // the student can complete the remaining required fields before Stage 2.
      await syncLeadToAccountAndContact(supabase, attemptId, lead);
    } catch (syncError) {
      // Non-fatal — conversion at prospecting completion retries the same sync.
      console.error("[crm-leads/select] account/contact autofill failed:", syncError);
    }

    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json({ error: "Could not select lead." }, { status: 500 });
  }
}
