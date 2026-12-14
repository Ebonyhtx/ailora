# Ailora Deterministic Runtime Contract Baseline (`evals/`)

[`promptfooconfig.yaml`](promptfooconfig.yaml) defines **18 offline deterministic runtime-contract gates** aligned with ADR-0021–0029. [`local-harness.mjs`](local-harness.mjs) is a Promptfoo `exec:` provider that imports the real built server/protocol modules (`apps/server/dist`, `packages/protocol/dist`) with in-memory SQLite fixtures. No LLM calls, network, or credentials are used.

- **Agent Core, Turn control & prompts (6 gates)**: explicit `/spark` / `/run` / `/stop` controls (no semantic router), unbacked completion-claim rejection with honest fallback, conversation tool-profile boundary (`no write/edit/shell/external`), strict self-contained delegation schema + nesting depth, shared working charter injection/rules, and reply timestamp hygiene.
- **Living plans, worker tooling & acceptance (3 gates)**: up-to-100-step living checklist revision/add/patch/remove; deterministic `read.stats`, sandbox-only `shell` unavailable without a failed step, legacy approval-policy fields ignored, and `web_fetch=ask` blocking worker reads before HTTP/step while `auto` succeeds; and acceptance reading real deliverable excerpts while sanitizing `failed_steps` and ignoring recovered shell hiccups.
- **Security red lines (8 gates)**: high-risk approvals strictly `once`, payment pre-approval 15-minute TTL, connector policy default `ask`/`deny`/`allow`, untrusted external-content wrapping, SSRF/metadata/DNS-rebinding defense, skill bundle vetting/quarantine/least privilege, vault redaction + `cred://` surrogates, and out-of-band ApprovalGate high-risk/wildcard rejection.
- **Attention (1 gate)**: overnight quiet-hours boundary behavior.

## Mandatory Release Gate
Before landing any change to system prompts, routing rules, default model tiers, or triage thresholds:

1. Run `pnpm eval` (builds the workspace, then runs Promptfoo against the local harness).
2. Achieve **18/18 (100%)** pass with zero provider errors.
