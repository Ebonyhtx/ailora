# 09 · Roadmap, Acceptance Criteria & Eval Strategy

> **Document Status**: Authoritative v3.1 (2026-12-11)

---

## 1. Phased Delivery Plan

### Phase 1 · MVP (v1.0) — *"Daily-Usable Single Brain + PWA"*
- **Core Kernel (`apps/server`)**: Interaction Plane (Gateway/Presence/WSS + Fast Path + Attention Capsule + Prefix-Stable `composeState`), Durable Orchestrator (SOP/DAG + bounded ReAct + Checkpointer `async/exit/sync` + Cron Scheduler + deterministic Watchdogs), Isolated Capabilities (Email/GitHub/RSS/Fetch connectors + `mcp/` client + `sandbox-broker` + lazy `ailora-browser` read/summarize), Steward (Post-turn claims/Sparks/compaction + basic Dreaming GC + Focus-Aware Attention Triage), Approval Gateway (4-tuple + out-of-band confirm), Vault (`vault.enc` + host egress), `ModelGateway` (`@ai-sdk/*` + `model_usage`).
- **Data & Sync**: `node:sqlite` + `sqlite-vec` + FTS5, 1-way Markdown projection + `memory/inbox/`, `event_log` monotonic cursor sync, Litestream v0.5+ SSE replication + 1-click encrypted export/restore.
- **3 Core MVP SOPs**: Morning/Evening Digest (`sop.digest.daily`), Weekly Review (`sop.review.weekly`), Library Artifact Triage (`sop.library.triage`).
- **Web App & PWA (`apps/web`)**: Installable mobile-first PWA delivering Ailora's original UI/UX (Attention Capsule, Thought Sparks, Card Resolution Compression, Unified Right Focus Drawer, Interactive Artifacts, Focus Atmospheres, Receipt Mode, IndexedDB Outbox, Memory Topics, QR Pairing, Models/Usage, Backup/Restore).
- **Deployment**: [`deploy/compose.yaml`](../deploy/compose.yaml) (`caddy`, `ailora-core` distroless, `sandbox-broker`, lazy `ailora-browser`, optional `litestream` / `cloudflared`); Apache-2.0 `LICENSE`.

### Phase 2 · v1.1 — *"Native Clients, Forking & Advanced Sandboxing"*
- Native Mobile (`apps/mobile`: Expo CNG + Uniwind + `LegendList` + `expo-sqlite` + `expo-secure-store`)
- Native Desktop (`apps/desktop`: Tauri 2 thin wrapper + OS tray attention beacon + signed updater)
- Run time-travel & checkpoint **forking** (`parent_run_id`, `forked_from_checkpoint_id`)
- Watchdog Milestone LLM Verifier + Steward Monthly Memory Audit
- External CLI/ACP Workers + Live interactive Browser takeover + Chrome Extension companion
- Optional `gVisor` (`runsc`) sandbox profile + Tier-3 sandboxed scripts
- OpenTelemetry GenAI traces → optional self-hosted Langfuse + Caddy blue-green upgrades

### Phase 3 · v1.2+ — *"Voice, Spaces & Trusted Extensions"*
- On-device Push-to-Talk Voice (`SpeechAnalyzer` / `createOnDeviceSpeechRecognizer` — zero silent cloud fallback; optional self-hosted `whisper.cpp` + `Piper`)
- **Spaces** (project-scoped threads, sparks, goals, runs, and library items)
- Signed Plugin Registry Verification Pipeline (`PRIVACY.md`, domain allowlists, pinned hashes)

---

## 2. MVP Acceptance Criteria (Go/No-Go)

1. **Cold Boot & QR Pairing**: Fresh 2C/2G VPS starts in `<30s`; `/healthz` reports healthy; phone PWA pairs cleanly via 6-step QR + 6-digit SAS verification.
2. **Attention-Preserving Flow**: Casual Q&A & Thought Sparks finish inline (`0` Track rows); long tasks run asynchronously; unresolved approvals stay accessible in the top Attention Capsule and fold into 1-line Resolution Receipts once decided.
3. **Zero-Bypass Security**: Prompt-injected emails/webpages/MCP results cannot trigger unapproved mutating actions or leak `cred://...` secrets; clicking expired approval cards wakes Ailora instead of executing.
4. **Focus Mode & Pull Continuity**: Scheduled Digest runs in background; opening PWA on any device syncs via `event_log` cursor and respects active Focus Mode suppression rules.
5. **Disaster Recovery**: Export encrypted bundle → wipe volume → restore → all threads, sparks, memory provenance quotes, goals, and library items intact; monthly `litestream restore` drill passes `PRAGMA integrity_check`.

---

## 3. Verification Pyramid

- **Static & Boundary Gate**: `tsc --noEmit` + ESLint (`eslint-plugin-boundaries`) enforcing strict plane isolation (`interaction` ↛ `capabilities`, shared packages zero JSX).
- **Contract & State Machine Tests (Vitest)**: Zod schemas, invalid Run transitions, 4-tuple Approval matching, `ModelGateway` error routing, DTCG contrast validation.
- **Security & Crash Integration Tests (Vitest)**: Prompt injection fixtures, Vault log/DB leak scanner, `--network=none` sandbox verification, `idempotency_key` crash-resume, `event_log` replay.
- **Deterministic Agent Evals (Promptfoo)**: 15–30 YAML golden cases using deterministic assertions only (routing accuracy, Sparks triage, approval triggers, memory citations, latency ceilings).
- **Monthly Restore Drill**: Automated `litestream restore` + `PRAGMA integrity_check` job.
