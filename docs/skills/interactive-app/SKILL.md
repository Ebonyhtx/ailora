---
name: Interactive App Craft
description: Build, verify and publish one or more interactive HTML micro-apps using the generic workspace and browser tools.
---

# Interactive App Craft (`interactive-app`)

Use this playbook whenever the task asks for an interactive micro-app, dashboard, calculator, tracker, timer, checklist or similar browser app.

## Rules

1. **Use generic tools only**: inspect with `glob`/`grep`/`read`, write and revise with `write`/`edit`/`apply_patch`, and verify with `browser({ action: "smoke_test_html", html_path })`. Never paste a whole app in prose and never rely on a one-shot HTML generator.
2. **One app, one folder**: place each app's self-contained HTML at `apps/<deliverable_key>/index.html` inside the current task workspace. A single app uses `deliverable_key: "app"`. Multiple apps in one Task use distinct keys (for example `calculator`, `timer`) and distinct HTML files. Never merge multiple apps into one HTML file.
3. **Sandbox-safe HTML**:
   - Inline `<style>` and `<script>` only; no external CDN scripts, styles or URLs.
   - Never use `eval()`, `new Function()`, `Function(...)`, or string timers passed to `setTimeout`/`setInterval`.
   - Use `button type="button"` plus click/keydown handlers; do not rely on native `<form>` submission (sandboxed iframes omit `allow-forms`).
   - Do not call `.focus()` on initial load.
4. **Persistence & integration**:
   - Persist state via `window.ailoraBoard.storage.get(key, fallback)`, `.set(key, value)`, `.remove(key)` or `window.ailoraBoard.updateState(obj)`.
   - Offer `window.ailoraBoard.citeToChat(text)` where citing a result into conversation is useful.
   - Keep content scrollable above fixed bottom bars with at least 96px bottom padding.
5. **Design**: calm warm paper aesthetic using CSS variables (`--surface-canvas`, `--surface-paper`, `--surface-elevated`, `--text-primary`, `--text-secondary`, `--accent-seal`, `--border-subtle`). Build real interactive UI with clear empty/loaded states, not static mockups.
6. **Verify before finish**: run `browser({ action: "smoke_test_html", html_path })` for every app and fix reported errors. Verification is fail-closed: if no managed browser is available, do not publish an unverified app.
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
      "app_mode": "interactive"
    }
  ]
}
```

If updating an existing app, preserve its working state and visual identity, publish with the same `deliverable_key` and title, and keep any prior interactive features working.
