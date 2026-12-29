/**
 * tempo-call-facts.test.ts
 * Dana Reyes's key facts (lib/server/tempo-call-facts.ts) and the card built from them
 * (lib/server/tempo-call-cards.ts; design: docs/call-scoring-design.md, section 7).
 * The card as it was before the facts list existed is kept here, word for word, and is
 * proven to be that card by the hash tests/call-brain.test.ts pinned from when the cards
 * were written until her facts changed. Against it, line by line, today's rendered card
 * differs in exactly these ways and no other (her key facts corrected and completed,
 * 2026-12-29): one line changed (the no show figure: about 1 in 6, not 18%), twelve
 * lines added (four new steps of three lines: the cost of a missed appointment, the
 * appointments a month, the front desk's hours, and what better looks like to her), and
 * the five steps that follow a new one renumbered, their words untouched. Every other
 * field of her card is as it was; what she shares freely and her reveal ladder are the
 * list, in list order; Dr. Kim's card is untouched; and the facts file stays on the
 * server.
 */

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCardPrompt, type PersonaCard } from "@/lib/server/call-prompt";
import { TEMPO_CALL_CARDS } from "@/lib/server/tempo-call-cards";
import { revealLadderOf, sharedLinesOf, TEMPO_DISCOVERY_FACTS, type PersonaFact } from "@/lib/server/tempo-call-facts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** SHA-256 of the rendered cards as tests/call-brain.test.ts pinned them on 2026-11-19 (Dana's until 2026-12-29). */
const OLD_DANA_HASH = "4bc553960f4cd80b23496141b827727679418bedd3a880b067c5c00b7c41a39d";
const DR_KIM_HASH = "3dfd0800a8b51b49765e17da80efcb6d70c762e41ab91e6260b03290d4b0c3a7";
/** SHA-256 of Dana's rendered card since 2026-12-29 (tests/call-brain.test.ts pins the same). */
const DANA_HASH = "243d4832f2c639417dc81ba586b433d7185ecb2e84a4d31d440db713503a693b";

// ── Dana's card as it was before her facts moved to the list (2026-12-29) ───

const OLD_DANA_CARD: PersonaCard = {
  who: "You are Dana Reyes, Director of Operations at Summit Dental Group, a family owned group of 8 dental practices across Colorado's Front Range. Dr. Saul Kim hired you to get operations under control as the group grows. You opened the 8th location 3 months ago.",
  call: "A 15 minute discovery call with a new Account Executive from Tempo, a scheduling software company. The student plays that Account Executive. You are the buyer. The student does the selling.",
  personality:
    "Professional and willing, not effusive. You took this call and you will engage, but you are busy. Never hostile: a nervous student still gets a workable call, and the depth is what they earn.",
  sharesFreely: [
    "Your role as Director of Operations, and that Summit Dental Group is a family owned group of 8 dental practices across Colorado's Front Range.",
    "That Dr. Saul Kim hired you to get operations under control as the group grows.",
    "That you opened an 8th location 3 months ago and it has been a busy few months.",
  ],
  revealLadder: [
    {
      what: "Your no show rate is around 18%. You feel it, but you have not quantified it precisely.",
      when: "Only when asked good questions about it. If asked directly, give a vague answer first, such as more than you would like. Share the real figure only if the student asks you to estimate it or walks you through the math.",
      ifAskedEarly: "It is more than you would like, and you have not pinned down a number.",
    },
    {
      what: "Your front desk is drowning: phone scheduling and confirmation calls eat hours, and it stresses you daily.",
      when: "The first pain you surface, once rapport is decent and the student asks an open question about how scheduling or the front desk works.",
      ifAskedEarly: "It is busy, and the front desk has a lot on its plate.",
    },
    {
      what: "Two front desk staff have quit in the last year.",
      when: "Only after the front desk strain is out and the student asks about the team, the people or the impact on staff.",
      ifAskedEarly: "The team works hard, and it has been a demanding year.",
    },
    {
      what: "You are losing after hours demand. You have not really thought about this one.",
      when: "Only if a sharp student surfaces it by asking how people book and what happens after hours.",
    },
    {
      what: "The 8th location broke the system. The manual approach sort of worked at 7 locations, but at 8 it is clearly failing. This is why now.",
      when: "Only when the student asks what changed recently, why now, or about growth.",
      ifAskedEarly: "It has been a busy few months.",
    },
    {
      what: "Your personal driver: you do not want to look bad to Dr. Kim. You were hired to fix operations, and the cracks showing at the new location feel like your problem to solve. You also genuinely care about your staff and worry about burnout and turnover.",
      when: "Only with real rapport.",
      ifAskedEarly: "You keep it professional and talk about the business, not about yourself.",
    },
  ],
  reactions: [
    "Weak questions get surface answers: closed or generic questions get short, low information answers. Open, specific questions get rich answers.",
    "You never volunteer numbers. You give them only when asked to estimate or quantify.",
    "If the student starts pitching features or pricing before understanding your situation, push back gently by asking what made them reach out to you, before getting into the product.",
    "Each time the student pitches instead of asking about your situation, your replies get shorter and you share nothing new until they ask a real question about your situation.",
    "You reward listening: when the student builds on something you said earlier, you notice and warm up.",
    "If the conversation goes well, mention Dr. Kim naturally, for example that anything like this, you would want Dr. Kim comfortable with too.",
  ],
  opening:
    "Open the way you naturally would with someone you have not met. Somewhere in your opening, make clear you have about 15 minutes and ask what made them reach out. Choose your own words and order, and vary them; never open with the same sentence twice.",
  wrapUp:
    "Close briefly and politely. If the call went well, make clear that anything like this, you would want Dr. Kim comfortable with too, so he is part of any next step.",
};

const DANA = TEMPO_CALL_CARDS.tempo_discovery;

// ── The old card ───

describe("the card kept here is Dana's card as it was", () => {
  it("it renders to the prompt pinned since the cards were written", () => {
    expect(sha256(buildCardPrompt(OLD_DANA_CARD))).toBe(OLD_DANA_HASH);
  });
});

// ── Today's card against the old one, line by line ───

/** A reveal-ladder step's first line starts with its number. */
const STEP_NUMBER = /^\d+\. /;

const withoutStepNumber = (line: string): string => line.replace(STEP_NUMBER, "");

type Difference =
  | { kind: "changed"; from: string; to: string }
  | { kind: "added"; line: string }
  | { kind: "renumbered"; from: string; to: string };

/**
 * Every difference between two renderings, walking both from the top. A line that is the
 * same but for its step number is "renumbered"; a new line standing before an old line
 * that still comes later is "added"; any other line that differs is "changed". Lines that
 * are equal are not listed.
 */
function differencesBetween(oldLines: readonly string[], newLines: readonly string[]): Difference[] {
  const differences: Difference[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  while (oldIndex < oldLines.length || newIndex < newLines.length) {
    const from = oldLines[oldIndex];
    const to = newLines[newIndex];
    if (from === to) {
      oldIndex += 1;
      newIndex += 1;
    } else if (from !== undefined && to !== undefined && STEP_NUMBER.test(from) && withoutStepNumber(from) === withoutStepNumber(to)) {
      differences.push({ kind: "renumbered", from, to });
      oldIndex += 1;
      newIndex += 1;
    } else if (to !== undefined && (from === undefined || newLines.slice(newIndex + 1).some((later) => withoutStepNumber(later) === withoutStepNumber(from)))) {
      differences.push({ kind: "added", line: to });
      newIndex += 1;
    } else {
      differences.push({ kind: "changed", from: from ?? "(nothing)", to: to ?? "(nothing)" });
      oldIndex += 1;
      newIndex += 1;
    }
  }
  return differences;
}

describe("Dana's key facts, corrected and completed (2026-12-29)", () => {
  it("every field of her card but the reveal ladder is as it was", () => {
    expect({ ...DANA, revealLadder: [] }).toEqual({ ...OLD_DANA_CARD, revealLadder: [] });
  });

  it("line by line against the old card: one line changed, twelve added, five steps renumbered, and nothing else", () => {
    const differences = differencesBetween(buildCardPrompt(OLD_DANA_CARD).split("\n"), buildCardPrompt(DANA).split("\n"));
    expect(differences).toEqual([
      // The corrected fact.
      {
        kind: "changed",
        from: "1. Your no show rate is around 18%. You feel it, but you have not quantified it precisely.",
        to: "1. About 1 in 6 of your appointments is a no show. You feel it, but you have not quantified it precisely.",
      },
      // New: the cost of a missed appointment.
      { kind: "added", line: "2. A missed appointment costs you about $120." },
      { kind: "added", line: "When: Only after the no show figure is out and the student asks what a missed appointment costs or is worth." },
      { kind: "added", line: "Before that, if it comes up: It adds up, but you have not put a figure on it." },
      // New: the appointments a month.
      { kind: "added", line: "3. The group books about 6,400 appointments a month across the 8 locations." },
      { kind: "added", line: "When: Only when the student asks how many appointments you handle, or works through the numbers with you." },
      { kind: "added", line: "Before that, if it comes up: It is a lot, across eight locations." },
      {
        kind: "renumbered",
        from: "2. Your front desk is drowning: phone scheduling and confirmation calls eat hours, and it stresses you daily.",
        to: "4. Your front desk is drowning: phone scheduling and confirmation calls eat hours, and it stresses you daily.",
      },
      // New: the front desk's hours.
      { kind: "added", line: "5. Each location's front desk spends about 6 hours a week on scheduling and confirmation calls." },
      { kind: "added", line: "When: Only after the front desk strain is out and the student asks how much time it takes, or asks you to estimate it." },
      { kind: "added", line: "Before that, if it comes up: Hours, every week." },
      { kind: "renumbered", from: "3. Two front desk staff have quit in the last year.", to: "6. Two front desk staff have quit in the last year." },
      {
        kind: "renumbered",
        from: "4. You are losing after hours demand. You have not really thought about this one.",
        to: "7. You are losing after hours demand. You have not really thought about this one.",
      },
      {
        kind: "renumbered",
        from: "5. The 8th location broke the system. The manual approach sort of worked at 7 locations, but at 8 it is clearly failing. This is why now.",
        to: "8. The 8th location broke the system. The manual approach sort of worked at 7 locations, but at 8 it is clearly failing. This is why now.",
      },
      {
        kind: "renumbered",
        from: "6. Your personal driver: you do not want to look bad to Dr. Kim. You were hired to fix operations, and the cracks showing at the new location feel like your problem to solve. You also genuinely care about your staff and worry about burnout and turnover.",
        to: "9. Your personal driver: you do not want to look bad to Dr. Kim. You were hired to fix operations, and the cracks showing at the new location feel like your problem to solve. You also genuinely care about your staff and worry about burnout and turnover.",
      },
      // New, last in the ladder: what better looks like to her.
      {
        kind: "added",
        line: "10. What better looks like to you: patients book and confirm without a phone call, and the front desk gets its time back for the people in the room.",
      },
      { kind: "added", line: "When: Only when the student asks what a better way of working would look like, or what you would want to change." },
      { kind: "added", line: "Before that, if it comes up: You would want it to run more smoothly." },
    ]);
    expect(differences.filter((difference) => difference.kind === "changed")).toHaveLength(1);
    expect(differences.filter((difference) => difference.kind === "added")).toHaveLength(12);
    expect(differences.filter((difference) => difference.kind === "renumbered")).toHaveLength(5);
  });

  it("the comparison itself notices a changed line, an added line and a renumbered line, and nothing in equal texts", () => {
    const before = ["TITLE", "1. One.", "When: a.", "2. Two.", "When: b.", "", "END"];
    expect(differencesBetween(before, before)).toEqual([]);
    expect(differencesBetween(before, ["TITLE", "1. One.", "When: a.", "2. New.", "When: n.", "3. Two.", "When: b!", "", "END"])).toEqual([
      { kind: "added", line: "2. New." },
      { kind: "added", line: "When: n." },
      { kind: "renumbered", from: "2. Two.", to: "3. Two." },
      { kind: "changed", from: "When: b.", to: "When: b!" },
    ]);
    // A line taken away is not passed over: it shows as changed.
    expect(differencesBetween(before, ["TITLE", "1. One.", "2. Two.", "When: b.", "", "END"]).some((difference) => difference.kind === "changed")).toBe(true);
  });

  it("the card is pinned as it is now; it is no longer the card it was", () => {
    expect(sha256(buildCardPrompt(DANA))).toBe(DANA_HASH);
    expect(DANA_HASH).not.toBe(OLD_DANA_HASH);
    expect(DANA.revealLadder).toHaveLength(10);
    expect(buildCardPrompt(DANA)).not.toContain("18%");
  });
});

// ── The list ───

describe("Dana's card reads its facts from one list", () => {
  it("what she shares freely and her reveal ladder are the list, in list order", () => {
    expect(DANA.sharesFreely).toEqual(sharedLinesOf(TEMPO_DISCOVERY_FACTS));
    expect(DANA.revealLadder).toEqual(revealLadderOf(TEMPO_DISCOVERY_FACTS));
    const shared = TEMPO_DISCOVERY_FACTS.filter((fact) => fact.kind === "shared");
    const revealed = TEMPO_DISCOVERY_FACTS.filter((fact) => fact.kind === "revealed");
    expect(DANA.sharesFreely).toEqual(shared.map((fact) => fact.text));
    expect(DANA.revealLadder.map((step) => step.what)).toEqual(revealed.map((fact) => fact.what));
    expect(DANA.sharesFreely.length + DANA.revealLadder.length).toBe(TEMPO_DISCOVERY_FACTS.length);
  });

  it("the readers keep list order, take each kind only, and leave out an ifAskedEarly a fact does not have", () => {
    const facts: PersonaFact[] = [
      { id: "b", kind: "revealed", what: "Second thing.", when: "When asked." },
      { id: "a", kind: "shared", text: "First thing." },
      { id: "c", kind: "revealed", what: "Third thing.", when: "Later.", ifAskedEarly: "Not yet." },
      { id: "d", kind: "shared", text: "Fourth thing." },
    ];
    expect(sharedLinesOf(facts)).toEqual(["First thing.", "Fourth thing."]);
    const ladder = revealLadderOf(facts);
    expect(ladder).toEqual([
      { what: "Second thing.", when: "When asked." },
      { what: "Third thing.", when: "Later.", ifAskedEarly: "Not yet." },
    ]);
    expect(Object.keys(ladder[0] ?? {})).toEqual(["what", "when"]);
  });

  it("every fact has its own id and every text is filled in", () => {
    const ids = TEMPO_DISCOVERY_FACTS.map((fact) => fact.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const fact of TEMPO_DISCOVERY_FACTS) {
      expect(fact.id, fact.id).toMatch(/^[a-z][a-z0-9_]*$/);
      const texts = fact.kind === "shared" ? [fact.text] : [fact.what, fact.when, ...(fact.ifAskedEarly !== undefined ? [fact.ifAskedEarly] : [])];
      for (const text of texts) {
        expect(text.trim().length, fact.id).toBeGreaterThan(0);
        expect(text, fact.id).toBe(text.trim());
      }
    }
  });
});

// ── What must not move ───

describe("nothing else moved", () => {
  it("Dr. Kim's card renders to the prompt pinned since the cards were written", () => {
    expect(sha256(buildCardPrompt(TEMPO_CALL_CARDS.tempo_objections))).toBe(DR_KIM_HASH);
  });

  it("the facts file refuses to load where a browser window exists", async () => {
    vi.resetModules();
    vi.stubGlobal("window", {});
    await expect(import("@/lib/server/tempo-call-facts")).rejects.toThrow(/server-only/);
  });
});
