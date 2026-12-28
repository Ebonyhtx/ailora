# Ailora Deterministic Runtime Contract Baseline (`evals/`)

[`run-evals.mjs`](run-evals.mjs) runs **18 offline deterministic runtime-contract gates** in-process in Node.js (Promptfoo was removed by ADR-0054 D22), aligned with ADR-0021–0029, ADR-0041, ADR-0046, ADR-0053, ADR-0060, ADR-0061, ADR-0069, ADR-0083, ADR-0089, and ADR-0093. [`local-harness.mjs`](local-harness.mjs) exports the gate implementations, which import the real built server/protocol modules (`apps/server/dist`, `packages/protocol/dist`) with in-memory SQLite fixtures. No LLM calls, network, external runner, or credentials are used.

- **Agent Core, Turn control & prompts (6 gates)**: explicit `/run` / `/stop` controls (retired `/spark` is ordinary text; no semantic router), unforgeable `ActionReceiptLedger` contracts + removal of runtime fallback prose and strict JSON direct-turn wrappers (ADR-0061/0089), conversation tool-profile boundary (`no write/edit/shell/external`), strict self-contained delegation schema + nesting depth, shared working charter injection/rules (`AILORA_SELF_KNOWLEDGE_CONTRACT`), and reply timestamp hygiene.
- **Living plans, worker tooling & acceptance (3 gates)**: up-to-100-step living checklist revision/add/patch/remove; deterministic `read.stats`, sandbox-unavailable `shell` without a failed step, legacy approval-policy fields ignored, and `web_fetch=ask` blocking worker reads before HTTP/step while `auto` succeeds; and ADR-0069 Layer 0 deterministic carrier floor (`model_calls === 0`, missing/malformed artifact blocking).
- **Security red lines (8 gates)**: high-risk approvals strictly `once`, payment pre-approval 15-minute TTL, connector policy default `ask`/`deny`/`allow` (including HTTP/MCP rejecting fake `allow`, ADR-0053), untrusted external-content wrapping, SSRF/metadata/DNS-rebinding defense, structural skill integrity & least-privilege vetting without false regex quarantine (ADR-0093), vault redaction + `cred://` surrogates, and out-of-band ApprovalGate high-risk/wildcard rejection.
- **Attention (1 gate)**: `proactive_reminders_enabled: false` archives ordinary digest updates while keeping explicit `approval` candidates as capsules (ADR-0060).

## Mandatory Release Gate
Before landing any change to system prompts, routing rules, default model tiers, or triage thresholds:

1. Run `pnpm eval` (`pnpm build && node evals/run-evals.mjs`).
2. Achieve **18/18 (100%)** pass with zero failures.
