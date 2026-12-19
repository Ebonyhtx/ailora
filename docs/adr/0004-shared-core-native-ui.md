# ADR 0004: Shared Non-JSX Core + Platform-Native UI (`Web PWA` → `Uniwind` / `Tauri 2`)

- **Status**: Accepted (Updated v3.1; shared-package layout amended by ADR-0054)
- **Date**: 2026-12-11
- **Amendment (2026-12-19)**: ADR-0054 D8 merged the former non-JSX `packages/core` into `apps/web/src/lib/core/`; the shared non-JSX packages are now `packages/protocol`, `packages/design-tokens`, and `packages/model-option-map`. The platform-native UI decision below remains in force.

## Context
Chat experiences live or die on IME/keyboard behavior, bottom-anchored streaming virtualization, smooth scroll physics, and GPU-composited motion across Web, iOS/Android, and Desktop.

## Decision
Share schemas (`packages/protocol`), W3C DTCG 2025.10 design tokens (`packages/design-tokens`), and client sync/stream state (`packages/core`, **zero JSX**) across all targets, while writing platform-native UIs:
- **MVP (`apps/web`)**: Vite + React + Tailwind v4 + shadcn/ui + Motion (`transform`/`opacity` only) + `streamdown` + `@tanstack/react-virtual` + `@tanstack/react-query` + `zustand`, packaged as an **installable mobile-ready PWA** implementing [`docs/06-ui-ux-spec.md`](../06-ui-ux-spec.md).
- **v1.1 (`apps/mobile`)**: Expo CNG + **Uniwind** (Tailwind v4) + `react-native-reusables` + `@legendapp/list` + `react-native-reanimated` + `expo-sqlite` + `expo-secure-store`.
- **v1.1 (`apps/desktop`)**: Tauri 2 thin wrapper bundling `apps/web`.

## Rejected Alternatives
- **React Native Web Shared JSX**: Fails on chat-critical scroll/keyboard/gesture quirks; `Motion` has no RN package.
- **Electron**: ~250MB+ installer overhead vs Tauri 2 thin shell.
- **Mixing NativeWind v4 & Uniwind**: Dual styling pipelines; standardize strictly on **Uniwind** for CSS-first Tailwind v4 on RN.

## Consequences
- MVP delivers strong phone usability on Day 1 via installable PWA before native Expo/Tauri targets ship in v1.1.
