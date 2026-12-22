# ADR-0076: Model Request Admission & Provider Concurrency Governance

- **Status**: Accepted and implemented (2026-12-23; Phase 3)
- **Date**: 2026-12-23
- **Domains**: LLM / Config / Interaction / Orchestrator / Worker / Protocol / Docs / Testing
- **Amends**: ADR-0075 (adds provider-request admission while keeping user-authoritative model binding and reasoning unchanged)
- **Related**: ADR-0016, ADR-0040, ADR-0047, ADR-0069, ADR-0075

## Context

Ailora can execute several concurrent Runs (default `AILORA_MAX_CONCURRENT_RUNS=3`), each of which may run a multi-step worker/evaluator tool loop against the same provider credential and model. ADR-0075 made user Settings the sole authority for model and reasoning selection, so worker/evaluator calls can be long, thinking-enabled requests. Without a request-level admission boundary:

- parallel Runs can stampede one credential/model with simultaneous provider requests in a single process;
- 429 / overload / `Retry-After` responses have no shared backpressure across Runs, so retries amplify contention;
- one Run can monopolize a credential while another Run makes no progress;
- retry/backoff handling and multi-step tool loops can accidentally hold or leak capacity.

The user-facing direct turn and acceptance presentation must remain responsive even when background work is saturated. Provider request admission is a concurrency/scheduling concern and must never alter the user's configured model or reasoning level.

## Decision

### 1. Per-credential/model admission bucket

Add `apps/server/src/llm/request-admission.ts` as the single in-process admission service for model provider requests:

- Bucket key: `credentialHandle + provider + modelId` (the credential handle is the opaque `cred://…` surrogate, never a raw secret).
- Initial per-bucket concurrency cap: `AILORA_MAX_CONCURRENT_RUNS` (default `3`), passed to `ModelGateway` from server config.
- Auto-grow ceiling: `2 × initialCap`.
- AIMD backpressure:
  - On a rate-limit or overload response (including `Retry-After`), halve the cap (`max(1, ceil(limit / 2))`, minimum `1`) and set a bucket cooldown (`Retry-After` when supplied, otherwise a bounded default); no queued request is admitted during cooldown.
  - On successes, grow additively by `1` (up to `2 × initialCap`) after `limit` consecutive successes; neutral failures reset the success streak without lowering the cap.
- Queue fairness: queue entries are grouped by `run_id` and scheduled round-robin (one request per Run per turn, FIFO within a Run). Requests without a Run id use their trace/ticket identity so they cannot starve others.
- Abort: an abort signal (`req.abortSignal`, including Run timeout/stop signals) removes a queued entry immediately and rejects it with an abort error; listeners are cleaned up on admission or cancellation.

### 2. Physical-attempt ticketing and retry semantics

- Every physical chat `LanguageModel` provider attempt (`generateText`/`streamText`) acquires exactly one ticket:
  - `generateText` and `streamText` wrap the resolved `LanguageModel` with an admission middleware (`wrapModelWithRequestAdmission`) after provider replay wrapping.
  - Each `doGenerate` or `doStream` call acquires a ticket; the ticket is released when the attempt finishes (generate result/error; stream completion, error, or cancellation). Multi-step tool loops therefore acquire a fresh ticket per model step, and local tool execution holds no ticket.
  - A stream ticket is not released at header/open time; it stays held until the stream ends, errors, or is cancelled (idempotent release).
- Gateway retries (same route, rejected-field retry, reasoning repair) release the failed attempt before backoff/failover and re-enter admission for the next physical attempt. Backoff sleeps hold no ticket.
- On rate-limit/overload errors the middleware reports `rateLimited` + `Retry-After` to the bucket before release, so the shared bucket cools down even when the request then fails over to another candidate.

### 3. Observer bypass

- `usageScope === 'main_turn'` (direct dialogue turn + correction retry) and user-visible acceptance presentation (`observer: true`) are observers: they never queue and consume no admission capacity, so background saturation cannot block the main conversation or final delivery presentation.
- Worker, evaluator/verifier, sidecar (background), and steward requests are admitted normally. Existing `usageScope` attribution remains unchanged (acceptance presentation stays `sidecar` for accounting while using explicit `observer: true`).
- Language-model admission covers `generateText`/`streamText` provider requests. Settings connection tests, embedding calls, and image-generation endpoints stay outside this Run admission boundary (connection tests are explicit user actions; embedding has no production caller; image generation is not a chat model call).

### 4. Observability, no UI/migration

- Emit `model_request_queued` (only when a request actually waits; `admitted_at` is `null`) and `model_request_admitted` (every admitted request, with `wait_ms: 0` when immediate) to the existing `event_log` with: `ticket_id`, `bucket`, `provider`, `model_id`, `run_id`, `trace_id`, `usage_scope`, `wait_ms`, `limit`, `in_flight`, `queued_at`, `admitted_at`. Add both event types to the protocol `EventTypeSchema`.
- No new `ProgressState`, no UI controls, and no SQLite migration are introduced. Existing `model_usage` attribution and ADR-0075 cache diagnostics are unchanged.

## Consequences

- Parallel Runs share provider capacity fairly and back off together on 429/overload without changing model/reasoning Settings.
- Main conversation and acceptance presentation stay responsive while background Runs queue.
- The admission state is process-local; multi-process deployments would need an external coordinated limiter in a future ADR. This ADR is intentionally limited to the single Node server process.
- Tests must cover observer bypass, multi-run fairness, abort dequeue, AIMD/Retry-After cooldown and recovery, credential isolation, retry/backoff release without deadlock or double tickets, and tool execution not holding a ticket.
