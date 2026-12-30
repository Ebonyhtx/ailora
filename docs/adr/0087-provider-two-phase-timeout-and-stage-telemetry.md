# ADR-0087: Provider Two-Phase Timeout Contract, Stage Telemetry & E2E Root-Cause Surfacing

- **Status**: Accepted and implemented (2026-12-25; runaway-stream ceilings amended by ADR-0116)
- **Date**: 2026-12-25
- **Domains**: LLM / Config / Protocol / Diagnostics / Testing / E2E
- **Amends**: ADR-0085 §2 (replaces the 90,000 ms global response-header timeout default with a 300,000 ms chat response-header default, 60,000 ms embedding default, 300,000 ms stream-idle chunk timeout, optional provider/model overrides, and secret-free stage telemetry)
- **Amended by**: ADR-0116 (reverts transport-layer total stream duration/byte caps from 360 s / 8 MiB to 1,200,000 ms (20 m) / 64 MiB OOM safety ceilings, splits post-header idle detection into a 300,000 ms pre-first-chunk thinking wait and a 120,000 ms post-first-chunk per-chunk stall timeout, and handles runaway repetition loops via `fullStream` frame-by-frame consumption with channel-isolated `ERR_LLM_DEGENERATE_STREAM` detection)
- **Related**: ADR-0075, ADR-0076, ADR-0085, ADR-0116

## Context

Real long-horizon creation tasks and full-session acceptance runs exposed three coupled defects in the ADR-0085 §2 90-second response-header timeout contract:

1. **Premature abort on high-thinking / long-tool buffering**: Reasoning-enabled and OpenAI-compatible relay providers can legitimately take 80–240 seconds before flushing initial HTTP response headers on large multi-step tool contexts. The 90,000 ms global default aborted healthy in-progress generations and retried twice (~180 seconds total) with zero `model_usage` rows recorded.
2. **Half-open silent stream hang after early `HTTP 200` headers**: Many SSE gateways flush `HTTP 200 OK` headers in under one second and only then begin upstream generation. Because the header timer cleared on header arrival with no body-chunk idle guard—and `RunWorker` refreshes `lease_expires_at` every 30 seconds while the process is alive—a stalled half-open upstream connection after headers could hang silently until the 3,600,000 ms run timeout.
3. **Missing stage telemetry and masked E2E failure diagnosis**: Failed model calls lacked phase timing (`headers_ms`, `first_chunk_ms`, `stream_ms`, `timeout_phase`, `attempt`), and `scripts/e2e-agent.mjs` scenario A04 checked UI progress state transitions (`working -> checking -> idle` and mobile progress capture) before checking whether the spawned worker run itself had failed, masking provider timeouts behind secondary progress-assertion messages.

## Decision

### 1. Two-phase provider fetch timeout contract

- **Response-header timeout**:
  - Default chat/reasoning response-header timeout is **`300,000 ms`** (`DEFAULT_LLM_RESPONSE_HEADER_TIMEOUT_MS = 300_000`, aligned with Node/undici fetch defaults); embedding routes default to **`60,000 ms`** (`DEFAULT_EMBEDDING_RESPONSE_HEADER_TIMEOUT_MS = 60_000`).
  - Overridable via `AILORA_LLM_RESPONSE_HEADER_TIMEOUT_MS` (clamped `1,000..600,000 ms`), optional provider/model configuration fields (`ProviderEntryV2.responseHeaderTimeoutMs`, `ModelEntryV2.responseHeaderTimeoutMs`, model > provider > env > default), and runtime test overrides.
- **Stream chunk idle timeout & runaway-stream circuit breakers**:
  - Non-null response bodies (excluding null-body HTTP statuses `101`/`204`/`205`/`304`) enforce a two-stage post-header idle read timeout (**refined by ADR-0116**):
    - **Pre-first-chunk wait** (`firstChunkMs === null`): defaults to **`300,000 ms`** (`DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 300_000`; `AILORA_LLM_STREAM_IDLE_TIMEOUT_MS` clamped `1,000..600,000 ms`; optional `ProviderEntryV2.streamIdleTimeoutMs` / `ModelEntryV2.streamIdleTimeoutMs`) so long reasoning before the first streamed byte completes cleanly.
    - **Post-first-chunk per-chunk stall detection** (`firstChunkMs !== null`): defaults to **`120,000 ms`** (`DEFAULT_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS = 120_000`; `AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS` clamped `1,000..600,000 ms` with backward-compatible fallback to explicit `AILORA_LLM_STREAM_IDLE_TIMEOUT_MS` / `streamIdleTimeoutMs`; optional `ProviderEntryV2.streamChunkIdleTimeoutMs` / `ModelEntryV2.streamChunkIdleTimeoutMs`).
  - Every received byte chunk resets the idle timer so normal long-running streams complete cleanly. If zero bytes arrive for the active idle window (`streamIdleTimeoutMs` before first non-empty chunk, `streamChunkIdleTimeoutMs` thereafter), the wrapper aborts the underlying fetch socket and rejects with a retryable `TimeoutError` (`timeoutPhase: 'stream_idle'`, carrying `first_chunk_ms`).
  - To guard against runaway memory growth or unbounded streams without aborting legitimate deep reasoning or large file generation, the body wrapper enforces OOM safety ceilings (**amended by ADR-0116** from the initial `360_000 ms / 8 MiB` defaults to `DEFAULT_LLM_STREAM_MAX_DURATION_MS = 1_200_000` (20 m), unset default floored at `max(1_200_000, streamIdleTimeoutMs)`, `AILORA_LLM_STREAM_MAX_DURATION_MS` clamped `1,000..3,600,000 ms`, `timeoutPhase: 'stream_max_duration'`; and `DEFAULT_LLM_STREAM_MAX_BYTES = 64 MiB`, `AILORA_LLM_STREAM_MAX_BYTES` clamped `64 KiB..256 MiB`, `timeoutPhase: 'stream_max_bytes'`). Runaway repetition loops are instead detected directly during `fullStream` consumption via ADR-0116's channel-isolated zero-regex repetition detector (`ERR_LLM_DEGENERATE_STREAM`, non-retryable HTTP `502`). Unlike transient header/idle timeouts, `ModelGateway` does **not** same-route-retry `stream_max_duration`, `stream_max_bytes`, or `ERR_LLM_DEGENERATE_STREAM`.
- Caller `AbortSignal` budgets (such as main presentation 30s/60s caps, evaluator budgets, and user `/stop` cancellations) remain linked across both header and body phases.
- No new UI controls or top-level dependencies are added; existing `llm_providers_v2` records and backups without optional timeout fields remain fully valid without migration.

### 2. Secret-free stage telemetry

- `createResponseHeaderTimeoutFetch` measures `requestStartedAt`, `headersMs`, `firstChunkMs`, `streamMs`, `totalMs`, `timeoutPhase` (`'headers' | 'stream_idle' | 'stream_max_duration' | 'stream_max_bytes' | 'caller_abort' | null`), `httpStatus`, and `ok`.
- `ModelGateway` records structured `model_request_telemetry` events in `event_log` (`entity_type = 'model_request'`) carrying `attempt`, `provider`, `model_id`, `run_id`, `trace_id`, `usage_scope`, and stage timings. URLs, query parameters, headers, request/response bodies, and credentials are never recorded.
- `classifyErrorDetails` preserves structured `{ timeout_phase, headers_ms, first_chunk_ms, stream_ms, total_ms }` metadata on `AiloraError('ERR_LLM_TIMEOUT', ...)` while keeping `ERR_LLM_TIMEOUT` retryable under `maxAttemptsPerRoute`.

### 3. E2E scenario budget alignment & A04 failure surfacing

- `scripts/e2e-agent.mjs` raises default `AILORA_AGENT_E2E_TIMEOUT_MS` to `660,000 ms` and `AILORA_AGENT_E2E_MAX_SCENARIO_MS` to `720,000 ms` so two-attempt 300s header-timeout windows are never preempted by a shorter client wait.
- Scenario A04 queries newly spawned runs (`/api/runs`, `runs` rows, `event_log` failure reasons, and latest `model_request_telemetry`) before progress-chain assertions and inside an outer `try/catch` covering early mobile progress capture and `waitForSettled`, surfacing the real run failure status and reason first while preserving all strict progress/copy/layout assertions on healthy runs.

## Consequences

- High-thinking and long-context tool requests up to 300s header latency complete without spurious 90s aborts, while half-open post-header silent hangs still terminate cleanly within 300s instead of stalling for an hour.
- Every provider attempt leaves secret-free phase timing diagnostics distinguishing header wait, first-chunk latency, active streaming, and caller cancellation.
- E2E A04 reports actual run/provider failure causes directly whenever a worker run fails.
