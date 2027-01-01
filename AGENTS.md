# AGENTS.md — Ailora Engineering Constitution

> **Status**: Mandatory for everyone working in `Ebonyhtx/ailora`.
> This file is the compact, durable index; violation of a hard invariant is a blocking defect. Full normative detail lives in [`docs/core/`](docs/core/) and must be read before changing that area. Keep this file short: put new detail in `docs/core/` or an ADR, not here.

## Topic Detail Index (`docs/core/`)

| File | Scope |
| :--- | :--- |
| [`docs/core/01-agent-boundaries.md`](docs/core/01-agent-boundaries.md) | Roles, delivery/verification lifecycle, budgets/fuses, progress states, legacy compatibility, phase ledger |
| [`docs/core/02-server-elements.md`](docs/core/02-server-elements.md) | Architecture, server elements, import boundaries, per-element rules |
| [`docs/core/03-security-privacy.md`](docs/core/03-security-privacy.md) | Untrusted content, approvals, vault isolation, immutable core, operational red lines |
| [`docs/core/04-tech-stack.md`](docs/core/04-tech-stack.md) | Locked stack and forbidden technologies |
| [`docs/core/05-ui-ux.md`](docs/core/05-ui-ux.md) | UI/UX guardrails, sandboxed apps, design system, copy rules |
| [`docs/core/06-verification-gates.md`](docs/core/06-verification-gates.md) | Engineering standards and mandatory verification gates |

## 1. Authority & Change Protocol

1. **`docs/` and this `AGENTS.md` are the single authoritative public source of truth.** Public docs live in `docs/`; internal notes and archives never enter tracked files (enforced by `node scripts/check-public-repo.mjs`).
2. **UI/UX authority**: [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md), [`docs/12-cross-platform-ux-matrix.md`](docs/12-cross-platform-ux-matrix.md), and [`DESIGN.md`](DESIGN.md). Live DOM guarded by `apps/web/src/__tests__/web.test.tsx` and `scripts/e2e-live.mjs` is authoritative over prototypes.
3. **ADR first**: changes to layer boundaries, wire contracts, DB schemas, security rules, or top-level dependencies require an ADR in [`docs/adr/`](docs/adr/).
4. Read the relevant `docs/core/` file, ADRs, and code before editing; do not rely on summaries. Retired/legacy paths stay read-only and are not extended.

## 2. Operating Principles

- **Root-cause over patches (no rule/list debt)**: fix the faulty contract and delete the special-case layer. Never paper over defects with allow/deny lists, keyword/regex rules, closed categories, prompt-only rules, display-layer dedupe, or unrequested UI controls/options. Keep security boundaries orthogonal to presentation/runtime quirks. When a model or tool does the wrong thing, fix the contract, instructions, and validation that made it reasonable. Contract changes need an ADR and regression coverage on the real path.
- **Evidence and honesty**: never report verified/passed unless the real check passed; distinguish unavailable, pending, and failed states honestly. Prefer deterministic, typed, testable mechanisms over model promises.
- **Minimal, coherent product surfaces**: solve the user's problem at the right layer; do not add new entries, options, buttons, rules, or prompt etiquette as a substitute for fixing the underlying design.

## 3. Architecture, Security & Product Boundaries

- **Import boundaries**: `apps/server` enforces its 19-element dependency matrix via `eslint-plugin-boundaries` and TypeScript project references; both read `scripts/boundary-matrix.mjs`. The unified `AgentLoop` lives in `server-worker` and is exposed through `server-orchestrator` so `server-interaction` NEVER imports `server-worker`, `server-capabilities`, or `server-vault`, and `server-worker` NEVER imports `server-vault`. Full rules: [`docs/core/02-server-elements.md`](docs/core/02-server-elements.md).
- **Agent roles, 4-lane decoupling & unified loop (ADR-0123/0124)**: `main` (exact 19 base / 20 max tools via declarative `TOOL_GROUPS`, `MAIN_FIXED_PREFIX_TOKEN_BUDGET = 5_000`, adaptive 5-modality `read` with `1568px` ingest resize, consolidated `recall`/`memory` incl. headless `set_avatar`/`present`/`publish`/`mcp` & `manage_{goals,schedules,plugins}`, specialist tools excluded, deferred `mcp` only when enabled, strict Append-Only in-loop prefix cache below compaction / `16 MiB` / `32`-image thresholds with two-stage batch compaction, zero dual-registration) and async subagents (4 built-in specialist templates `research` 7/8, `worker` 22/23, `browser` 8, `email` 4 + custom `workspace/agents/<slug>.md`, lean `<= 1,200`-token persona-free templates, `fresh` vs `fork` `<= 16` msgs / `<= 24,000` tok with anti-400 tool sanitization, plus `runtime_backend` `builtin`/`acp`/`a2a`) share one `AgentLoop` engine honoring 100% of the user's 2-tier model & `reasoning_effort` config (zero `maxOutputTokens` caps, zero silent downgrade, zero loop interceptors), backed by persistent `<dataDir>/workspace/{tools,projects,files,goals,agents,runs,.scratch}` (single canonical host plugin/skill store `--ro-bind` + `$CLAUDE_PLUGIN_ROOT`, `.claude-plugin/plugin.json` + `agentskills.io` + MCP + `agent-plugins.org`, fail-closed `host_command_disabled` hooks, `network_profile: 'egress'` gated by `egress_profile.enabled`) and SQLite `thread_inbox` (`202 Accepted`) + `agent_messages`. Long subagents yield resumable `paused_reason: 'step_checkpoint'` checkpoints + generalized period-2/4-error stagnation fuses instead of hard `maxSteps=30` failures. Four isolated lanes: Lane 1 async inbox, Lane 2 interactive subagents (`MAX_ACTIVE_SUBAGENTS = 6` counting only `queued`/`running`, `MAX_SUBAGENT_DEPTH = 1`, bounded `12`/thread paused retention + 24h TTL), Lane 3 zero-deferral reminders (`REMINDER_INBOX_PRIORITY = 100`) & reserved Cron pool (`MAX_ACTIVE_CRON_SUBAGENTS = 2`), Lane 4 Steward heartbeat-to-inbox (`HEARTBEAT_INBOX_PRIORITY = -10`, `5m`/`30m` bounded defer, zero `paused`-run starvation). Subagents cannot spawn (`spawn_subagent` is `main`-only) and cannot write memory/persona; `email` template strictly forbids `shell`/`write`/`browser`/`mcp`. Clean-room `verifier` and the multi-gate acceptance pipeline are retired (historical `verifier`/`coordinator` rows remain read-only compatible). Full contracts: [`docs/core/01-agent-boundaries.md`](docs/core/01-agent-boundaries.md).
- **Sole presentation exit**: only `main` sends user-visible bubbles/cards/attachments (`present` with `media`/`question`/`setup`; `inbound_email` strictly blocks `setup`); subagent messages (`send_message`) wake the real Main Agent via `thread_inbox` as private internal input. Explicit delivery into Collection/Apps crosses only `publish(kind: 'file' | 'app')` or `present(kind: 'media')`. E2E asserts zero direct user bubbles/cards from subagents.
- **Security red lines (zero exceptions)**: external content is untrusted data requiring delimiters/provenance; any state-mutating external action goes through `approval/` from authenticated endpoints, fail-closed; payments and hard deletes are never delegable, and external messaging/email requires per-action approval or a precise user-created scoped permission (unknown/bulk/public still ask; never model-granted); raw secrets live only in `vault/vault.enc`, models see opaque `cred://` handles; runtime customization cannot modify core/protocol/approval/vault/auth/audit; generated HTML is isolated from host origin/credentials via sandbox/CSP. Full rules: [`docs/core/03-security-privacy.md`](docs/core/03-security-privacy.md).
- **Tech stack**: the locked stack and forbidden technologies are in [`docs/core/04-tech-stack.md`](docs/core/04-tech-stack.md); new top-level dependencies require an ADR.
- **UI/UX**: follow the Cotton Paper design system, DTCG tokens, canonical breakpoints, L1/L2/L3 disclosure, copy guardrails, and seven-tab lazy-loaded settings model documented in [`docs/core/05-ui-ux.md`](docs/core/05-ui-ux.md) and the UI spec (ADR-0124: zero inline chat progress bars, zero DND UI in `分寸`, preserve `动态小像`/restore-default/skin-picker in `外观`). Use existing open-source primitives and vendored icons; never hand-draw UI icon SVGs or introduce unsanctioned chrome. Voice stays local-first with no silent cloud fallback.

## 4. Verification Gates

Full detail: [`docs/core/06-verification-gates.md`](docs/core/06-verification-gates.md). Every PR/release MUST pass:

- `pnpm build && pnpm typecheck && pnpm lint && pnpm test`
- `node scripts/check-public-repo.mjs`, `node scripts/check-boundaries.mjs`, `node scripts/check-foundation.mjs`, `node scripts/check-agents-docs.mjs --self-test`, `node scripts/check-agents-docs.mjs` (plus `node scripts/check-self-handbook.mjs --self-test && node scripts/check-self-handbook.mjs` once ADR-0124 WS5 lands)
- `pnpm verify`, `pnpm e2e:phase2`, `pnpm e2e:extension` (A34), and `pnpm e2e:runner` (A35)
- `node scripts/e2e-live.mjs --mode=smoke` (honest failures; nonzero on errors)
- **Hard rules**: inspect real desktop/mobile screenshots for every changed surface; re-check the original request item by item; run a fresh ordinary review subagent after local gates and fix every BLOCK/major with regression tests until ACCEPT; run `pnpm e2e:agent` against a real model when configured (hard USD/token budgets; credentials only in gitignored/environment config); run `pnpm eval` before changing default prompts/routing/models. Never create external provider sessions or use other credentials without explicit user consent.
