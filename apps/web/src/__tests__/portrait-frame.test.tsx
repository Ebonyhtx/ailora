import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompanionVisual } from '../components/PortraitFrame.js';

function setVideoReadyState(video: HTMLVideoElement, value: number): void {
  Object.defineProperty(video, 'readyState', {
    configurable: true,
    value,
  });
}

describe('PortraitFrame (CompanionVisual) first-screen rendering and preload hygiene', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders static <img> with fetchPriority="high" when live video is disabled', () => {
    const { container } = render(
      <CompanionVisual presence="idle" liveVideoEnabled={false} sizePx={132} alt="Ailora" />,
    );

    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(container.querySelector('video')).toBeNull();
    expect(img?.getAttribute('src')).toBe('/assets/companion/ailora-idle-poster.jpg');
    expect(img?.getAttribute('fetchpriority')).toBe('high');
    expect(img?.getAttribute('decoding')).toBe('async');
    expect(img?.getAttribute('width')).toBe('132');
    expect(img?.getAttribute('height')).toBe('132');
  });

  it('keeps the high-priority underlying poster steadily visible while video readyState < 2 and reveals video once decoded', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);

    const { container } = render(
      <CompanionVisual presence="idle" liveVideoEnabled sizePx={132} alt="Ailora" />,
    );

    const posterImg = container.querySelector(
      'img[data-portrait-poster="true"]',
    ) as HTMLImageElement | null;
    const activeVideo = container.querySelector(
      'video[data-active="true"]',
    ) as HTMLVideoElement | null;
    expect(posterImg).not.toBeNull();
    expect(activeVideo).not.toBeNull();
    if (!posterImg || !activeVideo) throw new Error('expected poster image and active video');

    // Initial paint (readyState === 0): poster is active/visible, undecoded video stays transparent.
    expect(posterImg.getAttribute('src')).toBe('/assets/companion/ailora-idle-poster.jpg');
    expect(posterImg.getAttribute('fetchpriority')).toBe('high');
    expect(posterImg.getAttribute('data-active')).toBe('true');
    expect(posterImg.getAttribute('aria-hidden')).toBe('false');
    expect(activeVideo.getAttribute('data-ready')).toBe('false');
    expect(activeVideo.style.opacity).toBe('0');
    expect(activeVideo.getAttribute('aria-hidden')).toBe('true');

    // Metadata-only readyState === 1 (< 2) still keeps poster visible without flashing undecoded video.
    setVideoReadyState(activeVideo, 1);
    fireEvent(activeVideo, new Event('loadedmetadata'));
    fireEvent(activeVideo, new Event('loadeddata'));
    expect(posterImg.getAttribute('data-active')).toBe('true');
    expect(activeVideo.getAttribute('data-ready')).toBe('false');
    expect(activeVideo.style.opacity).toBe('0');

    // Once first frame decodes (readyState >= 2), active video smoothly reveals and poster fades out.
    setVideoReadyState(activeVideo, 2);
    fireEvent(activeVideo, new Event('loadeddata'));
    expect(activeVideo.getAttribute('data-ready')).toBe('true');
    expect(activeVideo.style.opacity).toBe('');
    expect(activeVideo.getAttribute('aria-hidden')).toBe('false');
    expect(posterImg.getAttribute('data-active')).toBe('false');
    expect(posterImg.getAttribute('aria-hidden')).toBe('true');

    // If video errors later, poster safely becomes visible again instead of leaving a blank frame.
    fireEvent(activeVideo, new Event('error'));
    expect(activeVideo.getAttribute('data-ready')).toBe('false');
    expect(activeVideo.style.opacity).toBe('0');
    expect(posterImg.getAttribute('data-active')).toBe('true');
  });

  it('prevents eager standby video preloading during initial load and drops old slot back to preload="none" after swap', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);

    const { container, rerender } = render(
      <CompanionVisual presence="idle" liveVideoEnabled sizePx={132} alt="Ailora" />,
    );

    const slot0 = container.querySelector('video[data-slot="0"]') as HTMLVideoElement | null;
    const slot1 = container.querySelector('video[data-slot="1"]') as HTMLVideoElement | null;
    expect(slot0).not.toBeNull();
    expect(slot1).not.toBeNull();
    if (!slot0 || !slot1) throw new Error('expected dual video slots');

    // Initial page load: active slot uses metadata (never eager auto); standby slot has no src/poster and preload="none".
    expect(slot0.getAttribute('data-active')).toBe('true');
    expect(slot0.getAttribute('src')).toBe('/assets/companion/ailora-idle.mp4');
    expect(slot0.getAttribute('preload')).toBe('metadata');
    expect(slot1.getAttribute('data-active')).toBe('false');
    expect(slot1.getAttribute('src')).toBeNull();
    expect(slot1.getAttribute('poster')).toBeNull();
    expect(slot1.getAttribute('preload')).toBe('none');

    // Transition to working: slot 1 becomes pending and loads, then after swap slot 0 returns to preload="none".
    rerender(<CompanionVisual presence="working" liveVideoEnabled sizePx={132} alt="Ailora" />);
    await waitFor(() => {
      expect(slot1.getAttribute('data-active')).toBe('true');
    });
    expect(slot1.getAttribute('src')).toBe('/assets/companion/ailora-working.mp4');
    expect(slot1.getAttribute('preload')).toBe('metadata');
    expect(slot0.getAttribute('data-active')).toBe('false');
    expect(slot0.getAttribute('preload')).toBe('none');
  });
});
