/**
 * prospect-research-chat-route.test.ts
 * POST /api/student/prospect-research-chat against a fake database client and a mocked
 * OpenAI client (no network, no live database): the request's model settings, the
 * server-built system prompt followed by the history and the new message, and the reply.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/student/prospect-research-chat/route";
import { buildServerScopedResearchPrompt, type ProspectDirectoryCompanyRow } from "@/lib/tempo-prospect-directory";

// ── Fakes ───

const state = vi.hoisted(() => ({
  create: vi.fn(),
  rows: {} as Record<string, unknown>,
}));

vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: state.create } };
  },
}));

vi.mock("@/lib/api-auth", () => ({
  requireStudentApi: vi.fn(async () => ({ ok: true, session: { studentId: "student-1" } })),
}));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from(table: string) {
      const result = { data: state.rows[table] ?? null, error: null };
      const builder = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: () => Promise.resolve(result),
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    },
  }),
}));

// ── Fixtures ───

/** The company as the route builds it from the two directory tables below. */
const COMPANY: ProspectDirectoryCompanyRow = {
  id: "company-1",
  name: "Harbor Dental Group",
  industry: "Dental",
  sizeLabel: "8 locations",
  signalHint: "Hiring front-desk staff",
  hiddenClaim: null,
  contacts: [{ name: "Ana Ruiz", title: "Office Manager", department: "Operations" }],
  isTarget: false,
};

function request(body: unknown): Request {
  return new Request("http://x/api/student/prospect-research-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  state.create.mockReset();
  state.create.mockResolvedValue({ choices: [{ message: { content: "Ana Ruiz, the Office Manager." } }] });
  state.rows = {
    attempts: { id: "attempt-1", simulation_id: "sim-1", stage_data: { directoryCompanyIds: ["company-1"] } },
    crm_prospect_directory: {
      id: "company-1",
      company_name: "Harbor Dental Group",
      industry: "Dental",
      size_locations: "8 locations",
      signal_hint: "Hiring front-desk staff",
      hidden_claim: null,
      entry_type: "distractor",
    },
    crm_prospect_contacts: [{ contact_name: "Ana Ruiz", contact_title: "Office Manager", department: "Operations" }],
  };
  vi.stubEnv("OPENAI_API_KEY", "test-key");
});

// ── Route ───

describe("POST /api/student/prospect-research-chat", () => {
  it("asks gpt-6-luna with the cap under max_completion_tokens: the server's prompt, the history, then the new message", async () => {
    const res = await POST(
      request({
        attemptId: "attempt-1",
        companyId: "company-1",
        messages: [
          { role: "user", content: "How many offices?" },
          { role: "assistant", content: "Eight." },
        ],
        newMessage: "Who runs the front desk?",
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reply: "Ana Ruiz, the Office Manager." });

    expect(state.create).toHaveBeenCalledTimes(1);
    const args = state.create.mock.calls[0]?.[0] as { messages: Array<{ role: string; content: string }> };
    expect(args).toMatchObject({ model: "gpt-6-luna", reasoning_effort: "none", max_completion_tokens: 120 });
    expect(args).not.toHaveProperty("max_tokens");
    expect(args.messages).toEqual([
      { role: "system", content: buildServerScopedResearchPrompt(COMPANY, 1) },
      { role: "user", content: "How many offices?" },
      { role: "assistant", content: "Eight." },
      { role: "user", content: "Who runs the front desk?" },
    ]);
  });
});
