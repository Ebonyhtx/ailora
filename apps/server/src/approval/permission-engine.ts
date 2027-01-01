import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  isApprovalGrantActiveForRequest,
  parseReversibleWriteGrantDestination,
  type ApprovalRecord,
  type ApprovalScope,
  type AutonomyGrant,
  type RiskTier,
} from '@ailora/protocol';
import { withImmediateTx } from '../db/index.js';
import { AutonomyGrantStore, recordPermissionDeniedAudit } from './autonomy-grants.js';
import {
  classifyPermissionRequest,
  isGrantCapability,
  parsePackageInstallIdentityParts,
  type PermissionDetail,
  type PermissionRequest,
} from './capability-boundaries.js';
import { CheckpointStore, type SpendActionFacts } from './checkpoints.js';
import type { ApprovalGate } from './gate.js';
import type { PreapprovalStore } from './preapproval.js';
import {
  normalizeSpendFacts,
  spendCheckpointRequiredError,
  spendPaymentExpiredError,
  type SpendPaymentContext,
} from './spend-gate.js';

export type AuthorizedActionSource =
  | {
      readonly mode: 'approval';
      readonly approval: ApprovalRecord;
      readonly spend_checkpoint_id?: string | undefined;
      readonly deferred?: boolean | undefined;
    }
  | {
      readonly mode: 'autonomy_grant';
      readonly grant: AutonomyGrant;
      readonly deferred?: boolean | undefined;
    }
  | { readonly mode: 'own_workspace'; readonly action_key: string }
  | {
      readonly mode: 'policy_allow';
      readonly policy: string;
      readonly action_key: string;
      readonly reason_code?: string | undefined;
      readonly deferred?: boolean | undefined;
    };

export interface PermissionDecision {
  readonly outcome: 'allow' | 'ask_user' | 'deny';
  readonly reason_code: string;
  readonly policy: string;
  readonly source?: AuthorizedActionSource | undefined;
  readonly grant_id?: string | undefined;
  readonly error?: AiloraError | undefined;
  readonly agent_feedback?: string | undefined;
  readonly user_summary?: string | undefined;
}

export interface PermissionEngineOptions {
  readonly approvalGate: ApprovalGate;
  /** Payment-only range pre-approvals remain owned by the browser payment flow. */
  readonly preapprovalStore?: PreapprovalStore | undefined;
}

interface RunContext {
  readonly goalId: string | null;
  readonly routineId: string | null;
  readonly runStatus: string | null;
  readonly originChannel: string | null;
}

function readRunContext(db: DatabaseSync, runId: string, explicitRoutineId?: string): RunContext {
  let goalId: string | null = null;
  let routineId: string | null = explicitRoutineId ?? null;
  let runStatus: string | null = null;
  let originChannel: string | null = null;
  try {
    const run = db.prepare('SELECT status, goal_id FROM runs WHERE id = ?').get(runId) as
      { status?: string; goal_id?: string | null } | undefined;
    if (run) {
      runStatus = typeof run.status === 'string' ? run.status : null;
      if (typeof run.goal_id === 'string' && run.goal_id) goalId = run.goal_id;
    }
  } catch {
    // Harness databases may not contain a run row; matching remains constrained by explicit ids.
  }
  try {
    const metaRow = db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(runId) as { value_json?: string } | undefined;
    if (metaRow?.value_json) {
      const meta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      if (!goalId && typeof meta['goal_id'] === 'string' && meta['goal_id']) {
        goalId = meta['goal_id'];
      }
      if (!routineId && typeof meta['routine_id'] === 'string' && meta['routine_id']) {
        routineId = meta['routine_id'];
      }
      if (typeof meta['origin_channel'] === 'string' && meta['origin_channel']) {
        originChannel = meta['origin_channel'];
      }
    }
  } catch {
    // Malformed task metadata fails closed (no inferred context).
  }
  return { goalId, routineId, runStatus, originChannel };
}

export class PermissionEngine {
  constructor(private readonly options: PermissionEngineOptions) {}

  getDatabase(): DatabaseSync {
    return this.options.approvalGate.getDatabase();
  }

  evaluate(request: PermissionRequest): PermissionDecision {
    const db = this.getDatabase();
    const nowMs = request.nowMs ?? Date.now();
    const actor = request.actor ?? 'system:permission-engine';
    const connector = request.connector.trim().toLowerCase();
    const useCase = request.use_case.trim();
    const destination = request.destination.trim();
    const initialClassification = classifyPermissionRequest({
      ...request,
      connector,
      use_case: useCase,
      destination,
      risk_tier: request.risk_tier ?? 'medium',
    });
    const spendLike =
      initialClassification.capability === 'protected_spend' || request.spend !== undefined;
    const riskTier: RiskTier = spendLike ? 'high' : (request.risk_tier ?? 'medium');
    const classification = classifyPermissionRequest({
      ...request,
      connector,
      use_case: useCase,
      destination,
      risk_tier: riskTier,
    });
    const impactSummary =
      request.impact_summary?.trim() || `${connector} → ${destination} (${useCase})`;
    const runContext = readRunContext(db, request.run_id, request.routine_id);
    const effectiveRoutineId = request.routine_id ?? runContext.routineId ?? undefined;
    const effectiveOriginChannel =
      request.origin_channel === 'inbound_email' || runContext.originChannel === 'inbound_email'
        ? 'inbound_email'
        : (request.origin_channel ?? runContext.originChannel ?? undefined);
    // Inbound-email-originated runs cannot auto-execute ANY standing autonomy grant (email,
    // MCP tool, browser site, project/local runner, or read source); every action requires
    // explicit in-app `once` confirmation (ADR-0100 + docs/core/03-security-privacy.md).
    const inboundEmailBlocksStandingGrants = effectiveOriginChannel === 'inbound_email';
    const dryRun = request.dry_run === true;
    // Deferred consumption is a caller contract ("finalize after the external action succeeds"),
    // independent of capability classification: unclassified effects (for example an extension
    // tab click whose structured effect cannot be observed) still use once approvals, and must
    // not burn them before the dispatch outcome is known.
    const deferConsumption = request.defer_consumption === true;
    const gate = this.options.approvalGate;
    const runnerPermissionBinding = request.detail?.runner_permission_request_id
      ? { runner_permission_request_id: request.detail.runner_permission_request_id }
      : {};
    const paymentContext: SpendPaymentContext = {
      connector: request.connector,
      destination,
      use_case: useCase,
      impact_summary: impactSummary,
      ...(request.script_preview ? { script_preview: request.script_preview } : {}),
    };

    // 1. Protected spend boundary: always a fresh once confirmation tied to a spend checkpoint.
    let spendCheckpointId: string | undefined;
    if (spendLike) {
      const facts = normalizeSpendFacts(request.spend, destination);
      const store = new CheckpointStore(db);
      const resolution = store.resolveSpendAction({
        runId: request.run_id,
        facts,
        expectedTuple: {
          connector: request.connector,
          destination,
          use_case: useCase,
        },
        nowMs,
      });
      if (resolution.status === 'missing') {
        return {
          outcome: 'ask_user',
          reason_code: 'spend_checkpoint_required',
          policy: 'protected_payment',
          error: spendCheckpointRequiredError({ facts, context: paymentContext }),
        };
      }
      if (resolution.status === 'payment_expired') {
        return {
          outcome: 'ask_user',
          reason_code: 'payment_confirmation_expired',
          policy: 'protected_payment',
          error: spendPaymentExpiredError({ resolution, context: paymentContext }),
        };
      }
      if (resolution.status === 'payment_pending') {
        return {
          outcome: 'ask_user',
          reason_code: 'payment_confirmation_pending',
          policy: 'protected_payment',
          error: new AiloraError(
            'ERR_APPROVAL_REQUIRED',
            'The payment confirmation for this spend checkpoint is still pending',
            {
              details: {
                approval_pending: true,
                existing_approval_id: resolution.approvalId,
                approval_request: {
                  ...resolution.paymentRequest,
                  allowed_scopes: ['once'],
                },
              },
            },
          ),
        };
      }
      if (resolution.status === 'approved_with_payment') {
        if (dryRun) {
          if (request.approval_id && request.approval_id !== resolution.approvalId) {
            return {
              outcome: 'ask_user',
              reason_code: 'approval_mismatch',
              policy: 'protected_payment',
              error: new AiloraError(
                'ERR_APPROVAL_MISMATCH',
                'The supplied approval id is not bound to this spend checkpoint',
              ),
            };
          }
          const approval = gate.getById(resolution.approvalId);
          if (
            approval &&
            approval.risk_tier === 'high' &&
            isApprovalGrantActiveForRequest(approval, {
              connector: request.connector,
              destination,
              use_case: useCase,
              run_id: request.run_id,
              nowMs,
            })
          ) {
            return {
              outcome: 'allow',
              reason_code: 'approval_once',
              policy: 'protected_payment',
              source: {
                mode: 'approval',
                approval,
                spend_checkpoint_id: resolution.checkpoint.id,
              },
            };
          }
          return {
            outcome: 'ask_user',
            reason_code: 'approval_invalid',
            policy: 'protected_payment',
            error: new AiloraError(
              'ERR_APPROVAL_REQUIRED',
              'The payment approval is no longer active for this spend checkpoint',
            ),
          };
        }
        if (request.approval_id && request.approval_id !== resolution.approvalId) {
          return {
            outcome: 'ask_user',
            reason_code: 'approval_mismatch',
            policy: 'protected_payment',
            error: new AiloraError(
              'ERR_APPROVAL_MISMATCH',
              'The supplied approval id is not bound to this spend checkpoint',
            ),
          };
        }
        const approval = withImmediateTx(db, () => {
          const consumed = gate.verifyAndConsumeGrant(resolution.approvalId, {
            connector: request.connector,
            destination,
            use_case: useCase,
            run_id: request.run_id,
            risk_tier: 'high',
            actor,
            nowMs,
          });
          store.markConsumed(resolution.checkpoint.id, {
            actor,
            approvalId: consumed.id,
            nowMs,
          });
          return consumed;
        });
        return {
          outcome: 'allow',
          reason_code: 'approval_once',
          policy: 'protected_payment',
          source: {
            mode: 'approval',
            approval,
            spend_checkpoint_id: resolution.checkpoint.id,
          },
        };
      }
      spendCheckpointId = resolution.checkpoint.id;
    }

    // 2. Reversible work inside the run's own sandbox workspace is default-allowed
    // (including ADR-0086 task-workspace dependency installation with a validated manifest),
    // except on inbound_email runs where shell/build execution always requires in-app once confirmation.
    if (classification.capability === 'own_workspace' && !inboundEmailBlocksStandingGrants) {
      const actionKey = `own_workspace:${useCase}:${request.run_id}`;
      const reasonCode =
        classification.reason_code === 'task_workspace_package_registry'
          ? 'task_workspace_package_registry'
          : 'own_workspace_reversible';
      const packageParts =
        reasonCode === 'task_workspace_package_registry'
          ? parsePackageInstallIdentityParts(request.detail?.package_identity)
          : null;
      if (!dryRun) {
        new AutonomyGrantStore(db).recordPermissionAudit({
          runId: request.run_id,
          actor,
          reasonCode,
          policy: 'own_workspace',
          connector,
          useCase,
          destination,
          ...(reasonCode === 'task_workspace_package_registry' && request.detail?.package_identity
            ? {
                extraMetadata: {
                  package_identity: request.detail.package_identity,
                  ...(packageParts
                    ? {
                        package_manager: packageParts.manager,
                        package_digest: packageParts.digest,
                      }
                    : {}),
                },
              }
            : {}),
          nowMs,
        });
      }
      return {
        outcome: 'allow',
        reason_code: reasonCode,
        policy: 'own_workspace',
        source: { mode: 'own_workspace', action_key: actionKey },
      };
    }

    // 3. Match the unified autonomy ledger (never protected/unknown capabilities, and never
    // auto-execute any standing grant on runs originating from inbound email).
    if (
      classification.grants_allowed &&
      isGrantCapability(classification.capability) &&
      riskTier !== 'high' &&
      (request.permission_mode ?? 'auto') !== 'ask' &&
      !request.approval_id &&
      !inboundEmailBlocksStandingGrants
    ) {
      const grantCapability = classification.capability;
      // ADR-0084: runner-workspace targets are structurally separate from Goal workspace
      // targets. Never attach the run's Goal binding/path context to a runner request, or a
      // Goal project grant could match a runner permission request in a Goal-bound run.
      const runnerTarget = Boolean(
        request.detail?.runner_device_id ||
        request.detail?.workspace_path ||
        useCase === 'runner_file_read' ||
        useCase === 'runner_file_write' ||
        useCase === 'runner_command',
      );
      const parsedDestination = destination.startsWith('goal:')
        ? parseReversibleWriteGrantDestination(destination)
        : null;
      const goalId = runnerTarget
        ? null
        : (request.detail?.goal_id ?? runContext.goalId ?? parsedDestination?.goal_id);
      const relativePath = request.detail?.relative_path ?? parsedDestination?.relative_path;
      const detail: PermissionDetail = {
        ...request.detail,
        ...(goalId ? { goal_id: goalId } : {}),
        ...(relativePath ? { relative_path: relativePath } : {}),
        ...(classification.capability === 'site'
          ? {
              origin: request.detail?.origin ?? destination,
              action_class:
                request.detail?.action_class ??
                (useCase === 'browser_click'
                  ? 'click'
                  : useCase === 'browser_type'
                    ? 'type'
                    : undefined),
            }
          : {}),
      };
      const grantStore = new AutonomyGrantStore(db);
      const grantContext = {
        capability: grantCapability,
        connector,
        use_case: useCase,
        destination,
        run_id: request.run_id,
        routine_id: effectiveRoutineId,
        task_id: request.task_id ?? request.run_id,
        detail,
        nowMs,
      };
      const grant =
        dryRun || deferConsumption
          ? grantStore.findMatch(grantContext)
          : grantStore.consumeMatch(grantContext, actor);
      if (grant) {
        if (!dryRun && !deferConsumption) {
          // A grant satisfied this action; retire any matching active once-approval so the
          // same single-use authorization cannot later allow a second action after a revoke.
          this.retireMatchingActiveApproval({ request, actor, riskTier, nowMs });
        }
        return {
          outcome: 'allow',
          reason_code: 'autonomy_grant',
          policy: 'autonomy_grant',
          grant_id: grant.id,
          source: {
            mode: 'autonomy_grant',
            grant,
            ...(deferConsumption ? { deferred: true } : {}),
          },
        };
      }
      if (
        classification.capability === 'email_recipient' &&
        request.detail?.account_id &&
        !request.approval_id
      ) {
        const applicable = grantStore.findApplicableEmailGrants(
          grantContext,
          request.detail.account_id,
        );
        if (applicable.length > 0) {
          const agentFeedback =
            'The recipients or content limits are outside the handed-over email scope. Do not send to different or additional recipients; report this to the user instead.';
          const userSummary = '这次发信超出了已经托付的范围，已经拦下。';
          if (!dryRun) {
            recordPermissionDeniedAudit(db, {
              actor,
              runId: request.run_id,
              connector,
              useCase,
              destination,
              reasonCode: 'email_recipient_out_of_scope',
              policy: 'autonomy_grant_scope',
              grantId: applicable[0]?.id,
              routineId: effectiveRoutineId,
              taskId: request.task_id ?? request.run_id,
              metadata: {
                ...(request.audit_metadata ?? {}),
                account_id: request.detail.account_id,
              },
              nowMs,
            });
          }
          return {
            outcome: 'deny',
            reason_code: 'email_recipient_out_of_scope',
            policy: 'autonomy_grant_scope',
            grant_id: applicable[0]?.id,
            agent_feedback: agentFeedback,
            user_summary: userSummary,
            error: new AiloraError(
              'ERR_POLICY_DENIED',
              'Email action is outside the handed-over recipient scope',
              {
                details: {
                  reason_code: 'email_recipient_out_of_scope',
                  agent_feedback: agentFeedback,
                  user_summary: userSummary,
                  ...(dryRun ? {} : { audited: true }),
                },
              },
            ),
          };
        }
      }
      if (classification.capability === 'project') {
        const projectDenial = grantStore.findProjectScopeDenial(grantContext, {
          runGoalId: runContext.goalId,
        });
        if (projectDenial) {
          if (!dryRun) {
            recordPermissionDeniedAudit(db, {
              actor,
              runId: request.run_id,
              connector,
              useCase,
              destination,
              reasonCode: projectDenial.reason_code,
              policy: 'autonomy_grant_scope',
              grantId: projectDenial.grant_id,
              routineId: effectiveRoutineId,
              taskId: request.task_id ?? request.run_id,
              metadata: {
                ...(request.audit_metadata ?? {}),
                ...(detail.goal_id ? { goal_id: detail.goal_id } : {}),
                ...(detail.relative_path ? { relative_path: detail.relative_path } : {}),
                ...(detail.required_paths ? { required_paths: detail.required_paths } : {}),
                ...(detail.runner_device_id ? { runner_device_id: detail.runner_device_id } : {}),
                ...(detail.workspace_path ? { workspace_path: detail.workspace_path } : {}),
              },
              nowMs,
            });
          }
          return {
            outcome: 'deny',
            reason_code: projectDenial.reason_code,
            policy: 'autonomy_grant_scope',
            grant_id: projectDenial.grant_id,
            agent_feedback: projectDenial.agent_feedback,
            user_summary: projectDenial.user_summary,
            error: new AiloraError('ERR_POLICY_DENIED', projectDenial.message, {
              details: {
                reason_code: projectDenial.reason_code,
                grant_id: projectDenial.grant_id,
                agent_feedback: projectDenial.agent_feedback,
                user_summary: projectDenial.user_summary,
                ...(dryRun ? {} : { audited: true }),
              },
            }),
          };
        }
      }
    }

    // 4. Policy fallbacks:
    // - `read_source` under `web_fetch_policy === 'auto'`
    // - clean unauthenticated `server-headless` read-only browsing under `web_fetch_policy === 'auto'`
    // - host-verified connected local Chrome companion browsing & non-red-line UI interactions
    //   inside the `Ailora` Tab Group (`extension_tab_read_only` for read-only actions,
    //   `extension_tab_companion` for non-red-line click/type per ADR-0108/ADR-0109/ADR-0112).
    // Protected spend/red-line use cases (`browser_purchase`, `browser_delete`, `browser_send`,
    // `browser_fill_credential`), red-line DOM effects (`form_submit`, `unsafe_http_method`,
    // `delete`, `external_send`, `password_field`), `riskTier === 'high'`, explicit `approval_id`,
    // `permission_mode === 'ask'`, and `inbound_email` tainted runs NEVER match Step 4.
    const isReadOnlyBrowserUseCase =
      useCase === 'browser_navigate' ||
      useCase === 'browser_snapshot' ||
      useCase === 'browser_scroll' ||
      useCase === 'browser_screenshot';
    const isCompanionInteractionUseCase = useCase === 'browser_click' || useCase === 'browser_type';
    const isDefaultReadSource =
      classification.capability === 'read_source' &&
      (request.permission_mode ?? 'auto') !== 'ask' &&
      request.detail?.allow_default_read === true;
    const isExtensionTabReadOnly =
      connector === 'browser' &&
      classification.capability === 'site' &&
      classification.reason_code === 'browser_site_read_only' &&
      isReadOnlyBrowserUseCase &&
      (request.permission_mode ?? 'auto') !== 'ask' &&
      request.detail?.extension_tab_granted === true;
    // ADR-0112 (BLOCK-1): Positive read-only effect classification ONLY — never a negative
    // deny-list. Missing, unknown, upload, download, form_submit, unsafe_http_method, delete,
    // external_send, and password_field effects all fail closed out of Step 4.
    const isExtensionTabCompanion =
      connector === 'browser' &&
      classification.capability === 'site' &&
      classification.reason_code === 'browser_site_read_only' &&
      isCompanionInteractionUseCase &&
      (request.permission_mode ?? 'auto') !== 'ask' &&
      request.detail?.extension_tab_granted === true;
    const isCleanCloudBrowserRead =
      classification.capability === 'site' &&
      classification.reason_code === 'browser_site_read_only' &&
      isReadOnlyBrowserUseCase &&
      (request.permission_mode ?? 'auto') !== 'ask' &&
      request.detail?.allow_default_read === true;
    if (
      (isDefaultReadSource ||
        isExtensionTabReadOnly ||
        isExtensionTabCompanion ||
        isCleanCloudBrowserRead) &&
      riskTier !== 'high' &&
      !request.approval_id &&
      !inboundEmailBlocksStandingGrants
    ) {
      const reasonCode = isExtensionTabCompanion
        ? 'extension_tab_companion'
        : isExtensionTabReadOnly
          ? 'extension_tab_read_only'
          : 'web_fetch_policy_auto';
      const policy = isExtensionTabCompanion
        ? 'extension_tab_companion'
        : isExtensionTabReadOnly
          ? 'extension_tab_grant'
          : 'web_fetch_policy';
      if (!dryRun && !deferConsumption) {
        new AutonomyGrantStore(db).recordPermissionAudit({
          runId: request.run_id,
          actor,
          reasonCode,
          policy,
          connector,
          useCase,
          destination,
          nowMs,
        });
        this.retireMatchingActiveApproval({ request, actor, riskTier, nowMs });
      }
      return {
        outcome: 'allow',
        reason_code: reasonCode,
        policy,
        source: {
          mode: 'policy_allow',
          policy,
          reason_code: reasonCode,
          action_key: `${policy}:${useCase}:${request.run_id}`,
          ...(deferConsumption ? { deferred: true } : {}),
        },
      };
    }

    // 5. Explicit active approval / resumed out-of-band decision.
    if (dryRun) {
      if (request.approval_id) {
        const approval = gate.getById(request.approval_id);
        if (
          approval &&
          isApprovalGrantActiveForRequest(approval, {
            connector: request.connector,
            destination: request.destination,
            use_case: request.use_case,
            run_id: request.run_id,
            nowMs,
          }) &&
          (riskTier !== 'high' || approval.risk_tier === 'high')
        ) {
          return {
            outcome: 'allow',
            reason_code: 'approval_once',
            policy: 'approval',
            source: { mode: 'approval', approval },
          };
        }
        return {
          outcome: 'ask_user',
          reason_code: 'approval_invalid',
          policy: 'approval',
          error: new AiloraError(
            'ERR_APPROVAL_MISMATCH',
            'The supplied approval id is not active for this exact action',
          ),
        };
      }
      const existing = gate.findActiveApprovalForRun({
        connector: request.connector,
        destination,
        use_case: useCase,
        run_id: request.run_id,
        ...runnerPermissionBinding,
        risk_tier: riskTier,
        nowMs,
      });
      if (existing) {
        return {
          outcome: 'allow',
          reason_code: 'approval_once',
          policy: 'approval',
          source: { mode: 'approval', approval: existing },
        };
      }
    } else if (request.approval_id) {
      if (deferConsumption) {
        try {
          const approval = gate.validateOnceApproval(request.approval_id, {
            connector: request.connector,
            destination: request.destination,
            use_case: request.use_case,
            run_id: request.run_id,
            ...runnerPermissionBinding,
            risk_tier: riskTier,
            actor,
            nowMs,
          });
          return {
            outcome: 'allow',
            reason_code: 'approval_once',
            policy: 'approval',
            source: { mode: 'approval', approval, deferred: true },
          };
        } catch (error) {
          if (error instanceof AiloraError) {
            return {
              outcome: 'ask_user',
              reason_code: 'approval_invalid',
              policy: 'approval',
              error,
            };
          }
          throw error;
        }
      }
      try {
        const approval = this.consumeApprovalForRequest({
          approvalId: request.approval_id,
          request,
          actor,
          riskTier,
          nowMs,
          spendCheckpointId,
        });
        return {
          outcome: 'allow',
          reason_code: 'approval_once',
          policy: 'approval',
          source: {
            mode: 'approval',
            approval,
            ...(spendCheckpointId ? { spend_checkpoint_id: spendCheckpointId } : {}),
          },
        };
      } catch (error) {
        if (error instanceof AiloraError) {
          return {
            outcome: 'ask_user',
            reason_code: 'approval_invalid',
            policy: 'approval',
            error,
          };
        }
        throw error;
      }
    }

    if (!dryRun) {
      const existing = gate.findActiveApprovalForRun({
        connector: request.connector,
        destination,
        use_case: useCase,
        run_id: request.run_id,
        ...runnerPermissionBinding,
        risk_tier: riskTier,
        nowMs,
      });
      if (existing) {
        if (deferConsumption) {
          return {
            outcome: 'allow',
            reason_code: 'approval_once',
            policy: 'approval',
            source: { mode: 'approval', approval: existing, deferred: true },
          };
        }
        const approval = this.consumeApprovalForRequest({
          approvalId: existing.id,
          request,
          actor,
          riskTier,
          nowMs,
          spendCheckpointId,
        });
        return {
          outcome: 'allow',
          reason_code: 'approval_once',
          policy: 'approval',
          source: {
            mode: 'approval',
            approval,
            ...(spendCheckpointId ? { spend_checkpoint_id: spendCheckpointId } : {}),
          },
        };
      }
    }

    // 6. Everything else asks explicitly; protected/unclassified capabilities never auto-allow.
    // Strip host-only transient evaluation flags (`extension_tab_granted`) before persisting or
    // emitting `approval_request.detail` so strict protocol schemas validate cleanly (ADR-0108).
    const persistedDetail = request.detail
      ? (() => {
          const rest = { ...request.detail };
          delete (rest as { extension_tab_granted?: unknown }).extension_tab_granted;
          return Object.keys(rest).length > 0 ? rest : undefined;
        })()
      : undefined;
    const allowedScopes: readonly ApprovalScope[] = ['once'];
    return {
      outcome: 'ask_user',
      reason_code: classification.reason_code,
      policy: classification.grants_allowed ? 'no_matching_grant' : 'protected_boundary',
      agent_feedback: classification.grants_allowed
        ? 'No matching handover scope covers this action; ask the user before continuing.'
        : 'This action requires the user to confirm it each time.',
      user_summary: `需要你确认：${impactSummary}`,
      error: new AiloraError(
        'ERR_APPROVAL_REQUIRED',
        `Approval is required for ${request.connector} action "${useCase}" to ${destination}`,
        {
          details: {
            approval_request: {
              connector: request.connector,
              destination,
              use_case: useCase,
              impact_summary: impactSummary,
              ...(request.script_preview ? { script_preview: request.script_preview } : {}),
              risk_tier: riskTier,
              allowed_scopes: [...allowedScopes],
              ...(persistedDetail ? { detail: persistedDetail } : {}),
            },
            ...(effectiveRoutineId ? { routine_id: effectiveRoutineId } : {}),
            ...(spendCheckpointId ? { spend_checkpoint_id: spendCheckpointId } : {}),
            request_nonce: randomUUID(),
          },
        },
      ),
    };
  }

  /**
   * Consumes the deferred authorization after the external action succeeds. Email sends and
   * browser site interactions use deferred consumption so a blocked or failed action never
   * burns a grant/approval; dry-run previews never reach this path.
   */
  finalizeDeferredAuthorization(input: {
    readonly source: AuthorizedActionSource;
    readonly request: PermissionRequest;
    readonly actor?: string | undefined;
    readonly nowMs?: number | undefined;
  }): {
    readonly consumed: boolean;
    readonly grant_id?: string | undefined;
    readonly approval_id?: string | undefined;
    readonly error?: AiloraError | undefined;
  } {
    const db = this.getDatabase();
    const actor = input.actor ?? 'system:permission-engine';
    const nowMs = input.nowMs ?? Date.now();
    const request = input.request;
    try {
      if (input.source.mode === 'autonomy_grant') {
        const grantStore = new AutonomyGrantStore(db);
        const runContext = readRunContext(db, request.run_id, request.routine_id);
        const effectiveRoutineId = request.routine_id ?? runContext.routineId ?? undefined;
        const connector = request.connector.trim().toLowerCase();
        const useCase = request.use_case.trim();
        const destination = request.destination.trim();
        const initialClassification = classifyPermissionRequest({
          ...request,
          connector,
          use_case: useCase,
          destination,
          risk_tier: request.risk_tier ?? 'medium',
        });
        const spendLike =
          initialClassification.capability === 'protected_spend' || request.spend !== undefined;
        const riskTier: RiskTier = spendLike ? 'high' : (request.risk_tier ?? 'medium');
        const classification = classifyPermissionRequest({
          ...request,
          connector,
          use_case: useCase,
          destination,
          risk_tier: riskTier,
        });
        if (!isGrantCapability(classification.capability)) {
          return {
            consumed: false,
            error: new AiloraError(
              'ERR_POLICY_DENIED',
              'Deferred authorization capability is not grant-backed',
            ),
          };
        }
        const consumed = grantStore.consumeMatch(
          {
            capability: classification.capability,
            connector,
            use_case: useCase,
            destination,
            run_id: request.run_id,
            routine_id: effectiveRoutineId,
            task_id: request.task_id ?? request.run_id,
            detail: request.detail,
            nowMs,
          },
          actor,
          input.source.grant.id,
        );
        if (!consumed) {
          return {
            consumed: false,
            error: new AiloraError(
              'ERR_POLICY_DENIED',
              'The matched autonomy grant is no longer active',
            ),
          };
        }
        // Match the non-deferred grant path: once a grant has satisfied the action, retire any
        // matching active once-approval so a later grant revoke cannot leave a dangling single-use
        // authorization behind.
        this.retireMatchingActiveApproval({ request, actor, riskTier, nowMs });
        return { consumed: true, grant_id: consumed.id };
      }
      if (input.source.mode === 'policy_allow') {
        const connector = request.connector.trim().toLowerCase();
        const useCase = request.use_case.trim();
        const destination = request.destination.trim();
        const riskTier: RiskTier = request.risk_tier ?? 'medium';
        const reasonCode =
          input.source.reason_code ??
          (input.source.policy === 'extension_tab_grant'
            ? 'extension_tab_read_only'
            : 'web_fetch_policy_auto');
        new AutonomyGrantStore(db).recordPermissionAudit({
          runId: request.run_id,
          actor,
          reasonCode,
          policy: input.source.policy,
          connector,
          useCase,
          destination,
          nowMs,
        });
        this.retireMatchingActiveApproval({ request, actor, riskTier, nowMs });
        return { consumed: true };
      }
      if (input.source.mode === 'approval') {
        const approval = this.consumeApprovalForRequest({
          approvalId: input.source.approval.id,
          request,
          actor,
          riskTier: request.risk_tier ?? 'medium',
          nowMs,
        });
        return { consumed: true, approval_id: approval.id };
      }
      return {
        consumed: false,
        error: new AiloraError('ERR_POLICY_DENIED', 'Unsupported deferred authorization source'),
      };
    } catch (error) {
      return {
        consumed: false,
        ...(error instanceof AiloraError ? { error } : {}),
      };
    }
  }

  private retireMatchingActiveApproval(input: {
    readonly request: PermissionRequest;
    readonly actor: string;
    readonly riskTier: RiskTier;
    readonly nowMs: number;
  }): void {
    const request = input.request;
    const matchingApproval = this.options.approvalGate.findActiveApprovalForRun({
      connector: request.connector,
      destination: request.destination.trim(),
      use_case: request.use_case.trim(),
      run_id: request.run_id,
      ...(request.detail?.runner_permission_request_id
        ? { runner_permission_request_id: request.detail.runner_permission_request_id }
        : {}),
      risk_tier: input.riskTier,
      nowMs: input.nowMs,
    });
    if (!matchingApproval) return;
    try {
      this.consumeApprovalForRequest({
        approvalId: matchingApproval.id,
        request,
        actor: input.actor,
        riskTier: input.riskTier,
        nowMs: input.nowMs,
      });
    } catch {
      // The grant remains the authorization source of record; a raced/expired approval
      // simply stays outside this allow path.
    }
  }

  private consumeApprovalForRequest(input: {
    readonly approvalId: string;
    readonly request: PermissionRequest;
    readonly actor: string;
    readonly riskTier: RiskTier;
    readonly nowMs: number;
    readonly spendCheckpointId?: string | undefined;
  }): ApprovalRecord {
    const { request, actor, riskTier, nowMs, spendCheckpointId } = input;
    const gate = this.options.approvalGate;
    const verify = (): ApprovalRecord =>
      gate.verifyAndConsumeGrant(input.approvalId, {
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        run_id: request.run_id,
        ...(request.detail?.runner_permission_request_id
          ? { runner_permission_request_id: request.detail.runner_permission_request_id }
          : {}),
        risk_tier: riskTier,
        actor,
        nowMs,
      });
    if (!spendCheckpointId) return verify();
    const store = new CheckpointStore(gate.getDatabase());
    return withImmediateTx(gate.getDatabase(), () => {
      const consumed = verify();
      store.markConsumed(spendCheckpointId, {
        actor,
        approvalId: consumed.id,
        nowMs,
      });
      return consumed;
    });
  }
}

export type { PermissionRequest, PermissionDetail, SpendActionFacts };
