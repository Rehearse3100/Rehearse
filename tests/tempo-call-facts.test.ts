/**
 * tempo-call-facts.test.ts
 * Dana Reyes's key facts (lib/server/tempo-call-facts.ts) and the card built from them
 * (lib/server/tempo-call-cards.ts; design: docs/call-scoring-design.md, section 7).
 * The card as it was before the facts list existed is kept here, word for word, and is
 * proven to be that card by the hash tests/call-brain.test.ts has pinned since the cards
 * were written. Against it: the card built from the list is the same card, field for
 * field, and renders to the same prompt, byte for byte; what she shares freely and her
 * reveal ladder are the list, in list order; Dr. Kim's card is untouched; and the facts
 * file stays on the server.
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

/** SHA-256 of the rendered cards as pinned in tests/call-brain.test.ts since 2026-11-19. */
const OLD_DANA_HASH = "4bc553960f4cd80b23496141b827727679418bedd3a880b067c5c00b7c41a39d";
const DR_KIM_HASH = "3dfd0800a8b51b49765e17da80efcb6d70c762e41ab91e6260b03290d4b0c3a7";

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

// ── The move ───

describe("Dana's card reads its facts from one list", () => {
  it("the card built from the list is the old card, field for field, and renders byte for byte the same", () => {
    expect(DANA).toEqual(OLD_DANA_CARD);
    expect(buildCardPrompt(DANA)).toBe(buildCardPrompt(OLD_DANA_CARD));
    expect(sha256(buildCardPrompt(DANA))).toBe(OLD_DANA_HASH);
  });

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
