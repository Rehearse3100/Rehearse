/**
 * badges.ts — SERVER ONLY
 * Badges decided by code from saved scoring results. A badge rule names one saved review
 * (a result record from lib/server/scoring/marks.ts, by the caller's name for it) and the
 * check ids that must all be "yes" in it. A check counts as "yes" only at full credit, so
 * a yes whose quote was not found in the submission does not count; a review that is
 * missing, not graded, or flagged not-an-attempt (its real-attempt gate was "no") earns
 * nothing. Each stage's rules live in its config under
 * lib/server/scoring/rubrics/; used by lib/server/tempo-prospecting-grading.ts.
 */

import { NOT_AN_ATTEMPT_FLAG } from "@/lib/server/scoring/marks";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/badges.ts is server-only: rubric results must never reach the browser.");
}

/** A badge earned when every named check in one saved review is "yes". */
export type BadgeRule<Review extends string, BadgeId extends string> = {
  badgeId: BadgeId;
  /** The saved review the rule reads. */
  review: Review;
  /** The check ids that must all be "yes" (at least one). */
  checks: readonly string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** The ids of a graded review's checks that are "yes" at full credit; empty unless the review is graded and a real attempt. */
function readYesCheckIds(review: unknown): Set<string> {
  const yes = new Set<string>();
  if (!isRecord(review) || review.status !== "graded" || !Array.isArray(review.rows)) {
    return yes;
  }
  if (Array.isArray(review.flags) && review.flags.includes(NOT_AN_ATTEMPT_FLAG)) {
    return yes;
  }
  for (const row of review.rows) {
    const checks = isRecord(row) && Array.isArray(row.checks) ? row.checks : [];
    for (const check of checks) {
      if (isRecord(check) && typeof check.id === "string" && check.level === "yes" && check.credit === 1) {
        yes.add(check.id);
      }
    }
  }
  return yes;
}

/**
 * The badges the rules award from the saved reviews (by review name), in rule order.
 * A rule is earned when its review is graded, a real attempt, and every one of its checks is "yes".
 */
export function evaluateBadgeRules<Review extends string, BadgeId extends string>(
  rules: ReadonlyArray<BadgeRule<Review, BadgeId>>,
  reviews: Readonly<Record<Review, unknown>>
): BadgeId[] {
  return rules
    .filter((rule) => {
      const yes = readYesCheckIds(reviews[rule.review]);
      return rule.checks.length > 0 && rule.checks.every((id) => yes.has(id));
    })
    .map((rule) => rule.badgeId);
}
