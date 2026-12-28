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
3. **ADRs First for Structural Changes**: Adding a dependency, storage table family, cross-element / boundary contract, or new runtime requires an ADR in `docs/adr/XXXX-title.md` first.

---

## 3. Git & Commit Standards

- **Branches**: `feat/<scope>-<desc>`, `fix/<scope>-<desc>`, `docs/<desc>`, `chore/<desc>`
- **Commits (Conventional Commits)**: `<type>(<scope>)!: <imperative summary>` (`<= 72` chars, zero internal process notes)  
  Allowed types: `feat`, `fix`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`, `perf`, `style`, `revert`, `security`
- **Local Git Hooks (recommended)**: Run `git config core.hooksPath .husky` once to enforce pre-commit public-repo scanning and `commit-msg` validation before committing.

---

## 4. Public Repository Rules

These rules are enforced by `node scripts/check-public-repo.mjs` and CI on every push and pull request:

1. **No Secrets or Credentials**: Never commit tokens, private keys, certificates, keystore passwords, or real API keys. Any test fixtures MUST use obviously synthetic placeholder strings.
2. **No Internal Infrastructure**: Do not commit private IPs, internal hostnames, VPN/SSH configs, or operator server paths (public endpoints such as `127.0.0.1` / `localhost` / example domains are fine).
3. **No Private Local Paths**: Never commit local filesystem paths containing personal usernames or drive mappings (for example `/Users/<name>/...`).
4. **No Private Docs or Internal Provenance**: Keep internal discussions, ideation archives, visual prompt sheets, and design inspiration notes exclusively inside gitignored `private-docs/`—never inside public `docs/` or tracked commits.
5. **GitHub-Hosted Runners Only**: Public CI/release workflows must run exclusively on GitHub-hosted runners (`ubuntu-latest`), never `self-hosted`.
6. **Never Use `pull_request_target`**: Untrusted fork pull requests use `pull_request` with least-privilege permissions (`permissions: contents: read`) and zero secret access.
7. **Pin Actions by Commit SHA**: Every third-party `uses:` in `.github/workflows/*.yml` MUST be pinned to a full 40-character commit SHA.
8. **Sanitized Visual Assets**: Strip EXIF/XMP/comment metadata from committed PNG/GIF images and never embed `<script>` or remote `https://` assets inside SVGs under `docs/assets/`.

---

## 5. PR Verification Checklist

- [ ] Architecture boundaries pass `node scripts/check-boundaries.mjs` and `eslint-plugin-boundaries` (both read `scripts/boundary-matrix.mjs`)
- [ ] Public-repo & foundation gates pass (`node scripts/check-public-repo.mjs && node scripts/check-foundation.mjs`)
- [ ] All external inputs validated with `zod` and untrusted content framed cleanly
- [ ] Side-effecting steps enforce `idempotency_key` and Approval 4-tuple checks
- [ ] UI changes follow [`DESIGN.md`](DESIGN.md) and [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md) (`transform`/`opacity`-only motion, accessible labels, `>= 44px` targets)
- [ ] Schema changes include forward-only pure-LF (`\n`) SQL migrations and `event_log` updates inside `BEGIN IMMEDIATE`
- [ ] `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm verify`, `pnpm e2e:phase2`, and `node scripts/e2e-live.mjs --mode=smoke` pass cleanly (plus `pnpm eval` before changing default prompts/routing/models)
