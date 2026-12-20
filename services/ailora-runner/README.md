# ailora-runner

Outbound-only local daemon (ADR-0071) that lets Ailora dispatch worker tasks to locally logged-in
external coding agents over ACP JSON-RPC 2.0. It is the **19th boundary element**
(`services/ailora-runner/src/**`, allowed imports: `ailora-runner`, `@ailora/protocol`) and never
imports server implementation code.

## Security properties

- **No inbound listener**: only an outbound WSS/HTTPS connection to the configured Ailora server
  (loopback `ws://` requires `allow_insecure_loopback: true` for dev/test only).
- **Local workspace allowlist is authoritative**: `allowed_workspaces` accepts absolute canonical
  directories only and rejects filesystem roots, the user home root, `.ssh`/`.aws`/`.gnupg` and
  other sensitive directories. Server-supplied workspace hints can only pick an entry inside this
  list; traversal and symlink escapes fail closed.
- **Credential zero-upload**: the runner never reads or uploads local credentials, tokens, `.env`
  files, keys or auth stores. Child CLIs launch with an allowlisted sanitized environment (no
  runner device token, no proxy credentials, no ambient secrets). Artifact scanning filters
  sensitive names and symlinks.
- **Hashed server-side credentials**: one-time pairing codes (256-bit, short TTL, single use,
  atomically redeemed) exchange for a random 256-bit `arn_` device token. The server stores only a
  domain-separated SHA-256 hash; the runner stores only its own token in `state_path` (owner-only
  file permissions where supported). Revocation closes the socket, kills child process trees and
  blocks reconnection.
- **Red lines are never local**: payments, hard deletes and external sends/messages always
  round-trip to the server for an explicit decision from the user; local pre-authorization can only
  cover explicitly configured read-only tool kinds.
- **No silent process leaks**: agent launches use `shell: false`; on Windows the ACP child runs
  inside a Job Object (`KILL_ON_JOB_CLOSE`) wrapper so closing/killing the wrapper terminates the
  entire tree including detached grandchildren; on POSIX the child is a detached process group.
  Cancel/kill/revoke terminates the whole process tree.
- **Single-user local automation**: you are responsible for following each installed vendor CLI's
  terms for local automated invocation. This project is not a multi-user proxy or resale service.

## Configuration

```json
{
  "server_url": "wss://your-ailora.example",
  "pairing_code": "<one-time code from Settings → 设备与备份>",
  "display_name": "My Workstation",
  "allowed_workspaces": ["D:\\work\\project"],
  "agent_profiles": [
    {
      "id": "my-coding-agent",
      "display_name": "My Coding Agent",
      "command": "my-acp-agent",
      "args": ["--acp"],
      "capabilities": ["documents", "code"],
      "tool_families": ["files", "shell"]
    }
  ]
}
```

1. Open Ailora → Settings → 设备与备份 → 外部代理（本地运行器） and generate a pairing code.
2. Put the code into `pairing_code` in your local config file (never commit this file) and run:

   ```bash
   ailora-runner --config ./runner.config.json
   ```

   or set `AILORA_RUNNER_CONFIG=/path/to/runner.config.json`.
3. The pairing code is consumed once and stored as hash; subsequent starts reuse the saved device
   token. To re-pair, remove `state_path` or revoke the device in Settings and generate a new code.

Config fields (`resolveRunnerConfig` validates strictly):

- `server_url` (required): `wss://` (or loopback `ws://` with `allow_insecure_loopback: true`).
- `pairing_code` (required only before first pairing): 32–256 chars.
- `display_name`, `allow_insecure_loopback`, `allowed_workspaces` (1–32 dirs),
  `agent_profiles` (1–32 profiles), `state_path` (default `~/.ailora-runner/state.json`).
- Bounds: `heartbeat_ms` (default 15s), `reconnect_min_ms`/`reconnect_max_ms`,
  `permission_timeout_ms` (default 10m; fail-closed), `max_workspace_files`,
  `max_artifact_bytes` (up to 2 MiB per file; protocol also caps counts/total bytes).

## Development & tests

```bash
pnpm --filter @ailora/runner build
pnpm --filter @ailora/runner typecheck
pnpm --filter @ailora/runner test
```

Tests use only deterministic fixtures (`test-fixtures/fake-acp-agent.mjs` and
`test-fixtures/fake-a2a-server.mjs`). The A2A fixture generates a temporary self-signed certificate
at runtime; no private key or credential is committed. Real logged-in CLI smoke tests are manual
and opt-in after explicit consent; they are never part of CI.

## Protocol summary (version `1.0`)

- Frames are JSON with Zod validation and bounded size (`RUNNER_MAX_FRAME_BYTES`); API payload sizes
  are capped (`RUNNER_MAX_TEXT_CHARS`, `RUNNER_MAX_ARTIFACTS`, per-file/total artifact bytes).
- Runner → server: `register`, `heartbeat`, `dispatch_ack`, `event`, `permission_request`,
  `artifact_upload`, `result`, `protocol_error`.
- Server → runner: `register_ack`, `heartbeat_ack`, `dispatch`, `permission_decision`, `cancel`,
  `kill`, `revoked`, `protocol_error`.
- Dispatch idempotency uses a deterministic `dispatch_id`; reconnects resend the same dispatch and
  the runner replays cached result frames without spawning a second child process.
