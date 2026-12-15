# AGENTS.md — Ailora Engineering Constitution

> **Status**: Mandatory for all human engineers and AI coding agents operating in `Ebonyhtx/ailora`.  
> Violation of any **Hard Invariant** below is a blocking defect; PRs breaking these rules MUST NOT be merged.

---

## 1. Documentation Precedence & Public/Private Boundary

1. **`docs/` and this `AGENTS.md` are the single authoritative public source of truth.**
2. **Public vs. Private Docs Separation**: Public repository docs live strictly in `docs/`. Internal ideation notes, design discussions, visual production prompts, and legacy exploration archives belong in `private-docs/` (gitignored, local-only, and enforced by `node scripts/check-public-repo.mjs`)—NEVER reference or commit `private-docs/` files, third-party inspiration origins, asset generation origins, or internal dev chatter inside tracked files.
3. **UI/UX Authority**: **Ailora's UI/UX architecture is governed exclusively by [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md)** (v9.0「素笺案头 · 开卷双翼」) and [`docs/12-cross-platform-ux-matrix.md`](docs/12-cross-platform-ux-matrix.md). [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html) is a **historical visual explorer only**—its labels are superseded wherever they conflict with the live DOM guarded by `apps/web/src/__tests__/web.test.tsx` and `scripts/e2e-live.mjs`.
4. Any change to layer boundaries, wire contracts, DB schemas, security rules, or top-level dependencies MUST begin with an ADR in `docs/adr/`.

---

## 2. Hard Architectural Invariants (5-Layer Runtime + Cross-Cutting Enforcers)

`apps/server` MUST enforce unidirectional/contract boundaries via `eslint-plugin-boundaries` (`eslint.config.mjs`) and TypeScript project references. The runtime is **five layers + cross-cutting enforcers**; the historical “4-Plane” model is superseded by `docs/adr/0017-unified-five-layer-runtime.md`.

```text
  interaction (gateway + chat + composer) ──► orchestrator (runs + scheduler + watchdog)
         ▲                                          │
         │                                          ▼
  steward (async memory + triage + gc)        worker (peer agent runtime + tools + skills)
         │                                          │
         └──────────────► capabilities (connectors + mcp + sandbox + browser)
                    │
  Cross-cutting: approval (policy gate) + vault (secrets) + llm (ModelGateway) + db + config + protocol
```

`eslint.config.mjs` defines **11 server elements**: `server-config`, `server-db`, `server-llm`, `server-vault`, `server-approval`, `server-capabilities`, `server-worker`, `server-watch`, `server-orchestrator`, `server-steward`, `server-interaction`; shared packages are `packages/{core,protocol,design-tokens,model-option-map}`.

### Layer Rules
1. **Interaction Layer (`interaction/`: Gateway + Companion Chat)**:
   - Sole user-facing conversational voice. NEVER blocks on long-running work.
   - **One Agent Core (ADR-0021, ADR-0033)**: A Turn runs the same identity/memory prefix and tool registry as a Task under the `conversation` profile: read-only tools, presentation/desk controls (one generic `present_media` contract), `delegate_worker`, and the `inline_memory` whitelist (`update_preference`, `update_companion_name`, `tidy_memory`, `propose_personality_edit`). Turns never register `write`/`edit`/`shell`/external-send tools. The versioned self-handbook and generated `<self_manifest>` in `interaction/self-handbook.ts` are the model's authoritative capability/asset reference.
   - **Direct Turn**: Simple Q&A, explicit `/spark` captures, and direct memory reads finish inline without creating `runs`. A model that claims completion (or claims/should show avatar/media/files) must be backed by a successful matching tool call in the same turn; otherwise the post-turn validator rejects the draft and retries once, then falls back to an honest not-done reply.
   - **Durable Handoff**: Real deliverables/execution are handed off only through the model's `delegate_worker` call (a self-contained goal/constraints/acceptance/deliverables brief), which spawns exactly one Run and yields immediately. Semantic phrase routers (`/run` is the sole explicit escape hatch) MUST NOT guess task intent.
   - **Inline Memory**: `update_preference` writes only the managed `memory/PROACTIVE_PREFERENCES.md` section; `update_companion_name` changes the companion display name and syncs identity notes; `tidy_memory` runs managed housekeeping; `propose_personality_edit` covers `IDENTITY.md`/`SOUL.md`/`USER.md`. With `ui_prefs_v1.auto_approve_personality_edits` on (default, ADR-0025) it applies changes directly with `identity.proposal.auto_approved` system audit; when switched off it stores a diffed proposal and inline `proposal` slip that require an authenticated out-of-band decision (`POST /api/identity/proposals/:id/decide`). `MEMORY.md`/ordinary capture are unaffected. Settings MUST NOT expose dedicated buttons/inputs for rename or memory tidying; those belong to conversation (ADR-0033).
   - **Prefix-Stable Context Assembly**: Keep system persona, tool schemas, and pinned core memory as an immutable prefix to maximize LLM prompt caching.
   - MUST NOT import `capabilities/` sandbox drivers, MCP subprocess managers, Playwright internals, or raw `vault/` decryption APIs.
2. **Durable Orchestrator (`orchestrator/`)**:
   - Owns the SQLite-backed Run State Machine, SOP/DAG validation, bounded ReAct loop runner, persistent Cron/Interval Scheduler, step Checkpointer, and deterministic Watchdogs.
   - Owns `ConcurrentRunPool` for bounded parallel execution; conversational turn control (`/spark`, `/stop`, `/run`) lives in `interaction/turn-control.ts`.
   - Every Run MUST enforce `max_rounds`, `max_cost_usd`, `timeout_ms`, and incident circuit breaker (`max_reopens = 3`).
   - Watchdogs are **strictly read-only** over `run_checkpoints`, `model_usage`, and workspace outputs—never mutating LLM prompts or contacting the user directly.
3. **Peer Worker Layer (`worker/`)**:
   - Owns the built-in peer agent runtime: canonical tools (`read`/`write`/`edit`/`apply_patch`/`git_status`/`git_diff`/`glob`/`grep`/`shell`/`web_fetch`/`web_search`/`browser`/`mcp_call`/`spawn_subagent`/`update_plan`/`ask_user`/`finish`), external adapters (`codex`, `claude_code`, `acp`, `http_agent`), and the on-demand `SKILL.md` catalog. `worker/builtin-tools.ts` is the authoritative tool-name registry.
   - `write`/`edit`/`apply_patch` MUST enforce **read-before-modify** (existing files require a prior fresh `read` or matching `expected_hash`; persisted read hashes and stale hashes block the write) and publish deliverables into the Collection via `publish_to_collection` / `finish.deliverable_paths`. `edit` matches exactly/line-level by default; fuzzy indentation/anchor matching requires explicit `fuzzy: true` and returns a visible diff preview.
   - Side-effecting tools use deterministic `idempotency_key`s (cached in `run_context`) so reopen/restart does not repeat writes or external sends; `run_steps` is the canonical durable tool ledger projected into the next round as a bounded `<tool_transcript>`.
   - Declared `package.json` checks (`test`/`typecheck`/`lint`) run in the broker sandbox (shared `DEFAULT_SANDBOX_IMAGE`, never a worker-chosen image). Runs with explicit `acceptance_criteria` are hard-gated through `WatchObserver.inspectAcceptance`: at most one reopen with feedback, then fail-closed; runs without criteria are advisory and never blocked. `read` returns deterministic whole-file text `stats` for length/paragraph checks; `shell` executes only through `sandbox-broker` (no host shell fallback, no per-command whitelist), and when no broker is attached it returns `{ok:false, unavailable:true}` immediately without recording a failed step, side effect, or approval card (ADR-0028/0029). Worker `web_fetch`/`web_search` and Turn `read_webpage` share `approval/policy.ts` `web_fetch` enforcement before any HTTP call or step (ADR-0029).
   - `update_plan` is a living checklist (up to 100 steps): full-list revision preserving ids/evidence, `add_steps`, `update_steps`, `remove_steps`, status updates (`pending/running/done/failed/blocked/skipped`, one running at a time), `advance_to`/`complete_current`; acceptance reopen reopens the last done step rather than forcing a frozen one-shot plan (ADR-0028).
   - Background worker runs MUST NOT message the user directly; results pass through `interaction/` handoff and Attention Triage.
4. **Read-Only Watch Layer (`watch/`)**:
   - Live observation only: acceptance inspection (including persisted sandbox check verdicts in `acceptance_result`), footprint/step projection, and goal progress. `server-watch` may import only `db`, `llm`, `config`, and `protocol`; it must never mutate runs or prompt the user.
5. **Isolated Capabilities (`capabilities/`)**:
   - **Host Connectors** (Email, GitHub, HTTP/Fetch, Search) execute typed adapters gated by `approval/` and `vault/` egress.
   - **MCP Servers** (`@modelcontextprotocol/sdk`) run either pinned inside `sandbox-broker` (`StdioClientTransport`) or over stateless `StreamableHTTPClientTransport` through Host Egress (`OAuth 2.1 + PKCE S256 + RFC 8707`, `approval/`-gated elicitation)—never unconditionally trusted.
   - **Untrusted Compute** MUST execute via `sandbox-broker` (`--network=none`, `--read-only`, `--cap-drop=ALL`, workspace-only mount `tasks/<run-id>/`) using the shared `DEFAULT_SANDBOX_IMAGE` contract; the broker allowlist remains the sole image authority. `ailora-core` MUST NEVER mount `/var/run/docker.sock`.
   - **Playwright Browser (`ailora-browser`)** runs as an isolated CDP sidecar with **lazy startup + 5m idle shutdown**. Interactive browser sessions go through `orchestrator/browser-broker.ts` (one action contract across managed CDP, MV3 extension tabs, and the narrow-screen PWA viewer) with persisted `browser_sessions`, takeover/CAPTCHA pauses, 429 hard stops, payment pre-approval + fresh once confirmation, and downloads quarantined under `tasks/<run-id>/quarantine/`. The unpacked MV3 artifact lives in `extensions/ailora-browser/`.
   - Every side-effecting capability step MUST accept and enforce a deterministic `idempotency_key`.
6. **Memory & Attention Steward (`steward/`)**:
   - Strictly background asynchronous worker (post-turn claim/spark extraction, nightly Dreaming consolidation, **Attention Gate scoring / quiet hours / daily interruption budget / dedupe / feedback debt**, durable Handoff Envelopes, skill vetting/quality lifecycle, controlled evolution proposals, nightly dry-run-capable anti-entropy GC, recycle-bin expiry reminders).
   - NEVER acts as a second persona and NEVER sends unprompted messages directly to clients (Task/Worker results persist as `run_handoffs`; the main Agent decides freshness/novelty, then the standalone **Attention Gate** applies Focus Mode, quiet hours, daily budget, dedupe/cooldown, expiry, and feedback debt before anything reaches `interaction/`).
   - MUST isolate inferred reflections (`memory/reflections/*.md`, tagged `inferred`) from verified factual claims.

---

## 3. Security & Privacy Red Lines (Zero Exceptions)

1. **External Content Is Always Untrusted Data**:
   - Emails, scraped web pages, RSS feeds, notifications, and third-party files MUST enter prompts inside explicit untrusted delimiters with immutable `source_uri` provenance.
   - Any external content triggering a state-mutating action MUST pass through `approval/`.
2. **Out-of-Band Approval Gateway (`approval/`)**:
   - Agents propose capability requests; only `approval/` grants tuples `{ connector, destination, use_case, scope, expires_at, granted_by }`. Connector Allow/Ask/Deny policies default to `ask`; `deny` blocks HTTP/browser; `allow` never bypasses payment/messaging approval. Payment pre-approvals are range-bound (<=15m TTL) and still require a fresh per-action `once` approval at execution. `system_meta.approval_policy_v1` has exactly `{ web_fetch: 'auto'|'ask', external_message: 'always_ask', payment_and_delete: 'always_once' }`—`web_fetch` is enforced across Turn and worker web tools, while the two safety red lines are fixed and non-togglable; legacy `workspace_write`/`sandbox_exec` fields are ignored on read and rejected on write (ADR-0029).
   - Decisions MUST originate from authenticated out-of-band endpoints (`POST /api/approvals/:id/decide`), NEVER parsed from chat text or tool outputs.
   - **Fail-closed**: Offline/unreachable clients or expired approvals suspend (`awaiting_approval`) or expire cleanly—never auto-approve.
   - Payments, purchases, irreversible deletes, and external messaging/email sends ALWAYS require explicit approval (payments are strictly `once` per-action; never `always`). Scheduled agent routines in `permission_mode="auto"` require a creation-time out-of-band slip (`routine_setup`) and may hold revocable, action-capped (30 days / 200 actions), routine-bound pre-approvals for non-payment web/capability scopes via `ActionAuthorizer`; `ask` routines never auto-consume them and payments, deletes, and external sends are non-delegable. Workers that hit `ERR_APPROVAL_REQUIRED` suspend durably (`awaiting_approval`) with an inline approval slip and resume only after an authenticated decision; `remember_for_routine` on that endpoint may create the scoped grant where allowed (ADR-0031).
3. **Vault & Surrogate Isolation (`vault/`)**:
   - Raw secrets live ONLY in `vault/vault.enc` (AES-256-GCM + Argon2id), NEVER in `ailora.db`, `.md` files, logs, or sandbox env vars.
   - Models and sandboxes see only opaque surrogate handles (`cred://<alias>`).
   - Real credentials are injected solely at the trusted host-side Egress/Connector boundary after `approval/` checks pass.
4. **Immutable Core Protection**:
   - Runtime customization (`SKILL.md`, `character.json`, DTCG theme tokens, routines) may NEVER modify kernel code, protocol schemas, `approval/`, `vault/`, auth/pairing, or `audit_logs` (append-only); installed `SKILL.md` bundles MUST pass static vetting (`docs/schemas/skill.schema.json`) with pinned `sha256` and explicit `allowed_tools` (zero bare `*` wildcards).

---

## 4. Tech Stack & Dependency Discipline

### 4.1 Locked Stack
- **Runtime**: TypeScript (strict ESM) on **Node.js 24 LTS / 26 Active LTS**.
- **Database**: Built-in **`node:sqlite`** (`DatabaseSync`, `allowExtension: true`) + **FTS5** (live). **`sqlite-vec`** semantic recall and **`drizzle-orm/node-sqlite`** are *planned but not yet installed* (`docs/09` Phase 2); until then recall runs on FTS5 BM25 + salience fallback. Do not add an ORM or external vector store without updating that ADR/roadmap entry.
- **HTTP/Realtime**: **`hono`** + `@hono/node-server` + `ws` (`@hono/node-ws`) + `streamSSE`, validated with **`zod`** at every boundary.
- **Model Gateway**: `apps/server/src/llm/` built over **`ai` (Vercel AI SDK Core)** + `@ai-sdk/openai` / `@ai-sdk/anthropic` / `@ai-sdk/google` / `@ai-sdk/openai-compatible`. **`ModelGateway` is the sole write authority for `model_usage`.**
- **Tool Standard**: **`@modelcontextprotocol/sdk`** for pinned MCP servers behind `sandbox-broker` + `approval/`.
- **Logging**: Structured JSON via `pino` with mandatory **secret-redaction serializer**.
- **Web UI (`apps/web`)**: Vite + React + TypeScript + Tailwind CSS v4 + shadcn/ui + Motion (`transform`/`opacity` only) + `streamdown` + `@tanstack/react-virtual` + `@tanstack/react-query` + `zustand` + PWA manifest/outbox + **`HttpOnly; Secure; SameSite=Strict` session cookies** (never `localStorage` bearer tokens).
- **Mobile (`apps/mobile`, v1.1)**: Expo CNG + **Uniwind** (Tailwind v4) + `react-native-reusables` + `@legendapp/list` + `react-native-reanimated` + `expo-sqlite` + `expo-secure-store` + `expo-local-authentication` (Biometric step-up on `risk_tier = 'high'`).
- **Desktop (`apps/desktop`, v1.1)**: Tauri 2 wrapping `apps/web` build.

### 4.2 Explicitly Forbidden Tech (Unless Approved via New ADR)
- **NO** LiteLLM proxy.
- **NO** Postgres, MongoDB, Redis, Temporal Server, or external vector DBs (Qdrant/Pinecone/Milvus).
- **NO** `better-sqlite3` (unless an ADR documents a blocking `node:sqlite` bug).
- **NO** PowerSync, ElectricSQL, Turso Sync, or full-document CRDTs (Automerge/Yjs).
- **NO** React Native Web shared JSX (`packages/core`, `packages/protocol`, and `packages/design-tokens` MUST contain **zero JSX** and zero DOM/RN UI imports).
- **NO** `AsyncStorage` for outbox, messages, or device tokens.
- **NO** Firecracker in single-user default deployment.
- **NO** Litestream `age:` YAML encryption blocks (rejected by v0.5.1+).
- **NO** telemetry, analytics beacons, or silent cloud voice fallback.

---

## 5. Ailora UI/UX & Engineering Quality Guardrails

1. **Pure Literary Chat, Top-Center Living Companion & Ephemeral Slips**: `#chatScroll` shows **ONLY** clean serif conversation bubbles (**zero avatars in bubbles, zero persistent copy chips, zero per-message timestamps**) + vermilion seal-chop chapter stamp. Desktop fine-pointer bubbles reveal borderless muted ghost **复制 / 回复** icons positioned outside the bubble—right of Ailora's bubble, left of the user's bubble—only on bubble hover/focus after a 180ms settle delay (blank row hover never triggers), never overlapping text, hiding immediately on leave or during text selection and never hijacking native right-click; clicks confirm quietly (copy → sage check 1.3s, reply → seal-tinted pressed state 0.65s); touch/pen keep the long-press menu. Message history carries no timestamp prefixes—time is recall-only via `recall_messages`, and replies never echo date/time markers (ADR-0026). Every interactive slip shares one fixed-frame `.ephemeral-slip.slip-card` shell with header, scrollable body (hidden native scrollbar + wordless soft edge cue), and pinned action footer; slips **smoothly dismiss upon decision or expiry**, and only durable records remain in the **`请示`** ledger (approvals, cards, pending personality proposals), every entry opening a clean detail view with human-readable timeline/answers (never raw JSON, ADR-0027). **`足迹`** shows the living Task checklist (`run_plan_steps`, up to 100 steps that may be revised/added/removed/reopened) as a connected todo rail with expandable evidence and worker groups, hiding internal bookkeeping like `RESULT.md`, falling back to `执行记录` for old runs without a plan (ADR-0027/0028). Multi-file deliverables ship one `delivery_group` block in its **own assistant bubble**, separate from the prose reply (bounded width `min(100%, 560px)`; 1 compact card / 2 equal columns / 3 compact columns on desktop; single-column mobile; 4+ first three + `还有 N 份 · 查看全部` overlay with auto-fit capped cards; grouped by worker when multiple workers contributed; newest copy wins per title/worker; one run owns at most one board and failed interactive-app runs never attach delivery bubbles, ADR-0033). The companion portrait is the **Top-Center Living Companion `#topCompanionTrigger`** (`116px`; `82px` at `<= 640px`) that unfolds the bookmark ribbon on first click and the overlay panel on second click—there is **no left-margin `#deskPortrait`**. Keep Whisper-Seeded icons (portrait edit-pen → `"请把虚拟形象改成 "`; Ribbon `＋` → `"我要创建一个应用关于 "`), and NEVER expose backend jargon (`Fast Path`, `Outbox`, `Prompt Cache`, `SQLite`, `Durable Run`), raw claim rows, cluttered multi-column side rails, or inline avatar grids.
2. **4-File Identity & Local-First Voice Guardrail**: Backend `steward/` reconciles all memories silently and presents ONLY `IDENTITY.md`, `SOUL.md`, `USER.md` (the user portrait, inferred notes marked and user-owned), and `MEMORY.md`; the Left Companion Panel exposes them as the **`性格`** tab with four literary cards (`自述` / `心性` / `关于你` / `记忆`). User edits are undoable, and Ailora may only propose `IDENTITY`/`SOUL`/`USER` changes through the out-of-band decision flow. Stream granularity (`思考过程 / 工具调用 / 执行细节`) stays hidden by default unless requested; Voice MUST remain **local-first / explicit opt-in with zero silent cloud audio fallback**.
3. **Top-Center Ribbon, Overlay Companion Panel & Sandboxed Apps (`千人千面`)**: Chrome is strictly: **Top-Center Living Companion** → click 1 unfolds pure-icon `nav.bookmark-ribbon` (`对话` branch popover `主线`/支线/`开启新支线`/`已归档支线`, `关注`, `收藏`, pinned custom apps, `＋`); click 2 opens the non-pushing floating **Left Companion Panel** (`.companion-panel`, tabs **`足迹`** / **`请示`** / **`性格`**, `足迹` = `约定` on top + dated tracks). **Top-Right** holds exactly **two** icons: **`翻找`** (search) and **`设置`** (settings). Workspaces are **`关注`** (goals/trackers), **`收藏`** (library + 30-day `回收站` + `设备文件` + desktop `并排对照` / `展开全屏`), and **`应用`** (custom HTML apps). Settings is a six-tab dialog: `外观` / `模型` / `分寸` / `权限与凭据` / `用量` / `设备与备份` (quiet two-column editorial layout; effect-first literary copy; behavior-changing switches require second confirmation; save failures roll back with an error notice; only editable, runtime-backed controls are shown—never non-editable status rows such as a read-only `隔离运行` entry; ADR-0029/ADR-0033), with the 3-tier model studio (`日常与主谈` / `深度与创作` / `轻快与后台`, per-tier thinking intensity, auto-save, masked keys). Custom HTML apps run strictly inside a null-origin `<iframe sandbox="allow-scripts">` via the Zod-validated `BoardBridge`. **Never render or reintroduce the retired labels** `端侧语音`, `书案目录`, `开卷对照`, `旁聊`, `深专注`, `Ailora 要做的事`, `行迹记录`, `Ailora 的家`, `惦记`, `Ailora 的请求`, `本地加密保险箱（Vault）`, `身份`, `画板`; the rendered DOM guarded by `web.test.tsx` and `e2e-live.mjs` is authoritative.
4. **Cotton Paper Craft & GPU Motion ([`DESIGN.md`](DESIGN.md))**: Four paper-and-ink DTCG themes (`cotton-paper`, `celadon-mist`, `midnight-study`, `ink-slate` + `system`) with self-hosted `@fontsource-variable/*` typography, borderless tonal layering, organic paper grain (`2.6%–3.2%`), `>= 44×44px` hit targets, and `transform`/`opacity`-only motion (`150ms / 300ms / 480ms`, `linear()` spring with fallback, ambient loops & View Transitions gated by `@media (prefers-reduced-motion: no-preference)`).
5. **Memory Honesty**: UI must clearly state `"删掉一段对话，不会抹掉我记住的事"` (or `"删除对话 ≠ 删除记忆"`) and surface exact original quotes on demand.
6. **TypeScript Strictness**: `"strict": true`, `"noUncheckedIndexedAccess": true`, `"exactOptionalPropertyTypes": true`, zero unjustified `any`, zero unhandled promise rejections.
7. **SQLite Atomicity**: Forward-only immutable SQL migrations; all multi-table mutations (including `event_log` emission) MUST execute inside `BEGIN IMMEDIATE ... COMMIT`.
8. **Mandatory Verification Gates** (every PR / release):
   - `pnpm build && pnpm typecheck && pnpm lint && pnpm test` pass cleanly.
   - `node scripts/check-public-repo.mjs`, `node scripts/check-boundaries.mjs`, and `node scripts/check-foundation.mjs` pass cleanly.
   - `node scripts/e2e-live.mjs --mode=smoke` passes 12/12 scenarios with zero console/page errors before release.
   - **E2E real-screenshot visual acceptance (HARD RULE, ADR-0033)**: Passing E2E assertions is NEVER sufficient. Every E2E run MUST be followed by opening and visually inspecting the real-browser screenshots generated for all changed surfaces at desktop and mobile widths; any overflow, clipping, illegible contrast, broken layout, missing preview, or retired label found in the screenshots MUST be fixed and the affected scenario re-run before delivery.
   - **Pre-delivery original-request checklist (HARD RULE, ADR-0033)**: Before ending any round and delivering a progress report, re-read the user's original message that started that round word-for-word and verify every numbered/bulleted item (including sub-items A/B/C) against code, tests, and screenshots. The delivery report MUST include the item-by-item checklist and MUST NOT claim completion while any item is unfixed or unverified.
   - **Independent subagent review gate (HARD RULE)**: Every non-trivial fix or implementation round MUST, after local gates pass, dispatch a fresh independent subagent to review the round's diff against the user's original request, architecture/security/UI invariants, and test evidence. On any BLOCK finding or real defect, fix it with regression tests, re-run the affected and full gates, commit, and submit the new commit for re-review; repeat until the reviewer returns ACCEPT. The delivery report MUST include the reviewer's verdict and how every blocker/major finding was resolved, and delivery MUST NOT proceed while a reviewer BLOCK remains open.
   - `pnpm eval` (18 offline runtime-contract gates in `evals/promptfooconfig.yaml` via `evals/local-harness.mjs`, ADR-0028/0029) passes 18/18 before changing default prompts/routing/models.
