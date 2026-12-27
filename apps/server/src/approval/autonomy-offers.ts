import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AutonomyGrantSpecSchema,
  AutonomyOfferSchema,
  normalizeEmailRecipientList,
  normalizeOrigin,
  parseReversibleWriteGrantDestination,
  type ApprovalRecord,
  type AutonomyGrantSpec,
  type AutonomyOffer,
  type RiskTier,
} from '@ailora/protocol';
import {
  classifyPermissionRequest,
  hasPaymentSensitiveBrowserEffect,
  normalizeReadConnector,
  normalizeReadDestination,
  type PermissionDetail,
} from './capability-boundaries.js';
import {
  isRunnerWorkspaceWithinAllowedRoot,
  normalizeAutonomyGrantSpec,
} from './autonomy-grants.js';
import { getRunnerDeviceById } from '../db/index.js';
import { createGoalReversibleWriteTargetResolver } from './reversible-write-grants.js';

const SITE_RUN_OFFER_TTL_MS = 24 * 60 * 60 * 1000;
const ROUTINE_READ_OFFER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MCP_TOOL_STANDING_OFFER_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function offerId(): string {
  return `off_${randomBytes(12).toString('hex')}`;
}

function hostLabel(origin: string): string {
  return origin.replace(/^https?:\/\//, '');
}

function resolveGoalTitle(db: DatabaseSync, goalId: string, fallback = '这个项目'): string {
  const row = db.prepare('SELECT title FROM goals WHERE id = ?').get(goalId) as
    { title?: string } | undefined;
  const title = row?.title?.trim();
  return title || fallback;
}

function runnerWorkspaceDisplayName(workspacePath: string): string {
  const segments = workspacePath
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .filter(Boolean);
  const leaf = segments.at(-1)?.trim() || '项目工作区';
  return leaf.slice(0, 120);
}

function displayNameOrFallback(raw: string, fallback: string): string {
  let withoutControls = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    withoutControls += code <= 0x1f || code === 0x7f ? ' ' : ch;
  }
  const cleaned = withoutControls.replace(/\s+/g, ' ').trim();
  return (cleaned || fallback).slice(0, 120);
}

/**
 * ADR-0084: builds a runner-workspace project offer only when the device is active and the
 * requested workspace matches the runner-reported local allowlist. The grant binds the
 * exact runner device id and the runner-reported canonical workspace root.
 */
export function buildRunnerProjectOffer(input: {
  readonly db: DatabaseSync;
  readonly runnerDeviceId: string;
  readonly workspacePath: string;
}): AutonomyOffer | null {
  const device = getRunnerDeviceById(input.db, input.runnerDeviceId);
  if (!device || device.revoked_at) return null;
  const requestedWorkspace = input.workspacePath.trim();
  if (
    !requestedWorkspace ||
    requestedWorkspace.length > 1000 ||
    !device.allowed_workspaces.some((root) =>
      isRunnerWorkspaceWithinAllowedRoot(root, requestedWorkspace),
    )
  ) {
    return null;
  }
  const workspaceName = runnerWorkspaceDisplayName(requestedWorkspace);
  const workspaceNameEn = workspaceName === '项目工作区' ? 'project workspace' : workspaceName;
  const deviceName = displayNameOrFallback(device.display_name, '已配对设备');
  const deviceNameEn = displayNameOrFallback(device.display_name, 'paired device');
  let spec: AutonomyGrantSpec;
  try {
    spec = normalizeAutonomyGrantSpec(
      AutonomyGrantSpecSchema.parse({
        kind: 'project',
        scope: {
          target_kind: 'runner_workspace',
          runner_device_id: device.id,
          workspace_path: requestedWorkspace,
        },
        constraints: {},
      }),
    );
  } catch {
    return null;
  }
  return AutonomyOfferSchema.parse({
    offer_id: offerId(),
    kind: 'project',
    title_zh: '在这个项目里自己来',
    title_en: 'Take care of this project',
    description_zh:
      '在这个项目工作区里读取、写入、运行测试或提交时不再问我；其他设备、工作区、付款、删除仍会先问。',
    description_en:
      'Read, edit, test, or commit inside this project workspace without asking; other devices, workspaces, payments, and deletion still ask first.',
    details_zh: [
      `项目：${workspaceName}（设备 ${deviceName}）`,
      '只在这台设备的这个工作区里',
      '付款、删除、改权限和发布上线仍会先问你',
    ],
    details_en: [
      `Project: ${workspaceNameEn} (device ${deviceNameEn})`,
      'Only on this device and inside this workspace',
      'Payments, deletion, permissions, and publishing still ask first',
    ],
    risk_note_zh: '随时可在 设置 → 权限与凭据 收回',
    risk_note_en: 'You can withdraw this anytime in Settings → Permissions & Credentials',
    grant: spec,
    expires_at: null,
    max_actions: null,
  });
}

export function buildProjectOffer(input: {
  readonly goalId: string;
  readonly goalTitle?: string | null | undefined;
  readonly baseRelPath?: string | undefined;
}): AutonomyOffer {
  const name = input.goalTitle?.trim() || '这个项目';
  const nameEn = input.goalTitle?.trim() || 'this project';
  const spec = AutonomyGrantSpecSchema.parse({
    kind: 'project',
    scope: {
      target_kind: 'goal_workspace',
      goal_id: input.goalId,
      ...(input.baseRelPath ? { base_rel_path: input.baseRelPath } : {}),
    },
    constraints: {},
  });
  return AutonomyOfferSchema.parse({
    offer_id: offerId(),
    kind: 'project',
    title_zh: '在这个项目里自己来',
    title_en: 'Take care of this project',
    description_zh:
      '在这个项目里读写、运行测试或提交改动时，不再问我；换项目、付款或删除仍会先问。',
    description_en:
      'Read, edit, test, or commit inside this project without asking; other projects, payments, and deletion still ask first.',
    details_zh: [
      `项目：${name}`,
      '只在这个项目的工作区里',
      '付款、删除、改权限和发布上线仍会先问你',
    ],
    details_en: [
      `Project: ${nameEn}`,
      'Only inside this project workspace',
      'Payments, deletion, permissions, and publishing still ask first',
    ],
    risk_note_zh: '随时可在 设置 → 权限与凭据 收回',
    risk_note_en: 'You can withdraw this anytime in Settings → Permissions & Credentials',
    grant: spec,
    expires_at: null,
    max_actions: null,
  });
}

function buildReadSourceOffers(input: {
  readonly connector: string;
  readonly destination: string;
  readonly runId: string;
  readonly nowMs: number;
  readonly routineId?: string | undefined;
}): AutonomyOffer[] {
  const connector = normalizeReadConnector(input.connector);
  if (!connector) return [];
  const destination = normalizeReadDestination(input.connector, input.destination);
  if (!destination) return [];
  const offers: AutonomyOffer[] = [];
  const longSpec = AutonomyGrantSpecSchema.parse({
    kind: 'read_source',
    scope: { connector, destinations: [destination] },
    constraints: {},
  });
  offers.push(
    AutonomyOfferSchema.parse({
      offer_id: offerId(),
      kind: 'read_source',
      title_zh: `读取 ${destination}`,
      title_en: `Read ${destination}`,
      description_zh: `以后读取 ${destination} 的页面不再问我；其他网站仍会先问。`,
      description_en: `Reading pages from ${destination} will not ask again; other sites still ask first.`,
      details_zh: [`来源：${destination}`, '只读，不会提交或修改内容'],
      details_en: [`Source: ${destination}`, 'Read-only; nothing is submitted or changed'],
      grant: longSpec,
      expires_at: null,
      max_actions: null,
    }),
  );
  const routineScoped = Boolean(input.routineId);
  const scopeConstraints = input.routineId
    ? { routine_id: input.routineId }
    : { task_id: input.runId };
  const taskSpec = AutonomyGrantSpecSchema.parse({
    kind: 'read_source',
    scope: { connector, destinations: [destination] },
    constraints: scopeConstraints,
  });
  offers.push(
    AutonomyOfferSchema.parse({
      offer_id: offerId(),
      kind: 'read_source',
      title_zh: routineScoped
        ? `只在这个例行里读取 ${destination}`
        : `只在这次任务里读取 ${destination}`,
      title_en: routineScoped
        ? `Read ${destination} only for this routine`
        : `Read ${destination} only for this run`,
      description_zh: routineScoped
        ? `这个例行任务里读取 ${destination} 不再问我；到期或收回后重新询问。`
        : `这次任务里读取 ${destination} 不再问我；任务结束就收回。`,
      description_en: routineScoped
        ? `Reading ${destination} in this routine will not ask again; it asks again after it expires or you withdraw it.`
        : `Reading ${destination} in this task will not ask again; it is withdrawn when the task ends.`,
      details_zh: routineScoped
        ? [`来源：${destination}`, '只在这个例行里', '到期或收回后重新询问']
        : [`来源：${destination}`, '任务结束或收回后重新询问'],
      details_en: routineScoped
        ? [
            `Source: ${destination}`,
            'Only for this routine',
            'Asks again after expiry or withdrawal',
          ]
        : [`Source: ${destination}`, 'Asks again after the task ends or you withdraw it'],
      grant: taskSpec,
      expires_at: routineScoped
        ? new Date(input.nowMs + ROUTINE_READ_OFFER_TTL_MS).toISOString()
        : null,
      max_actions: routineScoped ? 200 : null,
    }),
  );
  return offers;
}

export const ROUTINE_SETUP_PENDING_ROUTINE_ID = '__routine_pending__';

const EXTERNAL_SITE_EFFECT_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  form_submit: { zh: '提交表单', en: 'submit forms' },
  upload: { zh: '上传文件', en: 'upload files' },
  download: { zh: '下载文件', en: 'download files' },
  unsafe_http_method: { zh: '提交页面请求', en: 'send page requests' },
};

function describeExternalEffects(effects: readonly string[]): { zh: string; en: string } {
  const labels = effects
    .filter((effect) => effect !== 'read_only' && effect in EXTERNAL_SITE_EFFECT_LABELS)
    .map((effect) => EXTERNAL_SITE_EFFECT_LABELS[effect]!);
  if (labels.length === 0) return { zh: '更改页面内容', en: 'change page state' };
  return {
    zh: [...new Set(labels.map((label) => label.zh))].join('、'),
    en: [...new Set(labels.map((label) => label.en))].join(', '),
  };
}

export function buildEmailRecipientOffers(input: {
  readonly accountId: string;
  readonly to: readonly string[];
  readonly cc?: readonly string[] | undefined;
  readonly bcc?: readonly string[] | undefined;
  readonly recipients: readonly string[];
  readonly externalRecipients?: readonly string[] | undefined;
  readonly runId: string;
  readonly nowMs: number;
  readonly routineId?: string | undefined;
}): AutonomyOffer[] {
  if (input.externalRecipients && input.externalRecipients.length > 0) return [];
  if (!input.routineId && (!input.runId || input.runId === 'browser')) return [];
  const accountId = input.accountId.trim();
  const to = normalizeEmailRecipientList([input.to]);
  const cc = normalizeEmailRecipientList([input.cc]);
  const bcc = normalizeEmailRecipientList([input.bcc]);
  const recipients = normalizeEmailRecipientList([input.recipients, to, cc, bcc]);
  if (!accountId || recipients.length === 0) return [];
  const offers: AutonomyOffer[] = [];
  const singleRecipient = to.length === 1 && cc.length === 0 && bcc.length === 0;
  if (singleRecipient) {
    const recipient = to[0]!;
    offers.push(
      AutonomyOfferSchema.parse({
        offer_id: offerId(),
        kind: 'email_recipient',
        title_zh: `以后发给 ${recipient}`,
        title_en: `Email ${recipient}`,
        description_zh: `以后把整理好的内容发给 ${recipient} 时不再问我；发给其他人仍会先问。`,
        description_en: `Sending prepared content to ${recipient} will not ask again; other recipients still ask first.`,
        details_zh: [
          `收件人：${recipient}`,
          '只发正文，不能带附件',
          '随时可在 设置 → 权限与凭据 收回',
        ],
        details_en: [
          `Recipient: ${recipient}`,
          'Plain text only; attachments are not included',
          'You can withdraw this anytime in Settings → Permissions & Credentials',
        ],
        risk_note_zh: '换收件人、抄送、密送或加附件仍会先问你。',
        risk_note_en: 'Other recipients, cc/bcc, and attachments still ask first.',
        grant: AutonomyGrantSpecSchema.parse({
          kind: 'email_recipient',
          scope: { connector: 'email', account_id: accountId, recipients: [recipient] },
          constraints: { allow_attachments: false, allow_cc_bcc_expansion: false },
        }),
        expires_at: null,
        max_actions: null,
      }),
    );
  }
  const routineScoped = Boolean(input.routineId);
  const listed = recipients.join('、');
  const listedEn = recipients.join(', ');
  const scopedTitleZh = singleRecipient
    ? routineScoped
      ? `只在这个例行里发给 ${listed}`
      : `只在这个任务里发给 ${listed}`
    : routineScoped
      ? '只在这个例行里发给这些收件人'
      : '只在这个任务里发给这些收件人';
  const scopedTitleEn = singleRecipient
    ? routineScoped
      ? `Email ${listedEn} only for this routine`
      : `Email ${listedEn} only for this run`
    : routineScoped
      ? 'Email these recipients only for this routine'
      : 'Email these recipients only for this run';
  offers.push(
    AutonomyOfferSchema.parse({
      offer_id: offerId(),
      kind: 'email_recipient',
      title_zh: scopedTitleZh,
      title_en: scopedTitleEn,
      description_zh: routineScoped
        ? `这个例行任务里把整理好的内容发给 ${listed} 时不再问我；其他收件人仍会先问。`
        : `这次任务里把整理好的内容发给 ${listed} 时不再问我；任务结束就收回。`,
      description_en: routineScoped
        ? `Sending prepared content to ${listedEn} in this routine will not ask again; other recipients still ask first.`
        : `Sending prepared content to ${listedEn} in this task will not ask again; it is withdrawn when the task ends.`,
      details_zh: [
        `收件人：${listed}`,
        routineScoped ? '只在这个例行里' : '只限这次任务',
        '只发正文，不能带附件',
      ],
      details_en: [
        `Recipients: ${listedEn}`,
        routineScoped ? 'Only for this routine' : 'Only for this run',
        'Plain text only; attachments are not included',
      ],
      grant: AutonomyGrantSpecSchema.parse({
        kind: 'email_recipient',
        scope: { connector: 'email', account_id: accountId, recipients },
        constraints: {
          ...(routineScoped ? { routine_id: input.routineId } : { task_id: input.runId }),
          allow_attachments: false,
          allow_cc_bcc_expansion: false,
        },
      }),
      expires_at: null,
      max_actions: null,
    }),
  );
  return offers;
}

function buildSiteOffer(input: {
  readonly origin: string;
  readonly effects: readonly string[];
  readonly runId: string;
  readonly nowMs: number;
  readonly routineId?: string | undefined;
}): AutonomyOffer[] {
  const origin = normalizeOrigin(input.origin, { assumeHttps: true });
  if (!origin) return [];
  if (!input.routineId && (!input.runId || input.runId === 'browser')) return [];
  const host = hostLabel(origin);
  if (input.effects.includes('unknown')) return [];
  // Site grants never auto-approve payment-capable effects (form submits / unsafe HTTP
  // methods); offering a long-lived scope for them would be a dead promise. They stay
  // fresh-once only, and no grant/offer is created.
  if (hasPaymentSensitiveBrowserEffect(input.effects)) return [];
  const externalEffects = input.effects.filter((effect) => effect !== 'read_only');
  const isExternal = externalEffects.length > 0;
  const routineScoped = Boolean(input.routineId);
  if (isExternal) {
    const labels = describeExternalEffects(externalEffects);
    const scope = routineScoped ? { routine_id: input.routineId } : { task_id: input.runId };
    const spec = AutonomyGrantSpecSchema.parse({
      kind: 'site',
      scope: { connector: 'browser', origin },
      constraints: { ...scope, allow_external_change: true },
    });
    return [
      AutonomyOfferSchema.parse({
        offer_id: offerId(),
        kind: 'site',
        title_zh: routineScoped
          ? `只在这个例行里允许在 ${host} ${labels.zh}`
          : `只在这个任务里允许在 ${host} ${labels.zh}`,
        title_en: routineScoped
          ? `Allow ${labels.en} on ${host} only for this routine`
          : `Allow ${labels.en} on ${host} only for this task`,
        description_zh: `这个${routineScoped ? '例行' : '任务'}里在 ${host} 可以${labels.zh}；其他网站仍会先问。`,
        description_en: `This ${routineScoped ? 'routine' : 'task'} may ${labels.en} on ${host}; other sites still ask first.`,
        details_zh: [
          `网站：${origin}`,
          `允许：${labels.zh}`,
          '提交表单、付款、删除、发送和凭据填充仍会先问你',
        ],
        details_en: [
          `Site: ${origin}`,
          `Allows: ${labels.en}`,
          'Form submits, payments, deletion, sending, and credentials still ask first',
        ],
        risk_note_zh: '随时可在 设置 → 权限与凭据 收回。',
        risk_note_en: 'You can withdraw this anytime in Settings → Permissions & Credentials.',
        grant: spec,
        expires_at: routineScoped
          ? null
          : new Date(input.nowMs + SITE_RUN_OFFER_TTL_MS).toISOString(),
        max_actions: null,
      }),
    ];
  }
  const scope = routineScoped ? { routine_id: input.routineId } : { run_id: input.runId };
  const spec = AutonomyGrantSpecSchema.parse({
    kind: 'site',
    scope: { connector: 'browser', origin },
    constraints: scope,
  });
  return [
    AutonomyOfferSchema.parse({
      offer_id: offerId(),
      kind: 'site',
      title_zh: routineScoped
        ? `只在这个例行里查看 ${host} 的页面`
        : `只在这个任务里查看 ${host} 的页面`,
      title_en: routineScoped
        ? `View ${host} only for this routine`
        : `View ${host} only for this task`,
      description_zh: routineScoped
        ? `这个例行任务里查看 ${host} 的页面不再问我；提交表单、上传和下载仍会先问。`
        : `这次任务里查看 ${host} 的页面不再问我；任务结束就收回。`,
      description_en: routineScoped
        ? `Viewing pages on ${host} in this routine will not ask again; form submits, uploads, and downloads still ask.`
        : `Viewing pages on ${host} for this task will not ask again; withdrawn when the task ends.`,
      details_zh: [
        `网站：${origin}`,
        routineScoped ? '只限这个例行' : '只限这次任务',
        '只读浏览，不含提交、上传或下载',
      ],
      details_en: [
        `Site: ${origin}`,
        routineScoped ? 'Only for this routine' : 'Only for this run',
        'Read-only browsing; no submits, uploads, or downloads',
      ],
      risk_note_zh: '付款、提交表单、上传、删除和凭据填充仍会先问你。',
      risk_note_en: 'Payments, form submits, uploads, deletion, and credentials still ask first.',
      grant: spec,
      expires_at: routineScoped
        ? null
        : new Date(input.nowMs + SITE_RUN_OFFER_TTL_MS).toISOString(),
      max_actions: null,
    }),
  ];
}

/**
 * Server-generated offers for the routine_setup handover card (project/email/site based on
 * task context). Routine-scoped grants carry a placeholder routine id that the authenticated
 * decision route rewrites to the routine created in the same transaction.
 */
export function buildRoutineSetupAutonomyOffers(
  db: DatabaseSync,
  input: {
    readonly goalId?: string | null | undefined;
    readonly goalTitle?: string | null | undefined;
    readonly expectedRecipients?: readonly string[] | undefined;
    readonly expectedSites?: readonly string[] | undefined;
  },
): AutonomyOffer[] {
  const offers: AutonomyOffer[] = [];
  if (input.goalId) {
    offers.push(
      buildProjectOffer({
        goalId: input.goalId,
        ...(input.goalTitle ? { goalTitle: input.goalTitle } : {}),
      }),
    );
  }
  const recipients = normalizeEmailRecipientList([input.expectedRecipients]);
  if (recipients.length > 0) {
    let accountRow: { id?: string } | undefined;
    try {
      accountRow = db
        .prepare('SELECT id FROM email_accounts ORDER BY created_at ASC, id ASC LIMIT 1')
        .get() as { id?: string } | undefined;
    } catch {
      accountRow = undefined;
    }
    if (accountRow?.id) {
      const listed = recipients.join('、');
      offers.push(
        AutonomyOfferSchema.parse({
          offer_id: offerId(),
          kind: 'email_recipient',
          title_zh: `把结果发到 ${listed}`,
          title_en: `Send the result to ${recipients.join(', ')}`,
          description_zh: `这个例行任务里把整理好的内容发给 ${listed} 时不再问我；发给其他人仍会先问。`,
          description_en: `Prepared content will be sent to ${recipients.join(', ')} for this routine without asking; other recipients still ask first.`,
          details_zh: [
            `收件人：${listed}`,
            '只在这个例行里',
            '只发正文，不能带附件',
            '付款、删除和换收件人仍会先问你',
          ],
          details_en: [
            `Recipients: ${recipients.join(', ')}`,
            'Only for this routine',
            'Plain text only; attachments are not included',
            'Payments, deletion, and other recipients still ask first',
          ],
          risk_note_zh: '随时可在 设置 → 权限与凭据 收回。',
          risk_note_en: 'You can withdraw this anytime in Settings → Permissions & Credentials.',
          grant: AutonomyGrantSpecSchema.parse({
            kind: 'email_recipient',
            scope: {
              connector: 'email',
              account_id: accountRow.id,
              recipients,
            },
            constraints: {
              routine_id: ROUTINE_SETUP_PENDING_ROUTINE_ID,
              allow_attachments: false,
              allow_cc_bcc_expansion: false,
            },
          }),
          expires_at: null,
          max_actions: null,
        }),
      );
    }
  }
  const seenOrigins = new Set<string>();
  for (const rawSite of input.expectedSites ?? []) {
    if (offers.length >= 4) break;
    const origin = normalizeOrigin(rawSite, { assumeHttps: true });
    if (!origin || seenOrigins.has(origin)) continue;
    seenOrigins.add(origin);
    const host = hostLabel(origin);
    offers.push(
      AutonomyOfferSchema.parse({
        offer_id: offerId(),
        kind: 'site',
        title_zh: `查看 ${host} 的页面`,
        title_en: `View pages on ${host}`,
        description_zh: `这个例行任务里查看 ${host} 的页面不再问我；提交表单、上传和下载仍会先问。`,
        description_en: `Viewing pages on ${host} in this routine will not ask again; submits, uploads, and downloads still ask first.`,
        details_zh: [`网站：${origin}`, '只在这个例行里', '只读浏览，不含提交、上传或下载'],
        details_en: [
          `Site: ${origin}`,
          'Only for this routine',
          'Read-only browsing; no submits, uploads, or downloads',
        ],
        risk_note_zh: '随时可在 设置 → 权限与凭据 收回。',
        risk_note_en: 'You can withdraw this anytime in Settings → Permissions & Credentials.',
        grant: AutonomyGrantSpecSchema.parse({
          kind: 'site',
          scope: { connector: 'browser', origin },
          constraints: { routine_id: ROUTINE_SETUP_PENDING_ROUTINE_ID },
        }),
        expires_at: null,
        max_actions: null,
      }),
    );
  }
  return offers.slice(0, 4);
}

export interface ApprovalOfferRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly risk_tier: RiskTier;
  readonly run_id: string;
  readonly routine_id?: string | undefined;
  readonly origin_channel?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly detail?: PermissionDetail | undefined;
}

function resolveRunOriginChannel(db: DatabaseSync, runId: string): string | null {
  try {
    const metaRow = db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(runId) as { value_json?: string } | undefined;
    if (!metaRow?.value_json) return null;
    const parsed = JSON.parse(metaRow.value_json) as Record<string, unknown>;
    return typeof parsed['origin_channel'] === 'string' && parsed['origin_channel']
      ? parsed['origin_channel']
      : null;
  } catch {
    return null;
  }
}

/**
 * Server-only offer generation for approval cards. Offers are derived from the stored
 * action tuple + authoritative run context; clients only ever submit an offer_id.
 */
export function buildApprovalAutonomyOffers(
  db: DatabaseSync,
  input: ApprovalOfferRequest,
): AutonomyOffer[] {
  const nowMs = input.nowMs ?? Date.now();
  if (input.risk_tier === 'high') return [];
  // Inbound-email-originated runs never propose standing autonomy grants (ADR-0100).
  const dbOriginChannel = resolveRunOriginChannel(db, input.run_id);
  const originChannel =
    input.origin_channel === 'inbound_email' || dbOriginChannel === 'inbound_email'
      ? 'inbound_email'
      : (input.origin_channel ?? dbOriginChannel);
  if (originChannel === 'inbound_email') return [];
  const connector = input.connector.trim().toLowerCase();
  const useCase = input.use_case.trim();
  const destination = input.destination.trim();
  const classification = classifyPermissionRequest({
    connector,
    use_case: useCase,
    destination,
    risk_tier: input.risk_tier,
    run_id: input.run_id,
    ...(input.routine_id ? { routine_id: input.routine_id } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
  });
  if (!classification.grants_allowed || classification.capability === 'own_workspace') return [];
  if (classification.capability === 'read_source') {
    return buildReadSourceOffers({
      connector,
      destination,
      runId: input.run_id,
      nowMs,
      ...(input.routine_id ? { routineId: input.routine_id } : {}),
    });
  }
  if (classification.capability === 'mcp_tool') {
    const serverId = (
      input.detail?.mcp_server_id ?? (connector.startsWith('mcp:') ? connector.slice(4) : '')
    )
      .trim()
      .toLowerCase();
    const toolName = (input.detail?.mcp_tool_name ?? useCase).trim();
    if (!serverId || !toolName || toolName.includes('*') || /\s/.test(toolName)) return [];
    const serverLabel = displayNameOrFallback(input.detail?.mcp_server_name ?? serverId, serverId);
    const toolLabel = displayNameOrFallback(toolName, toolName);
    const routineScoped = Boolean(input.routine_id);
    const offers: AutonomyOffer[] = [];
    if (routineScoped || (input.run_id && input.run_id !== 'browser')) {
      const scopedConstraints = routineScoped
        ? { routine_id: input.routine_id }
        : { task_id: input.run_id };
      offers.push(
        AutonomyOfferSchema.parse({
          offer_id: offerId(),
          kind: 'mcp_tool',
          title_zh: routineScoped
            ? `只在这个例行里自动运行 ${serverLabel} · ${toolLabel}`
            : `只在这次任务里自动运行 ${serverLabel} · ${toolLabel}`,
          title_en: routineScoped
            ? `Allow ${serverLabel} · ${toolLabel} only for this routine`
            : `Allow ${serverLabel} · ${toolLabel} only for this task`,
          description_zh: routineScoped
            ? `这个例行任务里调用「${serverLabel}」的 ${toolLabel} 不再问我；其他工具和高风险操作仍会先问。`
            : `这次任务里调用「${serverLabel}」的 ${toolLabel} 不再问我；任务结束就收回。`,
          description_en: routineScoped
            ? `Calling ${toolLabel} on ${serverLabel} in this routine will not ask again; other tools and high-risk actions still ask first.`
            : `Calling ${toolLabel} on ${serverLabel} in this task will not ask again; it is withdrawn when the task ends.`,
          details_zh: [
            `工具服务：${serverLabel}`,
            `仅限单个动作：${toolLabel}`,
            routineScoped ? '只在这个例行里生效' : '任务结束自动收回',
          ],
          details_en: [
            `Tool server: ${serverLabel}`,
            `Exact tool only: ${toolLabel}`,
            routineScoped ? 'Only for this routine' : 'Withdrawn when this task ends',
          ],
          risk_note_zh: '随时可在 设置 → 权限与凭据 收回；删除服务也会自动撤销。',
          risk_note_en:
            'Withdraw anytime in Settings → Permissions & Credentials; deleting the server also revokes it.',
          grant: AutonomyGrantSpecSchema.parse({
            kind: 'mcp_tool',
            scope: { connector: 'mcp', server_id: serverId, tool_name: toolName },
            constraints: scopedConstraints,
          }),
          expires_at: routineScoped
            ? new Date(nowMs + MCP_TOOL_STANDING_OFFER_TTL_MS).toISOString()
            : null,
          max_actions: routineScoped ? 200 : null,
        }),
      );
    }
    offers.push(
      AutonomyOfferSchema.parse({
        offer_id: offerId(),
        kind: 'mcp_tool',
        title_zh: `30 天内自动运行 ${serverLabel} · ${toolLabel}`,
        title_en: `Allow ${serverLabel} · ${toolLabel} for 30 days`,
        description_zh: `30 天内调用「${serverLabel}」的 ${toolLabel} 不再问我；其他工具和高风险操作仍会先问。`,
        description_en: `Calling ${toolLabel} on ${serverLabel} will not ask again for 30 days; other tools and high-risk actions still ask first.`,
        details_zh: [
          `工具服务：${serverLabel}`,
          `仅限单个动作：${toolLabel}`,
          '30 天后到期，可随时收回',
        ],
        details_en: [
          `Tool server: ${serverLabel}`,
          `Exact tool only: ${toolLabel}`,
          'Expires in 30 days; withdraw anytime',
        ],
        risk_note_zh: '随时可在 设置 → 权限与凭据 收回；修改或删除服务会自动撤销。',
        risk_note_en:
          'Withdraw anytime in Settings → Permissions & Credentials; editing or deleting the server revokes it.',
        grant: AutonomyGrantSpecSchema.parse({
          kind: 'mcp_tool',
          scope: { connector: 'mcp', server_id: serverId, tool_name: toolName },
          constraints: {},
        }),
        expires_at: new Date(nowMs + MCP_TOOL_STANDING_OFFER_TTL_MS).toISOString(),
        max_actions: null,
      }),
    );
    return offers;
  }
  if (classification.capability === 'email_recipient') {
    const detail = input.detail;
    if (!detail?.account_id) return [];
    const recipients = normalizeEmailRecipientList([
      detail.recipients,
      detail.to,
      detail.cc,
      detail.bcc,
    ]);
    if (recipients.length === 0) return [];
    return buildEmailRecipientOffers({
      accountId: detail.account_id,
      to: detail.to ?? recipients,
      cc: detail.cc ?? [],
      bcc: detail.bcc ?? [],
      recipients,
      externalRecipients: detail.external_recipients ?? [],
      runId: input.run_id,
      nowMs,
      ...(input.routine_id ? { routineId: input.routine_id } : {}),
    });
  }
  if (classification.capability === 'site') {
    const detail = input.detail;
    const effects = detail?.effects;
    if (!effects || effects.length === 0 || effects.includes('unknown')) return [];
    return buildSiteOffer({
      origin: detail?.origin ?? destination,
      effects,
      runId: input.run_id,
      nowMs,
      ...(input.routine_id ? { routineId: input.routine_id } : {}),
    });
  }
  if (useCase === 'worker_package_install') {
    // ADR-0086: task-workspace dependency installation is governed by the controlled package
    // registry and never creates approval offers or package_set grants.
    return [];
  }
  if (classification.capability === 'project') {
    if (input.detail?.runner_device_id && input.detail.workspace_path) {
      const runnerOffer = buildRunnerProjectOffer({
        db,
        runnerDeviceId: input.detail.runner_device_id,
        workspacePath: input.detail.workspace_path,
      });
      return runnerOffer ? [runnerOffer] : [];
    }
    const parsed = destination.startsWith('goal:')
      ? parseReversibleWriteGrantDestination(destination)
      : null;
    const goalId = input.detail?.goal_id ?? parsed?.goal_id ?? resolveRunGoalId(db, input.run_id);
    if (!goalId) return [];
    return [
      buildProjectOffer({
        goalId,
        goalTitle: resolveGoalTitle(db, goalId),
      }),
    ];
  }
  return [];
}

function resolveRunGoalId(db: DatabaseSync, runId: string): string | null {
  try {
    const run = db.prepare('SELECT goal_id FROM runs WHERE id = ?').get(runId) as
      { goal_id?: string | null } | undefined;
    if (typeof run?.goal_id === 'string' && run.goal_id) return run.goal_id;
    const meta = db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(runId) as { value_json?: string } | undefined;
    if (!meta?.value_json) return null;
    const parsed = JSON.parse(meta.value_json) as Record<string, unknown>;
    return typeof parsed['goal_id'] === 'string' && parsed['goal_id'] ? parsed['goal_id'] : null;
  } catch {
    return null;
  }
}

export type LegacyRememberMode = 'scope' | 'routine' | 'browser_session';

export interface LegacyRememberGrant {
  readonly spec: AutonomyGrantSpec;
  readonly expiresAt: string | null;
  readonly maxActions: number | null;
}

/**
 * Deterministic server-side compatibility mapping for old remember flags. It never accepts
 * client-supplied scope data; unsupported/high-risk combinations fail closed with an explicit
 * validation error rather than silently widening access.
 */
export function buildLegacyRememberGrant(
  db: DatabaseSync,
  approval: ApprovalRecord,
  mode: LegacyRememberMode,
  nowMs = Date.now(),
): LegacyRememberGrant {
  if (approval.risk_tier === 'high') {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'High-risk actions always require a fresh once confirmation',
    );
  }
  if (approval.run_id && resolveRunOriginChannel(db, approval.run_id) === 'inbound_email') {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Inbound-email-originated approvals always require a single-use confirmation and cannot create standing grants',
    );
  }
  const connector = approval.connector.trim().toLowerCase();
  const destination = approval.destination.trim();
  const useCase = approval.use_case.trim();
  const routineId = approval.run_id ? resolveRunRoutineId(db, approval.run_id) : null;

  if (mode === 'browser_session') {
    if (!approval.run_id || approval.run_id === 'browser' || routineBound(db, approval.run_id)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'remember_browser_session requires a benign browser click/type approval in a task run',
      );
    }
    if (connector !== 'browser' || (useCase !== 'browser_click' && useCase !== 'browser_type')) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'remember_browser_session requires a benign browser click/type approval in a task run',
      );
    }
    const origin = normalizeOrigin(destination, { assumeHttps: true });
    if (!origin) {
      throw new AiloraError('ERR_VALIDATION', 'Browser session grant requires an exact origin');
    }
    return {
      spec: AutonomyGrantSpecSchema.parse({
        kind: 'site',
        scope: { connector: 'browser', origin },
        constraints: {
          run_id: approval.run_id,
          legacy_action_class: useCase === 'browser_click' ? 'click' : 'type',
        },
      }),
      expiresAt: new Date(nowMs + SITE_RUN_OFFER_TTL_MS).toISOString(),
      maxActions: null,
    };
  }

  if (mode === 'routine') {
    if (!approval.run_id || !routineId) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'remember_for_routine requires a scheduled routine run',
      );
    }
    if (
      useCase === 'worker_web_fetch' ||
      useCase === 'worker_web_search' ||
      useCase === 'interaction_web_read'
    ) {
      const readConnector = normalizeReadConnector(connector);
      const readDestination = readConnector
        ? normalizeReadDestination(connector, destination)
        : null;
      if (readConnector && readDestination) {
        return {
          spec: AutonomyGrantSpecSchema.parse({
            kind: 'read_source',
            scope: { connector: readConnector, destinations: [readDestination] },
            constraints: { routine_id: routineId },
          }),
          expiresAt: new Date(nowMs + ROUTINE_READ_OFFER_TTL_MS).toISOString(),
          maxActions: 200,
        };
      }
    }
    if (connector === 'browser' && (useCase === 'browser_click' || useCase === 'browser_type')) {
      const origin = normalizeOrigin(destination, { assumeHttps: true });
      if (origin) {
        return {
          spec: AutonomyGrantSpecSchema.parse({
            kind: 'site',
            scope: { connector: 'browser', origin },
            constraints: {
              routine_id: routineId,
              legacy_action_class: useCase === 'browser_click' ? 'click' : 'type',
            },
          }),
          expiresAt: new Date(nowMs + ROUTINE_READ_OFFER_TTL_MS).toISOString(),
          maxActions: 200,
        };
      }
    }
    throw new AiloraError(
      'ERR_VALIDATION',
      'This action cannot be delegated to an unattended routine',
    );
  }

  // mode === 'scope' (legacy long-lived allowlist behavior mapped to typed grants)
  if (
    useCase === 'worker_web_fetch' ||
    useCase === 'worker_web_search' ||
    useCase === 'interaction_web_read'
  ) {
    const readConnector = normalizeReadConnector(connector);
    const readDestination = readConnector ? normalizeReadDestination(connector, destination) : null;
    if (!readConnector || !readDestination) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid read source destination');
    }
    return {
      spec: AutonomyGrantSpecSchema.parse({
        kind: 'read_source',
        scope: { connector: readConnector, destinations: [readDestination] },
        constraints: {},
      }),
      expiresAt: null,
      maxActions: null,
    };
  }
  if (connector === 'sandbox' && destination.startsWith('goal:')) {
    const parsed = parseReversibleWriteGrantDestination(destination);
    if (parsed) {
      const target = createGoalReversibleWriteTargetResolver(db).resolve({
        connector,
        destination,
        use_case: useCase,
      });
      if (!target) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Goal project handover requires an active canonical Goal workspace target',
        );
      }
      return {
        spec: AutonomyGrantSpecSchema.parse({
          kind: 'project',
          scope: {
            target_kind: 'goal_workspace',
            goal_id: parsed.goal_id,
            // Legacy remember_scope was approved for one exact target path; never widen it to
            // the whole Goal workspace.
            base_rel_path: target.relative_path,
          },
          constraints: {},
        }),
        expiresAt: null,
        maxActions: null,
      };
    }
  }
  throw new AiloraError(
    'ERR_APPROVAL_HIGH_RISK_SCOPE',
    'This action cannot be remembered as a long-lived grant',
  );
}

function routineBound(db: DatabaseSync, runId: string): boolean {
  return Boolean(resolveRunRoutineId(db, runId));
}

function resolveRunRoutineId(db: DatabaseSync, runId: string): string | null {
  try {
    const meta = db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(runId) as { value_json?: string } | undefined;
    if (!meta?.value_json) return null;
    const parsed = JSON.parse(meta.value_json) as { routine_id?: unknown };
    return typeof parsed.routine_id === 'string' && parsed.routine_id ? parsed.routine_id : null;
  } catch {
    return null;
  }
}

export function findOfferById(
  offers: readonly AutonomyOffer[] | undefined,
  offerIdValue: string,
): AutonomyOffer | null {
  if (!offers) return null;
  return offers.find((offer) => offer.offer_id === offerIdValue) ?? null;
}
