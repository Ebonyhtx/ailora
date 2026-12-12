# ADR 0009: Quiet Folio & Open-Book Dual-Wing UI (v8.0 Literary Companion Surface)

- **Status**: Accepted (Updated v8.0 · Extended by [ADR 0012](0012-whisper-seeded-ux-boards-and-three-file-identity.md))
- **Date**: 2026-12-12

## Context
Early prototypes either hid companion identity inside collapsed double-sidebars or surfaced explicit attention-management chrome (`Attention Capsule` banners, `Spark` capture buttons, `Focus Mode` switchers, per-message avatars, bubble copy/timestamp toolbars, and leftover resolved/expired cards inside chat). In evaluation, both engineering clutter, generic multi-rail sidebars, and leftover cards broke the calm, immersive literary sanctuary Ailora stands for.

## Decision
Keep all attention orchestration, spark triage, prompt caching, and focus-mode scoring **strictly invisible in backend intelligence (`steward/` & `orchestrator/`)**, while presenting Ailora's original **「素笺案头 · 开卷双翼」** UI (`docs/06-ui-ux-spec.md`, `docs/12-cross-platform-ux-matrix.md`):
1. **Immersive Zero-Avatar Chat & Ephemeral Slips**: `#chatScroll` displays ONLY Ailora & User serif dialogue bubbles (zero avatars, zero copy buttons, zero timestamps) plus active unexpired slips (`choice`, `multi`, `approval`, `theme`). Resolved or expired slips dissolve out of chat into **`Ailora 的请求`** ledger (`Companion Folio → 请求`).
2. **Main-Screen Living Portrait & Literary Serif Craft**: On wide Web/Desktop, an `84px` framed **Living Desk Portrait (`#deskPortrait`)** rests in the quiet left desk margin (fading cleanly when Wings open); on compact/Mobile viewports, a `36px` framed portrait integrates into the top-left `Ailora` header alongside editorial chapter stamps (`<span class="seal-chop">笺</span>`).
3. **Borderless Top Margin & Asymmetric Dual Wings**: Top Floating **Studio Ribbon** (`对话`/`旁聊` popover, `惦记`, `Ailora 的家`, peer custom **`画板`** + `＋` seed `"帮我加一个画板，用来 "`), Top-Right utilities (`开卷对照`, `搜索`, `设置`), **Left Companion Folio** (`Ailora` portrait + edit pen `"把虚拟形象改成 "` / `足迹` / `Ailora 的请求` / `IDENTITY|SOUL|MEMORY.md`), and **Right Open-Book Spread** (`惦记` / `文档` / `画板`).
4. **Bespoke 4-Platform Ergonomics & Local-First Voice**: Wide Desk sanctuary, Desktop Menu Bar portrait + `⌥Space` Quick-Whisper, native-grade Mobile UI (zero tab bar, framed header portrait, half/tall Bottom Sheets with scroll clearance, grouped right-slide `书案目录`, `‹` back buttons, FaceID), and 390px Browser Side-Panel.

## Consequences
- Preserves 100% of Ailora's backend attention economy (`sparks`, `attention_queue`, `user_state.focus_mode`) without imposing cognitive clutter on the user.
- Eliminates engineering jargon and visual busyness from every user-facing surface.
