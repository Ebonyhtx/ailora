---
name: Interactive App Craft
description: Build, verify and publish one or more interactive HTML micro-apps using the generic workspace and browser tools.
---

# Interactive App Craft (`interactive-app`)

Use this playbook whenever the task asks for an interactive micro-app, dashboard, calculator, tracker, timer, checklist or similar browser app.

## Rules

1. **Use generic tools only**: inspect the task workspace with `glob`/`grep`/`read`, read Collection sources (library items) explicitly with `read_library`, write and revise with `write`/`edit`/`apply_patch`, and verify with `browser({ action: "smoke_test_html", html_path })`. Never paste a whole app in prose and never rely on a one-shot HTML generator.
2. **One app, one folder**: place each self-contained micro-card HTML at `apps/<deliverable_key>/index.html` inside the current task workspace, or build a multi-file app bundle folder with `index.html` at its root (for Vite use `base: "./"` / `vite build --base=./ --outDir dist`) and publish it with `bundle_dir`. A single app uses `deliverable_key: "app"`. Multiple apps in one Task use distinct keys (for example `calculator`, `timer`) and distinct paths. Never merge multiple apps into one HTML file.
3. **Sandbox-safe HTML & build-time dependencies (single app delivery contract)**:
   - Apps run offline inside a sandboxed iframe with strict CSP: inline `<style>`/`<script>` (for `html_path`) or local relative assets (`bundle_dir`) only; **no external CDN scripts, remote stylesheets, remote fonts, or runtime outbound network requests**.
   - **Third-party libraries & build toolchains (e.g. Chart.js, Three.js, Vite, esbuild, bundled ESM packages, Python/WASM generators)**: when sandbox build network is enabled, probe installed tools first (`command -v`, `--version`), query live upstream versions/metadata via `shell` (`npm view <pkg> version`, `pip index versions`, `git ls-remote`, etc.) instead of guessing stale versions from memory, install dependencies at **build time** inside `tasks/<run-id>/` with standard toolchains via `shell`, and bundle or inline them (`esbuild --bundle --minify` or `vite build --base=./ --outDir dist` strips comment URLs automatically) into either a self-contained single-file HTML (`html_path`, `<= 1 MiB`) OR a local relative-asset bundle (`bundle_dir` with `index.html` entry and `base: "./"`). Move straight from `npm install` to writing source files in parallel (so HTML IDs and JS selectors stay in sync without re-reading) + bundling, then verify immediately with `browser({ action: "smoke_test_html", html_path })` — do **not** waste turns reading `node_modules` licenses, grepping library comment URLs, scanning the filesystem (`find /`, `ls /opt`, `ls ~/.cache`) for Chromium/Playwright, or re-reading/grepping your own just-written source files to self-audit before smoke testing.
   - **When sandbox build network is disabled (`--network=none`)**: never fall back to CDN URLs, never use `web_fetch` to download libraries (`web_fetch` is a 50,000-character preview, not a file downloader), never probe network/DNS via `shell`, never fabricate a fake "Three.js-style" re-implementation, and never claim an uninstalled library was used — report the deployment blocker honestly and offer concrete alternatives.
   - Never use `eval()`, `new Function()`, `Function(...)`, or string timers passed to `setTimeout`/`setInterval`.
   - Use `button type="button"` plus click/keydown handlers; do not rely on native `<form>` submission (sandboxed iframes omit `allow-forms`).
   - Initialize the opening view safely on first load: assign a valid initial page/view and mark it active before calling any render or transition helper that indexes pages by the current index. Never dereference a negative or out-of-range index (for example `pages[cur]` while `cur = -1`); the first paint must render and respond with zero page errors.
   - Do not call `.focus()` on initial load.
4. **Persistence & integration**:
   - Inline micro-cards (`html_path`) persist state via `window.ailoraBoard.storage.get(key, fallback)`, `.set(key, value)`, `.remove(key)` or `window.ailoraBoard.updateState(obj)`.
   - Multi-file app bundles (`bundle_dir`) do **not** have a `window.ailoraBoard` bridge. Use standard `localStorage`/`sessionStorage` with safe guards and never access `window.ailoraBoard`; in the opaque compatibility preview, storage is in-memory and resets on reload.
   - Offer `window.ailoraBoard.citeToChat(text)` in inline micro-cards where citing a result into conversation is useful.
   - Keep content scrollable above fixed bottom bars with at least 96px bottom padding.
5. **Design & accessibility**: use the injected Ailora DTCG CSS variables (`--surface-canvas`, `--surface-paper`, `--surface-elevated`, `--text-primary`, `--text-secondary`, `--text-muted`, `--accent-seal`, `--accent-indigo`, `--border-subtle`) instead of hard-coded white/black palettes. Keep `:focus-visible` outlines intact and text contrast >= 4.5:1. Use inline SVG with `currentColor` for icons; never use emoji as UI icons. Small inline images via `data:` or `blob:` URLs are allowed by the micro-card CSP (`img-src data: blob:`), but avoid large base64 media and never use external image URLs; keep the whole HTML document under 1 MiB (`1,048,576` bytes). Build real interactive UI with clear empty/loaded states, not static mockups.
6. **Verify before finish**: run `browser({ action: "smoke_test_html", html_path })` for every app and fix reported errors — never probe `shell` or scan the filesystem for Chrome/Playwright binaries yourself. If the managed browser (local native Chrome/Playwright driver or remote CDP sidecar) is unavailable, the tool falls back to deterministic offline static verification (syntax, CSP, size) and returns `browser_unavailable: true` with `ok: true`; treat that as passed and publish — never probe `shell`, install `jsdom`, retry the same smoke test, or use grep/read to re-verify the HTML. Once verification passes and the app contains the requested content/interactions, call `finish` immediately — do not re-read or re-grep the HTML, re-run the passing smoke test, or keep polishing unless you changed the file again.
7. **Publish**: call `finish` once with `publish_boards` listing every verified app:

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
      "app_icon": { "glyph": "book", "tone": "celadon", "finish": "paper" }
    }
  ]
}
```

Use `bundle_dir` instead of `html_path` for a folder bundle; `finish` statically scans and verifies stored bundles (including managed-browser ESM/WASM/Worker checks) itself, so do not call `smoke_test_html` on a folder bundle.

Give each app a distinctive `app_icon` that matches its purpose. `glyph` must be one of the 192 icon glyphs in `APP_ICON_GLYPHS` (`packages/protocol/src/manifests.ts`), including common examples: book, scroll, pen, feather, spark, calc, chart, calendar, clock, check, compass, map, globe, sun, moon, cloud, coffee, tea, leaf, flower, mountain, music, headphones, camera, film, palette, wallet, coin, flame, heart, code, terminal, layers, trophy, bag, bell, shield, key, home, lamp, mail, note, puzzle, cube, flag, gift, boat, star (plus 144 additional domain glyphs across food/kitchen, plants/animals, weather/travel, tools/craft, health, finance, tech/data, audio/play, communication, fashion, study/science, and scenic categories). `tone` is one of: vermilion, celadon, ochre, cobalt, plum, slate, forest, espresso. `finish` is one of: gloss, matte, paper. Do not default to the generic grid when a semantic glyph fits. `asset_id` is optional and may reference only an existing local library PNG/WebP item id (`lib_...`).

If updating an existing app, preserve its working state and visual identity, publish with the same `deliverable_key` and title, and keep any prior interactive features working.
