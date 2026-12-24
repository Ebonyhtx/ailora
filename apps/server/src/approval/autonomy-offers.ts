import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AutonomyGrantSpecSchema,
  AutonomyOfferSchema,
  normalizeOrigin,
  parseReversibleWriteGrantDestination,
  type ApprovalRecord,
  type AutonomyGrantSpec,
  type AutonomyOffer,
  type RiskTier,
} from '@ailora/protocol';
import {
  classifyPermissionRequest,
  normalizeReadConnector,
  normalizeReadDestination,
  type PermissionDetail,
} from './capability-boundaries.js';
import { createGoalReversibleWriteTargetResolver } from './reversible-write-grants.js';

const SITE_RUN_OFFER_TTL_MS = 24 * 60 * 60 * 1000;
const ROUTINE_READ_OFFER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PACKAGE_IDENTITY_RE = /^package:[a-z0-9.+-]+:[A-Za-z0-9._-]+@[0-9a-f]{16,64}$/;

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

export function buildProjectOffer(input: {
  readonly goalId: string;
  readonly goalTitle?: string | null | undefined;
  readonly baseRelPath?: string | undefined;
  readonly packageIdentity?: string | undefined;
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
    constraints: {
      ...(input.packageIdentity && PACKAGE_IDENTITY_RE.test(input.packageIdentity)
        ? { package_identity: input.packageIdentity }
        : {}),
    },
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

function buildPackageOffer(input: {
  readonly packageIdentity: string;
  readonly projectKey: string;
}): AutonomyOffer[] {
  if (!PACKAGE_IDENTITY_RE.test(input.packageIdentity.trim())) return [];
  const spec = AutonomyGrantSpecSchema.parse({
    kind: 'package_set',
    scope: {
      project_key: input.projectKey,
      package_identity: input.packageIdentity.trim(),
    },
    constraints: {},
  });
  return [
    AutonomyOfferSchema.parse({
      offer_id: offerId(),
      kind: 'package_set',
      title_zh: '安装这个项目声明的依赖',
      title_en: 'Install dependencies declared by this project',
      description_zh: '以后安装这组声明的依赖不再问我；依赖清单变化后会重新问。',
      description_en:
        'Installing this exact declared dependency set will not ask again; changed manifests ask first.',
      details_zh: ['只允许当前清单里声明的依赖', '依赖清单或锁文件变化后会重新问'],
      details_en: [
        'Allows only dependencies declared by the current manifest',
        'Changed manifests or lockfiles ask first',
      ],
      grant: spec,
      expires_at: null,
      max_actions: null,
    }),
  ];
}

function buildSiteOffer(input: {
  readonly origin: string;
  readonly actionClass: 'click' | 'type';
  readonly runId: string;
  readonly nowMs: number;
  readonly routineId?: string | undefined;
}): AutonomyOffer[] {
  const origin = normalizeOrigin(input.origin, { assumeHttps: true });
  if (!origin) return [];
  const host = hostLabel(origin);
  if (input.routineId) {
    const spec = AutonomyGrantSpecSchema.parse({
      kind: 'site',
      scope: { connector: 'browser', origin },
      constraints: {
        routine_id: input.routineId,
        legacy_action_class: input.actionClass,
      },
    });
    return [
      AutonomyOfferSchema.parse({
        offer_id: offerId(),
        kind: 'site',
        title_zh: `只在这个例行里操作 ${host}`,
        title_en: `Use ${host} only for this routine`,
        description_zh: `这个例行任务里在 ${host} 继续点击或输入不再问我；最多 24 小时，到期或收回后重新询问。`,
        description_en: `Clicks and typing on ${host} in this routine will not ask again; it asks again after 24 hours or when you withdraw it.`,
        details_zh: [`网站：${origin}`, '只限这个例行', '最多 24 小时'],
        details_en: [`Site: ${origin}`, 'Only for this routine', 'Up to 24 hours'],
        risk_note_zh: '付款、删除、发送和凭据填充仍会先问你。',
        risk_note_en: 'Payments, deletion, sending, and credentials still ask first.',
        grant: spec,
        expires_at: new Date(input.nowMs + SITE_RUN_OFFER_TTL_MS).toISOString(),
        max_actions: null,
      }),
    ];
  }
  const spec = AutonomyGrantSpecSchema.parse({
    kind: 'site',
    scope: { connector: 'browser', origin },
    constraints: {
      run_id: input.runId,
      legacy_action_class: input.actionClass,
    },
  });
  return [
    AutonomyOfferSchema.parse({
      offer_id: offerId(),
      kind: 'site',
      title_zh: `只在这个任务里操作 ${host}`,
      title_en: `Use ${host} only for this task`,
      description_zh: `这次任务里在 ${host} 继续点击或输入不再问我；任务结束就收回。`,
      description_en: `Clicks and typing on ${host} for this run will not ask again; withdrawn when the task ends.`,
      details_zh: [`网站：${origin}`, '只限这次任务', '最多 24 小时'],
      details_en: [`Site: ${origin}`, 'Only for this run', 'Up to 24 hours'],
      risk_note_zh: '付款、删除、发送和凭据填充仍会先问你。',
      risk_note_en: 'Payments, deletion, sending, and credentials still ask first.',
      grant: spec,
      expires_at: new Date(input.nowMs + SITE_RUN_OFFER_TTL_MS).toISOString(),
      max_actions: null,
    }),
  ];
}

export interface ApprovalOfferRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly risk_tier: RiskTier;
  readonly run_id: string;
  readonly routine_id?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly detail?: PermissionDetail | undefined;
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
  if (classification.capability === 'site') {
    const actionClass =
      useCase === 'browser_click'
        ? 'click'
        : useCase === 'browser_type'
          ? 'type'
          : input.detail?.action_class;
    if (!actionClass) return [];
    return buildSiteOffer({
      origin: input.detail?.origin ?? destination,
      actionClass,
      runId: input.run_id,
      nowMs,
      routineId: input.routine_id,
    });
  }
  if (useCase === 'worker_package_install') {
    const goalId = input.detail?.goal_id ?? resolveRunGoalId(db, input.run_id);
    if (goalId) {
      return [
        buildProjectOffer({
          goalId,
          goalTitle: resolveGoalTitle(db, goalId),
          ...(input.detail?.package_identity
            ? { packageIdentity: input.detail.package_identity }
            : {}),
        }),
      ];
    }
    if (input.detail?.package_identity) {
      return buildPackageOffer({
        packageIdentity: input.detail.package_identity,
        projectKey: input.detail.project_key ?? '',
      });
    }
    return [];
  }
  if (classification.capability === 'project') {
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
  if (useCase === 'worker_package_install' && PACKAGE_IDENTITY_RE.test(destination)) {
    return {
      spec: AutonomyGrantSpecSchema.parse({
        kind: 'package_set',
        scope: { project_key: '', package_identity: destination },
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
