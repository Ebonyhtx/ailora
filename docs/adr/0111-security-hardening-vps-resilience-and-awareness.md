# ADR-0111: Security Hardening, 7×24 VPS Resilience, and Capability/History Awareness

- **Status**: Accepted and implemented (2026-12-29)
- **Deciders**: Ailora Core Engineering
- **Area**: Vault / Capabilities / Config / Interaction / Orchestrator / Steward / Extension / Deploy / Web UI

## Context

A full-stack security, 7×24 zero-Docker VPS operations, and context-visibility audit of `main` (`6768f5f`) uncovered four classes of concrete defects:

1. **Cross-namespace Vault & host-filesystem containment gaps (S1, S2)**:
   - `SealedVault.getSecret(handle)` only rejected the `browser` namespace, while `mcp-manager.ts`, `mcp-stdio-pool.ts`, `mcp-client.ts`, `mcp-elicitation.ts`, `http-connector.ts`, and `outbound-guard.ts` called `getSecret()` instead of namespace-scoped reads. An imported `.mcp.json` plugin or worker connector call could therefore reference `cred://openai`, `cred://pvault_*`, or `cred://email_*`.
   - `isBlockedFsPath()` in `workspace-fs.ts` omitted internal runtime directories (`local-runner`, `host-agent-tools`, `voice`, `plugins`, `external-workspaces`, `home`), allowing `/api/fs/read` to expose `local-runner/state.json` (plaintext `arn_...` runner token), and `POST /api/backup/restore` wrote arbitrary `files/*` paths into `<dataDir>` outside explicit library/workspace prefixes.
2. **7×24 VPS stability & process-lifecycle hazards (S4–S13)**:
   - `RealtimeWsHub.flushPendingEvents()` reused client 30-day cursor expiration checks, causing permanent HTTP 410 loops after `event_log` pruning or >30-day idle intervals, and capped catchup at 200 rows per flush.
   - `SystemTimerScheduler.scheduleNext()` cleared `this.timer = null` without calling `clearTimeout(this.timer)`, multiplying timer chains on `wake()`, and `Promise.all` stalled fast `ws.ping`/`routine.tick`/`maintenance` jobs behind slow LLM heartbeat/dreaming jobs.
   - Side Panel `chat_stop` aborted only the Main stream without cancelling active worker runs or closing `extension-tab` sessions.
   - `deploy/install-vps.sh` pointed systemd `HOME` at ephemeral `/run/ailora`, wiping external CLI OAuth credentials on every restart.
   - `main.ts` graceful shutdown waited on idle HTTP keep-alive / WS sockets until systemd's 90s `SIGKILL`, skipping WAL checkpoint, `vault.lock()`, and `db.close()`.
   - `host-agent-installer.ts` inherited arbitrary `npm_config_registry` and ran postinstall scripts on packages that require none.
   - Voice sidecar `unload()` lacked `SIGKILL` escalation, `/ws/voice` lacked audio-inactivity / max-duration timeouts, Pass-3 post-correction had unbounded concurrency, and `.tmp/*.part` files were not swept.
   - `POST /internal/admin/drain` lacked an admin drain secret and did not reject Cloudflare/reverse-proxy headers (`cf-connecting-ip`, `cf-ray`, `x-real-ip`, `forwarded`, etc.).
   - `/browser-bridge` lacked WS `maxPayload`, unauthenticated handshake timeout, web `Origin` rejection, `chat_send` rate/concurrency bounds & audit logging, remote `wss://` enforcement in the extension, and URL validation before extension screenshots.
   - Synchronous whole-file `readFileSync` in `library-fs.ts`, unbounded binary ZIP `arrayBuffer()` in `backup-routes.ts`, and unbounded `readFileSync` on non-regular files in `ailora-runner/src/acp-client.ts` risked OOM/blocking; watchdog termination omitted `runnerRegistry.cancelRun` / `cancelA2aRun`.
3. **Capability & conversation-history blind spots (A0–A7, History P0)**:
   - `buildLiveWorkspaceSnapshot` omitted configured `email_accounts`, enabled MCP server names, pending approval summaries, and paused routines (`enabled=0`); `inspect_worker` hid paused routines and email/MCP inventory; Workers had no non-secret list of enabled MCP `server_name`s, configured `email_accounts`, or connector credential handles.
   - `parseHistoryRows` dropped `ailora` delivery bubbles (`delivery_group` / `board_preview` with empty `text`) and `role='card'` rows, and omitted `email_source.body_text` from token budgeting and observation masking.
4. **Chat setup & Chinese error-handling friction**:
   - `EmailSetupSlipCard` removed the `whsec_` input immediately after saving (while displaying `webhook_url`), forcing users into Settings; `SetupSlipCards.tsx` and `ExternalAgentsCard.tsx` discarded real error messages whenever `locale.startsWith('zh')`.

## Decision

1. **Strict Vault Namespace Enforcement (`SealedVault.getSecretForNamespaces`)**:
   - Add `SealedVault.getSecretForNamespaces(handle, allowed)` enforcing both explicit and inferred namespace membership.
   - Restrict imported plugin `.mcp.json` headers and stdio env (`mcp-manager.ts`), MCP OAuth tokens (`mcp-client.ts`), and MCP elicitation secrets (`mcp-elicitation.ts`) strictly to the `'mcp'` namespace.
   - Restrict direct user-configured MCP (`mcp-stdio-pool.ts`, `mcp-client.ts` `surrogate_header`) to `['mcp', 'general']` and host HTTP/GitHub/A2A connectors (`http-connector.ts`, `outbound-guard.ts`) to `['connector', 'general']` (or caller-specified `allowedNamespaces`, e.g. `['email']`).
   - Surface the opaque `credential_handle` alias in GitHub approval summaries so users see which handle is requested without exposing plaintext.
2. **Filesystem & Backup Restore Containment**:
   - Expand `isBlockedFsPath()` to block `local-runner`, `host-agent-tools`, `voice`, `plugins`, `external-workspaces`, and `home` segments; exclude `/api/fs/*` from HTTP compression (BREACH defense-in-depth).
   - Restrict `planAndRestoreBackup` `files/*` binary writes to explicit safe data prefixes (`library/`, `uploads/`, `media/`, `bundles/`, `boards/`, `goals/`, `workspace/`, `tasks/`) after path normalization and `resolveSafeDataPath` verification.
3. **7×24 VPS Resilience & Lifecycle Contracts**:
   - `RealtimeWsHub.flushPendingEvents()` reads directly from `event_log` without external-client 30-day cursor expiry, clamps `lastBroadcastSeq` forward if pruned below `MIN(seq) - 1`, and drains batches iteratively.
   - `SystemTimerScheduler` clears any prior timer handle in `scheduleNext()`, tracks per-job `inFlight` state so live ticks dispatch due jobs independently without stalling fast timers behind slow LLM jobs, and keeps `await tick()` deterministic for tests.
   - Side Panel `chat_stop` cancels active thread generation, cancels active worker runs bound to that thread, and closes active `extension-tab` sessions bound to that thread or bridge token.
   - `deploy/install-vps.sh` sets persistent `HOME=${DATA_DIR}-home` (`0700`, sibling outside `DATA_DIR` with `ReadWritePaths=${DATA_DIR} ${HOME_DIR}`) instead of ephemeral `/run/ailora`, preserving CLI logins across restarts while honoring `cli.js`'s seal-key-outside-`DATA_DIR` invariant.
   - `main.ts` graceful shutdown tears down WebSockets, closes idle connections, bounds HTTP drain to 5s before `closeAllConnections()`, runs `PRAGMA wal_checkpoint(TRUNCATE)`, locks Vault, clears redactor secrets, and closes SQLite cleanly.
   - `host-agent-installer.ts` enforces HTTPS-only explicit `AILORA_NPM_REGISTRY` (defaulting to `https://registry.npmjs.org/`), isolates npm cache/home under `host-agent-tools/`, and passes `--ignore-scripts` for all packages except catalog entries explicitly flagged as requiring postinstall binary setup.
   - Voice sidecar escalates `SIGTERM` → `SIGKILL`, sweeps stale `.tmp/*.part` files, enforces audio-inactivity and max-session wall-clock caps on `/ws/voice`, and caps Pass-3 post-correction concurrency.
   - `POST /internal/admin/drain` rejects all proxy/Cloudflare forwarding headers (`x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto`, `x-real-ip`, `cf-connecting-ip`, `cf-ray`, `true-client-ip`, `forwarded`) and enforces timing-safe `x-ailora-admin-secret` verification whenever an admin drain secret is configured (always auto-generated to `<dataDir>/vault/admin-drain.token` mode `0600` in live `startAiloraServer()`).
   - `/browser-bridge` sets WS `maxPayload` (9 MiB), a 10s unauthenticated handshake timeout, web-origin rejection, per-token `chat_send` concurrency/rate limits with `audit_logs` records, remote `wss://` enforcement in the extension, and URL validation on extension screenshots.
   - `library-fs.ts` streams ranged reads and bounds text previews (`openSync`/`readSync`), `backup-routes.ts` bounds binary ZIP uploads (64 MiB max), `acp-client.ts` rejects non-regular files and reads bounded slices, and watchdog termination cancels ACP (`runnerRegistry.cancelRun`) and A2A (`cancelA2aRun`) runs.
   - `same-host-runner.ts` resets crash counters after sustained healthy uptime (>60s) and supports vault-unlock reload; `gateway.ts` bounds `lastPrefixShaByKey`.
4. **Live Capability & History Visibility + Chat Setup Polish**:
   - `buildLiveWorkspaceSnapshot` and `inspect_worker` surface non-sensitive `email_accounts`, active MCP server names, pending approval summaries, and paused routines (`enabled=0` with IDs).
   - Built-in Worker context includes non-secret runtime inventory of active approved MCP server names, configured `email_accounts`, and `connector`/`general` credential handle aliases.
   - `parseHistoryRows` and `loadRawMessagesAfterBoundary` project non-empty factual summaries for `delivery_group` / `board_preview` / media blocks and resolved `role='card'` records, and count `email_source.body_text` / `forwarded_excerpt` in token budgeting and masking.
   - `EmailSetupSlipCard` provides an inline post-save `whsec_` signing-secret update form right beside the generated `webhook_url` and displays actual test failure details; `SetupSlipCards.tsx` and `ExternalAgentsCard.tsx` no longer suppress real error messages for `zh` locales.

## Consequences

- Cross-namespace secret exfiltration from MCP plugins, HTTP connectors, GitHub tools, or A2A calls fails closed at the Vault boundary with `ERR_AUTH_FORBIDDEN`.
- `/api/fs/*` and backup restores can no longer disclose runner tokens or overwrite host execution directories.
- 7×24 zero-Docker VPS deployments survive long idle periods, event pruning, slow LLM ticks, and restarts without 410 loops, timer storms, CLI login loss, zombie voice sidecars, or 90s `SIGKILL` timeouts.
- Main and Worker agents accurately perceive configured mailboxes, MCP servers, paused commitments, and prior deliverable bubbles/cards without fabricating missing capabilities.
