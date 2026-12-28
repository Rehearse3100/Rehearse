/**
 * call-speech/route.ts
 * POST { attemptId, stage, text } — the persona's speech for the separate call I/O's voice
 * (lib/call-io-elevenlabs.ts). After the shared checks (lib/server/call-io-access.ts: a
 * signed-in student, the test bypass flag, their own Tempo attempt, a call stage, a place
 * in the call line, and the rate cap for speech: 429 past it) the
 * server asks ElevenLabs' HTTP streaming endpoint for the text in that stage's voice and
 * passes the sound straight on as it arrives: 16 kHz, one channel, signed 16-bit,
 * little-endian. The voice id is the attempt's own simulation's (simulations.call_voice_ids,
 * loaded with the checks); the key and the model come from the environment
 * (lib/server/call-voice-config.ts). The browser gets sound only: never the key, the voice
 * id or the model. A simulation with no voice for the stage, and ElevenLabs' errors, are
 * logged here; the browser gets only a generic message. Cancelling the request cancels the
 * speech.
 */

import { NextResponse } from "next/server";
import { checkCallIOAccess } from "@/lib/server/call-io-access";
import { readCallVoiceConfig } from "@/lib/server/call-voice-config";

export const dynamic = "force-dynamic";

/** ElevenLabs' text-to-speech endpoints (the voice id and "/stream" follow). */
const ELEVENLABS_SPEECH_URL = "https://api.elevenlabs.io/v1/text-to-speech";
/** The sound the call's sink takes (lib/call-io.ts): 16 kHz PCM. */
const SPEECH_OUTPUT_FORMAT = "pcm_16000";
/** The longest text spoken in one request (a reply is capped at 200 tokens by the call brain). */
const CALL_SPEECH_MAX_CHARS = 1_000;
const GENERIC_ERROR = "Could not speak the reply.";

/**
 * POST /api/student/call-speech
 * Body: { attemptId, stage: 'discovery' | 'objections', text }
 */
export async function POST(request: Request): Promise<Response> {
  try {
    const access = await checkCallIOAccess(request, { action: "call_speech" });
    if (!access.ok) {
      return access.response;
    }

    const text = typeof access.body.text === "string" ? access.body.text.trim() : "";
    if (!text || text.length > CALL_SPEECH_MAX_CHARS) {
      return NextResponse.json(
        { error: `text is required, up to ${CALL_SPEECH_MAX_CHARS} characters.` },
        { status: 400 }
      );
    }

    const voice = readCallVoiceConfig();
    if (!voice.ok) {
      console.error(`[call-speech] ${voice.missing} is not set.`);
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
    }
    if (!access.voiceId) {
      console.error(
        `[call-speech] the simulation has no voice id for stage '${access.stage}' (simulations.call_voice_ids).`
      );
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
    }

    const url = `${ELEVENLABS_SPEECH_URL}/${encodeURIComponent(access.voiceId)}/stream?output_format=${SPEECH_OUTPUT_FORMAT}`;
    const speech = await fetch(url, {
      method: "POST",
      headers: { "xi-api-key": voice.config.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ text, model_id: voice.config.modelId }),
      signal: request.signal,
    });
    if (!speech.ok || !speech.body) {
      const detail = await speech.text().catch((): string => "");
      console.error("[call-speech] speech failed:", speech.status, detail.slice(0, 500));
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 502 });
    }

    return new Response(speech.body, {
      status: 200,
      headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" },
    });
  } catch (error) {
    // The browser cancelled the request (the student cut in): nothing went wrong.
    if (!request.signal.aborted) {
      console.error("[call-speech] unexpected:", error);
    }
    return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
  }
}
