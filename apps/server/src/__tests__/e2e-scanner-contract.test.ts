import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('real-model E2E retired-label scanner contract', () => {
  it('blocks standalone/compound labels and allows natural identity prose', () => {
    const script = fileURLToPath(new URL('../../../../scripts/e2e-agent.mjs', import.meta.url));
    const output = execFileSync(process.execPath, [script, '--scanner-self-test'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(output).toContain('retired-label scanner self-test: ok');
  });
});
