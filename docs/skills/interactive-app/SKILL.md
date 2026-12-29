---
name: Interactive App Craft
description: Build, verify and publish one or more interactive HTML micro-apps using the generic workspace and browser tools.
---

# Interactive App Craft (`interactive-app`)

Use this playbook for interactive micro-apps, dashboards, calculators, trackers, timers, checklists, or browser tools. Sandbox isolation, build-time dependencies, and smoke verification follow the worker's App delivery & environment contract (never fall back to CDN URLs or fake an uninstalled library).

## Craft & Delivery Rules

1. **One app, one file (or bundle when npm deps need bundling)**: for self-contained vanilla single-file HTML apps (no external npm packages required), write `apps/<deliverable_key>/index.html` directly in one file (single app key: `"app"`, `<= 1 MiB`) — do NOT scaffold multi-file `src/`, custom build scripts, test harnesses, or negative-control probe HTMLs. Only build a relative-asset bundle folder (`bundle_dir` with root `index.html`, e.g. Vite `base: "./"`) when third-party libraries or multi-file packaging are genuinely required. Distinct apps in one task use distinct keys and paths — never merge multiple apps into one HTML file.
2. **Safe initialization & interaction**:
   - Use `button type="button"` with click/keydown handlers (sandboxed iframes omit `allow-forms`).
   - Initialize the opening view/page safely before calling any render/transition helper (never index with `-1` or out-of-range indices); first paint must render cleanly with zero page errors.
   - Do not call `.focus()` on initial load.
   - Keep scrollable content clear of fixed bottom controls (`padding-bottom >= 96px`).
3. **Persistence & integration**:
   - Inline single-file HTML micro-cards (`html_path`) persist state via `window.ailoraBoard.storage.get(key, fallback)`, `.set(key, value)`, `.remove(key)` or `window.ailoraBoard.updateState(obj)`. State persists across reloads in both the live micro-card bridge and the isolated verification browser. Offer `window.ailoraBoard.citeToChat(text)` where citing a result into conversation helps.
   - Multi-file app bundles (`bundle_dir`) do **not** have `window.ailoraBoard`; use guarded standard `localStorage`/`sessionStorage`.
4. **Design & accessibility**:
   - Use the injected Ailora DTCG CSS variables (`--surface-canvas`, `--surface-paper`, `--surface-elevated`, `--text-primary`, `--text-secondary`, `--text-muted`, `--accent-seal`, `--accent-indigo`, `--border-subtle`) rather than hard-coded black/white palettes.
   - Preserve `:focus-visible` outlines and text contrast `>= 4.5:1`. Use inline SVG with `currentColor` for UI icons (no emoji icons). Keep real interactive controls with clear empty/loaded states.
5. **Publish**: verify single-file HTML once via `browser({ action: "smoke_test_html", html_path })` (`finish` verifies `bundle_dir` bundles directly). When `smoke_test_html` returns `ok: true`, call `finish` with `publish_boards` immediately — do NOT write or publish any unrequested verification `.md` report (`publish_to_collection` is only for user-requested documents):

```json
{
  "summary": "One or two natural sentences for the user about what is ready.",
  "publish_boards": [
    {
      "deliverable_key": "app",
      "html_path": "apps/app/index.html",
      "title": "App title",
      "summary": "Short one-line card summary",
      "app_mode": "interactive",
      "app_icon": { "glyph": "timer", "tone": "celadon", "finish": "paper" }
    }
  ]
}
```

Choose a semantic `app_icon`: `glyph` is a concise lowercase slug (e.g. `timer`, `spark`, `book`, `chart`, `calendar`, `compass`, `palette`, `code` — normalized automatically to the icon catalog); `tone` is one of `vermilion | celadon | ochre | cobalt | plum | slate | forest | espresso`; `finish` is one of `gloss | matte | paper`; optional `asset_id` may reference an existing local library PNG/WebP item (`lib_...`).

When updating an existing app, preserve its working state, visual identity, `deliverable_key`, title, and prior interactive features.
