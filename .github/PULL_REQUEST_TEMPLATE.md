## Summary

<!-- Describe what this PR changes and why. -->

## Linked ADR / Documentation

<!-- Reference a docs/adr/XXXX-*.md file if changing plane boundaries, wire contracts, DB schemas, security rules, or top-level dependencies. -->
-

## Pre-Merge Verification Checklist

- [ ] Adheres to 4-plane + 2-enforcer boundaries in [`AGENTS.md`](AGENTS.md) and [`eslint.config.mjs`](eslint.config.mjs)
- [ ] All boundary inputs validated with `zod`; untrusted external inputs framed with provenance
- [ ] Mutating capability calls preserve `idempotency_key` and out-of-band `approval/` gating
- [ ] SQLite multi-table mutations (and `event_log` inserts) run atomically inside `BEGIN IMMEDIATE`
- [ ] UI changes honor [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md) (no bubble avatars/timestamps, GPU `transform`/`opacity` motion, `>=44px` targets)
- [ ] Zero secrets, tokens, or `.env` files committed
- [ ] CI gates pass cleanly
