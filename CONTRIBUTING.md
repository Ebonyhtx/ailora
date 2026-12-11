# Contributing to Ailora

Thank you for contributing to **Ailora** (`Ebonyhtx/ailora`)!  
Read [`AGENTS.md`](AGENTS.md), [`docs/README.md`](docs/README.md), and [`docs/10-engineering-standards.md`](docs/10-engineering-standards.md) before opening code PRs.

---

## 1. License & No CLA

- Licensed under the **Apache License 2.0** ([`LICENSE`](LICENSE)).
- **No CLA required**: Contributions follow standard Apache-2.0 inbound = outbound licensing.

---

## 2. Core Principles for Contributors

1. **Protect User Attention**: Never add configuration clutter, noisy notifications, or engineering debug panels to the default UI.
2. **Respect MVP Scope**: Verify whether a feature belongs in MVP (v1.0) or v1.1/v1.2 in [`docs/09-mvp-roadmap-and-testing.md`](docs/09-mvp-roadmap-and-testing.md).
3. **ADRs First for Structural Changes**: Adding a dependency, storage table family, cross-plane contract, or new runtime requires an ADR in `docs/adr/XXXX-title.md` first.

---

## 3. Git & Commit Standards

- **Branches**: `feat/<scope>-<desc>`, `fix/<scope>-<desc>`, `docs/<desc>`, `chore/<desc>`
- **Commits (Conventional Commits)**: `<type>(<scope>): <imperative summary>`  
  Allowed types: `feat`, `fix`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`, `perf`, `security`

---

## 4. PR Verification Checklist

- [ ] Architecture boundaries pass `eslint-plugin-boundaries` & TypeScript Project References
- [ ] All external inputs validated with `zod` and untrusted content framed cleanly
- [ ] Side-effecting steps enforce `idempotency_key` and Approval 4-tuple checks
- [ ] UI changes follow [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md) (`transform`/`opacity`-only motion, accessible labels, ≥44px targets)
- [ ] Schema changes include forward-only SQL migrations and `event_log` updates inside `BEGIN IMMEDIATE`
- [ ] `pnpm typecheck`, `pnpm lint`, and `pnpm test` pass cleanly
