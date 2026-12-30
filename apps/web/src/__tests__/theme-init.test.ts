import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const themeInitScript = readFileSync(resolve(process.cwd(), 'public/theme-init.js'), 'utf8');

function resetHead(): void {
  document.head.innerHTML =
    '<meta name="color-scheme" content="light dark">' +
    '<meta name="theme-color" content="#f8f6f1">';
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-theme-pref');
  document.documentElement.removeAttribute('data-motion');
  document.documentElement.style.backgroundColor = '';
}

describe('theme-init bootstrap', () => {
  beforeEach(() => {
    resetHead();
    window.localStorage.clear();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    });
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it('resolves a saved theme and updates meta and background before React mounts', () => {
    window.localStorage.setItem('ailora_theme_pref', 'midnight-study');
    window.eval(themeInitScript);

    expect(document.documentElement.dataset.theme).toBe('midnight-study');
    expect(document.documentElement.dataset.themePref).toBe('midnight-study');
    expect(document.documentElement.style.backgroundColor).toBe('rgb(21, 19, 16)');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#151310',
    );
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe(
      'dark',
    );
    expect(document.documentElement.dataset.motion).toBe('full');
  });

  it('follows system dark preference and falls back for unknown saved values', () => {
    window.localStorage.setItem('ailora_theme_pref', 'system');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockReturnValue({ matches: true }),
    });
    window.eval(themeInitScript);

    expect(document.documentElement.dataset.theme).toBe('midnight-study');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#151310',
    );

    resetHead();
    window.localStorage.setItem('ailora_theme_pref', 'not-a-theme');
    window.eval(themeInitScript);

    expect(document.documentElement.dataset.theme).toBe('cotton-paper');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#f7f7f5',
    );
    expect(document.documentElement.style.backgroundColor).toBe('rgb(247, 247, 245)');
  });

  it('applies saved motion intensity before paint and defaults invalid values to full', () => {
    window.localStorage.setItem('ailora_motion_intensity', 'soft');
    window.eval(themeInitScript);
    expect(document.documentElement.dataset.motion).toBe('soft');

    resetHead();
    window.localStorage.setItem('ailora_motion_intensity', 'off');
    window.eval(themeInitScript);
    expect(document.documentElement.dataset.motion).toBe('off');

    resetHead();
    window.localStorage.setItem('ailora_motion_intensity', 'turbo');
    window.eval(themeInitScript);
    expect(document.documentElement.dataset.motion).toBe('full');
  });
});
