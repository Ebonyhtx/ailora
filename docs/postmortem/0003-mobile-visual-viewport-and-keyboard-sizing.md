# Postmortem 0003: Mobile Visual Viewport Double-Subtraction & Baseline Flip

- **Date**: 2026-12-29
- **Severity**: Major (Mobile PWA Usability)
- **Fix**: [ADR-0114](../adr/0114-mobile-first-pwa-sidepanel-and-frontend-destorm.md)

## 1. Incident & Impact

During Mobile-First PWA implementation and blind review on `390×844` and Android `412×740` viewports:

1. Because `.desk-stage` already shrank to `var(--ailora-vvh, 100dvh)` when the soft keyboard opened, applying an additional `bottom: var(--ailora-kb-inset)` offset on `:root[data-keyboard-open='true'] .composer-dock` double-subtracted keyboard height on iOS Safari, floating the composer dock mid-screen.
2. Keying `useVisualViewport`'s baseline height by `width > height ? 'land' : 'port'` caused Android Chrome (`interactive-widget=resizes-content`) to flip its orientation key from `'port'` to `'land'` when the keyboard shrank `412×740` to `412×390`, resetting the baseline and failing to detect `data-keyboard-open="true"`.

## 2. Root Cause

Two overlapping mechanisms adjusted for the soft keyboard simultaneously (container height shrink + composer `bottom` inset), and orientation bucketing compared dynamic post-keyboard `height` against `width` rather than keying on the invariant viewport width.

## 3. Structural Fix

- Used a single layout sizing mechanism: `.desk-stage { height: var(--ailora-vvh, 100dvh); }` handles both Android `resizes-content` and iOS Safari visual-viewport shrink cleanly without adding `--ailora-kb-inset` to `.composer-dock` bottom positioning.
- Keyed the `useVisualViewport` baseline map by `Math.round(window.innerWidth)` so opening a soft keyboard in portrait mode preserves the portrait baseline and reliably toggles `data-keyboard-open="true"` to fold the bottom navigation bar.

## 4. Permanent Regression Guards

- `apps/web/src/__tests__/web.test.tsx` tests `useVisualViewport` across both iOS Safari (`innerHeight` unchanged, `visualViewport.height` shrinks) and Android `resizes-content` (`412×740 -> 412×390` portrait-to-shorter-than-wide transition).
- Mandatory desktop (`1440×900`) and mobile (`390×844`) Playwright visual inspection gates verify composer dock alignment and bottom navigation fold behavior before release.
