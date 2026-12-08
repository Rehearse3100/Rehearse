/**
 * tempo-prospecting.ts — SERVER ONLY
 * Tempo's Prospecting stage scoring config, used by the generic engine's combineMarks and
 * recordFirstOutcome (lib/server/scoring/marks.ts) and evaluateBadgeRules
 * (lib/server/scoring/badges.ts): the weight of each part of the Prospecting score (the
 * ICP, the opening message and the target selection), the mark for each first-try
 * target-selection outcome, the fixed feedback sentence saved with the score, and the
 * rules that decide the Prospecting badges from the saved reviews. Values only, no logic.
 * Read by app/api/student/crm-leads/[leadId]/select (the first-try mark) and
 * lib/server/tempo-prospecting-grading.ts (the stage score and the badges).
 */

import type { BadgeRule } from "@/lib/server/scoring/badges";
import type { ProspectingBadgeId } from "@/lib/tempo-badges";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/rubrics/tempo-prospecting.ts is server-only: scoring weights must never reach the browser.");
}

/** The parts of the Prospecting score. */
export type ProspectingScorePart = "icp" | "openingMessage" | "targetSelection";

/**
 * The first target-selection try: the right company and contact, the right company
 * with the wrong person, or the wrong company.
 */
export type TargetSelectionOutcome = "correct" | "wrongContact" | "wrongCompany";

/** The saved Prospecting reviews a badge rule can read (keys of attempts.stage_data). */
export type ProspectingReview = "openingMessageReview";

export type ProspectingScoringConfig = {
  /** Each part's weight in the score (a weighted average of the parts' marks out of 10). */
  weights: Readonly<Record<ProspectingScorePart, number>>;
  /** The target-selection mark (out of 10) for the first try's outcome. */
  targetSelectionMarks: Readonly<Record<TargetSelectionOutcome, number>>;
  /** Saved as stage_scores.feedback: neutral, no verdict. */
  feedback: string;
  /**
   * The Prospecting badges, decided by code from the saved reviews. pros_guardrails,
   * pros_reusable_system and pros_directed_agent belong to the Build Your Agent step, which
   * has no scoring yet: they have no rule, so they are never awarded (their definitions
   * stay in lib/tempo-badges.ts).
   */
  badgeRules: ReadonlyArray<BadgeRule<ProspectingReview, ProspectingBadgeId>>;
};

export const TEMPO_PROSPECTING_SCORING: ProspectingScoringConfig = {
  weights: { icp: 3, openingMessage: 2, targetSelection: 1 },
  targetSelectionMarks: { correct: 10, wrongContact: 8, wrongCompany: 5 },
  feedback: "Your Prospecting work has been submitted and scored.",
  badgeRules: [
    { badgeId: "pros_real_trigger", review: "openingMessageReview", checks: ["trigger_named"] },
    { badgeId: "pros_business_issue_led", review: "openingMessageReview", checks: ["problem_first", "problem_named"] },
  ],
};
