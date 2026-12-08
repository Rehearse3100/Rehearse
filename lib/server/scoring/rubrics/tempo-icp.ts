/**
 * tempo-icp.ts — SERVER ONLY
 * Tempo's Ideal Customer Profile (ICP) rubric for the generic scoring engine
 * (lib/server/scoring/grade.ts), graded once by app/api/student/icp-check. Content only:
 * a real-attempt gate (junk or a non-attempt scores 0; a weak or wrong ICP passes), then
 * five rows weighted 20 / 15 / 15 / 25 / 25, each with checks the AI judges (true-or-false
 * statements) or code evaluates (the size range), coaching sentences safe to show a
 * student, the manager-note copy and the territory places the note may never name.
 * Also buildTempoIcpSubmission: the ICP form fields as labelled submission fields.
 * The real size range (3 to 12 locations) is the one the directory generator uses
 * (scripts/config/tempo-icp.ts), copied here, not imported. Keep it abstract: no named
 * accounts or people.
 */

import type { CheckCredit, Rubric, Submission } from "@/lib/server/scoring/rubric";
import { fieldValue } from "@/lib/server/scoring/rubric";
import { ICP_FORM_FIELD_KEYS, parseIcpLocationCount } from "@/lib/tempo-prospecting";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/rubrics/tempo-icp.ts is server-only: the rubric must never reach the browser.");
}

// ── Submission ───

type IcpFormFieldKey = (typeof ICP_FORM_FIELD_KEYS)[number];

/** Each ICP form field's label, as the judge and the note writer see it. */
const ICP_FIELD_LABELS: Readonly<Record<IcpFormFieldKey, string>> = {
  icpTargetVerticals: "Target industry",
  icpDecisionMakerRole: "Decision-maker role",
  icpSizeMinLocations: "Size range: smallest number of locations",
  icpSizeMaxLocations: "Size range: largest number of locations",
  icpOperationalSignals: "Operational signals",
  icpDisqualifier1: "Disqualifier 1",
  icpDisqualifier2: "Disqualifier 2",
  icpDisqualifier3: "Disqualifier 3",
};

/** The ICP form fields as labelled submission fields, in form order (field ids are the form keys). */
export function buildTempoIcpSubmission(fields: Readonly<Record<IcpFormFieldKey, string>>): Submission {
  return { fields: ICP_FORM_FIELD_KEYS.map((key) => ({ id: key, label: ICP_FIELD_LABELS[key], value: fields[key] })) };
}

// ── Size range (code only) ───

/** The real range, and the bounds the student's min and max must each fall in for full credit (inclusive). */
const SIZE_RULE = { realMin: 3, realMax: 12, metMin: [2, 4], metMax: [10, 15] } as const;

/**
 * Full credit when the student's min is 2 to 4 and max is 10 to 15; half when their
 * range overlaps the real range (3 to 12) at all; otherwise none (also for a missing or
 * reversed range).
 */
function scoreSizeRange(submission: Submission): CheckCredit {
  const min = parseIcpLocationCount(fieldValue(submission, "icpSizeMinLocations"));
  const max = parseIcpLocationCount(fieldValue(submission, "icpSizeMaxLocations"));
  if (min === null || max === null || max < min) {
    return 0;
  }
  const [metMinLow, metMinHigh] = SIZE_RULE.metMin;
  const [metMaxLow, metMaxHigh] = SIZE_RULE.metMax;
  if (min >= metMinLow && min <= metMinHigh && max >= metMaxLow && max <= metMaxHigh) {
    return 1;
  }
  return min <= SIZE_RULE.realMax && max >= SIZE_RULE.realMin ? 0.5 : 0;
}

// ── Needed facts ───

const RESEARCH_FACT =
  "Research here means what a rep can find out about an account from the outside: its website and booking pages, job posts, reviews, news and how many locations it has.";

const WALK_AWAY_FACT =
  "A hard walk-away rule is a fact that stops the deal whatever the rep does. A soft preference, such as a small budget, slow replies or a dislike of change, is not one. Having no budget right now, or only a small budget, is a soft reason, not a hard walk-away rule.";

// ── Rubric ───

export const TEMPO_ICP_RUBRIC: Rubric = {
  id: "tempo-icp",
  version: "tempo-icp-v3",
  context:
    "The submission is a sales student's Ideal Customer Profile (ICP) for Tempo, scheduling software for appointment-based, multi-location service businesses. An ICP describes which accounts a sales rep should go after: the industry, the person to call, the account size, the signals to look for, and the rules for walking away.",
  gate: {
    statement:
      "The submission is a genuine attempt to describe which accounts a sales rep should target, written in real words, even if it is weak, vague or wrong.",
  },
  rows: [
    {
      id: "industry",
      topic: "Target industry",
      weight: 20,
      checks: [
        {
          id: "industry_vertical",
          kind: "ai",
          statement:
            "The submission names at least one appointment-based service vertical, such as dental, veterinary, physical therapy, optometry, med spa or chiropractic, or a clearly similar appointment-based service.",
        },
        {
          id: "industry_multi_location",
          kind: "ai",
          statement: "The submission makes clear that the targets are multi-location groups, not single sites.",
        },
        {
          id: "industry_specific",
          kind: "ai",
          statement:
            'The submission\'s target industry is more specific than a broad word such as "healthcare", "SMBs" or "any business".',
        },
      ],
      coaching: {
        met: "Your target industry is specific enough to build a real prospect list from, so keep that focus.",
        partial: "Your target industry is a start, but picture the exact kind of business that feels this problem every day.",
        missing: "Your target industry is too broad to build a list from yet; think about who feels scheduling pain most.",
      },
    },
    {
      id: "decision_maker",
      topic: "Decision-maker role",
      weight: 15,
      checks: [
        {
          id: "decision_maker_operations",
          kind: "ai",
          statement:
            "The submission names an operations role that owns scheduling or the front desk, such as a Director or VP of Operations, a COO, or an operations or practice manager.",
        },
        {
          id: "decision_maker_not_wrong_contact",
          kind: "ai",
          statement:
            'The submission does not rely on a clinical title (such as dentist, doctor or vet), a receptionist or "anyone" as the person to call.',
        },
      ],
      coaching: {
        met: "You picked someone who owns the problem day to day, which is the right first conversation to aim for.",
        partial: "Your decision-maker is close, but ask yourself who actually owns the day-to-day problem you are trying to solve.",
        missing: "Rethink who you would call first: the person who owns the problem and can change how the work gets done.",
      },
    },
    {
      id: "size",
      topic: "Size range",
      weight: 15,
      checks: [{ id: "size_range", kind: "code", evaluate: scoreSizeRange }],
      coaching: {
        met: "Your size range is realistic and gives you a clear line for which accounts to research first.",
        partial: "Your location range stretches past the accounts where the problem hurts most, so tighten it around the best fits.",
        missing: "Your location range misses where scheduling really breaks down, so rethink how big a good-fit account is.",
      },
    },
    {
      id: "signals",
      topic: "Operational signals",
      weight: 25,
      checks: [
        {
          id: "signals_manual_scheduling",
          kind: "ai",
          statement: "The submission includes a signal about manual or phone-based scheduling, or about having no online booking.",
        },
        {
          id: "signals_current_strain",
          kind: "ai",
          statement:
            "The submission includes a current strain or trigger, such as opening a new location, hiring front-desk staff, or complaints about wait times or phones.",
        },
        {
          id: "signals_verifiable",
          kind: "ai",
          statement:
            'The submission\'s signals are things that could be checked in research about an account, not only intent such as "wants to grow" or "interested in software".',
          needs: RESEARCH_FACT,
        },
      ],
      coaching: {
        met: "Your signals are things you can actually spot in research, which will make your account list much sharper.",
        partial: "Your signals point the right way, but push for ones you could spot in research that show pain right now.",
        missing: "Your signals need work: list what you could actually see when you look into an account, not just hopes.",
      },
    },
    {
      id: "disqualifiers",
      topic: "Disqualifiers",
      weight: 25,
      checks: [
        {
          id: "disqualifier_first",
          kind: "ai",
          statement:
            "The submission states at least one real hard walk-away rule, such as being locked into a scheduling vendor or contract, a corporate or franchise mandate, a spending freeze, expansion that isn't real, or being out of territory.",
          needs: WALK_AWAY_FACT,
        },
        {
          id: "disqualifier_second",
          kind: "ai",
          statement:
            "The submission states a second real hard walk-away rule that is different from the first, such as being locked into a scheduling vendor or contract, a corporate or franchise mandate, a spending freeze, expansion that isn't real, or being out of territory.",
          needs: WALK_AWAY_FACT,
        },
      ],
      coaching: {
        met: "Your walk-away rules are firm and clear, which will save you from chasing deals that can never close.",
        partial: "Some of your walk-away rules read more like preferences than reasons you would truly walk away from a deal.",
        missing: "Your walk-away rules need to be real deal-breakers: facts that would stop a sale however good your pitch is.",
      },
    },
  ],
  // Cities and regions in Tempo's sales territory: the note must never name one.
  forbiddenTerms: [
    "Front Range",
    "Denver",
    "Colorado Springs",
    "Boulder",
    "Fort Collins",
    "Greeley",
    "Pueblo",
    "Salt Lake City",
    "Provo",
    "Ogden",
    "Boise",
    "Albuquerque",
    "Santa Fe",
    "Cheyenne",
    "Casper",
    "Missoula",
    "Billings",
    "Grand Junction",
  ],
  note: {
    writer: "a sales manager at Tempo",
    reader: "a new sales rep on your team",
    subject: "the Ideal Customer Profile (ICP) they just wrote",
    opening: "Thanks for sending over your ICP. Here is what stands out to me before you start your research.",
    closing: "Carry this into research: for every account, ask whether the pain is happening right now, not someday.",
    pending:
      "Thanks for putting real thought into this ICP. I couldn't get to a full review right now, so treat it as your working filter. As you research, check each account against every part of it, and notice where an account almost fits but not quite, because that is usually where your definition needs sharpening. Bring what you learn to our next check-in and we'll tighten it together.",
    notAnAttempt:
      "This doesn't read as a real attempt at an ICP yet, so there is nothing here I can coach you on; before you research, write out in your own words which accounts you would go after and why, and a rough first try is fine as long as it is really yours.",
  },
};
