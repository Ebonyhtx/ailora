# ADR 0014: Resumable Streams, Local Voice Pipeline, Browser Quarantine, Signed Registry & Supply-Chain Hardening

- **Status**: Accepted (2026-12-12)
- **Authors**: Ailora Architecture Team
- **Context**: Synthesized from Wave 2 open-source ecosystem benchmarks (AG-UI 1.0, Vercel AI SDK Resumable Streams, Silero VAD / Moonshine / Kokoro-82M, Browser-Use / Stagehand threat mitigation, Sigstore / SLSA Level 3) alongside cross-repo verification patterns observed in [`Ebonyhtx/nibi-go`](https://github.com/Ebonyhtx/nibi-go) (detached Ed25519 signed indexes, anti-rollback pins, E2E relay envelopes) and [`Ebonyhtx/nibi-client`](https://github.com/Ebonyhtx/nibi-client) (`DESIGN.md` semantic typography & paper-ink theme families).

---

## 1. SQLite-Backed Resumable Streams, Explicit Stop & Multi-Tab `SharedWorker` Sync

- **Problem**: When a browser tab refreshes, switches background focus on mobile, or briefly drops connectivity, terminating server LLM generation silently destroys progress and breaks Run durability; conversely, relying on client disconnect to cancel wastes or corrupts state, and running multiple browser tabs duplicates WebSocket traffic.
- **Decision**:
  1. **Generation Decoupled from Socket Lifecycle**: Server LLM generation persists token/event deltas sequentially in SQLite (`event_log` + active `stream_id` cursor) without requiring an external Redis cluster. Disconnecting the client socket NEVER cancels a Run or Turn.
  2. **Explicit Idempotent Cancellation**: Only explicit user intent terminates active generation via `POST /api/runs/:id/stop` or `POST /api/threads/:id/stop` (propagated to `AbortController`).
  3. **AG-UI Typed Stream Alignment**: Standardize incremental WebSocket events along AG-UI 1.0 lifecycle semantics (Lifecycle, Text Deltas, Tool Progress, State Deltas, HITL Interrupts) while hiding noisy internal tool/reasoning streams in UI unless explicitly toggled by the user.
  4. **Single-Socket Multi-Tab Client (`SharedWorker`)**: `apps/web` multiplexes one live WebSocket connection inside a browser `SharedWorker` (falling back to `BroadcastChannel` leader election when `SharedWorker` is unavailable), eliminating duplicate reconnect storms and multi-tab state drift.

---

## 2. Local-First Opt-In Voice Pipeline (`Silero VAD` + `Moonshine` / `Whisper.cpp` + `Kokoro-82M`)

- **Problem**: An intimate companion needs responsive voice interaction without silently routing raw microphone recordings to third-party cloud APIs (`AGENTS.md` §4.2).
- **Decision** (Target: v1.1 Opt-In):
  1. **Zero Silent Cloud Audio Fallback**: Voice transcription and synthesis execute exclusively on-device unless the user explicitly configures and consents to a cloud provider.
  2. **Three-Stage On-Device Pipeline**:
     - **VAD Gate**: `Silero VAD` (MIT) filters silence and non-speech frames locally before activating ASR, conserving battery and eliminating silent-room hallucinations.
     - **ASR**: `Moonshine` (MIT) streaming ASR for fast interactive utterances, with `Whisper.cpp` (MIT) fallback for extended multilingual dictation—running via ONNX Runtime Web / WebGPU on browser/desktop and CoreML/NNAPI on mobile.
     - **TTS**: `Kokoro-82M` (Apache-2.0) quantized local synthesis when spoken replies are enabled.
  3. **Model Cache Discipline**: Quantized voice weights (`<= 350 MB` total) download strictly on first opt-in mic activation into persistent OPFS / IndexedDB / native App Cache and auto-evict from RAM after **5 minutes idle** (consistent with `ailora-browser` lazy reaping).

---

## 3. `ailora-browser` Sidecar Isolation & Download Quarantine

- **Problem**: Giving an autonomous browser agent access to authenticated sessions creates the **"Lethal Trifecta"** (private cookies + untrusted web DOM + state-mutating actions), while arbitrary file downloads can smuggle malicious payloads into the workspace.
- **Decision**:
  1. **Ephemeral Disposable Contexts**: Autonomous Runs inside `ailora-browser` launch fresh incognito `BrowserContext` instances with **zero inherited personal cookies or password managers**.
  2. **Semantic DOM Filtering**: Before entering model context, DOM extraction strips `display:none`, `visibility:hidden`, zero-opacity elements, comments, and scripts, preserving only visible semantic structure and interactive controls wrapped inside `<external_data source="..." trust="untrusted">` delimiters.
  3. **Host Allowlist + Approval Gate**: Navigation and form submission follow strict domain allowlists; authentication steps (`browser_takeover`), form submits, and purchases unconditionally raise a fail-closed `InterruptSpec` through `approval/`.
  4. **Download Quarantine Pipeline**: Any browser download lands exclusively inside `tasks/<run-id>/quarantine/` (non-executable mount). Files MUST pass MIME verification, size bounds, and sandboxed flat-text/image extraction inside `sandbox-broker` (`--network=none`) before Ailora may inspect their content.

---

## 4. Detached Ed25519 Signed Registry, Anti-Rollback & Optional E2E Envelope

- **Problem**: Community extensions (`SKILL.md`, HTML `画板`, MCP definitions) and any optional relay transport must verify publisher integrity and prevent downgrade/rollback attacks without complex runtime PKI services.
- **Decision**:
  1. **Detached Signature Verification (`index.json` + `.sig`)**: Official extension/registry catalogs distribute a detached 64-byte Ed25519 signature computed over raw bytes (`index.json` verified *before* `JSON.parse`, eliminating canonical-JSON mismatch classes).
  2. **Monotonic Anti-Rollback**: Clients persist `{ catalog_id, revision, index_sha256 }` and reject any catalog refresh whose `revision` regresses or whose unchanged `revision` alters digest bytes; package artifacts pin exact `sha256` (bundles) or SRI `integrity` (`sha256`/`sha512`, exact semver only).
  3. **Optional Relay E2E Envelope**: While Ailora connects directly in a star topology (`caddy` / LAN SPKI TLS / `cloudflared`), if a third-party untrusted WebSocket relay profile is ever added later, application frames MUST wrap payloads inside ephemeral **X25519 + HKDF-SHA256 + XChaCha20-Poly1305** envelopes per connection (`e2e-envelope` contract) with explicit UI security badges.

---

## 5. Supply-Chain Release Integrity (SLSA Level 3 + Keyless Cosign OIDC + CycloneDX SBOM)

- **Decision**:
  1. `.github/workflows/release.yml` runs on GitHub-hosted runners with all third-party Actions pinned to full 40-character commit SHAs (`permissions: id-token: write, packages: write, attestations: write`).
  2. Every multi-arch container (`ailora-core`, `ailora-broker`, `ailora-sandbox`) publishes an attached **CycloneDX SBOM** (`anchore/sbom-action`), a **keyless Sigstore Cosign OIDC signature**, and **SLSA Level 3 Build Provenance** (`actions/attest-build-provenance`).
  3. Operator runbooks (`docs/14-operations-and-runbooks.md`) document `cosign verify` and `gh attestation verify` commands prior to production pulls.
