/**
 * call-io-provider.ts
 * Which vendor the live call's I/O runs on, and the one place that builds it. Client-safe:
 * an id and a builder, no keys. The voice hook (hooks/useSimulationVoiceSession.ts) asks
 * createCallIO for its call I/O (the contracts in lib/call-io.ts) and never names a vendor.
 * Adding a provider: implement the contracts in a module of its own, add its id and its
 * builder here, and change CALL_IO_PROVIDER. The hook doesn't change.
 */

import type { CallIO, CallIOHost } from "@/lib/call-io";
import { createAnamCallIO } from "@/lib/call-io-anam";

/** The providers there are. */
export const CALL_IO_PROVIDERS = ["anam"] as const;

export type CallIOProvider = (typeof CALL_IO_PROVIDERS)[number];

/** The provider the live call uses. */
export const CALL_IO_PROVIDER: CallIOProvider = "anam";

/** Each provider's builder. */
const CALL_IO_BUILDERS: Record<CallIOProvider, (host: CallIOHost) => CallIO> = {
  anam: createAnamCallIO,
};

/**
 * Builds the call I/O for one voice hook, on the provider CALL_IO_PROVIDER names.
 * @param host - The hook's face ref and its "is the call active" check
 * @returns The composed call I/O (hearing, voice and face)
 */
export function createCallIO(host: CallIOHost): CallIO {
  return CALL_IO_BUILDERS[CALL_IO_PROVIDER](host);
}
