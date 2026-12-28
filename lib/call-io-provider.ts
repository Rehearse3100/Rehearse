/**
 * call-io-provider.ts
 * Which vendor the live call's I/O runs on, and the one place that builds it. Client-safe:
 * ids and builders, no keys. The voice hook (hooks/useSimulationVoiceSession.ts) asks
 * createCallIO for its call I/O (the contracts in lib/call-io.ts) and never names a vendor.
 * - "anam": one vendor for hearing, voice and face (lib/call-io-anam.ts). The live call.
 * - "split": three separate plugs composed by lib/call-io-compose.ts: Deepgram hears
 *   (lib/call-io-deepgram.ts), ElevenLabs speaks (lib/call-io-elevenlabs.ts), and with no
 *   avatar the speakers play the voice (lib/call-io-voice-only.ts).
 * - "split-face": the same hearing and voice, with an Atmee avatar as the face
 *   (lib/call-io-atmee.ts). The voice's sound goes to the avatar, whose own audio is what
 *   is heard; the speakers' sink isn't built.
 * "split" and "split-face" are for testers only: the server page picks the provider
 * (lib/tempo-test-bypass.ts) and passes it down to the hook.
 * wakeCallIO lets a provider get ready while the student is still in the lobby.
 * Adding a provider: implement the contracts in a module of its own and add its id and its
 * builder here. Changing CALL_IO_PROVIDER changes the live call. The hook doesn't change.
 */

import type { AudioSink, CallIO, CallIOHost, CallIOSession, FacePart } from "@/lib/call-io";
import { createAnamCallIO } from "@/lib/call-io-anam";
import { createAtmeeFace, wakeAtmeeFace } from "@/lib/call-io-atmee";
import { composeCallIO } from "@/lib/call-io-compose";
import { createDeepgramHearing } from "@/lib/call-io-deepgram";
import { createElevenLabsVoice } from "@/lib/call-io-elevenlabs";
import { createSpeakerSink, createVoiceOnlyFace } from "@/lib/call-io-voice-only";

/** The providers there are. */
export const CALL_IO_PROVIDERS = ["anam", "split", "split-face"] as const;

export type CallIOProvider = (typeof CALL_IO_PROVIDERS)[number];

/** The provider the live call uses. */
export const CALL_IO_PROVIDER: CallIOProvider = "anam";

/** A face part, and the sink the voice writes into (the face's own, or the speakers). */
type FaceAndSink = { face: FacePart; sink: AudioSink };

/**
 * The call I/O on three separate plugs. The hearing, the voice and an avatar's face ask
 * our server for what they need per session, so they read the session the hook gives the
 * face (face.prepare).
 */
function createSeparateCallIO(
  host: CallIOHost,
  buildFace: (readSession: () => CallIOSession | null) => FaceAndSink
): CallIO {
  let session: CallIOSession | null = null;
  const readSession = (): CallIOSession | null => session;
  const { face, sink } = buildFace(readSession);
  const io = composeCallIO({
    hearing: createDeepgramHearing({ session: readSession, isActive: host.isActive }),
    voice: createElevenLabsVoice({ session: readSession, sink }),
    face,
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

/** No avatar: the speakers play the voice, and the face part lets them play. */
function createSplitCallIO(host: CallIOHost): CallIO {
  return createSeparateCallIO(host, (): FaceAndSink => {
    const sink = createSpeakerSink();
    return { face: createVoiceOnlyFace(host, sink), sink };
  });
}

/** An Atmee avatar: the voice's sound goes to it, and its own audio is what is heard. */
function createSplitFaceCallIO(host: CallIOHost): CallIO {
  return createSeparateCallIO(host, (readSession: () => CallIOSession | null): FaceAndSink => {
    const face = createAtmeeFace({ host, session: readSession });
    return { face, sink: face.audioSink };
  });
}

/** Each provider's builder. */
const CALL_IO_BUILDERS: Record<CallIOProvider, (host: CallIOHost) => CallIO> = {
  anam: createAnamCallIO,
  split: createSplitCallIO,
  "split-face": createSplitFaceCallIO,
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

/**
 * Lets a provider get ready before the call, while the student is in the lobby. Only
 * "split-face" has something to do: its avatar can take minutes to start after a quiet
 * period, so it is woken now. Safe to call again; nothing is billed for it.
 * @param provider - The provider the call will run on (none: the live call's, which needs nothing)
 * @param session - The student's attempt and the call stage
 */
export function wakeCallIO(provider: CallIOProvider | undefined, session: CallIOSession): void {
  if (provider === "split-face") {
    wakeAtmeeFace(session);
  }
}
