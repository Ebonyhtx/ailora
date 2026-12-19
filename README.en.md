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
    <img src="https://img.shields.io/badge/Stage-v0.2.0%20%C2%B7%20Working%20Kernel-776e64.svg?style=flat" alt="Stage" />
  </p>
</div>

---

Most AI tools pull people into button sprawl, status panels, and engineering noise. **Ailora** aims to sit quietly across your desk like a thoughtful friend—keeping background checks, filing, and long-running routines beneath the surface, leaving calm serif correspondence, one poised companion portrait, and a single paper slip only when your say-so counts.

<div align="center">
  <img src="docs/assets/ailora-showcase.png" alt="Ailora Quiet Folio interface: pure serif correspondence, top-center companion portrait, and self-dismissing approval slip" width="94%" />
</div>

---

## Sumi-Ink Companion · Calm Presence at a Glance

Your app icon, dark/light brand marks, and top-center companion share one unified woodblock-style character (paired in cotton-ivory and midnight-study editions). At rest she stays feather-light and still with an unhurried blink cadence; while listening, thinking, working, or resting in quiet mode, subtle loop states keep you effortlessly in sync without watching raw logs.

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
        <li><strong>Pure Serif Correspondence</strong>: Zero repeating bubble avatars, timestamps, or persistent copy chrome; desktop hover reveals two faint borderless ghost copy/reply icons on the bubble itself after a short settle delay with quiet click feedback while native right-click stays intact; choice and approval slips dissolve cleanly once resolved or expired, leaving durable records in the request ledger.</li>
        <li><strong>Memory That Respects You</strong>: Background housekeeping stays unseen while preserving four plain Markdown manuscripts (<code>IDENTITY.md</code> · <code>SOUL.md</code> · <code>USER.md</code> · <code>MEMORY.md</code>) and verifiable source quotes.</li>
        <li><strong>Personal Sandboxed Apps</strong>: Turn itineraries, reading trails, or checklists into calm isolated apps shaped directly in conversation and kept in the Collection, with a 30-day recycle bin.</li>
        <li><strong>Browser With Boundaries</strong>: Managed Chromium sessions, a per-tab Chrome/Edge MV3 extension bridge, and the narrow-screen mobile web `浏览` tab share one browser contract; CAPTCHA/login pages pause for takeover, 429 is a hard stop, and downloads stay in quarantine.</li>
        <li><strong>Fail-Closed Sovereignty</strong>: Payments, outbound messages, and destructive actions always require out-of-band confirmation, with real credentials isolated from models and sandboxes; purchases also require a merchant/amount pre-approval plus a fresh once confirmation at checkout. Settings shows only controls that truly take effect, with a short effect note and second confirmation before behavior changes.</li>
      </ul>
    </td>
  </tr>
</table>

---

## Install & Run (Self-Hosted)

The recommended default starts `ailora-core` together with `sandbox-broker` via Docker (the sandbox is default infrastructure, not a Settings toggle; core never touches the Docker socket, and only the broker spawns isolated `--network=none`, read-only, non-root jobs).

**Prerequisites**: Docker Desktop (Windows/macOS) or Docker Engine + Compose v2 (Linux), with a 2 vCPU / 2 GB RAM target. If Docker is unavailable, use the sandbox-less local mode described below.

**One-command bootstrap**:

- Linux / macOS: `./deploy/bootstrap.sh`
- Windows PowerShell: `.\deploy\bootstrap.ps1`

The script checks Docker/Compose v2, writes freshly generated `AILORA_MASTER_KEY` / `AILORA_BROKER_SECRET` into a gitignored `.env` when missing (never printing secrets), creates the data directories (`workspace/custom-skills`, `workspace/plugins`, `workspace/plugin-data`, `cache/packages`, and more), pre-pulls or locally builds the sandbox image `ghcr.io/ebonyhtx/ailora-sandbox:latest`, starts `ailora-core` + `sandbox-broker` (+ Caddy), and waits for core `/healthz` and broker `/v1/health` with readable failures.

**Manual Compose**:

```bash
cp .env.example .env
# Edit .env: set AILORA_DATA_HOST_DIR to an absolute host path and replace both secrets
docker pull ghcr.io/ebonyhtx/ailora-sandbox:latest
# If pull fails, build locally: docker build -t ghcr.io/ebonyhtx/ailora-sandbox:latest -f deploy/docker/Dockerfile.sandbox .
docker compose --env-file .env -f deploy/compose.yaml up -d
docker compose --env-file .env -f deploy/compose.yaml ps
```

Image references are unified under `ghcr.io/ebonyhtx/ailora-core`, `ghcr.io/ebonyhtx/ailora-sandbox-broker`, and `ghcr.io/ebonyhtx/ailora-sandbox`; pin versions with `AILORA_IMAGE_TAG` / `AILORA_SANDBOX_IMAGE`. Open `http://localhost` (or your `AILORA_DOMAIN`) to pair your first device; full operations steps live in [`docs/14-operations-and-runbooks.md`](docs/14-operations-and-runbooks.md).

**Sandbox diagnostics & no-Docker mode**: core probes the broker and Docker/image state asynchronously at startup; public `GET /healthz` exposes only lightweight fields (`ok`, `brain`, `journal_mode`, `active_runs`, `sandbox_ready`, `disk_state`, `litestream_configured`), while detailed disk/SQLite/Litestream metrics live behind authenticated `GET /api/system/health`; the `runtime` object returned by `GET /api/settings` (`configured`, `sandbox_ready`, `broker_status`, `docker_ready`, `sandbox_image_present`, `degraded_reasons`, `package_profile`, `last_checked_at`) reports real probe results without exposing secrets. When Docker, the broker, or the sandbox image is unavailable, chat, file, and web capabilities stay usable while the worker hides `shell`/`shell_job_*`/`package_install`/`run_tests`/`run_build` (direct calls remain fail-closed). `pnpm dev` is the sandbox-less local mode and hides the same sandbox tools. Run the monthly restore drill with `node scripts/restore-drill.mjs --litestream-config deploy/litestream.yml` (or `--db <snapshot>` / `--self-test`).

**Package network is off by default**: `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=false`. Only a deployment that explicitly sets it to `true` and provides `AILORA_SANDBOX_PACKAGE_REGISTRY` (a controlled mirror URL) enables it; every `package_install` still requires `worker_package_install` approval/grant. The package cache `AILORA_SANDBOX_PACKAGE_CACHE_DIR` (default `/var/lib/ailora/cache/packages`) is kept separate from ordinary `cache/` cleanup.

---

## Run, Verify & Engineering Specs

This repository is at **v0.2.0 · Working Kernel**: the two-layer-role, 11-server-element durable `apps/server` runtime and `apps/web` companion desk run today, including the 30-day recycle bin; `apps/mobile` and `apps/desktop` are planned for v1.1.

```bash
pnpm install
pnpm build          # Build all workspace targets
pnpm typecheck      # Strict TypeScript
pnpm lint           # ESLint + Prettier
pnpm test           # Vitest (server 55 suites / 496 tests + web 12 suites / 113 tests + protocol 35 + design-tokens 6 + model-option-map 10 + broker 18)
pnpm eval           # 18-gate offline runtime-contract baseline (evals/run-evals.mjs)
pnpm run verify     # Public-repo hygiene, boundary, schema, and UI checks
pnpm e2e:smoke      # Playwright scenarios S01–S13 (incl. 390×844 mobile; live-only scenarios honestly reported as skipped)
pnpm e2e:phase2     # ADR-0040/0041/0042 deterministic runtime invariant gates (run pnpm build first)
pnpm e2e:agent      # Real-model continuous acceptance A01–A17 (key only in gitignored .env.e2e-agent)
```

Design entry points:

- **Product Landing Page**: [`docs/ailora-landing.html`](docs/ailora-landing.html) (light/dark mark switcher + editorial summary)
- **Historical Prototype**: [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html) (early 4-surface preview; labels superseded by [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md))
- **Constitution & Design System**: [`AGENTS.md`](AGENTS.md) · [`DESIGN.md`](DESIGN.md) · [`docs/README.md`](docs/README.md) (full `01`–`19` specs, SQLite migrations through `0036`, JSON Schemas, and ADRs `0001`–`0068`)

## Contributing & License

- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening PRs, report vulnerabilities privately per [`SECURITY.md`](SECURITY.md), and follow [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
- First-party specs, docs, and scripts are licensed under **[Apache License 2.0](LICENSE)** with no CLA required; see [`LICENSING.md`](LICENSING.md), [`NOTICE.md`](NOTICE.md), and [`TRADEMARKS.md`](TRADEMARKS.md).
