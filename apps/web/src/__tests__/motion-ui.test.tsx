import { cleanup, render } from '@testing-library/react';
import { mixComplex } from 'motion';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RIBBON_PATHS,
  SoundRibbon,
  resolveRibbonState,
  type SoundRibbonState,
} from '../components/motion/SoundRibbon.js';
import { CompanionVisual } from '../components/PortraitFrame.js';
import { AiloraMotionProvider } from '../lib/motion-runtime.js';

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-motion');
  window.localStorage.removeItem('ailora_motion_intensity');
});

describe('Batch 2 motion ribbon & intensity preference', () => {
  it('resolves presence, progress and voice recording into one ribbon state', () => {
    expect(resolveRibbonState({ recording: true, presence: 'idle', progress: 'idle' })).toBe(
      'listening',
    );
    expect(resolveRibbonState({ presence: 'thinking', progress: 'idle' })).toBe('thinking');
    expect(resolveRibbonState({ presence: 'idle', progress: 'working' })).toBe('working');
    expect(resolveRibbonState({ presence: 'idle', progress: 'checking' })).toBe('checking');
    expect(resolveRibbonState({ presence: 'idle', progress: 'awaiting_user' })).toBe('wait');
    expect(resolveRibbonState({ presence: 'idle', progress: 'needs_attention' })).toBe('wait');
    expect(resolveRibbonState({ presence: 'done', progress: 'idle' })).toBe('done');
    expect(resolveRibbonState({ presence: 'idle', progress: 'idle' })).toBe('idle');
  });

  it('keeps every ribbon state on the same M + 3×C command/number structure for morphing', () => {
    const states = Object.keys(RIBBON_PATHS) as SoundRibbonState[];
    expect(states).toHaveLength(7);
    for (const state of states) {
      const paths = RIBBON_PATHS[state];
      expect(paths).toHaveLength(3);
      for (const d of paths) {
        const tokens = d.match(/[A-Za-z]|-?\d+(?:\.\d+)?/g) ?? [];
        const commands = tokens.filter((token) => /^[A-Za-z]$/.test(token));
        const numbers = tokens.filter((token) => !/^[A-Za-z]$/.test(token));
        expect(commands).toEqual(['M', 'C', 'C', 'C']);
        expect(numbers).toHaveLength(20);
      }
    }
    for (const [from, to] of [
      [RIBBON_PATHS.idle[0], RIBBON_PATHS.listening[0]],
      [RIBBON_PATHS.listening[0], RIBBON_PATHS.thinking[0]],
      [RIBBON_PATHS.working[0], RIBBON_PATHS.wait[0]],
    ] as const) {
      const mixer = mixComplex(from, to);
      const midpoint = String(mixer(0.5));
      expect(midpoint).not.toBe(from);
      expect(midpoint).not.toBe(to);
      expect(
        midpoint.match(/[A-Za-z]|-?\d+(?:\.\d+)?/g)?.filter((token) => /^[A-Za-z]$/.test(token)),
      ).toEqual(['M', 'C', 'C', 'C']);
    }
  });

  it('renders an aria-hidden flowing SVG and applies full/soft/off motion data attributes', () => {
    const view = render(
      <AiloraMotionProvider intensity="full">
        <SoundRibbon state="listening" variant="dock" />
      </AiloraMotionProvider>,
    );
    const fullSvg = view.container.querySelector('svg.sound-ribbon');
    expect(fullSvg?.getAttribute('aria-hidden')).toBe('true');
    expect(fullSvg?.getAttribute('data-state')).toBe('listening');
    expect(fullSvg?.getAttribute('data-reduced')).toBe('false');
    expect(fullSvg?.querySelectorAll('path')).toHaveLength(4);
    expect(document.documentElement.dataset.motion).toBe('full');

    view.rerender(
      <AiloraMotionProvider intensity="soft">
        <SoundRibbon state="thinking" variant="caption" />
      </AiloraMotionProvider>,
    );
    const softSvg = view.container.querySelector('svg.sound-ribbon');
    expect(document.documentElement.dataset.motion).toBe('soft');
    expect(softSvg?.getAttribute('data-soft')).toBe('true');
    expect(softSvg?.getAttribute('data-state')).toBe('thinking');

    view.rerender(
      <AiloraMotionProvider intensity="off">
        <SoundRibbon state="working" variant="dock" />
      </AiloraMotionProvider>,
    );
    const offSvg = view.container.querySelector('svg.sound-ribbon');
    expect(document.documentElement.dataset.motion).toBe('off');
    expect(offSvg?.getAttribute('data-reduced')).toBe('true');
    expect(window.localStorage.getItem('ailora_motion_intensity')).toBe('off');
  });

  it('resumes the living portrait video when motion returns from off to full without OS reduced motion', () => {
    const play = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve());
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    document.documentElement.dataset.motion = 'off';

    const view = render(
      <AiloraMotionProvider intensity="off">
        <CompanionVisual presence="idle" liveVideoEnabled sizePx={116} />
      </AiloraMotionProvider>,
    );
    expect(view.container.querySelector('video')).toBeNull();

    view.rerender(
      <AiloraMotionProvider intensity="full">
        <CompanionVisual presence="idle" liveVideoEnabled sizePx={116} />
      </AiloraMotionProvider>,
    );
    expect(view.container.querySelector('.portrait-layer-stack')).not.toBeNull();

    play.mockRestore();
    pause.mockRestore();
  });
});
