## Summary

<!-- Describe what this PR changes and why. -->

## Linked ADR / Documentation

<!-- Reference a docs/adr/XXXX-*.md file if changing plane boundaries, wire contracts, DB schemas, security rules, or top-level dependencies. -->
-

## Pre-Merge Verification Checklist

- [ ] Adheres to two-layer agent role & 11 server-element boundaries in [`AGENTS.md`](https://github.com/Ebonyhtx/ailora/blob/main/AGENTS.md), [`docs/core/02-server-elements.md`](https://github.com/Ebonyhtx/ailora/blob/main/docs/core/02-server-elements.md), and [`scripts/boundary-matrix.mjs`](https://github.com/Ebonyhtx/ailora/blob/main/scripts/boundary-matrix.mjs)
- [ ] All boundary inputs validated with `zod`; untrusted external inputs framed with provenance
- [ ] Mutating capability calls preserve `idempotency_key` and out-of-band `approval/` gating
- [ ] SQLite multi-table mutations (and `event_log` inserts) run atomically inside `BEGIN IMMEDIATE`
- [ ] UI changes honor [`DESIGN.md`](https://github.com/Ebonyhtx/ailora/blob/main/DESIGN.md) and [`docs/06-ui-ux-spec.md`](https://github.com/Ebonyhtx/ailora/blob/main/docs/06-ui-ux-spec.md) (no bubble avatars/timestamps, GPU `transform`/`opacity` motion, `>=44px` targets)
- [ ] Zero secrets, tokens, or `.env` files committed
- [ ] Local & CI gates (`pnpm build && pnpm typecheck && pnpm lint && pnpm test && pnpm verify`) pass cleanly
