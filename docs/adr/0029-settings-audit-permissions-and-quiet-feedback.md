# ADR-0029 · Settings Audit, Effective Permission Boundaries & Quiet Click Feedback

- **Status**: Accepted (2026-12-15)
- **Amended by**: ADR-0083 (unified autonomy grants/PermissionEngine; four plain-language switches; `read_webpage` consumes `read_source`; legacy capability allowlist retired)
- **Domains**: Interaction / Approval / Worker / Steward / Web UI / Protocol / Testing
- **Related**: ADR-0005, ADR-0021, ADR-0024, ADR-0025, ADR-0028
- **Schema changes**: None (no migration required)

## Context

A full audit of the six-page Settings dialog compared every control with its runtime effect and found four classes of defects:

1. **Dead or misleading controls.** `approval_policy_v1.workspace_write` was never read by any runtime path. `sandbox_exec` only gated a raw local-host `/bin/sh` fallback in `worker/builtin-tools.ts`; it neither controlled the broker sandbox nor created an approval card, contradicting both the UI copy and the sandbox-broker-only red line in ADR-0005/0024. The Settings page presented both as effective boundaries.
2. **Partial enforcement.** The `web_fetch` policy was honored only by the Turn tool `read_webpage`; worker `web_fetch` and `web_search` ignored it and reached the network even when web reading was turned off. Quiet-hours defaults also diverged: `AttentionGate.loadUiPrefs` treated a missing key as `false` while the UI and `GET /api/settings` defaulted to enabled `23:00–07:30`.
3. **Silent save failures and ambient copy.** Web settings callbacks swallowed API errors (`.catch(() => undefined)`), so a failed save could still look applied until reload. Several cards carried engineering prose, duplicated labels, or excess detail, and the shell explanation leaked an ambiguous "needs approval" failure that produced no card because no approval request was ever created.
4. **Hover actions without press confirmation.** Desktop bubble copy/reply icons appeared on hover but gave no visible response on click, so users could not tell whether the click landed.

The shell model also needed a clear user-facing contract: by architecture, untrusted compute runs only through `sandbox-broker` (never a host shell, and no per-command allowlist). An unavailable sandbox is an environment condition, not an approval decision, so no approval card should be expected.

## Decision

### 1. Approval policy has exactly three runtime-backed fields

`approval/policy.ts` is the single loader and default source:

```ts
interface ApprovalPolicyState {
  web_fetch: 'auto' | 'ask';
  external_message: 'always_ask';
  payment_and_delete: 'always_once';
}
```

- `DEFAULT_APPROVAL_POLICY` is `{ web_fetch: 'auto', external_message: 'always_ask', payment_and_delete: 'always_once' }`.
- Legacy fields (`workspace_write`, `sandbox_exec`) are ignored when reading `system_meta.approval_policy_v1` and rejected by `PATCH /api/approval-policy` (strict schema → `400`).
- `isWebFetchAllowed(db)` is enforced at all three web-reading entry points: Turn `read_webpage` and worker `web_fetch` / `web_search`. When `web_fetch` is `ask`, these return `{ ok: false, requires_confirmation: true, … }` before any HTTP call or `run_steps` row is created.
- `external_message` and `payment_and_delete` stay non-negotiable safety red lines and are not user-togglable.

### 2. Shell is sandbox-broker only

- The raw local host shell fallback is removed from `worker/builtin-tools.ts`. `shell` executes only through `ctx.sandboxClient.execJob(...)` with the shared `DEFAULT_SANDBOX_IMAGE` / configured `AILORA_SANDBOX_IMAGE`, and the broker allowlist remains the sole image authority (`--network=none`, `--read-only`, `--cap-drop=ALL`, workspace mount `tasks/<run-id>/`).
- A desk attaches a broker only when deployment provides `AILORA_SANDBOX_BROKER_URL` and `AILORA_BROKER_SECRET`. There is no per-command whitelist and no Settings toggle to enable a host shell.
- When no broker is attached, `shell` returns `{ ok: false, unavailable: true }` immediately without recording a failed `run_steps` row or side effect. Because no command attempts to execute, no approval card is created; the helper prompt directs the model to file tools and `read.stats`.
- `GET /api/settings` reports `runtime: { sandbox_ready: boolean }` derived from whether the server attached a broker client. Settings shows this as a read-only `隔离运行` status (`已接入` / `未接入`), never as a switch.

### 3. Settings effects are verified, aligned and honest

- `AttentionGate.loadUiPrefs` defaults `quiet_hours_enabled` to `true` both without a row and when the key is absent, matching `UiPrefsSchema`, the web initial state, and the backup schema.
- Web settings callbacks update optimistically, persist through the API, and roll back with an error notice on failure (locale, `ui_prefs`, live portrait, memory pause, and section-level actions).
- `PATCH /api/approval-policy` persists the three-field object inside a `BEGIN IMMEDIATE` transaction with an `approval.policy.updated` audit entry.
- Settings controls were re-audited against their consumers: display name, theme, interface language, text size, living portrait, familiarity, memory pause, quiet hours, proactive limit, web auto-read, housekeeping, model providers/tiers/reasoning, personal vault items, MCP tools, usage, backup/restore, pairing and reset remain; dead action-boundary switches were removed.

### 4. Settings taxonomy, confirmations & copy

The six tab IDs remain stable (`appearance`, `models`, `memory`, `security`, `usage`, `devices`) while the visible labels become:

| Tab | Label | Contents |
| :--- | :--- | :--- |
| `appearance` | `外观` | 称呼、纸墨主题、界面语言、阅读字号、动态桌面肖像 |
| `models` | `模型` | 提供方与三档分工（`日常与主谈` / `深度与创作` / `轻快与后台`）、思考强度、密钥遮罩 |
| `memory` | `分寸` | 记忆与熟悉、记忆暂缓、静谧时段、每日主动提醒、轻整理 |
| `security` | `权限与凭据` | 自动读网页、隔离运行状态、安全存储凭据、外部工具 |
| `usage` | `用量` | Token 与估算花费 |
| `devices` | `设备与备份` | 设备配对、备份与恢复、Day-0 重置 |

- The dialog uses a quiet two-column editorial layout (224px sidebar with title seal, search, icon tabs and captions; paper cards in a soft-scroll main pane). Copy is short, literary and effect-first, with no backend jargon.
- Behavior-changing switches require a second confirmation in the shared `<dialog class="ailora-dialog ailora-dialog-switch-confirm">`: `自动读网页`, `让 Ailora 慢慢熟悉你`, and `暂缓记下新的日常细节`. Each explains the on/off effect in plain language; cancel leaves state untouched.
- Search covers all six tabs and their controls through `search-index.ts`.

### 5. Quiet click feedback for bubble hover actions

- Desktop `复制` gives immediate confirmation: the icon swaps to a sage `Check` with `data-feedback="confirmed"` for 1300 ms.
- `回复` shows a seal-tinted pressed state with `data-feedback="pressed"` for 650 ms as the quote enters the composer.
- Both buttons gain a `:active` press scale (`0.82`) and `transform`/`opacity` transitions; reduced-motion disables transitions. Hover reveal timing, external placement, selection-hide, native right-click and touch long-press remain unchanged.

## Consequences

- Every visible Settings control now maps to a real runtime consumer; dead/half-effective boundary switches no longer mislead users.
- Turning off `自动读网页` genuinely blocks Turn and worker web reading before network access or step records; safety red lines remain fixed.
- Shell requires an operator-configured broker; default single-desk deployments without a broker report the tool as unavailable without failing tasks or inventing approval cards.
- Existing desks with legacy `approval_policy_v1` fields keep working: legacy fields are ignored on read and rejected on write; no SQL migration is needed.
- `pnpm eval` gate 08 (`worker_read_stats_and_shell`) now verifies legacy-field ignoring, blocked web reads with zero HTTP/steps, and allowed reads; the eval baseline stays 18/18.
- Settings stays bounded: future settings must add a runtime consumer and test, not merely a control.
