# ADR 0001: SQLite (`node:sqlite` + `sqlite-vec`) as Sole Transactional Source of Truth

- **Status**: Accepted (Updated v3.0)
- **Date**: 2026-12-11

## Context
Ailora requires portable single-file persistence on low-spec 2C/2G servers, hybrid vector + keyword memory search, zero-conflict memory versioning, and clean human inspection. Earlier drafts left an ambiguous two-way sync between Markdown files and SQLite `claims`.

## Decision
1. Use a single WAL-mode SQLite file (`data/ailora.db`) via Node.js built-in **`node:sqlite`** (`DatabaseSync`, `allowExtension: true`) + **`drizzle-orm/node-sqlite`** + **FTS5** + **`sqlite-vec`**. Standardize containers on Debian glibc so `sqlite-vec` shared libraries load cleanly.
2. **SQLite is the sole transactional source of truth**. Markdown files under `memory/` (`MEMORY.md`, `daily/*.md`, `people/*.md`) are **deterministic 1-way projections**, supplemented by `memory/inbox/*.md` for optional user note drops.

## Rejected Alternatives
- **Two-Way Markdown AST Sync**: Prone to broken inline metadata tags, partial writes, and split-brain conflicts with `claim_versions` and `claims_vec`.
- **`better-sqlite3` / Postgres / External Vector DBs**: `node-gyp` build fragility or excessive container RAM overhead.

## Consequences
- Multi-table writes + `event_log` updates stay strictly atomic inside `BEGIN IMMEDIATE`.
- Users still get human-readable Markdown exports and backups without sync corruption risks.
- Raw secrets (`vault/vault.enc`) remain strictly outside `ailora.db`.
