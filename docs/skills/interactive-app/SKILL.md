---
name: Interactive App Craft
description: Build, verify and publish one or more interactive HTML micro-apps using the generic workspace and browser tools.
---

# Interactive App Craft (`interactive-app`)

Use this playbook for interactive micro-apps, dashboards, calculators, trackers, timers, checklists, or browser tools. Single-file HTML vs. `bundle_dir` delivery forms, sandbox isolation, build-time dependencies, smoke verification, and publishing follow the worker's App delivery & environment contract (never fall back to CDN URLs or fake an uninstalled library).

## Craft Rules

1. **Distinct app keys**: use `"app"` as the default `deliverable_key` for a single app; distinct apps in one task must use distinct keys and paths — never merge multiple apps into one HTML file.
2. **Safe initialization & interaction**:
   - Use `button type="button"` with click/keydown handlers (sandboxed iframes omit `allow-forms`).
   - Initialize the opening view/page safely before calling any render/transition helper (never index with `-1` or out-of-range indices); first paint must render cleanly with zero page errors.
   - Do not call `.focus()` on initial load.
   - Keep scrollable content clear of fixed bottom controls (`padding-bottom >= 96px`).
3. **Persistence & integration**:
   - Inline single-file HTML micro-cards (`html_path`) persist state via `window.ailoraBoard.storage.get(key, fallback)`, `.set(key, value)`, `.remove(key)` or `window.ailoraBoard.updateState(obj)`. State persists across reloads in both the live micro-card bridge and the isolated verification browser. Offer `window.ailoraBoard.citeToChat(text)` where citing a result into conversation helps.
   - Multi-file app bundles (`bundle_dir`) do **not** have `window.ailoraBoard`; use guarded standard `localStorage`/`sessionStorage`.
4. **Independent design, full-bleed layout & accessibility**:
   - Choose an intentional visual palette, surface hierarchy, and typography tailored to the app's own domain (do not force warm parchment or Ailora's host styling onto standalone apps).
   - Design a responsive, full-bleed `100dvh` layout that uses the full viewport cleanly on desktop and mobile; only reference optional `--ailora-host-*` CSS variables if the user explicitly asks to match Ailora's host appearance.
   - Leave comfortable top-left and top-right corner breathing space (~52–56px) in full-bleed headers and toolbars so floating host micro-capsules never crowd top-corner app controls.
   - Preserve `:focus-visible` outlines and WCAG text contrast `>= 4.5:1`. Use inline SVG with `currentColor` for UI icons (no emoji icons). Keep real interactive controls with clear empty/loaded states.
5. **Publish payload & icon craft**: publish via `finish` using `publish_boards`:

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
