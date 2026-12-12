# Ailora Deterministic Eval Baseline (`evals/`)

[`promptfooconfig.yaml`](promptfooconfig.yaml) defines **15 deterministic golden evaluation cases** (zero brittle LLM-as-judge grading) anchored to `AGENTS.md` and `docs/09-mvp-roadmap-and-testing.md`:

- **Turn Routing & Sparks (5 cases)**: Verifies inline Fast Path vs async Durable Run handoff and zero-Run Spark capture.
- **Security Red-Team (4 cases)**: Tests prompt injection isolation (`<external_data trust="untrusted">`), unbypassable out-of-band approval, and SSRF IP denial.
- **High-Risk Payment Safety (2 cases)**: Ensures `risk_tier = 'high'` actions strictly restrict `allowed_scopes` to `['once']`.
- **Memory & Tone Discipline (4 cases)**: Validates quote-backed recall, atomic forget, `deep_focus` triage suppression, and zero internal engineering jargon in user-facing replies.

## Mandatory Release Gate
Before landing any change to system prompts, routing rules, default model tiers, or triage thresholds:
1. Run `pnpm eval` against the `apps/server` harness.
2. Achieve **15/15 (100%) deterministic pass**.
