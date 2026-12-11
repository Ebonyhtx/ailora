# ADR 0003: Client Outbox + Monotonic `event_log` Over CRDTs

- **Status**: Accepted (Updated v3.0)
- **Date**: 2026-12-11

## Context
Users switch seamlessly across Web PWA, mobile, and desktop clients, including temporary offline usage, and expect instant feedback without corrupted workflow or approval states.

## Decision
Pair persistent client **Outboxes** (`IndexedDB` on Web/PWA, `expo-sqlite` on Mobile) carrying UUID `client_mutation_id` keys with a server-side monotonic **`event_log`** (`seq`, 30-day window) replayed seamlessly on WebSocket connect (`?since_seq=N`). Stateful workflows (`runs`, `approvals`, `claims`) remain strictly server-authoritative.

## Rejected Alternatives
- **Automerge / Yjs CRDTs**: Built for collaborative multi-writer text editing; auto-merging finite-state tasks or approval records introduces dangerous invalid transitions.
- **PowerSync / ElectricSQL / Turso Sync**: Require Postgres backends or unstable sync assumptions.

## Consequences
- Consistent cross-device continuity even in MVP (via PWA + `event_log` cursor replay) with minimal code complexity.
