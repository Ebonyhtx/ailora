import { describe, expect, it } from 'vitest';
import { DESIGN_TOKENS } from '@ailora/design-tokens';
import { MOTION_SECONDS, motionSeconds } from '../lib/motion.js';

describe('motion timing helpers', () => {
  it('converts CSS duration tokens to Motion seconds', () => {
    expect(motionSeconds('100ms')).toBe(0.1);
    expect(motionSeconds('360ms')).toBe(0.36);
    expect(motionSeconds('480ms')).toBe(0.48);
    expect(motionSeconds('not-a-duration')).toBe(0);
  });

  it('stays aligned with the canonical design-token durations', () => {
    expect(MOTION_SECONDS.micro).toBe(motionSeconds(DESIGN_TOKENS.duration.micro));
    expect(MOTION_SECONDS.fast).toBe(motionSeconds(DESIGN_TOKENS.duration.fast));
    expect(MOTION_SECONDS.base).toBe(motionSeconds(DESIGN_TOKENS.duration.base));
    expect(MOTION_SECONDS.gentle).toBe(motionSeconds(DESIGN_TOKENS.duration.gentle));
    expect(MOTION_SECONDS.panel).toBe(motionSeconds(DESIGN_TOKENS.duration.panel));
  });
});
