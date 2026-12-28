# ADR-0102: Zero-Terminal Same-Host ACP Runner, 1-Click Official CLI Installer & In-App Headless Login

- **Status**: Accepted and implementing (2026-12-27)
- **Deciders**: Ailora Architecture
- **Scope**: Protocol / Orchestrator / Runner Service / Interaction Routes / Web UI / Copy / Docs / Testing

## Context

ADR-0071 and ADR-0099 delivered outbound-only ACP external agent dispatch (`ailora-runner`) and read-only host CLI detection (`GET /api/runner/host-agents`), but still forced single-host and VPS users into a terminal to install CLIs, run interactive logins over SSH, and hand-run `ailora-runner pair --server ... --code ... --workspace ...`. That creates unnecessary onboarding friction when the user wants Ailora to manage coding CLIs (`Claude Code`, `Codex CLI`, `Gemini CLI`, `OpenCode`, `AGY CLI`) directly on the host machine, while remote cross-device users still need `ailora-runner pair`.

Additionally, deployments fronted by Cloudflare Access or an identity proxy must allow the three independently authenticated machine endpoints (`/api/webhooks/email/*`, `/api/runner/pairing/redeem`, `/ws/runner`) to bypass browser OTP without weakening protection on the Desk UI or any user `/api/*` endpoint.

## Decision

1. **Managed User-Writable Tool Prefix (`<dataDir>/host-agent-tools`)**:
   - Host CLI discovery (`detectHostExternalAgents`) and the managed same-host runner prepend `<dataDir>/host-agent-tools/node_modules/.bin` and `<dataDir>/host-agent-tools/bin` to `PATH`, so 1-click installation works for non-root service accounts without `sudo` or global system writes while still discovering pre-installed host CLIs.
   - Read-only auth status probes (`agy login --status`, `codex login status`, `claude auth status`, plus Vault presence check for scoped connector credentials) expose `auth_status: 'signed_in' | 'signed_out' | 'unknown'` without reading or surfacing any raw token contents.

2. **Approval-Gated 1-Click Official CLI Installer (`HostAgentInstaller`)**:
   - `POST /api/runner/host-agents/:id/install` (authenticated, `confirmed: true`, single-flight per `id`, `GET` status poll) resolves targets exclusively from the closed `KNOWN_EXTERNAL_AGENT_CLIS` catalog — never accepts arbitrary package names, URLs, or shell commands:
     - npm-distributed CLIs (`claude-code`, `codex`, `gemini`, `opencode`): installs `npm_packages` / `bridge_npm_packages` via `npm install --prefix <toolsRoot> --no-audit --no-fund` with `shell: false`, sanitized env, bounded timeout, and redacted log tail.
     - Official native release binary (`agy`): fetches the platform manifest from the pinned official HTTPS AGY CLI release endpoint, enforces HTTPS + pinned Google release host allowlist, verifies the full SHA-512 checksum in Node.js (zero `curl | bash`, zero `shell: true`), extracts/stages safely inside `<toolsRoot>/.staging/`, and atomically installs `<toolsRoot>/bin/agy` (`agy.exe` on Windows) with executable permissions.

3. **In-App Headless Login (`HostAgentLoginManager`)**:
   - Authenticated routes `POST /api/runner/host-agents/:id/login/start`, `/login/submit`, `/login/cancel`, and `GET /login/status` (single-flight per `id`, bounded 10-min TTL, full process-tree cleanup, zero secret logging) support four protocol-native flows:
     - `device_code` (`codex login --device-auth`): captures `https://` auth URL + one-time code for browser approval on any device.
     - `oauth_code_paste` (`agy login --no-browser`, `claude auth login`): captures `https://` auth URL and writes the pasted verification code to child `stdin`.
     - `oauth_callback_replay` (`gemini`): captures the headless Google OAuth URL, extracts exact `expected_port`, `expected_path`, and `expected_state`, strictly validates the pasted `http://localhost:<port>/oauth2callback?...` URL against SSRF (exact captured loopback port, path, state, and `code`), and replays only to `127.0.0.1:<expected_port>`.
     - `api_key`: validates `env_var` against the closed per-agent `credential_env_options` allowlist. For Codex (`OPENAI_API_KEY`), pipes directly to `codex login --with-api-key` stdin; for Claude Code / Gemini / OpenCode, stores encrypted in `vault/vault.enc` under `cred://ext_agent_<id>_<env>` (`connector` namespace) — never written to `config.json`, `state.json`, SQLite, or logs.

4. **Zero-Terminal Same-Host Managed Runner (`SameHostRunnerManager`) & Scoped Env Passthrough**:
   - Authenticated routes `GET /api/runner/local-host/status`, `POST /api/runner/local-host/enable`, and `POST /api/runner/local-host/disable` supervise an isolated loopback `ailora-runner` child process connecting to `ws://127.0.0.1:<port>` (`--allow-insecure-loopback`), storing private files (`0600`) under `<dataDir>/local-runner/` strictly outside the default allowlisted workspace `<dataDir>/external-workspaces/default` (`0700`).
   - Preserves 100% of ADR-0071 / ADR-0084 / ADR-0100 invariants (`AcpClient`, `PermissionEngine`, `WorkspaceGuard`, artifact staging, `inbound_email` taint denial, process-tree cleanup, Day-0 reset teardown, and auto-resume on server boot when enabled).
   - Extends `RunnerAgentProfileConfigSchema` with a strictly allowlisted `passthrough_env_vars` field (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) containing only variable names (never values). `SameHostRunnerManager` injects decrypted Vault values exclusively into the managed child process memory, and `ailora-runner` forwards each variable only to profiles that explicitly declare it.

5. **Settings UI Onboarding (`DeviceDataSection.tsx`) & Access Bypass Operations**:
   - Replaces raw terminal-only setup in Settings → `设备与备份` → `外部代理` with a primary Same-Host 1-Click Enable card, per-CLI 1-Click Install and In-App Login drawers, and a collapsible cross-device pairing section for remote workstations.
   - Zero-Trust / Cloudflare Access deployments protect the Desk UI and all user `/api/*` paths with owner OTP while configuring path-scoped Bypass exclusively for `/api/webhooks/email/*`, `/api/runner/pairing/redeem`, and `/ws/runner`.

## Consequences

- Single-host desktop and VPS users can install, sign in (including subscription OAuth flows), and enable ACP coding agents entirely from the browser UI with zero SSH or terminal commands.
- Zero raw secrets enter `config.json`, `state.json`, SQLite, or logs; all server boundary rules (`scripts/boundary-matrix.mjs`) remain unchanged.
- Cross-device workstations continue using `ailora-runner pair` without regressions.
