# ADR-0015: Character-as-Mark Brand Identity & Dual-Layer Video Companion

- **Status**: Accepted
- **Date**: 2026-12-12
- **Scope**: Brand Identity, Companion Portrait Delivery, Landing Showcase (`docs/`)

## Context

Ailora requires a cohesive identity across its product mark, application icons (`64px`–`1024px`), quiet desk portrait, and companion states (`idle`, `listening`, `thinking`, `working`, `wait`, `quiet`, `done`) without turning the main conversation surface into an animated dashboard or burning GPU/CPU cycles while idle.

## Decision

1. **Unified Character-as-Mark**:
   - The brand emblem and default companion portrait share one monochrome sumi-ink character mark framed inside a soft warm-ivory rounded squircle (`ailora-icon-*.png` and `ailora-mark-512.*`, with ink-slate dark variants).
   - Chat bubbles remain pure literary prose with **zero inline avatars**, timestamps, or hover toolbars ([`ADR-0009`](0009-ailora-attention-ui-paradigm.md)). Users customize the companion directly via natural dialogue or portrait whisper prompts (`"把虚拟形象改成 "`).

2. **Dual-Layer Media Delivery (Static-First + Opt-In Loop Video)**:
   - By default at rest, compact and idle views render crisp static poster frames (`*-poster.jpg`, zero background video decode).
   - When `video_companion_enabled` is enabled in `config/character.json` (or when expanding active Folio states), Ailora plays short muted H.264 loop videos (`<= 4s` per state) inside the framed squircle matte, automatically pausing when tabs lose visibility or `prefers-reduced-motion: reduce` is active.

3. **Metadata & Size Hygiene**:
   - All published images and videos MUST be stripped of EXIF, XMP, generation metadata, and tool/workflow chunks (`scripts/import-companion-media.mjs` + `scripts/check-public-repo.mjs`).
   - Showcase pages ([`ailora-landing.html`](../ailora-landing.html)) keep strict literary restraint: bare `1px` hairline framing, calm serif typography, bilingual EN/ZH & 4-theme parity, and zero internal engineering jargon.

## Consequences

- Zero visual split between app icon and companion presence across Web, Desktop, Mobile, and Side Panel.
- Feather-light idle resource usage on battery-constrained devices while preserving subtle, expressive live presence when opted in.
- Automated repo gates enforce metadata hygiene and asset size bounds on every push.
