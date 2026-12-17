/**
 * ADR-0043 release N -> N+1 legacy compatibility cutover contract.
 *
 * This constant is the checked-out code's release stage and must match
 * `compat-release.json.stage` (enforced by `scripts/check-compat-release.mjs`).
 */
export const COMPAT_RELEASE_SCHEMA = 'ailora.compat-release.v1' as const;

export const COMPAT_RELEASE_STAGES = ['N', 'N+1'] as const;
export type CompatReleaseStage = (typeof COMPAT_RELEASE_STAGES)[number];

export const COMPAT_RELEASE_STAGE: CompatReleaseStage = 'N+1';
