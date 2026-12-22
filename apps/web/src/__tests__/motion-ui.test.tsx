import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SOUND_BAR_SPECS,
  SoundRibbon,
  resolveRibbonState,
  type SoundRibbonState,
} from '../components/motion/SoundRibbon.js';
import { CompanionVisual } from '../components/PortraitFrame.js';
import { SwipeToast } from '../components/reactbits/SwipeToast.js';
import { installGlobalButtonRipple } from '../lib/global-ripple.js';
import { AiloraMotionProvider } from '../lib/motion-runtime.js';

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-motion');
  window.localStorage.removeItem('ailora_motion_intensity');
});

describe('Batch 2/4 Wispr vertical waveform & motion intensity preference', () => {
  it('resolves presence, progress and voice recording into one waveform state', () => {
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

  it('defines 9 crisp vertical pill bars per state with bounded heights', () => {
    const states = Object.keys(SOUND_BAR_SPECS) as SoundRibbonState[];
    expect(states).toHaveLength(7);
    for (const state of states) {
      const bars = SOUND_BAR_SPECS[state];
      expect(bars).toHaveLength(9);
      for (const bar of bars) {
        expect(bar.height).toBeGreaterThanOrEqual(3);
        expect(bar.height).toBeLessThanOrEqual(18);
      }
    }
    expect(Math.max(...SOUND_BAR_SPECS.listening.map((b) => b.height))).toBeGreaterThan(
      Math.max(...SOUND_BAR_SPECS.idle.map((b) => b.height)),
    );
  });

  it('renders crisp aria-hidden Wispr dock stream / caption bars and applies full/soft/off motion attributes', () => {
    const view = render(
      <AiloraMotionProvider intensity="full">
        <SoundRibbon state="listening" variant="dock" />
      </AiloraMotionProvider>,
    );
    const fullDock = view.container.querySelector('.wispr-stream-shell');
    expect(fullDock?.getAttribute('aria-hidden')).toBe('true');
    expect(fullDock?.getAttribute('data-state')).toBe('listening');
    expect(fullDock?.getAttribute('data-reduced')).toBe('false');
    expect(fullDock?.querySelectorAll('.wispr-stream-bar')).toHaveLength(24);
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
    expect(softSvg?.querySelectorAll('rect.sound-bar')).toHaveLength(7);

    view.rerender(
      <AiloraMotionProvider intensity="off">
        <SoundRibbon state="working" variant="dock" />
      </AiloraMotionProvider>,
    );
    const offDock = view.container.querySelector('.wispr-stream-shell');
    expect(document.documentElement.dataset.motion).toBe('off');
    expect(offDock?.getAttribute('data-reduced')).toBe('true');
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
        <CompanionVisual presence="idle" liveVideoEnabled sizePx={132} />
      </AiloraMotionProvider>,
    );
    expect(view.container.querySelector('video')).toBeNull();

    view.rerender(
      <AiloraMotionProvider intensity="full">
        <CompanionVisual presence="idle" liveVideoEnabled sizePx={132} />
      </AiloraMotionProvider>,
    );
    expect(view.container.querySelector('.portrait-layer-stack')).not.toBeNull();

    play.mockRestore();
    pause.mockRestore();
  });

  it('does not clip ShredderButton particles via global ripple inline overflow', () => {
    installGlobalButtonRipple();
    const view = render(
      <button type="button" className="reminder-mark-all-btn">
        Clear
      </button>,
    );
    const btn = view.container.querySelector('.reminder-mark-all-btn') as HTMLButtonElement;
    vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue({
      width: 80,
      height: 32,
      left: 0,
      top: 0,
      right: 80,
      bottom: 32,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(btn, { button: 0, clientX: 20, clientY: 16 });
    expect(btn.style.overflow).not.toBe('hidden');
    expect(btn.querySelector('.ailora-global-ripple')).toBeNull();
  });

  it('keeps SwipeToast countdown running when onClose identity changes across rerenders', () => {
    vi.useFakeTimers();
    const firstClose = vi.fn();
    const secondClose = vi.fn();
    try {
      const view = render(
        <AiloraMotionProvider intensity="off">
          <SwipeToast open={true} title="Undo" duration={1000} onClose={firstClose} />
        </AiloraMotionProvider>,
      );
      act(() => {
        vi.advanceTimersByTime(600);
      });
      view.rerender(
        <AiloraMotionProvider intensity="off">
          <SwipeToast open={true} title="Undo" duration={1000} onClose={secondClose} />
        </AiloraMotionProvider>,
      );
      act(() => {
        vi.advanceTimersByTime(450);
      });
      expect(firstClose).not.toHaveBeenCalled();
      expect(secondClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
