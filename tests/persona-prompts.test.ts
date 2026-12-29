/**
 * persona-prompts.test.ts
 * The /api/chat personas' system prompts, built on the server
 * (lib/server/persona-prompts.ts) from a persona key: each one is byte-for-byte what
 * the browser built and sent before (the Tempo negotiation prompts pinned by the SHA-256
 * of the old client-built strings, taken before the move; the legacy ones against the old
 * client construction). Dana and Dr. Kim are not here any more: the live calls use the
 * shared call brain (tests/call-brain.test.ts pins its prompts). The module refuses to
 * load in a browser, and no "use client"
 * file reaches it through its imports (the import graph is walked), nor holds the
 * prompt text itself. The same reachability guard covers the shared call brain's card
 * text: lib/server/call-prompt.ts (the shared rules), lib/server/tempo-call-cards.ts
 * (the Dana and Dr. Kim cards) and lib/server/tempo-call-facts.ts (the personas' key
 * facts, which the cards read), and every file under lib/server/scoring/ (the rubric
 * engine, its rubrics and the Prospecting scoring config) plus lib/server/tempo-prospecting-grading.ts,
 * which no browser file may import at all, not even for a type.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_PERSONAS, LEGACY_CHAT_STAGES } from "@/lib/chat-personas";
import { OBJECTIONS_COUNT } from "@/lib/constants";
import { buildVoiceSystemPrompt } from "@/lib/persona-voice";
import { buildPersonaSystemPrompt } from "@/lib/server/persona-prompts";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const ROOT = path.resolve(__dirname, "..");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("each persona's system prompt is exactly what the browser sent before", () => {
  // SHA-256 of the client-built strings before the move (2026-11-06): the two
  // negotiation scenario prompts as they were.
  const BEFORE: Record<string, string> = {
    tempo_negotiation_a: "09bd3f2071666c5ba75cb06b60fef7c2ec00d01f3a731319ed48caa7ab0280dd",
    tempo_negotiation_b: "20dfd6d2dc97c8c1d034f2f80511b31bd3b04f53f6268882b434fe6b793eee09",
  };

  it("the two Tempo negotiation personas", () => {
    for (const persona of ["tempo_negotiation_a", "tempo_negotiation_b"] as const) {
      expect(sha256(buildPersonaSystemPrompt(persona)), persona).toBe(BEFORE[persona]);
    }
  });

  it("a legacy simulation: its own prompt, the listening rules and the stage's hint, as each stage component built it", () => {
    const simulationPrompt = "  You are Pat, owner of a bakery. Be brief.  ";
    // The hints exactly as the legacy stage components wrote them before.
    const oldHints: Record<string, string> = {
      prospecting: "PROSPECTING STAGE: You are on a short cold call. Be busy but fair.",
      discovery: "DISCOVERY STAGE: Answer the student's questions in character. Do not agree to buy yet.",
      close: "CLOSE STAGE: The student should ask for the sale clearly. Push back with realistic hesitation. Stay in character.",
    };
    for (const stage of ["prospecting", "discovery", "close"] as const) {
      expect(buildPersonaSystemPrompt("simulation", { simulationPrompt, legacyStage: stage }), stage).toBe(
        buildVoiceSystemPrompt(simulationPrompt, oldHints[stage])
      );
    }
    const pitchText = "Our ovens cut energy use by a third.";
    expect(buildPersonaSystemPrompt("simulation", { simulationPrompt, legacyStage: "objections", pitchText })).toBe(
      buildVoiceSystemPrompt(
        simulationPrompt,
        `OBJECTIONS STAGE: The student pitched: """${pitchText}""" Raise ${OBJECTIONS_COUNT} specific objections (price, timing, fit). Push back realistically.`
      )
    );
    // No saved pitch: "" as the browser used.
    expect(buildPersonaSystemPrompt("simulation", { simulationPrompt, legacyStage: "objections" })).toContain(
      'The student pitched: """"""'
    );
  });

  it("every persona key and legacy stage is covered", () => {
    expect([...CHAT_PERSONAS]).toEqual(["tempo_discovery", "tempo_objections", "tempo_negotiation_a", "tempo_negotiation_b", "simulation"]);
    expect([...LEGACY_CHAT_STAGES]).toEqual(["prospecting", "discovery", "objections", "close"]);
  });
});

describe("the prompts stay on the server", () => {
  it("the module refuses to load where a browser window exists", async () => {
    vi.stubGlobal("window", {});
    await expect(import("@/lib/server/persona-prompts")).rejects.toThrow(/server-only/);
  });

  /** Every .ts/.tsx file under these folders. */
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        return name === "node_modules" || name.startsWith(".") ? [] : sourceFiles(full);
      }
      return /\.tsx?$/.test(name) ? [full] : [];
    });
  }

  /** The project files a file imports at runtime (type-only imports are erased, so they don't count). */
  function runtimeImports(file: string): string[] {
    const source = readFileSync(file, "utf8");
    const specs = [
      // [^;] already spans lines, so multi-line import lists match without the s flag.
      ...Array.from(source.matchAll(/^\s*import\s+(?!type\s)[^;]*?from\s+["']([^"']+)["']/gm), (m) => m[1] ?? ""),
      ...Array.from(source.matchAll(/^\s*export\s+(?!type\s)[^;]*?from\s+["']([^"']+)["']/gm), (m) => m[1] ?? ""),
      ...Array.from(source.matchAll(/^\s*import\s+["']([^"']+)["']/gm), (m) => m[1] ?? ""),
      ...Array.from(source.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g), (m) => m[1] ?? ""),
    ];
    return specs.flatMap((spec) => {
      const base = spec.startsWith("@/") ? path.join(ROOT, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(file), spec) : null;
      if (!base) {
        return [];
      }
      const found = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")].find(
        (candidate) => existsSync(candidate) && statSync(candidate).isFile()
      );
      return found ? [found] : [];
    });
  }

  const files = ["app", "components", "hooks", "lib"].flatMap((dir) => sourceFiles(path.join(ROOT, dir)));
  const clientFiles = files.filter((file) => /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*["']use client["']/.test(readFileSync(file, "utf8")));
  const serverModule = path.join(ROOT, "lib", "server", "persona-prompts.ts");
  // Server-only modules that hold persona or card text: none may reach the browser.
  const serverOnlyModules = [
    serverModule,
    path.join(ROOT, "lib", "server", "call-prompt.ts"),
    path.join(ROOT, "lib", "server", "tempo-call-cards.ts"),
    path.join(ROOT, "lib", "server", "tempo-call-facts.ts"),
  ];

  /** Every file a "use client" file reaches through its runtime imports (the client files included). */
  function reachableFromClient(): Set<string> {
    const reachable = new Set<string>();
    const queue = [...clientFiles];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (reachable.has(file)) {
        continue;
      }
      reachable.add(file);
      queue.push(...runtimeImports(file));
    }
    return reachable;
  }

  it("no \"use client\" file reaches lib/server/persona-prompts.ts, call-prompt.ts, tempo-call-cards.ts or tempo-call-facts.ts through its imports", () => {
    expect(clientFiles.length).toBeGreaterThan(20);
    const reachable = reachableFromClient();
    for (const moduleFile of serverOnlyModules) {
      expect(existsSync(moduleFile), path.relative(ROOT, moduleFile)).toBe(true);
      expect(reachable.has(moduleFile), path.relative(ROOT, moduleFile)).toBe(false);
    }
    // And no client-reachable file holds the persona text itself (phrases found only in
    // the prompts and stage hints; the Objection Handling tips the student sees say
    // "Dr. Kim leads with price…" on purpose).
    for (const file of Array.from(reachable)) {
      const source = readFileSync(file, "utf8");
      for (const marker of [
        "You are Dana Reyes",
        "You are Dr. Saul Kim",
        "YOUR HIDDEN SITUATION",
        "Take 25% off or we walk",
        "OBJECTION HANDLING STAGE:",
        "DISCOVERY STAGE: Ask open-ended questions",
        "You are a character in a live voice role-play",
      ]) {
        expect(source.includes(marker), `${path.relative(ROOT, file)}: ${marker}`).toBe(false);
      }
    }
    // The chat route is the module's server-side reader.
    expect(runtimeImports(path.join(ROOT, "app", "api", "chat", "route.ts"))).toContain(serverModule);
  });

  it("no \"use client\" file reaches anything under lib/server/scoring/ (the rubric engine) or the Tempo Prospecting grading module, nor imports them even for a type", () => {
    const scoringDir = path.join(ROOT, "lib", "server", "scoring");
    const gradingModule = path.join(ROOT, "lib", "server", "tempo-prospecting-grading.ts");
    const scoringModules = [...sourceFiles(scoringDir), gradingModule];
    expect(scoringModules.map((file) => path.relative(scoringDir, file))).toEqual(
      expect.arrayContaining([
        "badges.ts",
        "grade.ts",
        "judge.ts",
        "marks.ts",
        "note.ts",
        "rubric.ts",
        path.join("rubrics", "tempo-icp.ts"),
        path.join("rubrics", "tempo-opening-message.ts"),
        path.join("rubrics", "tempo-prospecting.ts"),
      ])
    );
    const reachable = reachableFromClient();
    for (const moduleFile of scoringModules) {
      expect(reachable.has(moduleFile), path.relative(ROOT, moduleFile)).toBe(false);
    }
    // Type-only imports are erased at runtime, but a browser file may not name them in any import.
    const scoringImport = /(?:from|import)\s*\(?\s*["'][^"']*server\/(?:scoring|tempo-prospecting-grading)[^"']*["']/;
    for (const file of Array.from(reachable)) {
      expect(scoringImport.test(readFileSync(file, "utf8")), path.relative(ROOT, file)).toBe(false);
    }
    // Every scoring module carries the browser guard.
    for (const moduleFile of scoringModules) {
      expect(readFileSync(moduleFile, "utf8"), path.relative(ROOT, moduleFile)).toContain('if (typeof window !== "undefined")');
    }
    // The ICP, complete-stage and grade-badges routes are the server-side readers, through the grading module.
    expect(runtimeImports(gradingModule)).toContain(path.join(scoringDir, "grade.ts"));
    expect(runtimeImports(gradingModule)).toContain(path.join(scoringDir, "badges.ts"));
    for (const route of ["icp-check", "complete-stage", "grade-badges"]) {
      expect(runtimeImports(path.join(ROOT, "app", "api", "student", route, "route.ts")), route).toContain(gradingModule);
    }
  });
});
