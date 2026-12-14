# ADR 0007: 4-Plane Durable Execution Kernel Over 5-Layer Agent Chaining

- **Status**: Superseded by [ADR-0017](0017-unified-five-layer-runtime.md)
- **Date**: 2026-12-11
- **Superseded**: 2026-12-13 — the shipped runtime is five layers (`interaction` / `orchestrator` / `worker` / `watch` / `capabilities` / `steward`) with cross-cutting enforcers. This record is retained for history.

## Context
Early drafts modeled Ailora as five separate agent-like layers (`CHAT`, `ROUTER`, `WORKER`, `WATCH`, `ATTENTION`) passing messages among LLM actors—including an LLM `WATCH` polling workers and `ATTENTION` overlapping with `ROUTER` on cron scheduling. That pattern multiplies latency, wastes tokens, and complicates state recovery.

## Decision
Consolidate the Brain into **4 clean orthogonal planes + 2 security enforcers** backed by one embedded SQLite Durable Execution Kernel:
1. **Interaction & Presence (`interaction/`)**: Auth/Presence/WS + Companion Chat with **Direct Fast Path** (`0` task overhead) vs **Durable Run Handoff**.
2. **Durable Orchestrator & Scheduler (`orchestrator/`)**: Owns Run state machine, SOP/DAG + bounded ReAct runner, persistent lease-locked Cron scheduler, step Checkpointer, and **embedded deterministic Watchdogs** (zero-token heartbeats, timeouts, `model_usage` budget caps, loop circuit-breakers) + optional milestone verifier.
3. **Isolated Capabilities (`capabilities/`)**: Typed Host Connectors, `sandbox-broker` compute, and lazy `ailora-browser`.
4. **Memory & Attention Steward (`steward/`)**: Async post-turn claim extraction, Dreaming consolidation, Attention Triage scoring, and nightly disk GC.
5. **Enforcers**: `approval/` + `vault/`.

## Rejected Alternatives
- **5-Layer LLM-to-LLM Envelope Chaining**: Excessive token overhead, ambiguous Cron/Watch ownership, and brittle multi-agent failure cascades.
- **External Temporal / Redis / Celery Infrastructure**: Heavy operational burden incompatible with single-file SQLite and 2C/2G self-hosting.

## Consequences
- Dramatically lower turn latency and token cost, crisp module boundaries enforceable by ESLint `boundaries`, and deterministic crash recovery without external orchestration servers.
