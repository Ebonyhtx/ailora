<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/ailora-wordmark-midnight.webp" />
    <img src="docs/assets/brand/ailora-wordmark-cotton.webp" alt="Ailora" width="420" />
  </picture>

  <p><strong>Hold your focus. Handle the rest quietly.</strong></p>
  <p>A calm, self-hosted personal AI companion that sits beside your desk — keeping your attention and data yours.</p>

  <p>
    <a href="README.md">简体中文</a> ·
    <strong>English</strong> ·
    <a href="https://ailora.cloud/">Showcase Site</a> ·
    <a href="docs/README.md">Docs</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-496b5b.svg?style=flat" alt="License" /></a>
    <a href="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml"><img src="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="SECURITY.md"><img src="https://img.shields.io/badge/Security-Policy-c45a3b.svg?style=flat" alt="Security Policy" /></a>
    <img src="https://img.shields.io/badge/Stage-v0.2.0-776e64.svg?style=flat" alt="Stage" />
  </p>
</div>

---

Most AI tools surround you with buttons, status lights, and walls of logs. **Ailora** aims to sit quietly across your desk like a thoughtful friend — finishing routine checks, filing, and longer tasks beneath the surface, leaving serene serif correspondence, one softly breathing portrait, and a single paper slip only when your say-so counts.

<p align="center">
  <img src="docs/assets/ailora-desk-chat.png" alt="Ailora desk interface with calm serif correspondence and top-center ink portrait" width="94%" />
</p>

---

## Inside the Desk

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-collection.png" alt="Collection gallery with personal mini-apps" width="100%" />
      <br /><sub><strong>Collection &amp; Personal Apps</strong> · Turn trips, reading notes, or routines into calm pages that flip open for quick actions</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-dark.png" alt="Midnight Study dark theme" width="100%" />
      <br /><sub><strong>Four Paper-and-Ink Themes</strong> · Cotton Paper, Celadon Mist, Midnight Study, and Ink Slate</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-settings.png" alt="Appearance settings with motion intensity, five portrait styles, and opening replay" width="100%" />
      <br /><sub><strong>Portrait Styles &amp; Motion Control</strong> · Choose Full, Soft, or Off motion, switch ink portraits, or replay the opening reveal</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-mobile.png" alt="390px mobile layout" width="56%" />
      <br /><sub><strong>Quiet on Mobile Too</strong> · Comfortable spacing and single-hand navigation at 390px</sub>
    </td>
  </tr>
</table>

---

## Sumi-Ink Companion · Still at Rest, Poised When Active

One unified woodblock-style character serves as app mark and companion portrait. She blinks gently at rest and shifts subtly while listening, thinking, checking, or resting — or switch anytime to four crisp static ink portraits or turn motion off.

<p align="center">
  <img src="docs/assets/companion/ailora-states-showcase.gif" alt="Ailora live companion states" width="90%" />
</p>

<p align="center">
  <img src="docs/assets/companion/alt-bun.webp" alt="Hair bun ink portrait" width="110" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-glasses.webp" alt="Glasses ink portrait" width="110" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-long.webp" alt="Long hair ink portrait" width="110" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-winter.webp" alt="Scarf ink portrait" width="110" />
</p>

---

## Why Ailora

- **Correspondence, not clutter** — No repeating bubble avatars or noisy timestamps; quiet copy and reply actions appear only when you hover. Question and confirmation cards step through one question at a time and disappear cleanly once settled.
- **Erasing a chat never erases what matters** — Background notes stay tidy behind the scenes; open the companion panel anytime to read, edit, or trace memories back to your original words.
- **Apps that grow from conversation** — Shape itineraries, reading shelves, or checklists right in chat, keep them in your Collection, and recover anything deleted from a 30-day recycle bin.
- **Your say-so always comes first** — Payments, outbound messages, and permanent deletions always pause for explicit confirmation, while saved credentials stay locked on your own machine.
- **Bring your own model &amp; keep your data** — Connect hosted APIs or local models freely; conversations, files, and memories live on your own hardware.

---

## Quick Start (Self-Hosted)

The easiest way to run Ailora is Docker Compose (2 vCPU / 2 GB RAM recommended):

- **Linux / macOS**: `./deploy/bootstrap.sh`
- **Windows PowerShell**: `.\deploy\bootstrap.ps1`

The script generates random secrets into `.env`, prepares data folders, starts the stack, and points you to `http://localhost` to pair your first device.

<details>
<summary><strong>Manual Compose, local development &amp; verification commands</strong></summary>

```bash
cp .env.example .env
# Edit .env: set your absolute data directory and replace both secrets
docker pull ghcr.io/ebonyhtx/ailora-sandbox:latest
docker compose --env-file .env -f deploy/compose.yaml up -d
```

See [`docs/14-operations-and-runbooks.md`](docs/14-operations-and-runbooks.md) for deployment details, no-Docker local mode, and security boundaries.

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm verify
pnpm eval
pnpm e2e:smoke
pnpm e2e:phase2
pnpm audit:ui --strict
```

> Deep docs: [`docs/README.md`](docs/README.md) · Design system: [`DESIGN.md`](DESIGN.md) · Engineering constitution: [`AGENTS.md`](AGENTS.md)

</details>

---

## Contributing & License

- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md); report security vulnerabilities privately via [`SECURITY.md`](SECURITY.md).
- First-party specs, docs, and scripts are released under **[Apache License 2.0](LICENSE)** (no CLA required); see [`NOTICE.md`](NOTICE.md) and [`TRADEMARKS.md`](TRADEMARKS.md).
