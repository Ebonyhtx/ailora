# ADR-0016: Model Gateway Protocols, Append-Only Compaction, Workspace Tools & Board KV

- **Status**: Accepted
- **Date**: 2026-12-13
- **Scope**: Model Gateway (`apps/server/src/llm/`), Steward Compaction (`apps/server/src/steward/`), Interaction Workspace Tools (`apps/server/src/interaction/`), Sandboxed Boards (`packages/protocol`, `apps/web`)

## Context

Supporting heterogeneous model endpoints, long-running multi-turn conversations, disciplined local workspace exploration/editing, and genuinely persistent micro-apps requires explicit architectural contracts across four areas without violating Ailora's 4-plane isolation (`AGENTS.md` Section 2) or calm user-facing interface (`docs/06-ui-ux-spec.md`):

1. Upstream LLM endpoints diverge across wire protocols (`/v1/responses`, `/v1/chat/completions`, Anthropic Messages, Google GenAI), per-model reasoning parameter support, multimodal capabilities, and KV prompt-cache mechanisms.
2. Long threads eventually approach model context limits; truncating recent turns destroys KV prefix caches, whereas mutating `messages` destroys auditability and memory provenance.
3. Giving the Interaction companion engineering-grade workspace inspection and surgical edit capability must remain strictly sandboxed away from `vault/`, SQLite `.db` files, raw egress primitives, and host shell spawning.
4. Null-origin `<iframe sandbox="allow-scripts">` micro-apps lose standard `localStorage` access across origins, limiting stateful interactive utility unless bridged explicitly.

## Decision

1. **Explicit Wire Protocol, Capability Matrix & Provider-Aware Cache Hints**:
   - `ModelRouteCandidate` and `ModelProfile` accept explicit `apiProtocol` (`openai_responses | openai_chat | anthropic_messages | google_genai`), `modelKind` (`chat | embedding | image`), `contextWindow`, `maxOutputTokens`, and `capabilities` (`vision`, `pdf`, `audio`, `video`, `tools`, `reasoning`, `promptCaching`), with deterministic family inference (`inferModelCapabilities`) when omitted.
   - `ModelStudioConfig` supports optional `scenarioReasoning` overrides and allows `mediaGeneration` to bind a saved `profileId` instead of duplicating endpoint settings.
   - `ModelGateway` adapts reasoning payloads per provider/model family, injects OpenAI `promptCacheKey` and Anthropic `ephemeral` cache breakpoints when appropriate, and retries once cleanly without provider-specific options if an upstream relay rejects optional reasoning parameters (`HTTP 400`).

2. **Append-Only Automatic Thread Compaction (`ThreadCompactor`)**:
   - `ThreadCompactor` tracks uncompacted tokens since the latest `thread_summaries.up_to_message_id` checkpoint and keeps the newest turns verbatim.
   - Soft post-turn compaction and pre-turn hard compaction append new summaries into `thread_summaries` inside SQLite transactions without deleting historical `messages` rows, keeping dialogue history strictly append-only between checkpoints for maximum prompt cache stability.

3. **Guarded Workspace Toolset & Plane-Safe Capability Bridge**:
   - Workspace file tools (`workspace_list_files`, `workspace_read_file`, `workspace_search_text`, `workspace_edit_file`, `workspace_write_file`) operate strictly through `resolveSafeDataPath` inside the user data workspace (blocking `vault/`, `.env*`, `*.db*`, `*.enc`, `*.key`, `*.pem`) and enforce read-hash optimistic concurrency checks and unambiguous multi-hunk replacements.
   - External HTTP fetches (`fetch_web_page`) and optional sandboxed execution (`run_workspace_command`) cross into `interaction/` solely via an injected `CapabilityBridge` wired in `main.ts`, keeping `interaction/` free of direct `capabilities/`, `vault/`, `dockerode`, or `node:child_process` imports.

4. **Persistent Key-Value `BoardBridge` & Sandboxed `localStorage` Shim**:
   - Extend `BoardActionSchema` with `kv_set`, `kv_delete`, and `kv_clear` alongside `update_board_state`.
   - `PATCH /api/boards/:id` adds `state_replace` and `delete_keys` with serialized size guards (`<= 512 KB`).
   - `buildSandboxedBoardDocument` exposes `window.ailoraBoard.storage` and installs an isolated in-sandbox `localStorage` proxy when the opaque null-origin iframe throws `SecurityError`, persisting state seamlessly into SQLite `boards.config_json.state`.

## Consequences

- Multi-provider compatibility improves while preventing silent KV prefix cache busting on long threads.
- Conversational turns gain surgical file/text reliability while maintaining strict 4-plane module boundaries.
- Sandboxed HTML micro-apps preserve user state reliably across reloads with zero relaxation of `<iframe sandbox="allow-scripts">` isolation.
