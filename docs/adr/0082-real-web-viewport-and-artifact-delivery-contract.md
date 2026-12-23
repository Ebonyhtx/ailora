# ADR-0082 · Real Web Viewport, Explicit Artifact Presentation & Existing Delivery UI Reuse

- **Status**: Accepted and implemented (2026-12-24, Phase 0).
- **Scope**: Web UI / Protocol / Interaction / Tool Contracts / Docs / Testing / Verification.
- **Amends**: ADR-0072 (§2.7 BoardBridge note: no iframe height plumbing, no document-height wrapper), ADR-0033 (`library_item_ids` no longer auto-selects `board_preview` for HTML app items; explicit `blocks[]` required).
- **Related**: ADR-0037, ADR-0069, ADR-0070, ADR-0080, ADR-0081, `docs/06-ui-ux-spec.md`, `docs/07-security-and-self-mod.md`, `docs/18-ailora-self-handbook.md`.

---

## 1. Context

Three real interactive reading apps exposed three coupled contract defects:

1. **Auto-height iframe destroyed ordinary Web semantics.** `CollectionWorkspace` listened for a `report_height` BoardBridge action and resized the active app iframe to the document's full content height, while `board-bridge.ts` measured document geometry, locked viewport-coupled boxes, rewrote `vh`/`svh`/`lvh`/`dvh` units to a synthetic `--ailora-vh` variable, and forced `html`/`body` heights. The iframe viewport became the full content height, so inside the app there was no scrollable viewport: `window.scrollTo`/`window.scrollY`, scroll events, `position: sticky|fixed`, `100vh`, and `IntersectionObserver` all behaved unlike a normal Web page. TOC jumps and back-to-top appeared broken in the real Collection embed even though they worked in a standalone browser page.
2. **Acceptance ran on a standalone page instead of the real embed.** `verifyHtml` (and clean-room browser checks) rendered only the raw HTML in a plain page, so independent-page success was recorded as `verified_pass` while the embedded Collection behavior failed.
3. **`present_media` contradicted its own documentation and the host guessed intent.** The handbook and tool description said `library_item_ids[]` auto-selected a file card or app preview by MIME/kind, but `buildLibraryItemBlock` always returned `board_preview` for any HTML item with a board. A request to "send the HTML files" therefore produced three app previews on the first call and three file cards on a second explicit call, and `onBlocksEmitted` accumulated both sets (six cards). Standalone `file` blocks also rendered only the basic file card without the existing bubble download menu, because `deliveryItems` collected only `delivery_group.items`.

Patching these symptoms at the presentation layer (deduplicating blocks by `library_item_id`, adding "do not call twice" prompt rules, adding expand/full-screen controls, or faking worker `delivery_group` metadata) would hide the contract errors instead of fixing them.

## 2. Decision

### 2.1 Real browser viewport for embedded HTML apps

- The active app/HTML preview iframe height is decided solely by the existing layout container (`.collection-preview-frame`, which already reserves a viewport-sized workspace area). The app document scrolls inside its own real viewport like any ordinary Web page; no additional expand/full-screen/standalone-tab option or card button is introduced, and no static-document vs interactive-app classification exists.
- Remove the height protocol and layout plumbing completely:
  - `packages/protocol/src/manifests.ts`: remove `report_height` from `BoardActionSchema` and delete `BOARD_BRIDGE_MAX_REPORTED_HEIGHT`; a retired envelope is rejected by the strict schema.
  - `apps/web/src/lib/board-bridge.ts`: delete document height measurement, `ResizeObserver`/`MutationObserver` height observers, viewport locking, `report_height`, `viewportHeightPx`, `--ailora-vh`, all `vh`/`svh`/`lvh`/`dvh` rewriting, and unconditional `html`/`body` height/min-height overrides. Keep only `MICRO_CARD_CSP`, theme variables, and the non-layout `BoardBridge` state/action/storage/citation helpers. The preview-only scrollbar hiding used by scaled `board_preview` thumbnails (`preview: true`) remains, because thumbnails are static scaled previews rather than the running viewport.
  - `apps/web/src/components/CollectionWorkspace.tsx`: delete `previewFrameHeight`, `report_height` handling, `data-auto-height`, and inline dynamic heights.
- Security isolation is unchanged: null-origin `<iframe sandbox="allow-scripts">` plus `MICRO_CARD_CSP`. The reason for same-origin isolation is that generated HTML must never read host DOM, cookies, or `/api` through the user's session; it does not depend on viewport plumbing.
- Real-browser acceptance runs on the real Collection embed: a long HTML app opened from `收藏` must keep the iframe height equal to its container viewport (not content height), scroll internally, and preserve TOC jump, back-to-top, `position: sticky/fixed`, `100vh`, and scroll events; the same raw HTML opened standalone is used as a behavior control. `scripts/e2e-live.mjs` seeds a real library item + board and asserts both desktop and mobile.

### 2.2 `present_media` explicit contract with atomic validation

- `library_item_ids[]` presents only unambiguous Collection media/documents (image/video/audio/file auto-typed by MIME). An HTML app item (an HTML library item that has an active board entry, or a multi-file `app_bundle` item) is **ambiguous** and is rejected from `library_item_ids[]` instead of the host guessing `board_preview` vs `file`.
- Callers express intent with existing explicit blocks:
  - `{ type: "file", library_item_id, title, mime_type, bytes? }` sends a single-file HTML app (existing document card + download). Multi-file or backend-dependent `app_bundle` items are rejected as `file` blocks with a structured explanation because they cannot be exported as one runnable HTML file.
  - `{ type: "board_preview", board_id, slug, title }` shows the interactive app (single-file or bundle).
- Validation is atomic per call: all inputs are validated before anything is emitted. If any item is invalid (missing library item, unknown asset, invalid declarative block, duplicate declarative id, unsafe URL, forbidden `delivery_group`, an `app_bundle` passed as a `file` block, etc.) or an HTML app item is passed in `library_item_ids[]`, the whole call emits **zero** blocks (and registers no declarative ids) and returns a structured, actionable error. For HTML app ambiguity the error carries `html_app_items[]` with `library_item_id`, `title`, `board_id`, `presentation_surface`, `exportable_as_single_html`, and ready-to-use retry blocks (`show_app` always; `send_file` only for single-file micro cards). Internal ids stay in the tool result for the model; the user main layer never displays them.
- Single source of truth for the contract: `packages/protocol/src/tool-registry.ts`, `apps/server/src/interaction/tools.ts` description, `apps/server/src/interaction/agent-core.ts`, `apps/server/src/interaction/self-handbook.ts` (handbook version bumped to `1.11.0`), and `docs/18-ailora-self-handbook.md` all state the same rule; the misleading "kernel auto-selects ... file card or app preview" sentence is removed.
- Explicitly rejected patch layers: no presentation-layer dedupe or last-write-wins by `library_item_id` in `main-turn-router.ts`/message assembly, no "do not repeat present_media" prompt rule, no new `present_media` parameter, and no new UI control. If a caller makes two explicit calls in one turn, both are preserved; the contract makes one explicit call sufficient.

### 2.3 HTML file delivery reuses the existing document card and download menu

- A pure display helper (`collectDeliveryItems(blocks)`) maps both `delivery_group.items` and standalone `file` blocks carrying a `library_item_id` into the existing `deliveryItems` list consumed by `InlineStreamFileCard`, `bubble-download-trigger`, `delivery-download-menu`, and `performDeliveryDownload`. No new component, button, menu, or block type is added; no dedupe is performed in the helper.
- The worker/acceptance `delivery_group` schema stays unchanged; main-authored files are never wrapped in a fake `delivery_group` (that would forge `run_id`/worker/acceptance metadata).
- `original` download continues to fetch `/api/library/:id/raw` and preserves the raw `.html` bytes and filename. `app_bundle`/multi-file or backend-dependent apps that cannot be exported as one runnable HTML are rejected at the `present_media` contract (`library_item_ids[]` and explicit `file` blocks) with a structured explanation and are shown through `board_preview`; no placeholder shell file is produced (existing 409/rejection semantics stay).
- Real-browser and jsdom regression tests cover three standalone HTML file blocks rendering three existing document cards plus the existing three-dot menu, and a single HTML file block downloading exact original bytes.

## 3. Verification & Consequences

- `packages/protocol/src/__tests__/protocol.test.ts` rejects the retired `report_height` action; `apps/web/src/__tests__/web.test.tsx` asserts no `data-auto-height`, no inline dynamic height, no `--ailora-vh`, no `report_height`/`ResizeObserver` bridge, and native viewport units preserved.
- `apps/server/src/__tests__/live-workflows.test.ts` covers HTML app ambiguity (0 emit + structured retry blocks), successful one-call explicit `file`, atomic rejection of mixed valid+invalid/ambiguous calls, and tool-description consistency; `agent-core.test.ts` checks registry/handbook/prompt/`docs/18` alignment and handbook version sync.
- `scripts/e2e-live.mjs` S10 runs the real Collection embed regression (desktop 1360 and mobile 390, real iframe contentWindow scroll position/sticky/fixed/100vh/scroll events, standalone control) and writes screenshots for visual inspection.
- No new dependency, migration, card kind, top-level UI entry, color/font/icon, or container setup is introduced. Sandbox/CSP and origin-isolation tests remain green.
