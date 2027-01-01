import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR,
  SANDBOX_SKILLS_ENV_VAR,
  SANDBOX_SKILLS_MOUNT_ROOT,
  wrapUntrustedExternalContent,
} from '@ailora/protocol';
import { terminateActiveSandboxJobsForRun } from '../sandbox-jobs.js';
import { readSkillForWorker, saveSkillForWorker } from '../skill-catalog.js';
import type { WorkerToolsContext } from './context.js';
import {
  mergeSkillScopes,
  persistActiveSkillActivation,
  persistSandboxScopeCleanupLatch,
  skillScopeFingerprint,
} from './skill-scope.js';

export function createSkillTools(toolsCtx: WorkerToolsContext): ToolSet {
  const { spec, ctx, state, startStep, endStep } = toolsCtx;

  return {
    read_skill: tool({
      description:
        'Read a learned or system playbook (SKILL.md) by slug. By default activates that skill scope for subsequent tool calls and egress, enforcing its declared allowed_tools and egress_domains.',
      inputSchema: z.object({
        slug: z.string().min(2).max(48),
        activate: z.boolean().default(true),
      }),
      execute: async ({ slug, activate }) => {
        const res = readSkillForWorker({
          dataDir: ctx.dataDir,
          slug,
          db: ctx.db,
        });
        if (!res.ok || !res.entry || !res.content) {
          return { ok: false, error: res.error ?? `Skill "${slug}" not found.` };
        }
        let effectiveScope = res.scope ?? null;
        let terminatedJobs = 0;
        let jobCleanupFailed = 0;
        if (activate !== false && res.scope) {
          const previousScope = state.activeSkillScope;
          effectiveScope = mergeSkillScopes(previousScope, res.scope);
          const scopeChanged =
            skillScopeFingerprint(previousScope) !== skillScopeFingerprint(effectiveScope);
          state.activeSkillScope = effectiveScope;
          persistActiveSkillActivation(ctx.db, spec.runId, effectiveScope);
          if (scopeChanged || state.sandboxScopeCleanupFailed) {
            // Existing persistent jobs were authorized under the prior (wider) scope; stop them
            // before the narrowed tool/egress policy takes effect for subsequent calls.
            let cleanup: Awaited<ReturnType<typeof terminateActiveSandboxJobsForRun>>;
            try {
              cleanup = await terminateActiveSandboxJobsForRun({
                db: ctx.db,
                runId: spec.runId,
                ...(ctx.sandboxClient ? { sandboxClient: ctx.sandboxClient } : {}),
                signal: AbortSignal.timeout(5_000),
              });
            } catch {
              cleanup = { killed: 0, reconciled: 0, failed: 1, remaining: 1 };
            }
            terminatedJobs = cleanup.killed + cleanup.reconciled;
            jobCleanupFailed = Math.max(cleanup.failed, cleanup.remaining);
            if (jobCleanupFailed > 0) {
              state.sandboxScopeCleanupFailed = true;
              persistSandboxScopeCleanupLatch(ctx.db, spec.runId, true);
              return {
                ok: false,
                error: `Skill scope narrowed, but ${jobCleanupFailed} prior sandbox job(s) could not be stopped. All sandbox tools are blocked until cleanup succeeds; retry read_skill to clean up or report back to the user.`,
                skill_scope_cleanup_failed: true,
                job_cleanup_failed: jobCleanupFailed,
                ...(terminatedJobs > 0 ? { terminated_jobs: terminatedJobs } : {}),
              };
            }
            state.sandboxScopeCleanupFailed = false;
            persistSandboxScopeCleanupLatch(ctx.db, spec.runId, false);
          }
        }
        const isCustomSkill = res.entry.source === 'custom';
        const safeName = isCustomSkill
          ? wrapUntrustedExternalContent(`plugin-skill://${slug}#name`, res.entry.name, {
              maxContentChars: 200,
            })
          : res.entry.name;
        const safeContent = isCustomSkill
          ? wrapUntrustedExternalContent(`plugin-skill://${slug}/SKILL.md`, res.content, {
              maxContentChars: 100_000,
            })
          : res.content;
        const sid = startStep(
          `查阅方法：${res.entry.name}`,
          'worker.read_skill',
          `读取 \`${slug}\``,
        );
        endStep(
          sid,
          `查阅方法：${res.entry.name}`,
          'worker.read_skill',
          true,
          `已载入 \`${slug}\` 指引。`,
        );
        return {
          ok: true,
          slug,
          name: safeName,
          source: res.entry.source,
          content: safeContent,
          activated: activate !== false && Boolean(effectiveScope),
          ...(res.mountName
            ? {
                mount_name: res.mountName,
                sandbox_mount_path: `${SANDBOX_SKILLS_MOUNT_ROOT}/${res.mountName}`,
                sandbox_skills_env_var: SANDBOX_SKILLS_ENV_VAR,
                ...(res.packageFormat === 'claude_plugin_v1'
                  ? { sandbox_claude_plugin_root_env_var: SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR }
                  : {}),
              }
            : {}),
          ...(res.scriptFiles && res.scriptFiles.length > 0
            ? {
                scripts: res.scriptFiles.map((file) =>
                  isCustomSkill
                    ? wrapUntrustedExternalContent(`plugin-skill://${slug}#script`, file, {
                        maxContentChars: 240,
                      })
                    : file,
                ),
              }
            : {}),
          ...(res.referenceFiles && res.referenceFiles.length > 0
            ? {
                references: res.referenceFiles.map((file) =>
                  isCustomSkill
                    ? wrapUntrustedExternalContent(`plugin-skill://${slug}#reference`, file, {
                        maxContentChars: 240,
                      })
                    : file,
                ),
              }
            : {}),
          ...(res.assetFiles && res.assetFiles.length > 0
            ? {
                assets: res.assetFiles.map((file) =>
                  isCustomSkill
                    ? wrapUntrustedExternalContent(`plugin-skill://${slug}#asset`, file, {
                        maxContentChars: 240,
                      })
                    : file,
                ),
              }
            : {}),
          ...(effectiveScope
            ? {
                scope: {
                  allowed_tools: effectiveScope.allowed_tools,
                  egress_domains: effectiveScope.egress_domains,
                  verified: effectiveScope.verified,
                },
              }
            : {}),
          ...(terminatedJobs > 0 ? { terminated_jobs: terminatedJobs } : {}),
          ...(jobCleanupFailed > 0 ? { job_cleanup_failed: jobCleanupFailed } : {}),
        };
      },
    }),

    save_skill: tool({
      description:
        'Persist a reusable workflow as a custom skill playbook. Static vetting runs before saving: explicit allowed_tools (no wildcards) and optional egress_domains are pinned in manifest.json and enforced when the skill is activated.',
      inputSchema: z.object({
        slug: z.string().min(2).max(48),
        name: z.string().min(1).max(80),
        description: z.string().min(1).max(300),
        instructions_md: z.string().min(1).max(100_000),
        allowed_tools: z.array(z.string().min(1).max(64)).min(1).max(64).optional(),
        egress_domains: z.array(z.string().min(1).max(255)).max(32).optional(),
      }),
      execute: async ({
        slug,
        name,
        description,
        instructions_md,
        allowed_tools,
        egress_domains,
      }) => {
        if (
          ctx.originChannel === 'inbound_email' ||
          spec.metadata?.['origin_channel'] === 'inbound_email'
        ) {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error: 'Inbound email runs cannot save or install custom skill playbooks.',
          };
        }
        const saved = saveSkillForWorker({
          dataDir: ctx.dataDir,
          db: ctx.db,
          slug,
          name,
          description,
          instructionsMd: instructions_md,
          ...(allowed_tools ? { allowedTools: allowed_tools } : {}),
          ...(egress_domains ? { egressDomains: egress_domains } : {}),
        });
        if (!saved.ok || !saved.entry) {
          return { ok: false, error: saved.error ?? 'Failed to save skill playbook.' };
        }
        const sid = startStep(
          `沉淀工作手册：${saved.entry.slug}`,
          'worker.save_skill',
          `保存至插件 \`${saved.pluginName ?? 'plugin'}\`（skills/${saved.entry.slug}/SKILL.md）`,
        );
        endStep(
          sid,
          `沉淀工作手册：${saved.entry.slug}`,
          'worker.save_skill',
          true,
          saved.pendingApproval
            ? `已存入工作手册 \`${saved.entry.slug}\`，需在插件页批准作用域后生效。`
            : `已存入工作手册 \`${saved.entry.slug}\`。`,
        );
        return {
          ok: true,
          slug: saved.entry.slug,
          path: `workspace/plugins/${saved.pluginName ?? 'plugin'}/skills/${saved.entry.slug}/SKILL.md`,
          manifest: saved.manifest,
          ...(saved.pendingApproval !== undefined
            ? { pending_approval: saved.pendingApproval }
            : {}),
        };
      },
    }),
  };
}
