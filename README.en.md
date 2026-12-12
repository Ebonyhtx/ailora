<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/ailora-icon-dark-256.png" />
    <img src="docs/assets/brand/ailora-icon-256.png" alt="Ailora" width="108" height="108" />
  </picture>

  <h1>Ailora</h1>
  <p><strong>Hold your focus. Handle the rest quietly.</strong></p>
  <p>A friend at your desk, not another dashboard — a calm, humanistic, self-hosted personal AI companion.</p>

  <p>
    <a href="README.md">简体中文</a> ·
    <strong>English</strong> ·
    <a href="docs/ailora-landing.html">Product Showcase</a> ·
    <a href="docs/prototype/ailora-ui-v4-preview.html">4-Surface Prototype</a> ·
    <a href="docs/README.md">Docs &amp; Specs</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-496b5b.svg?style=flat" alt="License" /></a>
    <a href="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml"><img src="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="SECURITY.md"><img src="https://img.shields.io/badge/Security-Policy-c45a3b.svg?style=flat" alt="Security Policy" /></a>
    <img src="https://img.shields.io/badge/Stage-Foundation%20%26%20Spec-776e64.svg?style=flat" alt="Stage" />
  </p>
</div>

---

Most AI tools pull people into button sprawl, status panels, and engineering noise. **Ailora** aims to sit quietly across your desk like a thoughtful friend—keeping background checks, filing, and long-running routines beneath the surface, leaving calm serif correspondence, one poised companion portrait, and a single paper slip only when your say-so counts.

<div align="center">
  <img src="docs/assets/ailora-showcase.png" alt="Ailora Quiet Folio interface: pure serif correspondence, left-margin portrait, and self-dismissing approval slip" width="94%" />
</div>

---

## Sumi-Ink Companion · Calm Presence at a Glance

Your app icon, dark/light brand marks, and desk portrait share one unified woodblock-style character (paired in cotton-ivory and midnight-study editions). At rest she stays feather-light and still with an unhurried blink cadence; while listening, thinking, working, or resting in quiet mode, subtle loop states keep you effortlessly in sync without watching raw logs.

<div align="center">
  <img src="docs/assets/companion/ailora-states-showcase.gif" alt="Ailora live companion states: Idle, Listening, Working, Quiet" width="94%" />
</div>

---

## Why Ailora

<table>
  <tr>
    <td width="220" align="center">
      <img src="docs/assets/editorial/ailora-desk-reading-tile.png" alt="Ailora reading quietly at the desk" width="196" height="196" />
    </td>
    <td>
      <ul>
        <li><strong>Pure Serif Correspondence</strong>: Zero repeating bubble avatars, timestamps, or copy chrome; choice and approval slips dissolve cleanly once resolved or expired.</li>
        <li><strong>Memory That Respects You</strong>: Background housekeeping stays unseen while preserving three plain Markdown manuscripts (<code>IDENTITY.md</code> · <code>SOUL.md</code> · <code>MEMORY.md</code>) and verifiable source quotes.</li>
        <li><strong>Personal Sandboxed Boards</strong>: Turn itineraries, reading trails, or checklists into calm isolated Boards shaped directly in conversation.</li>
        <li><strong>Fail-Closed Sovereignty</strong>: Payments, outbound messages, and destructive actions always require out-of-band confirmation, with real credentials isolated from models and sandboxes.</li>
      </ul>
    </td>
  </tr>
</table>

---

## Local Previews & Engineering Specs

This repository is currently in its **Foundation & Specification Stage** (application source code has not been scaffolded yet). Open the HTML pages below directly in any modern browser to explore the complete design:

- **Product Landing Page**: [`docs/ailora-landing.html`](docs/ailora-landing.html) (light/dark mark switcher + editorial summary)
- **4-Surface Interactive Prototype**: [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html) (Web / Desktop / Mobile / Browser Side-Panel silhouettes across 4 paper-and-ink themes)
- **Constitution & Design System**: [`AGENTS.md`](AGENTS.md) · [`DESIGN.md`](DESIGN.md) · [`docs/README.md`](docs/README.md) (full `01`–`15` specs, SQLite DDL, JSON Schemas, and ADRs `0001`–`0015`)

```bash
pnpm run verify                                         # Run public-repo hygiene, boundary, schema, and UI checks
node scripts/import-companion-media.mjs "<assets-dir>"  # Optimize and import companion marks & loop videos
```

## Contributing & License

- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening PRs, report vulnerabilities privately per [`SECURITY.md`](SECURITY.md), and follow [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
- First-party specs, docs, and scripts are licensed under **[Apache License 2.0](LICENSE)** with no CLA required; see [`LICENSING.md`](LICENSING.md), [`NOTICE.md`](NOTICE.md), and [`TRADEMARKS.md`](TRADEMARKS.md).
