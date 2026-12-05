import { Attribution } from 'ox/erc8021';
import type { Hex } from 'viem';

/**
 * Base Builder Codes (ERC-8021): an attribution suffix appended to transaction calldata so Base credits the activity
 * to AgentSettle on base.dev. Contracts ignore the trailing bytes; it costs 16 gas per non-zero byte.
 * The code comes from base.dev > Settings > Builder Codes and is public (it is visible in every transaction).
 */
const CODE_FORMAT = /^[A-Za-z0-9_-]{1,64}$/;

export function builderCodeSuffix(code: string | undefined): Hex | undefined {
  const c = code?.trim();
  if (!c) return undefined;
  if (!CODE_FORMAT.test(c)) throw new Error(`BASE_BUILDER_CODE "${c}" doesn't look like a Builder Code (copy it from base.dev > Settings > Builder Codes)`);
  return Attribution.toDataSuffix({ codes: [c] });
}

/** The suffix configured in the environment (BASE_BUILDER_CODE), if any. */
export const envBuilderCodeSuffix = (env: NodeJS.ProcessEnv = process.env): Hex | undefined => builderCodeSuffix(env.BASE_BUILDER_CODE);
