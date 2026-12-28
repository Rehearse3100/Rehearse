/**
 * call-hearing-pass/route.ts
 * POST { attemptId, stage } — a short-lived pass for the separate call I/O's hearing
 * (lib/call-io-deepgram.ts). After the shared checks (lib/server/call-io-access.ts: a
 * signed-in student, the test bypass flag, their own Tempo attempt, a call stage, a place
 * in the call line, and the rate cap for hearing passes: 429 past it) the
 * server asks Deepgram's token grant endpoint for a 30-second token with the server-only
 * key and returns { token, expiresInSeconds }. The browser opens its stream with the token
 * once; the key never leaves the server. Deepgram's errors are logged here; the browser
 * gets only a generic message.
 */

import { NextResponse } from "next/server";
import { checkCallIOAccess } from "@/lib/server/call-io-access";

export const dynamic = "force-dynamic";

/** Deepgram's token grant endpoint. */
const DEEPGRAM_GRANT_URL = "https://api.deepgram.com/v1/auth/grant";
/** Deepgram's default: the pass only has to be valid while the stream is being opened. */
const HEARING_PASS_TTL_SECONDS = 30;
const GENERIC_ERROR = "Could not start the call's hearing.";

type GrantResponse = { access_token?: unknown; expires_in?: unknown };

/**
 * POST /api/student/call-hearing-pass
 * Body: { attemptId, stage: 'discovery' | 'objections' }
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const access = await checkCallIOAccess(request, { action: "call_hearing_pass" });
    if (!access.ok) {
      return access.response;
    }

    const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
    if (!apiKey) {
      console.error("[call-hearing-pass] DEEPGRAM_API_KEY is not set.");
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
    }

    const grant = await fetch(DEEPGRAM_GRANT_URL, {
      method: "POST",
      headers: { Authorization: `Token ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl_seconds: HEARING_PASS_TTL_SECONDS }),
    });
    const text = await grant.text();
    if (!grant.ok) {
      console.error("[call-hearing-pass] grant failed:", grant.status, text.slice(0, 500));
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 502 });
    }

    let parsed: GrantResponse = {};
    try {
      parsed = JSON.parse(text) as GrantResponse;
    } catch {
      parsed = {};
    }
    const token = typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
    if (!token) {
      console.error("[call-hearing-pass] grant returned no token.");
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 502 });
    }
    const expiresInSeconds = typeof parsed.expires_in === "number" ? parsed.expires_in : HEARING_PASS_TTL_SECONDS;

    return NextResponse.json({ token, expiresInSeconds });
  } catch (error) {
    console.error("[call-hearing-pass] unexpected:", error);
    return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
  }
}
