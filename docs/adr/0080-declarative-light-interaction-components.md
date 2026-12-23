# ADR-0080 · Declarative Light Interaction Components v1.1

- **Status**: Accepted and implemented (2026-12-23, D1).
- **Scope**: Protocol / Interaction / Web UI / Copy / Docs / Testing.
- **Supersedes / amends**: Amends ADR-0041/0061 presentation blocks and ADR-0069 Phase 2 presentation surfaces by adding a non-executable declarative block family; does not change BoardBridge, `micro_card`/`app_bundle` sandbox/CSP contracts, role profiles, approval boundaries, or receipt invariants.
- **Related**: ADR-0033 (presentation law), ADR-0040/0047 (main sole presentation exit), ADR-0050/0063 (checkpoints/elicitation), ADR-0069 (presentation surfaces), ADR-0072 (workspace persistence), ADR-0073 (motion/material), ADR-0079 (long-term filesystem UI patterns).

---

## 1. Context

Ailora already renders rich content inside the dialogue stream through `present_media` blocks and interactive cards through `present_question`/approval/checkpoint slips. Sandboxed HTML (`micro_card`) and `app_bundle` remain the full interactive-app surfaces. Some conversations need a smaller, safer middle ground: a comparison table, a bounded numeric slider, or a rating scale that lets the user record a structured answer without executing model-authored JavaScript/JSX/HTML.

The protocol must stay inside the existing architecture:

- `main` remains the sole user-facing presentation exit. Workers/verifiers never emit blocks.
- Existing `present_media` is already a main-only tool with `ActionReceipt` wrapping; no new role, dispatch edge, tool profile, approval path, or receipt channel is needed.
- Messages are already persisted as JSON in `messages.content_json` and included in backup/restore and Day-0 reset. A new table would add migration and restore surface without a demonstrated need.
- Interactive cards already separate user decisions from approvals/checkpoints. Declarative light interactions are neither approvals nor checkpoints; they only record a typed user answer.
- All UI must reuse the existing open-source primitives (`@base-ui/react`, existing questionnaire/button/field styles and vendored MIT `lucide-animated` icons). No new dependency or hand-drawn control artwork is justified.

## 2. Decision

### 2.1 Protocol v1.1

Add [`packages/protocol/src/declarative-ui.ts`](../../packages/protocol/src/declarative-ui.ts) with `DECLARATIVE_UI_PROTOCOL_VERSION = '1.1'` and three strict Zod discriminated-union components, included in `ContentBlockSchema` so they can be emitted only through the existing `present_media.blocks[]` path:

| Component | Purpose | Bounded fields |
| :--- | :--- | :--- |
| `comparison_table` | Compare 2–5 options across 1–20 criteria and record a single or multi choice. | `id`, `schema_version: '1.1'`, `title`, optional `description`, `columns[]` (unique ids, label/hint), `rows[]` (unique ids, label, exact cell count), `selection_mode: 'single' \| 'multi'`, optional `max_selections`. |
| `slider` | Record one bounded numeric value. | `id`, `schema_version: '1.1'`, `title`, optional `description`, finite `min`/`max` (`-1,000,000..1,000,000`, `max > min`, range ≤ 1,000,000), finite positive `step` (≤ 10,000 steps), `max` aligned to `min + n * step`, optional aligned `default_value`, optional `unit` (≤ 16 chars). |
| `rating` | Record an integer rating on a small scale. | `id`, `schema_version: '1.1'`, `title`, optional `description`, `max` integer `2..10` (default 5), optional `default_value` in `1..max`, optional `min_label`/`max_label` (≤ 60 chars). |

Every object uses `.strict()`; unknown fields, unknown `type`, unknown `schema_version`, missing required fields, duplicate option/row ids, mismatched table cell counts, non-finite numbers, out-of-range/off-step values, oversized strings/arrays and unsafe control characters fail closed at parse time. Display text is plain text (no URLs, HTML, JSX, script or expression fields).

Typed answer payloads are also a strict discriminated union:

- `comparison_table`: `{ schema_version: '1.1', type: 'comparison_table', selected_column_ids: string[] }`
- `slider`: `{ schema_version: '1.1', type: 'slider', value: number }`
- `rating`: `{ schema_version: '1.1', type: 'rating', value: number }`

`validateDeclarativeAnswer(component, payload)` re-checks type/version, unique selection, selection cardinality (`single` = exactly 1; `multi` = 1..`max_selections`), known column ids, slider range/step alignment, and rating range. Declarative block ids are unique within a message and reserved across all `present_media` calls in one turn; duplicate ids are rejected or fail closed before persistence. Persisted answer records add `block_id`, `submitted_at`, `submitted_by_device_id` and a server-generated `receipt_id` (`drc_<uuid>`), and are validated by `DeclarativeAnswerRecordSchema`.

### 2.2 Emission and persistence

- **Emission**: `main` calls existing `present_media({ blocks: [...] })` with declarative blocks. `present_media` remains the only block emission path; its tool profile stays `main` (16 tools), worker/verifier profiles and dispatch/depth rules are unchanged. `validatePresentMediaBlocks` accepts the schema-validated declarative blocks and continues rejecting forged `delivery_group`/`board_preview`/library references.
- **Persistence**: no migration and no new table. Answers live in the same `messages.content_json` as the emitted blocks under `block_answers: { [blockId]: DeclarativeAnswerRecord }`; the message's original `blocks` array is never rewritten. Re-answering replaces that block's record and issues a fresh receipt. Existing backup/restore and Day-0 reset already cover messages, so no new backup path is added.
- **Sync**: `EventTypeSchema` gains `message.updated`; the answer endpoint emits `message.updated` (entity `message`) inside the same `BEGIN IMMEDIATE` transaction as the message update and an append-only `audit_logs` row (`declarative_block.answered`). The web client updates the local message optimistically from the typed response and also handles `message.updated` by refreshing the active thread.
- **Model visibility**: the answer endpoint does not start a model turn. Subsequent main turns receive a bounded, volatile `<declarative_answers>` section in the dynamic suffix (latest answers in the current thread, bounded count/chars), so the typed result is available without mutating the cached prompt prefix or fabricating a user chat bubble.

### 2.3 Submission contract and security boundary

`POST /api/messages/:messageId/declarative-blocks/:blockId/answer` accepts only the typed payload above. It runs under the existing authenticated `/api/*` middleware (Bearer device token or `HttpOnly; SameSite=Strict` session cookie with the existing mutating-request `Origin` check; no new CSRF token or auth route is introduced). The server:

1. Loads the message and verifies `role = 'ailora'`, finds the block by `blockId`, and re-validates it with `DeclarativeUiComponentSchema` (stored malformed blocks fail closed).
2. Parses the body with the strict `DeclarativeAnswerPayloadSchema` and checks it against the stored block with `validateDeclarativeAnswer`.
3. Rejects unknown/mismatched type, unknown version, extra fields, unknown option ids, out-of-range/off-step values and missing blocks with `ERR_VALIDATION`/`ERR_NOT_FOUND` without mutating the message.
4. Writes `block_answers` and the audit/event rows in one transaction and returns `{ ok, receipt_id, message_id, thread_id, block_id, answer }`.

Declarative blocks never execute code: there is no `eval`, `new Function`, `innerHTML`, `dangerouslySetInnerHTML`, JSX/HTML field, external URL, image, font, CSS or script. The web renderer is plain React text/number nodes, so malicious strings such as `<script>` or event-handler text render literally and never become DOM. External content still follows ADR-0045 untrusted-content rules upstream; declarative blocks cannot request approvals, create checkpoints, call tools, mutate workspace/collection/account state, make payments/deletes, or trigger external sends. They are not `ActionReceipt` claims: the server-issued `receipt_id` records a user input event only, while model action receipts remain runtime-generated and unforgeable. BoardBridge and `micro_card`/`app_bundle` null-origin sandbox/CSP validation are untouched.

### 2.4 Web UI

Add `DeclarativeBlockCard` (used by `ChatStream` when a `ContentBlock` is one of the three declarative types) with:

- semantic `<table>` for `comparison_table` plus existing `QuestionnaireChoice`/`QuestionnaireChoices` radio/checkbox controls for selecting columns (44px hit targets, native keyboard behavior);
- `@base-ui/react/slider` (`Slider.Root/Control/Track/Indicator/Thumb`) for `slider`, with accessible name/value text and the existing `.ailora-btn` submit button;
- `QuestionnaireChoice` radio controls with localized `aria-label` for `rating` (numeric scale, no hand-drawn star artwork);
- typed ZH/EN copy for submit/update/saving/saved/error/selection hints; model-authored title/description/labels are rendered as escaped text;
- no new top-level navigation/ribbon entry, no rainbow fills, no new dependency, and no hand-drawn `<svg>` UI icon; all decorative icons (if any) come from vendored MIT `lucide-animated`;
- motion only via existing transform/opacity tokens; the controls remain usable and still under `data-motion="off"`/`prefers-reduced-motion`.

Malformed/unknown declarative blocks render nothing (fail closed) rather than falling back to raw HTML or a broken control. The existing `table`, `chart`, `board_preview`, `delivery_group`, sandboxed app preview and question/checkpoint/elicitation slips are unchanged.

## 3. Consequences

- Users get a lightweight, accessible way to compare options, choose a number or leave a rating without opening an app or executing untrusted code.
- The protocol is extensible for later v1.x components only through a new ADR; existing v1.1 components cannot silently gain executable fields.
- No database migration, no new runtime dependency, no new tool, and no change to role/depth/approval/vault/BoardBridge boundaries.
- Rollback is a code revert: old messages keep their blocks; `block_answers` is optional and ignored by older readers; backup/restore and Day-0 remain unchanged.

## 4. Verification

- Protocol tests: valid minimal samples for all three components, missing/extra fields, unknown type/version, oversized strings/arrays, duplicate ids, cell-count mismatch, numeric range/step/default alignment, typed answer validation, and XSS-like strings remaining plain data.
- Server tests: `present_media` accepts/rejects declarative blocks, answer endpoint auth/Origin/validation/fail-closed behavior, transaction/audit/event persistence, re-answer replacement, restart/reload persistence, and bounded `<declarative_answers>` context injection; tool profile counts remain main 16 / worker 32 / verifier 11.
- Web tests: rendering and submission for all three components, keyboard/focus/labels, English copy, malformed-block fail-closed, XSS strings rendered literally, 44px/CSS contract, motion-off behavior, and no changes to existing BoardBridge/sandbox tests.
- Gates: `pnpm build && pnpm typecheck && pnpm lint && pnpm test`; `pnpm verify`; `pnpm eval` (18/18); `pnpm e2e:phase2` (6/6); `node scripts/e2e-live.mjs --mode=smoke`; `pnpm audit:ui --strict` with real desktop 1360/mobile 390 light/dark screenshots inspected; independent read-only review to ACCEPT.
