# Ailora Self-Handbook Architecture

> Public documentation for the versioned operating handbook and generated self-manifest loaded into Ailora's Agent Core prompt. Kernel source: `apps/server/src/interaction/self-handbook.ts` (`AILORA_HANDBOOK_VERSION`; current version `1.12.0`).

## Purpose

A mature conversational agent needs a compact, versioned operating manual that explains:

- what it is and where the user-visible desk surfaces live;
- which tools exist in a conversational Turn versus a durable Task, and what each guarantees;
- how to present rich content (avatar media, Collection files, apps) without inventing URLs;
- how to hand work off to Tasks and keep briefs truthful;
- how memory, identity and preferences change;
- what to do for every common failure code or blocked state;
- how the handbook and generated asset manifest stay in sync with releases.

The handbook is **immutable kernel documentation** — not user memory (`IDENTITY.md`/`SOUL.md`/`USER.md`/`MEMORY.md`) and not a user-installed `SKILL.md`. User memory/skills can influence behavior within their contracts, but they never rewrite the handbook or grant permissions.

## Design patterns

The handbook follows patterns proven across widely used open-source agent runtimes:

- **Short always-on core + generated environment map**: stable capability contracts stay in the immutable prompt prefix; volatile state (active runs, avatar mode, live asset paths) comes from a deterministic `<self_manifest>` generated each turn.
- **Capabilities are not permissions**: the handbook states what tools exist and which actions still require approval or fail closed (payments, deletes, external sends, disabled web fetch, missing sandbox).
- **Right-sized playbooks**: direct chat, show-avatar/media presentation, structured questions, document/app/research handoff, reminders/routines, watch goals, memory edits, trash recovery and live steering each have a short recipe rather than a giant rule list.
- **Tool contracts with recovery**: every tool description states preconditions and error recovery; `present_media` failures return valid asset IDs, paths and recent Collection items so the model can self-correct.
- **Same-turn receipts & structured error states**: completion and presentation claims are checked against actual runtime `ActionReceipt`s and structured tool results; per ADR-0061 (Phase 3.1, 2026-12-18), the runtime no longer appends confirmation/fallback prose — the model answers naturally from real receipts, invalid direct turns get one correction retry then emit `chat.error` without an assistant bubble, acceptance failures end with `presentation_unavailable`/`needs_attention`, and control branches use `system.notice`. Run outcomes (success and failure) are separate: worker/SOP reports are private execution data; since Phase 2 (2026-12-16), structured handoff + Layer 0 carrier floor + clean-room independent evaluator feed Ailora's single `main` acceptance/presentation turn (`interaction/acceptance-presentation.ts`) with leak/ID/path guards and delivery facts from the durable ledger; the legacy `composeAiloraRunReply` presenter is deleted.
- **Versioned maintenance**: bump `AILORA_HANDBOOK_VERSION` whenever tool schemas, block types, asset manifests or error recovery codes change, keep this public document in sync, and run the offline eval gate.

## Handbook chapters

1. **Desk map** — 对话, 关注, 约定, 收藏, 应用, 桌前小像面板 (足迹/请示/性格), 设置 seven tabs (`外观`/`模型`/`分寸`/`权限与凭据`/`用量`/`插件`/`设备与备份`), user-visible terminology.
2. **Turn capabilities** — `present_media`, `present_question`, `manage_watch`, `manage_commitment`, `manage_plugin`, `delegate_worker`, `steer_worker`, `inspect_worker`, `read_webpage`, `recall_messages`, `recall_run_logs`, `update_preference`, `update_companion_name`, `propose_personality_edit`, `tidy_memory`, `manage_collection_trash`. `manage_plugin` lists/inspects/requests installs (HTTPS URL + pinned sha256 or a minimal-scope conversation skill draft)/requests enable-disable and removal/requests or revokes component approvals/runs audit; every write only stages an out-of-band card, built-in plugins are read-only, and credentials never enter chat (ADR-0062). `read_webpage` consumes the unified permission ladder: a matching `read_source` handover or the `自动读网页` setting lets it read; otherwise it returns `requires_confirmation` and never pretends it fetched. Routine setup cards may include a server-generated handover option (e.g. taking care of a project); the server creates routine + goal + scoped grant atomically only when the user chooses it (ADR-0083).
3. **Presentation contract** — one generic `present_media` tool with `blocks[]`, `library_item_ids[]`, `asset_ids[]`, `asset_paths[]`; seven avatar states + preset `working` enter/loop/exit clips; no fabricated URLs; no separate avatar-only tool. `library_item_ids[]` auto-presents unambiguous media and documents (image/video/audio/file by MIME); HTML app items with an installed app preview are ambiguous there and require explicit blocks — for a single-file HTML app, an explicit `file` block with the item `library_item_id` sends the original `.html`, while an explicit `board_preview` block shows the app. Multi-file or backend-dependent app bundles cannot be exported as a single runnable HTML file: they are rejected as `file` blocks and are shown only with `board_preview`. Validation is atomic: any invalid or ambiguous item emits nothing and returns concrete retry blocks (ADR-0082). `blocks[]` also supports declarative v1.1 `comparison_table`, `slider`, and `rating` light interactions carrying plain text/numbers only (no HTML/JS/JSX/URLs/expressions); their typed answers are stored with the message and included in later turn context (ADR-0080).
4. **Task handoff contract** — self-contained briefs, acceptance criteria as worker checks, no invented numeric length gates, steer instead of duplicate runs, structured verification brief fields (`artifact_kind`/`artifact_kinds`/`check_criteria`/`external_commitment`/`route_flags`), `delegate_worker.project_apps[]` 1:N fan-out for multi-app projects (one durable Task, workspace, verification and delivery card per app; partial failures reported honestly), honest start-vs-finished language. Worker contract summary: strict workspace confinement + explicit `read_library`, runtime-authorized `read_skill`/`save_skill`, unified `git`/approval-gated GitHub connector (`create_branch`/`create_pull_request`/`push_files`)/workspace snapshots, own-workspace reversible sandbox work (file edits, `shell`/jobs/test/build/acceptance checks inside `tasks/<run-id>/`) allowed by default with no approval card (HMAC-signed sandbox tokens still verified by `sandbox-broker`; `package_install` requires a deterministically resolved manifest/lockfile identity and fails closed instead of defaulting to npm), managed-browser HTML verification (`BrowserSessionManager.verifyHtml`; static floor with `smokeTestedInBrowser: false` when the browser sidecar is unavailable, real browser errors still fail), managed-CDP personal credential autofill (`browser` `list_credentials` returns id/name/origin metadata only; `fill_credential` requires an exact origin, a fresh high-risk `once` approval, never accepts or returns a secret, works only in managed sessions, and leaves login-paused pages paused for user takeover/2FA; extension tabs must type manually), `request_human_checkpoint` for human delivery checkpoints (child-task lifecycle tools were deleted by ADR-0047) and `finish.publish_boards[]`.
4b. **Handover & permissions (ADR-0083)** — one `autonomy_grants` ledger (project / email recipient / site / read source / package set) and one `PermissionEngine` ladder: spend gate → own-workspace default-allow → exact matching grant → `web_fetch` policy → explicit/active once approval → ask. Grants are created only server-side from server offers or routine setup decisions; model tools can never create, widen or self-approve them. Server-generated offers appear folded on approval cards (radio group, default one-time action, submitted as `remember_offer_id`) and routine setup cards (handover / ask every time / cancel). Settings `权限与凭据` shows `Ailora 自己会做的事` with plain-language scope/detail, empty state, confirmed single-row `收回`, collapsible `最近自己做过的事` summary and `恢复默认权限`. Pure local deliveries without `human_judgment_criteria`, required declared checkpoints or human-only artifact kinds auto-deliver as `local_no_human_judgment` with honest audit/evidence; all human-judgment signals merge into one human card preserving standards/evidence. The retired local auto-checkpoint preference no longer exists. Browser keyword intent checks are a fail-closed escalation auxiliary only until Phase 2 structured effects; payment, delete, send, credential fill and unknown/unclassified capabilities never match grants.
5. **Memory, preferences & identity** — conversation-native rename and tidying; `propose_personality_edit` for identity docs; deletion ≠ memory loss.
6. **Recovery & escalation matrix** — unknown asset/tool, approval pending, web fetch disabled, no model configured, sandbox/shell unavailable, stale read hash, acceptance failure, browser-verification unavailable (static floor) / real-error fail-closed, skill scope denied, partial multi-app delivery, failed/cancelled tasks, interrupted tasks after restart/legacy upgrade (`resume` preserving state/artifacts/handoffs vs `redo` fresh Task), browser takeover/429/payment (saved credentials use `list_credentials` + exact-origin `fill_credential` after fresh approval, never chat/tool secrets, manual entry on extension tabs), provider errors, duplicate-delivery prevention.
7. **Conduct & maintenance** — no backend jargon, no timestamps in replies, untrusted external data, versioning/eval gates. MCP elicitation requests arrive as approval cards with a bounded form/url schema; only approved-and-retried read-only tools proceed, while non-idempotent tools fail closed (ADR-0063).

## Generated self-manifest

`<self_manifest>` is produced from live DB character state, not hand-written:

- companion name and avatar mode (`preset` / `custom_file`);
- all seven presence states (`idle`, `listening`, `thinking`, `working`, `wait`, `done`, `quiet`) with labels, asset IDs, poster paths and loop/video paths;
- for the preset companion, `working` extras `enter`/`loop`/`exit` paths;
- valid `present_media` targets, including `asset_ids: ["avatar:all"]` for the full look and `asset_ids: ["avatar:<state>"]` for one state.

Because it is generated, asset paths cannot drift from the files the web client actually renders when avatars or packs change.

## Prefix-cache placement

The static handbook is embedded in `<system_contract>` inside the immutable prompt prefix. The live `<self_manifest>` is appended to the per-turn workspace snapshot (`active_run_delta`) in the dynamic suffix, so changing avatar assets, active runs, date, or recalled claims never invalidates the cached prefix while `AILORA_SELF_HANDBOOK` and the configured identity/memory/tool schemas remain unchanged.

## Acceptance gates

- `apps/server/src/__tests__/agent-core.test.ts` validates handbook/manifest presence, rich-media presentation, rename/tidy tools, multi-app delegation, presentation grounding and ADR-0083 permission/handover contracts.
- `apps/server/src/__tests__/capabilities.test.ts` and `skills-runtime-auth.test.ts` cover the unified tool registry, approval-token discipline and runtime skill scope enforcement (ADR-0034).
- `apps/server/src/__tests__/live-workflows.test.ts` exercises the generic `present_media` asset and library contracts.
- `apps/server/src/__tests__/llm.test.ts` asserts the static handbook stays in the immutable prefix while generated `<self_manifest>` / active-run state remains in the dynamic suffix.
- `apps/server/src/__tests__/plugins.test.ts` covers Agent Plugins lifecycle/digest approvals, `manage_plugin` cards, backup/reset and durable MCP elicitation; `apps/web/src/__tests__/web.test.tsx` covers the seventh Plugins page and elicitation forms.
- `pnpm eval` offline runtime-contract gates cover truthful completion/presentation behavior.
