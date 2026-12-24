import type { DatabaseSync } from 'node:sqlite';
import {
  AutonomyGrantViewSchema,
  EmailRecipientScopeSchema,
  PermissionActivityViewSchema,
  ProjectScopeSchema,
  ReadSourceScopeSchema,
  SiteScopeSchema,
  formatApprovalDestinationLabel,
  isReversibleWriteGrantUseCase,
  parseReversibleWriteGrantDestination,
  type AutonomyGrant,
  type AutonomyGrantView,
  type AuthorizationRevokeResult,
  type PermissionActivityView,
} from '@ailora/protocol';
import { AutonomyGrantStore } from './autonomy-grants.js';

function parseIsoOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function displayOrigin(origin: string): string {
  return origin.replace(/^https?:\/\//, '');
}

function replaceControlChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    out += code <= 0x1f || code === 0x7f ? ' ' : ch;
  }
  return out;
}

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'escalated', 'cancelled']);

function isActiveRunRow(db: DatabaseSync, runId: string): boolean {
  const run = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as
    { status?: string } | undefined;
  return Boolean(run && !TERMINAL_RUN_STATUSES.has(run.status ?? ''));
}

function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 1) return value.slice(0, Math.max(0, maxChars));
  return `${value.slice(0, maxChars - 1)}…`;
}

function summarizeDisplayList(
  items: readonly string[],
  locale: 'zh' | 'en',
  maxChars: number,
): string {
  const clean = items.map((item) => item.trim()).filter(Boolean);
  if (clean.length === 0) return '';
  const separator = ', ';
  let output = '';
  for (let index = 0; index < clean.length; index += 1) {
    const item = clean[index]!;
    const remaining = clean.length - index - 1;
    const suffix =
      remaining > 0
        ? locale === 'zh'
          ? ` 等 ${clean.length - index} 个`
          : ` +${clean.length - index} more`
        : '';
    const joined = output ? `${output}${separator}${item}` : item;
    const candidate = `${joined}${suffix}`;
    if (candidate.length <= maxChars) {
      output = joined;
      continue;
    }
    if (!output) {
      const room = Math.max(1, maxChars - suffix.length);
      return `${clipText(item, room)}${suffix}`;
    }
    const tail =
      locale === 'zh' ? ` 等 ${clean.length - index} 个` : ` +${clean.length - index} more`;
    return `${clipText(output, Math.max(1, maxChars - tail.length))}${tail}`;
  }
  return output;
}

function readConstraints(grant: AutonomyGrant): {
  readonly task_id: string | null;
  readonly routine_id: string | null;
  readonly run_id: string | null;
  readonly legacy_action_class: 'click' | 'type' | null;
  readonly allowed_subpaths: readonly string[];
  readonly base_rel_path: string | null;
  readonly runner_device_id: string | null;
  readonly workspace_path: string | null;
} {
  const constraints = grant.constraints as Record<string, unknown>;
  const scope = grant.scope as Record<string, unknown>;
  const taskId = typeof constraints['task_id'] === 'string' ? constraints['task_id'] : null;
  const routineId =
    typeof constraints['routine_id'] === 'string' ? constraints['routine_id'] : null;
  const runId = typeof constraints['run_id'] === 'string' ? constraints['run_id'] : null;
  const legacy =
    constraints['legacy_action_class'] === 'click' || constraints['legacy_action_class'] === 'type'
      ? constraints['legacy_action_class']
      : null;
  const allowedSubpaths = Array.isArray(constraints['allowed_subpaths'])
    ? (constraints['allowed_subpaths'] as unknown[]).filter(
        (entry): entry is string => typeof entry === 'string',
      )
    : [];
  return {
    task_id: taskId,
    routine_id: routineId,
    run_id: runId,
    legacy_action_class: legacy,
    allowed_subpaths: allowedSubpaths,
    base_rel_path:
      typeof scope['base_rel_path'] === 'string' && scope['base_rel_path']
        ? scope['base_rel_path']
        : null,
    runner_device_id:
      typeof scope['runner_device_id'] === 'string' ? scope['runner_device_id'] : null,
    workspace_path: typeof scope['workspace_path'] === 'string' ? scope['workspace_path'] : null,
  };
}

function viewForGrant(
  db: DatabaseSync,
  grant: AutonomyGrant,
  nowMs: number,
): AutonomyGrantView | null {
  const constraints = readConstraints(grant);
  let titleZh = '';
  let titleEn = '';
  let detailZh = '';
  let detailEn = '';
  const routineId = constraints.routine_id;
  const taskId = constraints.task_id;
  const runId = constraints.run_id;

  if (grant.kind === 'project') {
    const scope = ProjectScopeSchema.parse(grant.scope);
    if (scope.target_kind === 'goal_workspace') {
      const goal = db.prepare('SELECT title FROM goals WHERE id = ?').get(scope.goal_id) as
        { title: string } | undefined;
      const name = goal?.title?.trim() || '这个项目';
      const nameEn = goal?.title?.trim() || 'this project';
      titleZh = `项目 · ${name}（读写、测试、提交）`;
      titleEn = `Project · ${nameEn} (read, edit, test, commit)`;
      const subPath = constraints.base_rel_path ?? constraints.allowed_subpaths.join('、');
      detailZh = `项目：${name}${subPath ? ` · 范围：${subPath}` : ''}`;
      detailEn = `Project: ${nameEn}${subPath ? ` · scope: ${subPath}` : ''}`;
    } else {
      const device = db
        .prepare('SELECT display_name FROM runner_devices WHERE id = ?')
        .get(scope.runner_device_id) as { display_name?: string | null } | undefined;
      const rawDeviceName = replaceControlChars(device?.display_name?.trim() ?? '');
      const deviceName = clipText(rawDeviceName || '这台设备', 90);
      const deviceNameEn = clipText(rawDeviceName || 'this device', 90);
      const workspace = scope.workspace_path;
      const leaf =
        workspace
          .replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .filter(Boolean)
          .at(-1)
          ?.trim() || '项目工作区';
      const workspaceName = clipText(leaf, 100);
      const workspaceNameEn = clipText(leaf === '项目工作区' ? 'project workspace' : leaf, 100);
      titleZh = clipText(`项目：${workspaceName}（设备 ${deviceName}）`, 240);
      titleEn = clipText(`Project: ${workspaceNameEn} (device ${deviceNameEn})`, 280);
      const subPath = constraints.allowed_subpaths.join('、');
      detailZh = clipText(`路径：${workspace}${subPath ? ` · 范围：${subPath}` : ''}`, 600);
      detailEn = clipText(`Path: ${workspace}${subPath ? ` · scope: ${subPath}` : ''}`, 700);
    }
  } else if (grant.kind === 'email_recipient') {
    const scope = EmailRecipientScopeSchema.parse(grant.scope);
    const recipientsZh = summarizeDisplayList(scope.recipients, 'zh', 150);
    const recipientsEn = summarizeDisplayList(scope.recipients, 'en', 170);
    let routineTitle: string | null = null;
    if (routineId) {
      const routine = db.prepare('SELECT title FROM routines WHERE id = ?').get(routineId) as
        { title: string } | undefined;
      routineTitle = routine?.title?.trim() || null;
    }
    const taskScopedEmail = Boolean(taskId) && !routineTitle;
    titleZh = routineTitle
      ? `邮件 · ${recipientsZh}（${routineTitle}）`
      : taskScopedEmail
        ? `邮件 · ${recipientsZh}（这次任务）`
        : `邮件 · ${recipientsZh}`;
    titleEn = routineTitle
      ? `Email · ${recipientsEn} (${routineTitle})`
      : taskScopedEmail
        ? `Email · ${recipientsEn} (this task)`
        : `Email · ${recipientsEn}`;
    detailZh = routineTitle
      ? `任务：${routineTitle}`
      : taskScopedEmail
        ? '只在这次任务里有效'
        : '长期有效';
    detailEn = routineTitle
      ? `Task: ${routineTitle}`
      : taskScopedEmail
        ? 'Only for this task'
        : 'Stays in effect';
  } else if (grant.kind === 'site') {
    const scope = SiteScopeSchema.parse(grant.scope);
    const host = displayOrigin(scope.origin);
    const hostZh = clipText(host, 170);
    const hostEn = clipText(host, 205);
    const hostDetail = clipText(host, 400);
    const rawConstraints = grant.constraints as { readonly allow_external_change?: unknown };
    const externalChange = rawConstraints.allow_external_change === true;
    const browserAction = externalChange
      ? '提交或更改页面内容'
      : constraints.legacy_action_class
        ? '操作页面'
        : '查看页面';
    const browserActionEn = externalChange
      ? 'submit or change page content'
      : constraints.legacy_action_class
        ? 'interact with pages'
        : 'view pages';
    titleZh = `网站 · ${hostZh}（${browserAction}）`;
    titleEn = `Site · ${hostEn} (${browserActionEn})`;
    const taskScoped = Boolean(constraints.run_id || constraints.task_id);
    const routineScoped = Boolean(constraints.routine_id) && !taskScoped;
    detailZh = taskScoped
      ? '只在这次任务里有效'
      : routineScoped
        ? '只在关联任务里有效'
        : `网站：${hostDetail}`;
    detailEn = taskScoped
      ? 'Only for this task'
      : routineScoped
        ? 'Only for the linked task'
        : `Site: ${hostDetail}`;
  } else if (grant.kind === 'read_source') {
    const scope = ReadSourceScopeSchema.parse(grant.scope);
    const destinationsZh = summarizeDisplayList(scope.destinations, 'zh', 180);
    const destinationsEn = summarizeDisplayList(scope.destinations, 'en', 215);
    const detailDestinations = summarizeDisplayList(scope.destinations, 'en', 420);
    titleZh = `只读 · ${destinationsZh}`;
    titleEn = `Read-only · ${destinationsEn}`;
    const taskScoped = Boolean(taskId);
    detailZh = taskScoped
      ? '只在这次任务里有效'
      : routineId
        ? '只在关联任务里有效'
        : `只读取这些来源：${destinationsZh}`;
    detailEn = taskScoped
      ? 'Only for this run'
      : routineId
        ? 'Only for the linked task'
        : `Only reads these sources: ${detailDestinations}`;
  } else if (grant.kind === 'package_set') {
    titleZh = '依赖 · 这个项目里声明的包';
    titleEn = 'Dependencies · packages declared in this project';
    detailZh = '只允许安装当前项目声明的依赖；依赖清单变化后会重新问。';
    detailEn = 'Allows only dependencies declared by this project; changed manifests ask again.';
  }

  const expiresAt = parseIsoOrNull(grant.expires_at);
  const createdAt = parseIsoOrNull(grant.created_at);
  if (!createdAt) return null;
  const remaining =
    grant.max_actions === null ? null : Math.max(0, grant.max_actions - grant.used_count);
  const baseView = {
    id: grant.id,
    kind: grant.kind,
    title_zh: clipText(titleZh, 240),
    title_en: clipText(titleEn, 280),
    detail_zh: clipText(detailZh, 600),
    detail_en: clipText(detailEn, 700),
    scope: grant.scope,
    constraints: grant.constraints,
    expires_at: expiresAt,
    max_actions: grant.max_actions,
    used_count: grant.used_count,
    remaining_actions: remaining,
    routine_id: routineId ?? null,
    task_id: taskId ?? null,
    run_id: runId ?? null,
    created_at: createdAt,
    last_used_at: parseIsoOrNull(grant.last_used_at),
  };
  let parsed = AutonomyGrantViewSchema.safeParse(baseView);
  if (!parsed.success) {
    // A valid active grant must stay visible and revocable; never drop it because a derived
    // display label exceeded a projection bound.
    parsed = AutonomyGrantViewSchema.safeParse({
      ...baseView,
      title_zh: '已托付的一件事',
      title_en: 'A handed-over action',
      detail_zh: '',
      detail_en: '',
    });
  }
  if (!parsed.success) return null;
  void nowMs;
  return parsed.data;
}

/**
 * Unified authorization projection over the single `autonomy_grants` ledger (ADR-0083).
 * Payment range pre-approvals are managed by the payment flow and are not user-facing
 * capability entries.
 */
export function listActiveAuthorizations(
  db: DatabaseSync,
  options: { readonly nowMs?: number | undefined } = {},
): readonly AutonomyGrantView[] {
  const nowMs = options.nowMs ?? Date.now();
  const store = new AutonomyGrantStore(db);
  const entries: AutonomyGrantView[] = [];
  for (const grant of store.listActive(nowMs)) {
    if (grant.kind === 'site' || grant.kind === 'read_source' || grant.kind === 'email_recipient') {
      const constraints = readConstraints(grant);
      if (constraints.run_id && !isActiveRunRow(db, constraints.run_id)) continue;
      if (constraints.task_id && !isActiveRunRow(db, constraints.task_id)) continue;
    }
    const view = viewForGrant(db, grant, nowMs);
    if (view) entries.push(view);
  }
  return entries.sort((left, right) => right.created_at.localeCompare(left.created_at));
}

export function revokeAuthorization(input: {
  readonly db: DatabaseSync;
  readonly id: string;
  readonly actor: string;
  readonly nowMs?: number | undefined;
}): AuthorizationRevokeResult {
  const nowMs = input.nowMs ?? Date.now();
  const store = new AutonomyGrantStore(input.db);
  const updated = store.revoke(input.id, input.actor, nowMs);
  return {
    ok: true,
    id: updated.id,
    kind: 'autonomy_grant',
    revoked_at: updated.revoked_at ?? new Date(nowMs).toISOString(),
  };
}

function auditActionSummary(input: {
  readonly action: string;
  readonly metadata: Record<string, unknown>;
  readonly targetRef: string | null;
}): { eventKind: 'auto' | 'asked' | 'granted'; summaryZh: string; summaryEn: string } | null {
  const metadata = input.metadata;
  const destination = typeof metadata['destination'] === 'string' ? metadata['destination'] : '';
  const useCase = typeof metadata['use_case'] === 'string' ? metadata['use_case'] : '';
  const kind = typeof metadata['kind'] === 'string' ? metadata['kind'] : '';
  const reasonCode = typeof metadata['reason_code'] === 'string' ? metadata['reason_code'] : '';
  if (input.action === 'permission.auto_allowed') {
    if (kind === 'read_source' || useCase.includes('web_') || useCase === 'interaction_web_read') {
      const label = destination || '网页';
      return {
        eventKind: 'auto',
        summaryZh: `自己读取了 ${label}`,
        summaryEn: `Read ${label} on its own`,
      };
    }
    if (kind === 'package_set' || useCase === 'worker_package_install') {
      return {
        eventKind: 'auto',
        summaryZh: '自己安装了项目里声明的依赖',
        summaryEn: 'Installed declared project dependencies on its own',
      };
    }
    if (kind === 'project' || reasonCode === 'own_workspace_reversible') {
      return {
        eventKind: 'auto',
        summaryZh: '自己在项目里处理了一步',
        summaryEn: 'Handled a project step on its own',
      };
    }
    if (kind === 'site' || useCase.startsWith('browser_')) {
      return {
        eventKind: 'auto',
        summaryZh: `自己在 ${destination || '网页'} 操作了一步`,
        summaryEn: `Interacted with ${destination || 'a page'} on its own`,
      };
    }
    if (kind === 'email_recipient') {
      return {
        eventKind: 'auto',
        summaryZh: `自己发送了邮件给 ${destination || '收件人'}`,
        summaryEn: `Sent an email to ${destination || 'the recipient'} on its own`,
      };
    }
    return {
      eventKind: 'auto',
      summaryZh: '自己处理了一步',
      summaryEn: 'Handled one step on its own',
    };
  }
  if (input.action === 'email.sent') {
    const subject = typeof metadata['subject'] === 'string' ? metadata['subject'].trim() : '';
    return {
      eventKind: 'auto',
      summaryZh: subject
        ? `把《${subject}》发给了 ${destination || '收件人'}`
        : `把整理好的内容发给了 ${destination || '收件人'}`,
      summaryEn: subject
        ? `Sent "${subject}" to ${destination || 'the recipient'}`
        : `Sent prepared content to ${destination || 'the recipient'}`,
    };
  }
  if (input.action === 'checkpoint.auto_passed') {
    return {
      eventKind: 'auto',
      summaryZh: '自己检查并交付了本地结果',
      summaryEn: 'Checked and delivered a local result on its own',
    };
  }
  if (input.action === 'autonomy_grant.created') {
    return {
      eventKind: 'granted',
      summaryZh: '你允许了一件可以自己做的事',
      summaryEn: 'You allowed Ailora to handle something on its own',
    };
  }
  if (input.action === 'approval.created' || input.action === 'checkpoint.created') {
    return {
      eventKind: 'asked',
      summaryZh: '遇到需要你点头的事，先问了你',
      summaryEn: 'Asked you before continuing',
    };
  }
  if (input.action === 'approval.approved' || input.action === 'checkpoint.approved') {
    return {
      eventKind: 'granted',
      summaryZh: destination ? `你允许了：${destination}` : '你允许了一次操作',
      summaryEn: destination ? `You approved: ${destination}` : 'You approved an action',
    };
  }
  return null;
}

function safeMetadata(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function listPermissionActivity(
  db: DatabaseSync,
  limit = 8,
): readonly PermissionActivityView[] {
  const rows = db
    .prepare(
      `SELECT id, timestamp, action, target_ref, metadata_json
       FROM audit_logs
       WHERE action IN (
         'permission.auto_allowed', 'email.sent', 'checkpoint.auto_passed',
         'autonomy_grant.created', 'approval.created', 'approval.approved',
         'checkpoint.created', 'checkpoint.approved'
       )
       ORDER BY timestamp DESC, rowid DESC
       LIMIT 120`,
    )
    .all() as Array<{
    id: string;
    timestamp: string;
    action: string;
    target_ref: string | null;
    metadata_json: string | null;
  }>;
  const out: PermissionActivityView[] = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    const createdAt = parseIsoOrNull(row.timestamp);
    if (!createdAt) continue;
    const summary = auditActionSummary({
      action: row.action,
      metadata: safeMetadata(row.metadata_json),
      targetRef: row.target_ref,
    });
    if (!summary) continue;
    const parsed = PermissionActivityViewSchema.safeParse({
      id: row.id,
      event_kind: summary.eventKind,
      summary_zh: summary.summaryZh,
      summary_en: summary.summaryEn,
      created_at: createdAt,
    });
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

function humanApprovalDestinationForActivity(
  db: DatabaseSync,
  row: { readonly use_case: string; readonly destination: string },
  locale: 'zh' | 'en',
): string {
  if (isReversibleWriteGrantUseCase(row.use_case)) {
    const parsed = parseReversibleWriteGrantDestination(row.destination);
    if (parsed) {
      if (locale === 'en') {
        return `a project file ${parsed.relative_path}`;
      }
      const goal = db.prepare('SELECT title FROM goals WHERE id = ?').get(parsed.goal_id) as
        { title?: string } | undefined;
      const title = goal?.title?.trim();
      return title ? `${title} 里的 ${parsed.relative_path}` : `项目文件 ${parsed.relative_path}`;
    }
  }
  if (row.use_case === 'send_email') {
    return locale === 'en'
      ? `send an email to ${row.destination}`
      : `发送邮件给 ${row.destination}`;
  }
  return formatApprovalDestinationLabel(row.use_case, row.destination, locale);
}

export type RunPermissionEventView = PermissionActivityView;
export interface RunPermissionSummary {
  readonly auto: number;
  readonly asked: number;
  readonly granted: number;
  readonly events: readonly RunPermissionEventView[];
}

/**
 * Honest per-run permission footprint summary derived from audit logs, approvals and human
 * checkpoints. Counts never invent a user decision where an automatic policy decision ran.
 */
export function getRunPermissionSummary(db: DatabaseSync, runId: string): RunPermissionSummary {
  const autoRows = db
    .prepare(
      `SELECT id, timestamp, action, target_ref, metadata_json
       FROM audit_logs
       WHERE (action = 'permission.auto_allowed'
              AND json_valid(metadata_json)
              AND json_extract(metadata_json, '$.run_id') = ?)
          OR (action = 'checkpoint.auto_passed' AND target_ref = ?)
       ORDER BY timestamp ASC, rowid ASC
       LIMIT 200`,
    )
    .all(runId, runId) as Array<{
    id: string;
    timestamp: string;
    action: string;
    target_ref: string | null;
    metadata_json: string | null;
  }>;
  const approvalRows = db
    .prepare(
      `SELECT id, connector, destination, use_case, impact_summary, status, created_at, decided_at
       FROM approvals WHERE run_id = ? ORDER BY created_at ASC LIMIT 200`,
    )
    .all(runId) as Array<{
    id: string;
    connector: string;
    destination: string;
    use_case: string;
    impact_summary: string;
    status: string;
    created_at: string;
    decided_at: string | null;
  }>;
  const checkpointRows = db
    .prepare(
      `SELECT id, title, kind, status, created_at, decided_at
       FROM human_checkpoints
       WHERE run_id = ? AND linked_approval_id IS NULL
       ORDER BY created_at ASC LIMIT 200`,
    )
    .all(runId) as Array<{
    id: string;
    title: string;
    kind: string;
    status: string;
    created_at: string;
    decided_at: string | null;
  }>;

  const events: RunPermissionEventView[] = [];
  for (const row of autoRows) {
    const createdAt = parseIsoOrNull(row.timestamp);
    if (!createdAt) continue;
    const summary = auditActionSummary({
      action: row.action,
      metadata: safeMetadata(row.metadata_json),
      targetRef: row.target_ref,
    });
    if (!summary) continue;
    const parsed = PermissionActivityViewSchema.safeParse({
      id: row.id,
      event_kind: 'auto',
      summary_zh: summary.summaryZh,
      summary_en: summary.summaryEn,
      created_at: createdAt,
    });
    if (parsed.success) events.push(parsed.data);
  }
  for (const row of approvalRows) {
    const createdAt = parseIsoOrNull(row.created_at) ?? new Date().toISOString();
    const labelZh = humanApprovalDestinationForActivity(db, row, 'zh');
    const labelEn = humanApprovalDestinationForActivity(db, row, 'en');
    const approved = row.status === 'approved';
    const summaryZh = approved ? `你允许了：${labelZh}` : `问过你：${labelZh}`;
    const summaryEn = approved ? `You approved: ${labelEn}` : `Asked you about: ${labelEn}`;
    const parsed = PermissionActivityViewSchema.safeParse({
      id: `approval:${row.id}`,
      event_kind: approved ? 'granted' : 'asked',
      summary_zh: summaryZh,
      summary_en: summaryEn,
      created_at: createdAt,
    });
    if (parsed.success) events.push(parsed.data);
  }
  for (const row of checkpointRows) {
    const createdAt = parseIsoOrNull(row.created_at) ?? new Date().toISOString();
    const approved = row.status === 'approved';
    const parsed = PermissionActivityViewSchema.safeParse({
      id: `checkpoint:${row.id}`,
      event_kind: approved ? 'granted' : 'asked',
      summary_zh: approved ? `你确认了：${row.title}` : `问过你：${row.title}`,
      summary_en: approved ? `You confirmed: ${row.title}` : `Asked you: ${row.title}`,
      created_at: createdAt,
    });
    if (parsed.success) events.push(parsed.data);
  }
  events.sort((left, right) => left.created_at.localeCompare(right.created_at));
  const auto = autoRows.length;
  const asked = approvalRows.length + checkpointRows.length;
  const granted =
    approvalRows.filter((row) => row.status === 'approved').length +
    checkpointRows.filter((row) => row.status === 'approved').length;
  return { auto, asked, granted, events: events.slice(-120) };
}
