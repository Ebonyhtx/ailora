import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
import { setCompanionSkin, useCompanionSkin } from '../lib/companion-skin.js';
import { installGlobalButtonRipple } from '../lib/global-ripple.js';
import { AiloraMotionProvider } from '../lib/motion-runtime.js';

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-motion');
  window.localStorage.removeItem('ailora_motion_intensity');
  window.localStorage.removeItem('ailora_companion_skin');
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
          <SwipeToast
            open={true}
            title="Undo"
            closeLabel="Close"
            duration={1000}
            onClose={firstClose}
          />
        </AiloraMotionProvider>,
      );
      act(() => {
        vi.advanceTimersByTime(600);
      });
      view.rerender(
        <AiloraMotionProvider intensity="off">
          <SwipeToast
            open={true}
            title="Undo"
            closeLabel="Close"
            duration={1000}
            onClose={secondClose}
          />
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

  it('syncs companion skin across tabs via storage events and tags default companion media', () => {
    function SkinProbe() {
      return <span data-testid="skin">{useCompanionSkin()}</span>;
    }
    const { getByTestId, rerender, container } = render(
      <AiloraMotionProvider intensity="off">
        <SkinProbe />
        <CompanionVisual presence="idle" liveVideoEnabled={false} playGreetingOnce sizePx={132} />
      </AiloraMotionProvider>,
    );
    expect(getByTestId('skin').textContent).toBe('classic');
    expect(
      container.querySelector('.companion-portrait-media')?.getAttribute('data-default-companion'),
    ).toBe('true');

    act(() => {
      window.localStorage.setItem('ailora_companion_skin', 'glasses');
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'ailora_companion_skin', newValue: 'glasses' }),
      );
    });
    expect(getByTestId('skin').textContent).toBe('glasses');

    act(() => {
      setCompanionSkin('classic');
    });
    rerender(
      <AiloraMotionProvider intensity="full">
        <SkinProbe />
        <CompanionVisual
          presence="idle"
          liveVideoEnabled
          playGreetingOnce
          avatarConfig={{
            kind: 'custom_file',
            file_path: 'assets/companion/alt-bun.webp',
            video_companion_enabled: false,
          }}
          sizePx={132}
        />
      </AiloraMotionProvider>,
    );
    expect(
      container.querySelector('.companion-portrait-media')?.getAttribute('data-default-companion'),
    ).toBe('false');
  });

  it('does not trigger deferred greeting clip when live video enables later', () => {
    const play = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve());
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    try {
      const view = render(
        <AiloraMotionProvider intensity="full">
          <CompanionVisual presence="idle" liveVideoEnabled={false} playGreetingOnce sizePx={132} />
        </AiloraMotionProvider>,
      );
      view.rerender(
        <AiloraMotionProvider intensity="full">
          <CompanionVisual presence="idle" liveVideoEnabled playGreetingOnce sizePx={132} />
        </AiloraMotionProvider>,
      );
      const srcs = [...view.container.querySelectorAll('video')].map((v) => v.getAttribute('src'));
      expect(srcs.some((s) => s?.includes('ailora-greeting.mp4'))).toBe(false);
    } finally {
      play.mockRestore();
      pause.mockRestore();
    }
  });

  it('keeps dark-mode bubble overrides off solo cards, bleed covers unframed, and card-back hit areas non-overlapping', () => {
    const css = readFileSync(resolve(__dirname, '../styles/desk-system.css'), 'utf8');
    expect(css).toContain(":not([data-solo-card='true'])");
    expect(css).toContain('.ailora-ink-art:not(.ailora-cover-bleed)');
    expect(css).toContain('.ailora-ink-art.ailora-cover-bleed');
    expect(css).toContain('var(--ailora-surface-user-bubble)');
    const backBtnRule = css.match(/\.collection-card-back-btn::after\s*\{[^}]*\}/)?.[0] ?? '';
    expect(backBtnRule).toContain('inset: -2px;');
    expect(backBtnRule).not.toContain('inset: -7px;');
    expect(css).toContain('brightness(1.08) contrast(1.16)');
    expect(css).toContain('.ailora-ink-cutout');
    expect(css).toContain('.chat-day-divider');
    expect(css).toContain('.ailora-ambient-media');
  });

  it('gives AgentRelay beams generous horizontal breathing room and compact cards', () => {
    const relaySrc = readFileSync(
      resolve(__dirname, '../components/reactbits/AgentRelay.tsx'),
      'utf8',
    );
    expect(relaySrc).toContain('gap-9');
    expect(relaySrc).toContain('anchorMode="edge"');
    expect(relaySrc).not.toContain('gap-3.5');
    const activeRunsSrc = readFileSync(
      resolve(__dirname, '../components/ActiveRunsBoard.tsx'),
      'utf8',
    );
    expect(activeRunsSrc).toContain('/assets/companion/chibi-thinking.webp');
    expect(activeRunsSrc).toContain('/assets/companion/chibi-tea.webp');
    expect(activeRunsSrc).toContain('ailora-ink-cutout');
    const chatSrc = readFileSync(resolve(__dirname, '../components/ChatStream.tsx'), 'utf8');
    expect(chatSrc).toContain('data-testid="chat-day-divider"');
  });
});
