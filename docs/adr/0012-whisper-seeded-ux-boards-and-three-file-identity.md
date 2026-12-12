# ADR 0012: Whisper-Seeded Affordances, Custom Boards (`画板`) & 3-File Identity Surface

- **Status**: Accepted
- **Date**: 2026-12-12

## Context
Ailora serves two kinds of moments—and two kinds of people—inside one calm product (**千人千面**):
1. Moments needing an emotionally alive, literary human companion without configuration forms, noisy avatar pickers, or granular database memory lists.
2. Moments needing serious technical work, custom interactive tools, or live visibility into active multi-step execution without cluttering the default conversation stream.

Exposing raw memory claims, rollback controls, and avatar selector grids inside the default Identity tab created UI noise and contradicted Ailora's core premise: *tedious memory housekeeping belongs in `steward/`, while humans manage only what genuinely requires their intent.*

## Decision
1. **Whisper-Seeded Affordance (借图标起笔)**:
     - Secondary customization affordances stay minimal icon cues that return the user smoothly to the main conversation with an intentional prompt seed focused in the composer:
       - Tiny edit-pen icon at bottom-right of Ailora's enlarged portrait inside the Left Companion Folio → returns to chat pre-filling `"把虚拟形象改成 "`.
       - Subtle `＋` Board icon on the Top Studio Ribbon → returns to chat pre-filling `"帮我加一个画板，用来 "`.
2. **Three-Document Identity Surface (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`)**:
   - Store the 3 authoritative human-facing living Markdown files in SQLite table `identity_docs` (projected 1-way to `memory/` and `config/`).
   - `SOUL.md` naturally houses tone, boundaries, AND Ailora's quiet editorial prose impression of the user; `MEMORY.md` presents curated memory rather than database claim rows.
   - Editing any document triggers `steward/` transactional reconciliation (`BEGIN IMMEDIATE`) back into structured `claims` / `claim_versions` / `claims_fts` / `claims_vec`.
3. **User-Grown Custom Boards (`画板`)**:
   - Add first-class `boards` table & `docs/schemas/board.schema.json`. Users ask Ailora in natural dialogue to create a Board (`html_app`, `gallery`, `collection`, `dashboard`, `note`), which mounts as a peer icon on the Top Studio Ribbon (`pinned_to_rail`), folds side-by-side into the Right Open-Book Spread, and can be cleanly archived into **`Ailora 的家`** or restored anytime.
   - Untrusted `html_app` Board code runs strictly inside null-origin `<iframe sandbox="allow-scripts">` communicating only via typed Zod `BoardBridge` messages (`board.action` + `approval/` gating).
4. **Humanistic Lexicon & Live Collapsible Execution**:
   - Adopt warm human naming across navigation (`Ailora 的家`, `惦记` [`替你盯着` + `手头的事`], `画板`, `足迹` [`Ailora 要做的事` + 1-line rounds expanding to Title/Summary + live spinning steps via `run.step.updated`], `Ailora 的请求`, `身份`).

## Consequences
- Preserves extreme sanctuary purity at rest while unlocking unbounded extensibility (`画板`) and live execution telemetry (`足迹` modal) on demand.
- Isolates complex memory cleanup and claim versioning inside `steward/`, eliminating cognitive clutter from user-facing screens.
