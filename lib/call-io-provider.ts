/**
 * call-io-provider.ts
 * Which vendor the live call's I/O runs on, and the one place that builds it. Client-safe:
 * ids and builders, no keys. The voice hook (hooks/useSimulationVoiceSession.ts) asks
 * createCallIO for its call I/O (the contracts in lib/call-io.ts) and never names a vendor.
 * - "anam": one vendor for hearing, voice and face (lib/call-io-anam.ts). The live call.
 * - "split": three separate plugs composed by lib/call-io-compose.ts: Deepgram hears
 *   (lib/call-io-deepgram.ts), ElevenLabs speaks (lib/call-io-elevenlabs.ts), and with no
 *   avatar yet the speakers play the voice (lib/call-io-voice-only.ts). Testers only: the
 *   server page picks it (lib/tempo-test-bypass.ts) and passes it down to the hook.
 * Adding a provider: implement the contracts in a module of its own and add its id and its
 * builder here. Changing CALL_IO_PROVIDER changes the live call. The hook doesn't change.
 */

import type { CallIO, CallIOHost, CallIOSession } from "@/lib/call-io";
import { createAnamCallIO } from "@/lib/call-io-anam";
import { composeCallIO } from "@/lib/call-io-compose";
import { createDeepgramHearing } from "@/lib/call-io-deepgram";
import { createElevenLabsVoice } from "@/lib/call-io-elevenlabs";
import { createSpeakerSink, createVoiceOnlyFace } from "@/lib/call-io-voice-only";

/** The providers there are. */
export const CALL_IO_PROVIDERS = ["anam", "split"] as const;

export type CallIOProvider = (typeof CALL_IO_PROVIDERS)[number];

/** The provider the live call uses. */
export const CALL_IO_PROVIDER: CallIOProvider = "anam";

/**
 * The call I/O on three separate plugs. The hearing and the voice ask our server for what
 * they need per session, so they read the session the hook gives the face (face.prepare).
 */
function createSplitCallIO(host: CallIOHost): CallIO {
  let session: CallIOSession | null = null;
  const readSession = (): CallIOSession | null => session;
  // No avatar yet: the speakers play the voice, and the face part lets them play.
  const sink = createSpeakerSink();
  const io = composeCallIO({
    hearing: createDeepgramHearing({ session: readSession, isActive: host.isActive }),
    voice: createElevenLabsVoice({ session: readSession, sink }),
    face: createVoiceOnlyFace(host, sink),
  });
  return {
    ...io,
    face: {
      ...io.face,
      prepare: (next: CallIOSession): void => {
        session = next;
        io.face.prepare(next);
      },
    },
  };
}

/** Each provider's builder. */
const CALL_IO_BUILDERS: Record<CallIOProvider, (host: CallIOHost) => CallIO> = {
  anam: createAnamCallIO,
  split: createSplitCallIO,
};

/**
 * Builds the call I/O for one voice hook.
 * @param host - The hook's face ref and its "is the call active" check
 * @param provider - Which provider to build on (the live call's, CALL_IO_PROVIDER, by default)
 * @returns The composed call I/O (hearing, voice and face)
 */
export function createCallIO(host: CallIOHost, provider: CallIOProvider = CALL_IO_PROVIDER): CallIO {
  return CALL_IO_BUILDERS[provider](host);
}
