/**
 * tempo-opening-message.ts — SERVER ONLY
 * Tempo's opening-message rubric for the generic scoring engine (lib/server/scoring/grade.ts),
 * graded when Prospecting is submitted (lib/server/tempo-prospecting-grading.ts, called
 * by app/api/student/complete-stage). Content only: a real-attempt gate (junk, placeholder
 * text or fewer than 15 words scores 0; a weak or pushy message passes), then four rows
 * weighted 30 / 30 / 20 / 20, each with checks the AI judges (true-or-false statements)
 * or code evaluates (the length), coaching sentences safe to show a student and the
 * manager-note copy.
 * The rubric is built per submission by buildTempoOpeningRubric from the selected
 * account's facts, loaded on the server at grading time: the keyed trigger goes only into
 * the trigger check's needed fact (which the judge sees and the note writer never does),
 * and the keyed trigger and the account's other hidden-field values become the note's
 * forbidden terms. Keep the text abstract: no named accounts or people.
 */

import type { CheckCredit, Rubric, Submission } from "@/lib/server/scoring/rubric";
import { fieldValue } from "@/lib/server/scoring/rubric";
import { countWords } from "@/lib/tempo-prospecting";

// The `server-only` package isn't installed; this guard fails fast if a bundle ever
// runs this module in a browser.
if (typeof window !== "undefined") {
  throw new Error("lib/server/scoring/rubrics/tempo-opening-message.ts is server-only: the rubric must never reach the browser.");
}

// ── Submission ───

const OPENING_MESSAGE_FIELD = { id: "openingMessage", label: "Opening message" } as const;

/** The opening message as a one-field submission. */
export function buildTempoOpeningSubmission(message: string): Submission {
  return { fields: [{ ...OPENING_MESSAGE_FIELD, value: message }] };
}

// ── Length (code only) ───

/** The longest opening message that earns the length check (the wizard's own word count). */
export const OPENING_MESSAGE_MAX_WORDS = 120;

/** A message shorter than this fails the real-attempt gate in code, without asking the AI. */
export const OPENING_MESSAGE_MIN_WORDS = 15;

/** Full credit at 120 words or fewer, otherwise none. */
function scoreLength(submission: Submission): CheckCredit {
  return countWords(fieldValue(submission, OPENING_MESSAGE_FIELD.id)) <= OPENING_MESSAGE_MAX_WORDS ? 1 : 0;
}

// ── Facts ───

/** The selected account's server-only facts, loaded at grading time. */
export type TempoOpeningFacts = {
  /** The account's keyed trigger, or null when it couldn't be loaded. */
  keyedTrigger: string | null;
  /** The account's other hidden-field values (class, subtype, fit rank, trigger quality, best contact, why). */
  otherHiddenValues: readonly string[];
};

/** The trigger check's needed fact: the account's real recent event. */
function triggerFact(keyedTrigger: string): string {
  return `The account's real recent event: ${keyedTrigger} An event the message names counts only if it is this event or clearly the same one.`;
}

// ── Rubric ───

export const TEMPO_OPENING_RUBRIC_ID = "tempo-opening-message";
export const TEMPO_OPENING_RUBRIC_VERSION = "tempo-opening-v2";

/**
 * The opening-message rubric for one account. The keyed trigger reaches only the trigger
 * check's needs; without it the check is judged on the message alone. The forbidden terms
 * are the keyed trigger and the other hidden-field values (empty values are left out).
 */
export function buildTempoOpeningRubric(facts: TempoOpeningFacts): Rubric {
  const keyedTrigger = facts.keyedTrigger?.trim() ?? "";
  return {
    id: TEMPO_OPENING_RUBRIC_ID,
    version: TEMPO_OPENING_RUBRIC_VERSION,
    context:
      "The submission is a sales student's opening outreach message (a short email or social message) to one contact at one prospect account, written after researching that account. The student sells Tempo, scheduling software for appointment-based, multi-location service businesses such as dental, veterinary or physical therapy groups. Tempo is the seller's product; the buyer is the prospect account.",
    gate: {
      statement:
        "The submission is a genuine attempt at an outreach message to a prospect, written in real sentences, even if it is weak or pushy.",
      minWords: OPENING_MESSAGE_MIN_WORDS,
    },
    rows: [
      {
        id: "trigger",
        topic: "Anchored on the trigger event",
        weight: 30,
        checks: [
          {
            id: "trigger_named",
            kind: "ai",
            statement: "The message names a specific, recent event at this account, not a general industry trend or a generic compliment.",
            ...(keyedTrigger ? { needs: triggerFact(keyedTrigger) } : {}),
          },
          {
            id: "trigger_reason_now",
            kind: "ai",
            statement: "The message gives that event as the reason for reaching out now.",
          },
        ],
        coaching: {
          met: "You opened on something that just happened at their business, which tells them why you are writing today.",
          partial: "There is a hint of timing here, but tie your message clearly to what just happened at their business.",
          missing: "Give them a reason this lands today: open with something that just happened at their business, found in your research.",
        },
      },
      {
        id: "buyer_problem",
        topic: "Leads with the buyer's problem",
        weight: 30,
        checks: [
          {
            id: "problem_first",
            kind: "ai",
            statement:
              "The first two sentences of the message are about the buyer's situation, not about Tempo or its features. A greeting line does not count as a sentence.",
          },
          {
            id: "problem_named",
            kind: "ai",
            statement: "The message names a problem this buyer plausibly has, given that they run appointment-based locations.",
          },
        ],
        coaching: {
          met: "You started with their world instead of ours, which is what earns a reply from a busy operator.",
          partial: "You get to their problem eventually; move it up so your opening lines are about them, not us.",
          missing: "Lead with the problem they live with every day, not with what our product does.",
        },
      },
      {
        id: "no_feature_dump",
        topic: "No feature dump",
        weight: 20,
        checks: [
          {
            id: "one_capability",
            kind: "ai",
            statement: "The message mentions at most one product capability or feature.",
          },
          { id: "length", kind: "code", evaluate: scoreLength },
        ],
        coaching: {
          met: "You kept the product to one idea and the message tight, which respects their time.",
          partial: "Trim the product talk and tighten it up: one idea they care about lands better than a list.",
          missing: "This reads like a feature list; cut it back to one idea that matters to them and keep it brief.",
        },
      },
      {
        id: "soft_ask",
        topic: "One clear, soft ask",
        weight: 20,
        checks: [
          {
            id: "single_request",
            kind: "ai",
            statement: "The message ends with exactly one request.",
          },
          {
            id: "low_commitment",
            kind: "ai",
            statement: "The request is low-commitment, such as a short call or a quick reply, not a demo, a long meeting or a purchase.",
          },
        ],
        coaching: {
          met: "You closed with one clear, easy ask, which makes saying yes simple.",
          partial: "Your close is there, but make it a single, easy next step they could agree to without much thought.",
          missing: "End with one clear, easy ask so they know exactly what you would like them to do next.",
        },
      },
    ],
    forbiddenTerms: [keyedTrigger, ...facts.otherHiddenValues.map((value) => value.trim())].filter((term) => term.length > 0),
    note: {
      writer: "a sales manager at Tempo",
      reader: "a new sales rep on your team",
      subject: "the opening outreach message they just drafted for a prospect",
      opening: "Thanks for drafting your opening message. Here is my honest read before anything like it goes out to a buyer.",
      closing: "Before you send a message like this, read it once as the buyer would and ask yourself whether you would reply.",
      pending:
        "Thanks for drafting your opening message. I couldn't get to a full read right now, so I will come back to it. In the meantime, read it once as the buyer would and ask yourself whether you would reply, then bring it to our next check-in.",
      notAnAttempt:
        "This doesn't read as a real opening message yet, so there is nothing here I can coach you on; write the message you would actually send this buyer, in full sentences, even if it is rough.",
    },
  };
}
