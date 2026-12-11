# Ailora

<div align="center">
  <img src="docs/assets/hero-banner-en.svg" alt="Ailora — Quiet Attention, Durable Action" width="100%" />

  <p>
    <a href="README.md">简体中文</a> ·
    <strong>English</strong> ·
    <a href="docs/ailora-architecture-overview.html">Architecture Overview</a> ·
    <a href="docs/prototype/ailora-ui-v4-preview.html">Interactive Prototype</a> ·
    <a href="DESIGN.md">Design System</a> ·
    <a href="docs/README.md">Documentation</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-496b5b.svg" alt="License" /></a>
    <img src="https://img.shields.io/badge/Node.js-24.22.2-3d7457.svg" alt="Node.js 24.22.2" />
    <a href="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml"><img src="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="SECURITY.md"><img src="https://img.shields.io/badge/Security-Policy-c45a3b.svg" alt="Security Policy" /></a>
  </p>
</div>

**Ailora** (codename `Attn`) is an **open-source, self-hosted Personal Attention Steward and durable cloud companion** that runs 24/7 on your own server or hardware—offering a calm, literary correspondence surface while delegating multi-step execution, memory consolidation, and isolated sandboxing to a single-node SQLite kernel.

Designed for people who want real work handled without notification noise or cluttered engineering dashboards: Ailora works quietly behind the scenes and surfaces an ephemeral paper slip only when a human decision is genuinely required.

---

## Cross-Platform Native Craft

<div align="center">
  <img src="docs/assets/showcase-surfaces.svg" alt="Ailora across Web Open-Book Desk, Desktop Tauri 2, Mobile Expo Bottom Sheet, and Browser Side-Panel" width="100%" />
</div>

> Open [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html) directly in any browser to test **`Web / Desktop / Mobile / Side-Panel`** adaptations across **`cotton-paper`, `celadon-mist`, `midnight-study`, and `ink-slate`** themes (currently at **Foundation v0.2.0**; application source code is not scaffolded yet).

| Workflow | How Ailora Protects Your Attention |
| :--- | :--- |
| **Calm Dialogue & Capture** | Pure serif conversation bubbles (zero message avatars, zero copy bars, zero timestamps), paired with **`惦记`** and a serene 3-file identity view (`IDENTITY.md` / `SOUL.md` / `MEMORY.md`) |
| **Ephemeral Decisions & Approvals** | Interactive choice, multi-select, and approval slips dissolve cleanly from the main stream upon resolution or expiry, archiving approvals into the **`Ailora 的请求`** ledger |
| **Custom Sandboxed Boards (`画板`)** | Co-create custom HTML/note Boards inside null-origin `<iframe sandbox="allow-scripts">` isolation with Zod-validated `BoardBridge` messaging |
| **Durable Runs & Routines** | Scheduled routines and multi-step Runs persist checkpoints in SQLite (`BEGIN IMMEDIATE`); expand live **`足迹`** steps on demand without polluting chat |
| **Seamless Multi-Device Continuity** | Web `SharedWorker` single-socket resumption (`since_seq`), Desktop `⌥Space` Quick-Whisper, Mobile half/tall frosted sheets + **FaceID** step-up, and Side-Panel webpage quoting |

---

## Why Ailora

- **Quiet Literary Craft Over Clutter**: Wide screens frame the customizable **Living Desk Portrait (`#deskPortrait`)** beside the conversation rather than inside message bubbles, keeping whisper-seeded affordances subtle.
- **Unidirectional 4-Plane Kernel**: `interaction/`, `orchestrator/`, `capabilities/`, and `steward/` are strictly decoupled and machine-verified via `eslint-plugin-boundaries` and `scripts/check-boundaries.mjs`.
- **Zero Trust for External Data**: Web pages, emails, and remote MCP payloads enter prompts inside `<external_data trust="untrusted">` delimiters; external writes, deletes, and payments enforce fail-closed 4-tuple **`approval/`** gates.
- **Surrogate-Isolated Credentials**: Secrets reside exclusively in `vault/vault.enc` (two-layer Argon2id + AES-256-GCM KEK/DEK wrapping); LLMs and `--network=none` sandboxes see only `cred://` handles.
- **Built for 2 vCPU / 2 GB RAM Self-Hosting**: Embedded `node:sqlite` + `sqlite-vec` (768d) + FTS5 single-file truth with bi-temporal memory intervals (`valid_at` / `invalid_at`) and encrypted portable exports.
- **Local-First Privacy & Voice**: Planned v1.1 voice runs strictly on-device (`Silero VAD + Moonshine/Whisper.cpp + Kokoro-82M`, `<= 350 MB` opt-in cache unloaded after 5m idle) with zero silent cloud audio fallback.

---

## System Architecture & Security Boundaries

<div align="center">
  <img src="docs/assets/architecture-diagram.svg" alt="Ailora 4-Plane Durable Kernel and Cross-Cutting Approval/Vault Architecture" width="100%" />
</div>

- **Interactive Architecture Tour & ADR Explorer**: Open [`docs/ailora-architecture-overview.html`](docs/ailora-architecture-overview.html) or read [`docs/02-architecture.md`](docs/02-architecture.md) and [`docs/adr/ADR-INDEX.md`](docs/adr/ADR-INDEX.md).
- **Defense in Depth & Supply-Chain Integrity**: `sandbox-broker` locks down compute (`--network=none --read-only --cap-drop=ALL`, never mounting `docker.sock` in Core); `ailora-browser` isolates disposable contexts and routes downloads through `tasks/<run-id>/quarantine/`; container releases enforce keyless Sigstore Cosign OIDC signatures, CycloneDX SBOMs, and SLSA Level 3 provenance ([`ADR-0014`](docs/adr/0014-resumable-streams-local-voice-browser-quarantine-and-supply-chain.md)).

---

## Repository Structure

```text
ailora/
├── AGENTS.md                        # Mandatory engineering constitution & UI invariants
├── DESIGN.md                        # Paper-and-ink design system (4 themes, 3 variable fonts, GPU motion)
├── package.json                     # Monorepo scripts & verification entrypoints (pnpm 10.33.2)
├── mise.toml / .nvmrc / .npmrc      # Pinned toolchain versions (Node 24.22.2 + pnpm 10.33.2)
├── .architecture-baseline.json      # Zero-violation architecture baseline contract
├── packages/design-tokens/          # Authoritative W3C DTCG 2025.10 design tokens
├── deploy/                          # 2C/2G Compose topology, Caddyfile, Litestream v0.5+, Distroless Dockerfiles
├── evals/                           # Promptfoo deterministic behavioral & red-team regression suite
├── scripts/                         # Zero-dependency public-repo, history, boundary & foundation gates
├── .github/workflows/               # SHA-pinned GitHub-hosted CI & Cosign/SLSA release workflow
└── docs/
    ├── README.md                    # Authoritative documentation index (01–15)
    ├── ailora-architecture-overview.html
    ├── prototype/ailora-ui-v4-preview.html
    ├── assets/                      # Pure-vector SVG plates & diagrams (zero scripts/external URLs)
    ├── schemas/                     # Initial SQLite DDL (0001_initial.sql) & 5 JSON Schemas
    └── adr/                         # Architecture Decision Records (ADR-0001 to ADR-0014) & ADR-INDEX.md
```

---

## Prerequisites & Verification Gates

Ailora is currently at **Foundation v0.2.0** (pinned in [`mise.toml`](mise.toml): Node.js **24.22.2**, pnpm **10.33.2**). All repository security, boundary, SQLite DDL, and prototype checks execute without external dependencies:

```bash
node scripts/check-public-repo.mjs     # Public-repo hygiene, secret/path scan, SHA-pinned CI & SVG check
node scripts/check-boundaries.mjs      # Zero-violation baseline & layer dependency check
node scripts/check-foundation.mjs      # JSON/Schemas, SQLite DDL + 4/4 invariants, JS syntax & link check
pnpm run verify                        # Run all three foundation gates sequentially
```

---

## Contributing & Security

- Read [`AGENTS.md`](AGENTS.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), and [`docs/adr/ADR-INDEX.md`](docs/adr/ADR-INDEX.md) before proposing changes.
- Report vulnerabilities privately per [`SECURITY.md`](SECURITY.md) — never via public issues.
- Participation is governed by [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

## Licensing & Brand

First-party specifications, scripts, and source code are licensed under the **[Apache License 2.0](LICENSE)** with no CLA required. See [`LICENSING.md`](LICENSING.md), [`NOTICE.md`](NOTICE.md), and [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) for license boundaries and attribution, and [`TRADEMARKS.md`](TRADEMARKS.md) for name and visual mark guidelines.
