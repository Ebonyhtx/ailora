import { describe, expect, it } from 'vitest';
import {
  VERIFIER_VERDICT_MAX_ITEM_CHARS,
  VERIFIER_VERDICT_MAX_ITEMS,
  parseVerifierVerdictStrict,
} from '../worker/verifier-verdict.js';

describe('worker/verifier-verdict strict parser (ADR-0069)', () => {
  it('accepts only the exact bare JSON verdict object', () => {
    for (const verdict of ['pass', 'needs_fix', 'reject', 'unavailable'] as const) {
      expect(
        parseVerifierVerdictStrict(
          `  {"verdict":"${verdict}","reasons":["a"],"required_changes":["b"]}\n`,
        ),
      ).toEqual({ verdict, reasons: ['a'], required_changes: ['b'] });
    }
    expect(
      parseVerifierVerdictStrict('{"verdict":"pass","reasons":[],"required_changes":[]}'),
    ).toEqual({ verdict: 'pass', reasons: [], required_changes: [] });
  });

  it('rejects markdown fences, prose, aliases, extra/missing fields, and bad value types', () => {
    const rejected = [
      '',
      '   ',
      'pass - looks great',
      '{"verdict":"pass","reasons":[],"required_changes":[]} extra',
      'Result: {"verdict":"pass","reasons":[],"required_changes":[]}',
      '```json\n{"verdict":"pass","reasons":[],"required_changes":[]}\n```',
      '{"result":"pass","reasons":[],"required_changes":[]}',
      '{"verdict":"PASS","reasons":[],"required_changes":[]}',
      '{"verdict":"needs-fix","reasons":[],"required_changes":[]}',
      '{"verdict":"pass","reasons":[]}',
      '{"verdict":"pass","reasons":[],"required_changes":[],"confidence":0.9}',
      '{"verdict":"pass","reasons":"ok","required_changes":[]}',
      '{"verdict":"pass","reasons":[1],"required_changes":[]}',
      '{"verdict":"pass","reasons":[],"required_changes":{}}',
      '["pass"]',
      '{not-json}',
    ];
    for (const raw of rejected) {
      expect(parseVerifierVerdictStrict(raw), raw).toBeNull();
    }
  });

  it('bounds list counts and item lengths deterministically', () => {
    const longReasons = Array.from({ length: 24 }, (_, i) => `${i}:${'r'.repeat(900)}`);
    const longChanges = Array.from({ length: 24 }, (_, i) => `${i}:${'c'.repeat(900)}`);
    const parsed = parseVerifierVerdictStrict(
      JSON.stringify({
        verdict: 'needs_fix',
        reasons: longReasons,
        required_changes: longChanges,
      }),
    );
    expect(parsed?.verdict).toBe('needs_fix');
    expect(parsed?.reasons).toHaveLength(VERIFIER_VERDICT_MAX_ITEMS);
    expect(parsed?.required_changes).toHaveLength(VERIFIER_VERDICT_MAX_ITEMS);
    expect(parsed?.reasons.every((entry) => entry.length === VERIFIER_VERDICT_MAX_ITEM_CHARS)).toBe(
      true,
    );
    expect(
      parsed?.required_changes.every((entry) => entry.length === VERIFIER_VERDICT_MAX_ITEM_CHARS),
    ).toBe(true);
  });
});
