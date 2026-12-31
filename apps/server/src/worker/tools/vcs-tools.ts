import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  AiloraError,
  TOOL_REGISTRY,
  WorkspaceSnapshotInputSchema,
  type WorkspaceSnapshotInput,
} from '@ailora/protocol';
import type { WorkerApprovalRequest } from '../adapter.js';
import { runUnifiedGitAction } from '../git-tool.js';
import { bumpWorkspaceVersion, sha256Hex } from '../run-state.js';
import { spillLargeToolOutput } from '../tool-contracts.js';
import {
  createWorkspaceSnapshot,
  diffWorkspaceSnapshot,
  restoreWorkspaceSnapshot,
} from '../workspace-snapshots.js';
import type { WorkerToolsContext } from './context.js';

export interface CreateVcsToolsOptions {
  readonly readOnly?: boolean | undefined;
}

export function createWorkspaceSnapshotTool(
  toolsCtx: WorkerToolsContext,
  options: CreateVcsToolsOptions = {},
): NonNullable<ToolSet[string]> {
  const { spec, ctx, state, localPolicyDenial, startStep, endStep } = toolsCtx;
  const isReadOnlyMode =
    options.readOnly === true ||
    spec.metadata?.['read_only'] === true ||
    spec.metadata?.['template'] === 'research';

  return tool({
    description:
      TOOL_REGISTRY['workspace_snapshot']?.description ??
      'Save, restore, or diff workspace snapshots (action=save|restore|diff).',
    inputSchema: WorkspaceSnapshotInputSchema,
    execute: async (rawInput: WorkspaceSnapshotInput) => {
      const input = WorkspaceSnapshotInputSchema.parse(rawInput);
      if (input.action === 'save') {
        const label = input.label ?? 'manual';
        const sid = startStep(
          '正在建立工作区快照',
          'worker.workspace_snapshot',
          '创建快照：' + label,
        );
        try {
          const snap = createWorkspaceSnapshot({
            db: ctx.db,
            dataDir: ctx.dataDir,
            workspaceSubdir: spec.workspaceSubdir,
            runId: spec.runId,
            label,
          });
          endStep(
            sid,
            '工作区快照：' + label,
            'worker.workspace_snapshot',
            true,
            '已记录 ' + snap.file_count + ' 个文件（' + snap.bytes + ' 字节）。',
            { snapshot_id: snap.id, file_count: snap.file_count },
            { action: 'save', label },
          );
          return {
            ok: true,
            action: 'save',
            snapshot_id: snap.id,
            label: snap.label,
            file_count: snap.file_count,
            bytes: snap.bytes,
            created_at: snap.created_at,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Snapshot failed';
          endStep(sid, '工作区快照失败', 'worker.workspace_snapshot', false, msg, {}, { label });
          return { ok: false, action: 'save', error: msg };
        }
      }

      if (input.action === 'restore') {
        const snapshotId = input.snapshot_id!;
        if (isReadOnlyMode) {
          return localPolicyDenial('workspace_snapshot', 'read_only_workspace', {
            metadata: { action: 'restore', snapshot_id: snapshotId },
          });
        }
        const sid = startStep(
          '正在恢复工作区快照',
          'worker.workspace_snapshot',
          '恢复快照：' + snapshotId,
        );
        try {
          const res = restoreWorkspaceSnapshot({
            db: ctx.db,
            dataDir: ctx.dataDir,
            workspaceSubdir: spec.workspaceSubdir,
            runId: spec.runId,
            snapshotId,
          });
          bumpWorkspaceVersion(ctx.db, spec.runId);
          state.writtenContentHashes.clear();
          endStep(
            sid,
            '恢复工作区快照',
            'worker.workspace_snapshot',
            true,
            '恢复了 ' +
              res.restored_files.length +
              ' 个文件，移除了 ' +
              res.removed_files.length +
              ' 个新增文件。',
            {
              snapshot_id: snapshotId,
              restored: res.restored_files.length,
              removed: res.removed_files.length,
            },
            { action: 'restore', snapshot_id: snapshotId },
          );
          return {
            ok: true,
            action: 'restore',
            snapshot_id: snapshotId,
            restored_files: res.restored_files,
            removed_files: res.removed_files,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Restore failed';
          endStep(
            sid,
            '恢复工作区快照失败',
            'worker.workspace_snapshot',
            false,
            msg,
            {},
            { action: 'restore', snapshot_id: snapshotId },
          );
          return { ok: false, action: 'restore', error: msg };
        }
      }

      const snapshotId = input.snapshot_id!;
      try {
        const diff = diffWorkspaceSnapshot({
          db: ctx.db,
          dataDir: ctx.dataDir,
          workspaceSubdir: spec.workspaceSubdir,
          runId: spec.runId,
          snapshotId,
        });
        return {
          ok: true,
          action: 'diff',
          snapshot_id: snapshotId,
          added: diff.added,
          removed: diff.removed,
          modified: diff.modified,
        };
      } catch (err) {
        return {
          ok: false,
          action: 'diff',
          error: err instanceof Error ? err.message : 'Diff failed',
        };
      }
    },
  });
}

export function createVcsTools(
  toolsCtx: WorkerToolsContext,
  options: CreateVcsToolsOptions = {},
): ToolSet {
  const {
    spec,
    ctx,
    workspaceDir,
    state,
    localPolicyDenial,
    toolIdemKey,
    cachedIdempotentResult,
    rememberIdempotentResult,
    startStep,
    endStep,
    suspendForApproval,
    policyDenialFromCaught,
  } = toolsCtx;
  const isReadOnlyMode =
    options.readOnly === true ||
    spec.metadata?.['read_only'] === true ||
    spec.metadata?.['template'] === 'research';

  return {
    github: tool({
      description:
        'Run GitHub repository operations through the typed host connector: create_branch, create_pull_request or push_files. High-risk writes always require an explicit github approval grant.',
      inputSchema: z.object({
        action: z.enum(['create_branch', 'create_pull_request', 'push_files']),
        owner: z.string().min(1).max(100),
        repo: z.string().min(1).max(100),
        credential_handle: z.string().min(1).max(200),
        approval_id: z.string().optional(),
        branch: z.string().max(200).optional(),
        from_branch: z.string().max(200).optional(),
        from_sha: z.string().max(40).optional(),
        base_branch: z.string().max(200).optional(),
        create_branch_if_missing: z.boolean().default(false),
        title: z.string().max(256).optional(),
        head: z.string().max(200).optional(),
        base: z.string().max(200).optional(),
        body: z.string().max(65_536).optional(),
        draft: z.boolean().default(false),
        message: z.string().max(2000).optional(),
        files: z
          .array(
            z.object({
              path: z.string().min(1).max(500),
              content: z.string().max(3_000_000),
              encoding: z.enum(['utf8', 'base64']).optional(),
            }),
          )
          .max(100)
          .optional(),
        delete_paths: z.array(z.string().min(1).max(500)).max(100).optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({
        action,
        owner,
        repo,
        credential_handle,
        approval_id,
        branch,
        from_branch,
        from_sha,
        base_branch,
        create_branch_if_missing,
        title,
        head,
        base,
        body,
        draft,
        message,
        files,
        delete_paths,
        idempotency_key,
      }) => {
        if (!ctx.githubConnector) {
          return {
            ok: false,
            unavailable: true,
            error: 'GitHub connector is not attached on this desk.',
          };
        }
        const idemKey = toolIdemKey('github', idempotency_key, {
          action,
          owner,
          repo,
          branch,
          head,
          base,
          title,
          message,
          files: (files ?? []).map((file) => ({
            path: file.path,
            encoding: file.encoding ?? 'utf8',
            content_hash: sha256Hex(file.content),
          })),
          delete_paths: delete_paths ?? [],
        });
        const replayed = cachedIdempotentResult(idemKey);
        if (replayed) return replayed;
        const sid = startStep(
          `GitHub：${action}`,
          'worker.github',
          `连接 GitHub 仓库 \`${owner}/${repo}\` 执行 \`${action}\`。`,
        );
        const common = {
          runId: spec.runId,
          owner,
          repo,
          credentialHandle: credential_handle,
          ...(approval_id ? { approvalId: approval_id } : {}),
          ...(ctx.routineId ? { routineId: ctx.routineId } : {}),
          ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
        };
        try {
          let result: Record<string, unknown>;
          if (action === 'create_branch') {
            if (!branch) return { ok: false, error: 'branch is required for create_branch.' };
            const created = await ctx.githubConnector.createBranch({
              ...common,
              branch,
              ...(from_branch ? { fromBranch: from_branch } : {}),
              ...(from_sha ? { fromSha: from_sha } : {}),
            });
            result = created as unknown as Record<string, unknown>;
          } else if (action === 'create_pull_request') {
            if (!title || !head || !base) {
              return {
                ok: false,
                error: 'title, head and base are required for create_pull_request.',
              };
            }
            const created = await ctx.githubConnector.createPullRequest({
              ...common,
              title,
              head,
              base,
              ...(body !== undefined ? { body } : {}),
              draft,
            });
            result = created as unknown as Record<string, unknown>;
          } else {
            if (!branch || !message) {
              return { ok: false, error: 'branch and message are required for push_files.' };
            }
            const pushed = await ctx.githubConnector.pushFiles({
              ...common,
              branch,
              message,
              ...(base_branch ? { baseBranch: base_branch } : {}),
              createBranchIfMissing: create_branch_if_missing,
              files: files ?? [],
              ...(delete_paths ? { deletePaths: delete_paths } : {}),
            });
            result = pushed as unknown as Record<string, unknown>;
          }
          endStep(
            sid,
            `GitHub：${action}`,
            'worker.github',
            true,
            `GitHub \`${action}\` 完成（${owner}/${repo}）。`,
            { action, owner, repo },
            { action, owner, repo },
          );
          rememberIdempotentResult(idemKey, 'github', result);
          return result;
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
            const approvalRequest = err.details?.['approval_request'];
            if (approvalRequest && typeof approvalRequest === 'object') {
              endStep(
                sid,
                `等待确认：GitHub ${action}`,
                'worker.github',
                false,
                '等待你确认后继续执行 GitHub 写入操作。',
                { approval_state: 'pending' },
                { action, owner, repo },
              );
              return suspendForApproval(approvalRequest as WorkerApprovalRequest);
            }
          }
          const msg = err instanceof Error ? err.message : 'GitHub operation failed';
          const policyDenial = policyDenialFromCaught('github', err, { action, owner, repo });
          endStep(
            sid,
            `GitHub：${action}`,
            'worker.github',
            false,
            policyDenial
              ? String(policyDenial['agent_feedback'] ?? policyDenial['error'] ?? '')
              : `GitHub 操作失败：${msg}`,
            { action, owner, repo },
            { action, owner, repo },
          );
          if (policyDenial) return policyDenial;
          return { ok: false, error: msg };
        }
      },
    }),

    git: tool({
      description:
        'Unified workspace git workflow: status, diff, init, add, commit, branch, checkout, merge, log, show, worktree. Runs inside the task workspace with safe argument validation and workspace-confined paths.',
      inputSchema: z.object({
        action: z.enum([
          'status',
          'diff',
          'init',
          'add',
          'commit',
          'branch',
          'checkout',
          'merge',
          'log',
          'show',
          'worktree',
        ]),
        path: z.string().min(1).max(240).optional(),
        paths: z.array(z.string().min(1).max(240)).min(1).max(100).optional(),
        message: z.string().min(1).max(2000).optional(),
        staged: z.boolean().default(false),
        branch: z.string().min(1).max(120).optional(),
        ref: z.string().min(1).max(120).optional(),
        limit: z.number().int().min(1).max(100).default(20),
        worktree_path: z.string().min(1).max(200).optional(),
        no_ff: z.boolean().default(false),
      }),
      execute: async (input) => {
        const { action, ...rest } = input;
        const isInboundEmailOrigin =
          ctx.originChannel === 'inbound_email' ||
          spec.metadata?.['origin_channel'] === 'inbound_email';
        if (isInboundEmailOrigin) {
          return {
            ok: false,
            action,
            error_code: 'ERR_POLICY_DENIED',
            error:
              'Inbound email runs cannot invoke the host git binary without an isolated Desk workflow.',
          };
        }
        const sid = startStep(
          '正在处理 Git：' + action,
          'worker.git',
          '在任务工作区内执行 git ' + action,
        );
        const result = await runUnifiedGitAction({
          workspaceDir,
          action,
          args: { ...rest },
        });
        const outputText = result.ok
          ? (result.stdout ?? '').trim()
          : (result.error ?? result.stderr ?? 'git failed');
        const budgeted = spillLargeToolOutput({
          dataDir: ctx.dataDir,
          runId: spec.runId,
          toolName: 'git',
          content: outputText || JSON.stringify(result.data ?? {}),
        });
        endStep(
          sid,
          'Git：' + action,
          'worker.git',
          result.ok,
          result.ok
            ? 'git ' + action + ' 完成。\n' + budgeted.text.slice(0, 1400)
            : 'git ' + action + ' 失败：' + outputText.slice(0, 500),
          { action, ...(result.data ? { data: result.data } : {}) },
          { action },
        );
        return {
          ...result,
          ...(result.stdout !== undefined ? { stdout: budgeted.text } : {}),
          ...(budgeted.workspaceRelPath ? { spill_path: budgeted.workspaceRelPath } : {}),
          spilled: budgeted.spilled,
        };
      },
    }),

    workspace_snapshot: createWorkspaceSnapshotTool(toolsCtx, options),

    workspace_checkpoint: tool({
      description:
        'Create a lightweight file-level checkpoint snapshot of the current task workspace (excluding .snapshots/node_modules/.git/tool-outputs).',
      inputSchema: z.object({
        label: z.string().min(1).max(80).default('manual'),
      }),
      execute: async ({ label }) => {
        const sid = startStep(
          '正在建立工作区快照',
          'worker.workspace_checkpoint',
          '创建快照：' + label,
        );
        try {
          const snap = createWorkspaceSnapshot({
            db: ctx.db,
            dataDir: ctx.dataDir,
            workspaceSubdir: spec.workspaceSubdir,
            runId: spec.runId,
            label,
          });
          endStep(
            sid,
            '工作区快照：' + label,
            'worker.workspace_checkpoint',
            true,
            '已记录 ' + snap.file_count + ' 个文件（' + snap.bytes + ' 字节）。',
            { snapshot_id: snap.id, file_count: snap.file_count },
            { label },
          );
          return {
            ok: true,
            snapshot_id: snap.id,
            label: snap.label,
            file_count: snap.file_count,
            bytes: snap.bytes,
            created_at: snap.created_at,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Snapshot failed';
          endStep(sid, '工作区快照失败', 'worker.workspace_checkpoint', false, msg, {}, { label });
          return { ok: false, error: msg };
        }
      },
    }),

    workspace_restore: tool({
      description:
        'Restore the task workspace to a previously created snapshot (removes files added after the snapshot and restores modified/removed files).',
      inputSchema: z.object({
        snapshot_id: z.string().min(1).max(80),
      }),
      execute: async ({ snapshot_id }) => {
        if (isReadOnlyMode) {
          return localPolicyDenial('workspace_restore', 'read_only_workspace', {
            metadata: { snapshot_id },
          });
        }
        const sid = startStep(
          '正在恢复工作区快照',
          'worker.workspace_restore',
          '恢复快照：' + snapshot_id,
        );
        try {
          const res = restoreWorkspaceSnapshot({
            db: ctx.db,
            dataDir: ctx.dataDir,
            workspaceSubdir: spec.workspaceSubdir,
            runId: spec.runId,
            snapshotId: snapshot_id,
          });
          bumpWorkspaceVersion(ctx.db, spec.runId);
          state.writtenContentHashes.clear();
          endStep(
            sid,
            '恢复工作区快照',
            'worker.workspace_restore',
            true,
            '恢复了 ' +
              res.restored_files.length +
              ' 个文件，移除了 ' +
              res.removed_files.length +
              ' 个新增文件。',
            { snapshot_id, restored: res.restored_files.length, removed: res.removed_files.length },
            { snapshot_id },
          );
          return {
            ok: true,
            snapshot_id,
            restored_files: res.restored_files,
            removed_files: res.removed_files,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Restore failed';
          endStep(
            sid,
            '恢复工作区快照失败',
            'worker.workspace_restore',
            false,
            msg,
            {},
            { snapshot_id },
          );
          return { ok: false, error: msg };
        }
      },
    }),

    workspace_diff: tool({
      description:
        'Compare the current task workspace against a saved snapshot and list added, removed and modified files.',
      inputSchema: z.object({
        snapshot_id: z.string().min(1).max(80),
      }),
      execute: async ({ snapshot_id }) => {
        try {
          const diff = diffWorkspaceSnapshot({
            db: ctx.db,
            dataDir: ctx.dataDir,
            workspaceSubdir: spec.workspaceSubdir,
            runId: spec.runId,
            snapshotId: snapshot_id,
          });
          return {
            ok: true,
            snapshot_id,
            added: diff.added,
            removed: diff.removed,
            modified: diff.modified,
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Diff failed' };
        }
      },
    }),
  };
}
