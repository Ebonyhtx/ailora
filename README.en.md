<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/ailora-wordmark-midnight.webp" />
    <img src="docs/assets/brand/ailora-wordmark-cotton.webp" alt="Ailora" width="360" />
  </picture>

  <p><strong>Hold your focus. Handle the rest quietly.</strong></p>
  <p>A quiet companion beside your desk — thoughtful, warm, and always yours to keep.</p>

  <p>
    <a href="README.md">简体中文</a> ·
    <strong>English</strong> ·
    <a href="https://ailora.cloud/">Website</a> ·
    <a href="docs/README.md">Docs</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>
  <p>Open source under <a href="LICENSE">Apache-2.0</a> · <a href="SECURITY.md">Security</a></p>
</div>

---

Keep the small things beneath the desk and the quiet on your side. **Ailora** is a calm, self-hosted companion: filing, reminders, and longer tasks settle quietly in the background, leaving you serif correspondence as serene as a letter, one softly breathing portrait, and a single slip of paper only when your judgment truly counts.

<p align="center">
  <img src="docs/assets/ailora-desk-chat.png" alt="Ailora cotton-paper desk interface with calm serif correspondence and top-center ink portrait" width="94%" />
</p>

---

## A Glance at the Desk

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-collection.png" alt="Collection and little tools grown from conversation" width="100%" />
      <br /><sub><strong>Collection &amp; little tools</strong> · Itineraries, reading notes, and daily lists grow quietly into pages you can open and flip through.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-dark.png" alt="Midnight Study dark theme" width="100%" />
      <br /><sub><strong>Four paper-and-ink themes</strong> · Cotton Paper, Celadon Mist, Midnight Study, and Ink Slate — change the paper with the light.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-settings.png" alt="Appearance settings with motion intensity, ink portrait styles, and opening scene" width="100%" />
      <br /><sub><strong>Portraits &amp; motion</strong> · Full, Soft, or Off motion, four still woodblock portraits, and a small cup of tea.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-mobile.png" alt="390px mobile layout" width="56%" />
      <br /><sub><strong>Quiet on mobile</strong> · Generous white space and an easy one-hand rhythm at 390px.</sub>
    </td>
  </tr>
</table>

---

## Sumi-Ink Companion · Still at Rest, Poised When Active

One unified woodblock-style character serves as app mark and companion portrait. She blinks gently at rest and shifts subtly while listening, working, or resting — or switch anytime to four crisp still portraits or turn motion off entirely.

<p align="center">
  <img src="docs/assets/companion/ailora-states-showcase.gif" alt="Ailora live companion states" width="90%" />
</p>

<p align="center">
  <img src="docs/assets/companion/alt-bun.webp" alt="Hair bun ink portrait" width="106" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-glasses.webp" alt="Round glasses ink portrait" width="106" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-long.webp" alt="Long hair ink portrait" width="106" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-winter.webp" alt="Winter scarf ink portrait" width="106" />
</p>

---

## Small Things You Come to Love

- **Correspondence, not clutter** — No bubble avatars or noisy timestamps; copy and reply appear only when you hover. Questions step through one card at a time, then fold away.
- **Erasing a chat never erases what matters** — Memories settle quietly in the background; open the companion panel to read, edit, or trace a note back to the words that started it.
- **The important things always wait for your nod** — Spending money, messaging someone outside, or deleting something for good pauses for your explicit word; credentials stay on your own machine, never in the model's hands.
- **Little tools grow out of ordinary days** — An itinerary, a reading list, a tea log: a sentence in chat can become a quiet page kept in your Collection, with a gentle way back if you delete it by mistake.
- **Dedicated Mailbox, Cloud Browser & Chrome Side-Panel Companion** — Give Ailora her own bidirectional mailbox (each email chain isolated into its own branch with clean single/batch management), take over Cloud Browser sessions live for login/CAPTCHA, or install the Chrome Side-Panel companion to work right inside your local tabs.
- **Local-first voice dictation & open tools** — Built-in local ASR dictation with adaptive hotwords (zero silent cloud audio fallback), direct MCP tool servers, and same-host or cross-device external coding agents.
- **Your model, your hardware, your data** — Connect the service you already use or a local model; conversations, Collection, and memories stay on your own device.

---

## Bring Her to Your Own Desk

Run **zero-Docker** (Linux VPS or local machine) or with **Docker Compose**:

- **Zero-Docker Linux VPS (recommended 4 vCPU / 8 GB RAM)**: `sudo bash deploy/install-vps.sh` (hardened non-root systemd, native Chrome + Xvfb, local voice venv, and `ailora pair` QR pairing; see [`docs/deployment-vps-remote.md`](docs/deployment-vps-remote.md))
- **Zero-Docker local CLI**: `pnpm install && pnpm build && pnpm start:local`
- **One-command Docker (Linux / macOS / Windows)**: `./deploy/bootstrap.sh` or `.\deploy\bootstrap.ps1` (2 vCPU / 2 GB RAM recommended; open `http://localhost` to pair your first device)

<details>
<summary><strong>Manual Compose, local development &amp; checks</strong></summary>

```bash
# Manual Compose
cp .env.example .env
# Edit .env: set your data directory and replace both secrets
docker pull ghcr.io/ebonyhtx/ailora-sandbox:latest
docker compose --env-file .env -f deploy/compose.yaml up -d
```

See [`docs/14-operations-and-runbooks.md`](docs/14-operations-and-runbooks.md) for operations, no-Docker local mode, and security isolation.

```bash
# Local development & checks
pnpm install
pnpm dev            # start local development
pnpm build          # build all packages
pnpm test           # unit and integration tests
pnpm verify         # public repo, boundary, and docs gates
```

> Deep docs: [`docs/README.md`](docs/README.md) · Design system: [`DESIGN.md`](DESIGN.md) · Engineering constitution: [`AGENTS.md`](AGENTS.md)

</details>

---

## Contributing & License

- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md); report security vulnerabilities privately through [`SECURITY.md`](SECURITY.md).
- First-party specs, docs, and scripts are released under **[Apache License 2.0](LICENSE)** (no CLA required); see [`NOTICE.md`](NOTICE.md) and [`TRADEMARKS.md`](TRADEMARKS.md).
