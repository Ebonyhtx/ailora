import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { tool, type ToolSet } from 'ai';
import type { ContentBlock, DirectMcpProposal, InteractionQuestion } from '@ailora/protocol';
import {
  AiloraError,
  ContentBlockSchema,
  EmailSetupPrefillSchema,
  InteractionQuestionSchema,
  ManagePluginInputSchema,
  ManagePluginsToolInputSchema,
  PluginNameSchema,
  PresentInputSchema,
  TOOL_REGISTRY,
  normalizeBoundOwnerEmails,
  normalizeEmailAddress,
  wrapUntrustedExternalContent,
} from '@ailora/protocol';
import { getThemeColors } from '@ailora/design-tokens';
import {
  PluginService,
  appendAuditLog,
  appendEventLog,
  validateDirectMcpConfig,
  withImmediateTx,
} from '../../db/index.js';
import { resolveSafeDataPath } from '../library-fs.js';
import { resolveAvatarAssetManifest } from '../self-handbook.js';
import { cleanModelText } from '../tool-helpers.js';
import {
  LIBRARY_BLOCK_COLUMNS,
  buildLibraryItemBlock,
  findHtmlAppBoard,
  validatePresentMediaBlocks,
  type LibraryBlockRow,
} from './media-blocks.js';
import type { DeferredTurnCard, InteractionToolsContext, TurnCardState } from './shared.js';

const BUNDLED_THEME_OPTIONS = [
  { id: 'cotton-paper', label: '棉纸·暖灯', preview_color: getThemeColors('cotton-paper').panel },
  { id: 'celadon-mist', label: '青瓷·晴昼', preview_color: getThemeColors('celadon-mist').panel },
  {
    id: 'midnight-study',
    label: '夜读·炭纸',
    preview_color: getThemeColors('midnight-study').panel,
  },
  { id: 'ink-slate', label: '墨岩·深蓝', preview_color: getThemeColors('ink-slate').panel },
] as const;

export function createWorkspaceSystemTools(
  ctx: InteractionToolsContext,
  turnCardState: TurnCardState,
): {
  readonly manage_plugins?: ToolSet[string];
  readonly present: ToolSet[string];
} {
  const pluginService = (): PluginService =>
    new PluginService(ctx.db, ctx.dataDir ?? join(tmpdir(), 'ailora-interaction-plugins'));

  const summarizeComponentForTool = (
    comp: {
      readonly component_type: string;
      readonly component_key: string;
      readonly display_name: string;
      readonly source_path?: string | undefined;
      readonly digest: string;
      readonly enabled: boolean;
      readonly status: string;
      readonly approval_state: string;
      readonly approved_digest?: string | null | undefined;
      readonly approved_at?: string | null | undefined;
      readonly allowed_tools?: readonly string[] | undefined;
      readonly egress_domains?: readonly string[] | undefined;
      readonly vetting_status?: string | null | undefined;
      readonly quarantine_reason?: string | null | undefined;
      readonly error?: Record<string, unknown> | null | undefined;
      readonly config?: Record<string, unknown> | undefined;
      readonly usage_count?: number | undefined;
      readonly success_count?: number | undefined;
      readonly failure_count?: number | undefined;
      readonly score?: number | undefined;
      readonly last_used_at?: string | null | undefined;
    },
    rawConfig?: Record<string, unknown>,
  ): Record<string, unknown> => {
    const config = comp.config ?? rawConfig ?? {};
    const summary: Record<string, unknown> = {
      component_type: comp.component_type,
      component_key: comp.component_key,
      display_name: comp.display_name,
      ...(comp.source_path ? { source_path: comp.source_path } : {}),
      digest: comp.digest,
      enabled: comp.enabled,
      status: comp.status,
      approval_state: comp.approval_state,
      ...(comp.approved_digest ? { approved_digest: comp.approved_digest } : {}),
      ...(comp.approved_at ? { approved_at: comp.approved_at } : {}),
      allowed_tools: [...(comp.allowed_tools ?? [])],
      egress_domains: [...(comp.egress_domains ?? [])],
      ...(typeof comp.usage_count === 'number'
        ? {
            usage_count: comp.usage_count,
            success_count: comp.success_count ?? 0,
            failure_count: comp.failure_count ?? 0,
            score: comp.score ?? 0,
            last_used_at: comp.last_used_at ?? null,
          }
        : {}),
      ...(comp.vetting_status !== undefined ? { vetting_status: comp.vetting_status } : {}),
      ...(comp.quarantine_reason ? { quarantine_reason: comp.quarantine_reason } : {}),
      ...(typeof config['hook_isolation_status'] === 'string'
        ? { hook_isolation_status: config['hook_isolation_status'] }
        : {}),
      ...(typeof config['host_command_disabled'] === 'boolean'
        ? { host_command_disabled: config['host_command_disabled'] }
        : {}),
      ...(typeof config['isolation_notice'] === 'string' && config['isolation_notice'].trim()
        ? { isolation_notice: config['isolation_notice'] }
        : {}),
      ...(comp.error && Object.keys(comp.error).length > 0 ? { error: comp.error } : {}),
    };
    if (comp.component_type === 'mcp') {
      const env = config['env'] as Record<string, unknown> | undefined;
      const headers = config['headers'] as Record<string, unknown> | undefined;
      summary['mcp'] = {
        ...(typeof config['transport'] === 'string' ? { transport: config['transport'] } : {}),
        ...(typeof config['url'] === 'string'
          ? { url: config['url'] }
          : typeof config['command_or_url'] === 'string'
            ? { url: config['command_or_url'] }
            : {}),
        ...(typeof config['command'] === 'string' ? { command: config['command'] } : {}),
        ...(Array.isArray(config['args']) ? { args_count: config['args'].length } : {}),
        ...(typeof config['elicitation_policy'] === 'string'
          ? { elicitation_policy: config['elicitation_policy'] }
          : {}),
        ...(typeof config['default_risk_tier'] === 'string'
          ? { default_risk_tier: config['default_risk_tier'] }
          : {}),
        ...(env ? { env_keys: Object.keys(env) } : {}),
        ...(headers ? { header_keys: Object.keys(headers) } : {}),
      };
    }
    return summary;
  };

  const wrapPluginMeta = (source: string, value: string, max = 1000): string =>
    wrapUntrustedExternalContent(`plugin://${source}`, value, { maxContentChars: max });

  const wrapComponentSummaryForModel = (
    summary: Record<string, unknown>,
    pluginName: string,
  ): Record<string, unknown> => {
    const key = String(summary['component_key'] ?? 'component');
    const sourceBase = `${pluginName}/${key}`;
    const wrapStringList = (value: unknown, field: string, max: number): unknown[] =>
      Array.isArray(value)
        ? value.map((entry) => wrapPluginMeta(`${sourceBase}#${field}`, String(entry), max))
        : [];
    const wrapped: Record<string, unknown> = {
      ...summary,
      allowed_tools: wrapStringList(summary['allowed_tools'], 'allowed_tool', 120),
      egress_domains: wrapStringList(summary['egress_domains'], 'egress_domain', 300),
      ...(typeof summary['display_name'] === 'string'
        ? {
            display_name: wrapPluginMeta(
              `${sourceBase}#display_name`,
              summary['display_name'],
              200,
            ),
          }
        : {}),
      ...(typeof summary['source_path'] === 'string'
        ? { source_path: wrapPluginMeta(`${sourceBase}#source_path`, summary['source_path'], 300) }
        : {}),
      ...(typeof summary['quarantine_reason'] === 'string'
        ? {
            quarantine_reason: wrapPluginMeta(
              `${sourceBase}#quarantine_reason`,
              summary['quarantine_reason'],
              300,
            ),
          }
        : {}),
      ...(summary['error'] && typeof summary['error'] === 'object'
        ? {
            error: wrapPluginMeta(`${sourceBase}#error`, JSON.stringify(summary['error']), 1000),
          }
        : {}),
    };
    if (summary['mcp'] && typeof summary['mcp'] === 'object') {
      const mcp = summary['mcp'] as Record<string, unknown>;
      wrapped['mcp'] = {
        ...mcp,
        ...(typeof mcp['url'] === 'string'
          ? { url: wrapPluginMeta(`${sourceBase}/mcp#url`, mcp['url'], 1000) }
          : {}),
        ...(typeof mcp['command'] === 'string'
          ? { command: wrapPluginMeta(`${sourceBase}/mcp#command`, mcp['command'], 300) }
          : {}),
        ...(Array.isArray(mcp['env_keys'])
          ? {
              env_keys: (mcp['env_keys'] as unknown[]).map((k) =>
                wrapPluginMeta(`${sourceBase}/mcp#env_key`, String(k), 120),
              ),
            }
          : {}),
        ...(Array.isArray(mcp['header_keys'])
          ? {
              header_keys: (mcp['header_keys'] as unknown[]).map((k) =>
                wrapPluginMeta(`${sourceBase}/mcp#header_key`, String(k), 120),
              ),
            }
          : {}),
      };
    }
    return wrapped;
  };

  const wrapPluginForModel = (plugin: {
    readonly name: string;
    readonly display_name: string;
    readonly description: string;
    readonly version: string;
    readonly source_ref?: string | null | undefined;
  }): Record<string, unknown> => ({
    name: plugin.name,
    display_name: wrapPluginMeta(`${plugin.name}#display_name`, plugin.display_name, 200),
    description: wrapPluginMeta(`${plugin.name}#description`, plugin.description, 1000),
    version: wrapPluginMeta(`${plugin.name}#version`, plugin.version, 64),
    ...(plugin.source_ref
      ? { source_ref: wrapPluginMeta(`${plugin.name}#source_ref`, plugin.source_ref, 1000) }
      : {}),
  });

  const createPluginCard = (input: {
    readonly cardKind: 'plugin_setup' | 'plugin_component_approval';
    readonly title: string;
    readonly prompt: string;
    readonly payload: Record<string, unknown>;
    readonly params: Record<string, unknown>;
    readonly summary: string;
  }): { readonly cardId: string; readonly msgId: string } => {
    const nowIso = new Date().toISOString();
    const msgId = `msg_${randomUUID()}`;
    const cardId = `crd_${randomUUID().slice(0, 12)}`;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const contentPayload = {
      id: msgId,
      card_id: cardId,
      kind: input.cardKind,
      card_kind: input.cardKind,
      title: input.title,
      prompt: input.prompt,
      status: 'pending',
      expires_at: expiresAt,
      ...input.payload,
    };
    withImmediateTx(ctx.db, () => {
      ctx.db
        .prepare(
          `INSERT INTO interaction_cards (
             id, thread_id, message_id, run_id, approval_id, card_kind, title,
             questions_json, status, blocks_presence, expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        )
        .run(
          cardId,
          ctx.threadId,
          msgId,
          input.cardKind,
          input.title,
          JSON.stringify(input.params),
          expiresAt,
          nowIso,
          nowIso,
        );
      ctx.db
        .prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
           ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
        )
        .run(msgId, ctx.threadId, JSON.stringify(contentPayload), nowIso);
      appendEventLog(ctx.db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: cardId,
        payload: { card_id: cardId, message_id: msgId, thread_id: ctx.threadId, status: 'pending' },
        createdAt: nowIso,
      });
      appendEventLog(ctx.db, {
        eventType: 'message.created',
        entityType: 'message',
        entityId: msgId,
        payload: {
          message_id: msgId,
          thread_id: ctx.threadId,
          role: 'card',
          content: contentPayload,
        },
        createdAt: nowIso,
      });
      appendAuditLog(ctx.db, {
        actor: 'main',
        plane: 'capabilities',
        action: 'plugin.tool_card_created',
        targetRef: cardId,
        metadata: {
          card_kind: input.cardKind,
          operation: input.params['operation'] ?? input.params['approval_action'] ?? null,
          plugin_name: input.params['plugin_name'] ?? null,
        },
        timestamp: nowIso,
      });
    });
    ctx.onToolExecuted?.({
      name: 'manage_plugins',
      summary: input.summary,
      ok: true,
      meta: { pending: true, card_id: cardId, card_kind: input.cardKind },
    });
    ctx.flushEvents();
    return { cardId, msgId };
  };

  const managePlugins =
    ctx.originChannel === 'inbound_email'
      ? undefined
      : tool({
          description: TOOL_REGISTRY['manage_plugins']!.description,
          inputSchema: ManagePluginsToolInputSchema,
          execute: async (rawInput) => {
            const actionUsageHint = (act?: string): string => {
              switch (act) {
                case 'install_skill':
                  return 'Pass skill_source: { kind: "directory", local_path } | { kind: "git", git_url, ref?, subpath? } | { kind: "https_skill", url, sha256? }. Works for .claude-plugin/plugin.json and agentskills.io directories.';
                case 'request_install':
                  return 'Pass source: { kind: "url", url: "https://...", sha256: "<64-hex>" } | { kind: "conversation", draft: { slug, name, description, instructions_md } }.';
                case 'register_mcp':
                  return 'Pass direct_mcp: { transport: "stdio"|"streamable_http"|"sse", name, command|url, args?, env_handles?, headers_handles? } (use cred:// handles for secrets).';
                case 'set_enabled':
                  return 'Pass plugin_name and enabled (boolean), plus optional component_type & component_key.';
                case 'inspect':
                case 'remove':
                  return 'Pass plugin_name (lowercase slug from manage_plugins(action="list")).';
                case 'request_component_approval':
                case 'revoke_component_approval':
                  return 'Pass plugin_name, component_type ("skill"|"mcp"|"agent"|"hook"), and component_key.';
                default:
                  return 'Valid actions: list, inspect, install_skill, request_install, register_mcp, set_enabled, remove, request_component_approval, revoke_component_approval, audit.';
              }
            };
            const parsedInput = ManagePluginInputSchema.safeParse(rawInput);
            if (!parsedInput.success) {
              const rawAction =
                rawInput && typeof rawInput === 'object'
                  ? String((rawInput as Record<string, unknown>)['action'] ?? '')
                  : '';
              return {
                ok: false,
                status: 'validation_error',
                errors: parsedInput.error.issues.map(
                  (issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`,
                ),
                hint: actionUsageHint(rawAction),
              };
            }
            const {
              action,
              plugin_name,
              component_type,
              component_key,
              enabled,
              source,
              skill_source,
              direct_mcp,
            } = parsedInput.data;
            const svc = pluginService();
            const validationError = (...errors: string[]) => ({
              ok: false,
              status: 'validation_error',
              errors,
              hint: actionUsageHint(action),
            });
            const denied = (...errors: string[]) => ({
              ok: false,
              status: 'denied',
              errors,
            });
            const auditSummary = (summary: string, ok = true) => {
              ctx.onToolExecuted?.({ name: 'manage_plugins', summary, ok });
            };

            try {
              if (
                ctx.originChannel === 'inbound_email' &&
                action !== 'list' &&
                action !== 'inspect'
              ) {
                return denied(
                  'Inbound email turns cannot install, modify, enable, disable, or delete plugins or MCP servers.',
                );
              }
              if (action === 'list') {
                const plugins = svc.listPlugins().map((plugin) => ({
                  ...wrapPluginForModel(plugin),
                  source_type: plugin.source_type,
                  ...(plugin.source_ref ? {} : { source_ref: null }),
                  archive_sha256: plugin.archive_sha256,
                  enabled: plugin.enabled,
                  status: plugin.status,
                  built_in: plugin.built_in === true,
                  installed_at: plugin.installed_at,
                  updated_at: plugin.updated_at,
                  components: plugin.components.map((comp) =>
                    wrapComponentSummaryForModel(summarizeComponentForTool(comp), plugin.name),
                  ),
                }));
                auditSummary('查看插件列表');
                ctx.flushEvents();
                return { ok: true, status: 'ok', plugins };
              }

              if (action === 'inspect') {
                if (!plugin_name || !PluginNameSchema.safeParse(plugin_name).success) {
                  return validationError(
                    'plugin_name is required and must be a valid plugin name.',
                  );
                }
                const plugin = svc.getPlugin(plugin_name);
                if (!plugin || plugin.built_in) {
                  return validationError(`Plugin "${plugin_name}" was not found.`);
                }
                const components = plugin.components.map((comp) =>
                  wrapComponentSummaryForModel(summarizeComponentForTool(comp), plugin.name),
                );
                auditSummary(`查看插件：${plugin.display_name}`);
                ctx.flushEvents();
                return {
                  ok: true,
                  status: 'ok',
                  plugin_name: plugin.name,
                  plugin: {
                    ...wrapPluginForModel(plugin),
                    package_format: plugin.package_format,
                    source_type: plugin.source_type,
                    ...(plugin.source_ref ? {} : { source_ref: null }),
                    archive_sha256: plugin.archive_sha256,
                    manifest_sha256: plugin.manifest_sha256,
                    enabled: plugin.enabled,
                    status: plugin.status,
                    built_in: false,
                    ...(plugin.hook_isolation_notices && plugin.hook_isolation_notices.length > 0
                      ? { hook_isolation_notices: plugin.hook_isolation_notices }
                      : {}),
                    ...(plugin.suggested_permissions
                      ? { suggested_permissions: plugin.suggested_permissions }
                      : {}),
                    installed_at: plugin.installed_at,
                    updated_at: plugin.updated_at,
                  },
                  components,
                };
              }

              if (action === 'request_install') {
                if (!source) {
                  return validationError(
                    'source is required for request_install (url or conversation draft).',
                  );
                }
                let preview;
                if (source.kind === 'url') {
                  if (!ctx.pluginFetchArchive) {
                    return validationError(
                      'Plugin URL download runtime is unavailable on this server.',
                    );
                  }
                  const bytes = await ctx.pluginFetchArchive({
                    url: source.url,
                    sha256: source.sha256,
                  });
                  preview = svc.stageArchive(bytes, {
                    sourceType: 'url',
                    sourceRef: source.url,
                    archiveSha256: source.sha256,
                  });
                } else {
                  preview = svc.stageConversationSkill({
                    slug: source.draft.slug,
                    name: source.draft.name,
                    description: source.draft.description,
                    instructionsMd: source.draft.instructions_md,
                    allowedTools: source.draft.allowed_tools,
                    egressDomains: source.draft.egress_domains,
                  });
                }
                const components = preview.components.map((raw) => {
                  const config =
                    raw['config'] && typeof raw['config'] === 'object'
                      ? (raw['config'] as Record<string, unknown>)
                      : {};
                  return summarizeComponentForTool(
                    {
                      component_type: String(raw['component_type'] ?? ''),
                      component_key: String(raw['component_key'] ?? ''),
                      display_name: String(raw['display_name'] ?? ''),
                      source_path:
                        typeof raw['source_path'] === 'string' ? raw['source_path'] : undefined,
                      digest: String(raw['digest'] ?? ''),
                      enabled: raw['enabled'] === true,
                      status: String(raw['status'] ?? ''),
                      approval_state: String(raw['approval_state'] ?? ''),
                      allowed_tools: Array.isArray(raw['allowed_tools'])
                        ? (raw['allowed_tools'] as string[])
                        : [],
                      egress_domains: Array.isArray(raw['egress_domains'])
                        ? (raw['egress_domains'] as string[])
                        : [],
                      vetting_status:
                        typeof raw['vetting_status'] === 'string' ? raw['vetting_status'] : null,
                      quarantine_reason:
                        typeof raw['quarantine_reason'] === 'string'
                          ? raw['quarantine_reason']
                          : null,
                      error:
                        raw['error'] && typeof raw['error'] === 'object'
                          ? (raw['error'] as Record<string, unknown>)
                          : null,
                      config,
                    },
                    config,
                  );
                });
                const componentsForModel = components.map((comp) =>
                  wrapComponentSummaryForModel(comp, preview.plugin_name),
                );
                const displayName = preview.display_name || preview.plugin_name;
                const hookNotices = preview.hook_isolation_notices ?? [];
                const hookNoticeSuffix =
                  hookNotices.length > 0
                    ? ` 注意：该插件包含 ${hookNotices.length} 个主机钩子，出于安全隔离将保持禁用，不会在本机执行。`
                    : '';
                const card = createPluginCard({
                  cardKind: 'plugin_setup',
                  title: `确认安装插件「${displayName}」`,
                  prompt:
                    source.kind === 'url'
                      ? `从已校验的地址安装「${displayName}」吗？${hookNoticeSuffix}`
                      : `保存这份技能「${displayName}」吗？它只会在你确认后生效。`,
                  payload: {
                    operation: 'install',
                    ticket_id: preview.ticket_id,
                    plugin_name: preview.plugin_name,
                    display_name: preview.display_name,
                    version: preview.version,
                    description: preview.description,
                    package_format: preview.package_format,
                    source_type: preview.source_type,
                    source_ref: preview.source_ref,
                    archive_sha256: preview.archive_sha256,
                    manifest_sha256: preview.manifest_sha256,
                    ...(hookNotices.length > 0 ? { hook_isolation_notices: hookNotices } : {}),
                    ...(preview.suggested_permissions
                      ? { suggested_permissions: preview.suggested_permissions }
                      : {}),
                    warnings: preview.warnings,
                    components,
                  },
                  params: {
                    operation: 'install',
                    ticket_id: preview.ticket_id,
                    plugin_name: preview.plugin_name,
                  },
                  summary: `待确认安装插件：${displayName}`,
                });
                return {
                  ok: true,
                  status: 'pending_confirmation',
                  card_id: card.cardId,
                  plugin_name: preview.plugin_name,
                  package_format: preview.package_format,
                  ...(hookNotices.length > 0 ? { hook_isolation_notices: hookNotices } : {}),
                  ...(preview.suggested_permissions
                    ? { suggested_permissions: preview.suggested_permissions }
                    : {}),
                  components: componentsForModel,
                  note: 'An out-of-band confirmation card is shown. Nothing is installed until the user confirms; do not claim installation yet.',
                };
              }

              if (action === 'install_skill') {
                if (!skill_source) {
                  return validationError(
                    'skill_source is required for install_skill (directory, git, or https_skill).',
                  );
                }
                const workspaceRoot = ctx.dataDir ?? join(tmpdir(), 'ailora-interaction-plugins');
                let preview;
                if (skill_source.kind === 'directory') {
                  const rawDirPath = skill_source.local_path.trim();
                  if (!rawDirPath || rawDirPath.includes('\0')) {
                    return validationError('Invalid skill directory path.');
                  }
                  let relDirPath = rawDirPath;
                  if (isAbsolute(rawDirPath)) {
                    const rootResolved = resolve(workspaceRoot);
                    const candidateResolved = resolve(rawDirPath);
                    const rootCmp =
                      process.platform === 'win32' ? rootResolved.toLowerCase() : rootResolved;
                    const candCmp =
                      process.platform === 'win32'
                        ? candidateResolved.toLowerCase()
                        : candidateResolved;
                    if (candCmp !== rootCmp && !candCmp.startsWith(`${rootCmp}${sep}`)) {
                      return denied(
                        'Skill directory install must stay inside the workspace data directory.',
                      );
                    }
                    relDirPath =
                      candCmp === rootCmp ? '' : candidateResolved.slice(rootResolved.length + 1);
                  }
                  const safeDir = resolveSafeDataPath(workspaceRoot, relDirPath);
                  preview = svc.stageDirectory(safeDir.absPath, 'directory', {
                    preferredSkillName: skill_source.skill_name,
                    packageFormatHint: 'agentskills_dir_v1',
                    sourceRef: safeDir.relPosix,
                  });
                } else {
                  const fetchSkill = ctx.skillFetchSource ?? ctx.capabilityBridge?.fetchSkillSource;
                  if (!fetchSkill) {
                    return validationError(
                      'Remote skill fetch runtime is unavailable on this server.',
                    );
                  }
                  const fetched = await fetchSkill(skill_source);
                  preview = svc.stageFiles(fetched.files, {
                    sourceType: fetched.sourceType,
                    sourceRef: fetched.sourceRef,
                    archiveSha256: fetched.archiveSha256,
                    preferredSkillName: fetched.preferredSkillName,
                    packageFormatHint: 'agentskills_dir_v1',
                  });
                }

                const components = preview.components.map((raw) => {
                  const config =
                    raw['config'] && typeof raw['config'] === 'object'
                      ? (raw['config'] as Record<string, unknown>)
                      : {};
                  return summarizeComponentForTool(
                    {
                      component_type: String(raw['component_type'] ?? ''),
                      component_key: String(raw['component_key'] ?? ''),
                      display_name: String(raw['display_name'] ?? ''),
                      source_path:
                        typeof raw['source_path'] === 'string' ? raw['source_path'] : undefined,
                      digest: String(raw['digest'] ?? ''),
                      enabled: raw['enabled'] === true,
                      status: String(raw['status'] ?? ''),
                      approval_state: String(raw['approval_state'] ?? ''),
                      allowed_tools: Array.isArray(raw['allowed_tools'])
                        ? (raw['allowed_tools'] as string[])
                        : [],
                      egress_domains: Array.isArray(raw['egress_domains'])
                        ? (raw['egress_domains'] as string[])
                        : [],
                      vetting_status:
                        typeof raw['vetting_status'] === 'string' ? raw['vetting_status'] : null,
                      quarantine_reason:
                        typeof raw['quarantine_reason'] === 'string'
                          ? raw['quarantine_reason']
                          : null,
                      error:
                        raw['error'] && typeof raw['error'] === 'object'
                          ? (raw['error'] as Record<string, unknown>)
                          : null,
                      config,
                    },
                    config,
                  );
                });
                const skillComp = components.find((c) => c['component_type'] === 'skill');
                const allowedTools = Array.isArray(skillComp?.['allowed_tools'])
                  ? (skillComp!['allowed_tools'] as string[])
                  : [];
                const egressDomains = Array.isArray(skillComp?.['egress_domains'])
                  ? (skillComp!['egress_domains'] as string[])
                  : [];
                const displayName = preview.display_name || preview.plugin_name;
                const hookNotices = preview.hook_isolation_notices ?? [];
                const suggestedPermissions = preview.suggested_permissions;
                const scriptNote =
                  preview.script_files.length > 0
                    ? `包含 ${preview.script_files.length} 个脚本文件（${preview.script_files.slice(0, 4).join(', ')}）`
                    : '不含可执行脚本';
                const hookNoticeSuffix =
                  hookNotices.length > 0
                    ? ` 注意：该插件包含 ${hookNotices.length} 个主机命令钩子，出于安全隔离将保持禁用，不会在你的设备上执行。`
                    : '';
                const suggestedNote =
                  suggestedPermissions &&
                  (suggestedPermissions.sandbox_shell ||
                    suggestedPermissions.egress_domains.length > 0)
                    ? ` 建议同时授予：${[
                        suggestedPermissions.sandbox_shell ? '隔离沙箱命令执行' : '',
                        suggestedPermissions.egress_domains.length > 0
                          ? `访问 ${suggestedPermissions.egress_domains.slice(0, 4).join(', ')}`
                          : '',
                      ]
                        .filter(Boolean)
                        .join('、')}。`
                    : '';
                const card = createPluginCard({
                  cardKind: 'plugin_setup',
                  title:
                    preview.package_format === 'claude_plugin_v1'
                      ? `确认安装插件「${displayName}」`
                      : `确认安装技能「${displayName}」`,
                  prompt: `确认安装「${displayName}」（${preview.file_list.length} 个文件，${scriptNote}，SHA-256 ${preview.manifest_sha256.slice(0, 12)}…）吗？确认后将按你允许的权限立即生效。${suggestedNote}${hookNoticeSuffix}`,
                  payload: {
                    operation: 'install_skill',
                    ticket_id: preview.ticket_id,
                    plugin_name: preview.plugin_name,
                    display_name: preview.display_name,
                    version: preview.version,
                    description: preview.description,
                    package_format: preview.package_format,
                    source_type: preview.source_type,
                    source_ref: preview.source_ref,
                    archive_sha256: preview.archive_sha256,
                    manifest_sha256: preview.manifest_sha256,
                    file_list: preview.file_list,
                    script_files: preview.script_files,
                    has_scripts: preview.script_files.length > 0,
                    ...(hookNotices.length > 0 ? { hook_isolation_notices: hookNotices } : {}),
                    ...(suggestedPermissions
                      ? { suggested_permissions: suggestedPermissions }
                      : {}),
                    scopes: {
                      allowed_tools: allowedTools,
                      egress_domains: egressDomains,
                    },
                    warnings: preview.warnings,
                    components,
                  },
                  params: {
                    operation: 'install_skill',
                    ticket_id: preview.ticket_id,
                    plugin_name: preview.plugin_name,
                    expected_manifest_sha256: preview.manifest_sha256,
                  },
                  summary: `待确认安装技能：${displayName}`,
                });
                const componentsForModel = components.map((comp) =>
                  wrapComponentSummaryForModel(comp, preview.plugin_name),
                );
                return {
                  ok: true,
                  status: 'pending_confirmation',
                  card_id: card.cardId,
                  plugin_name: preview.plugin_name,
                  package_format: preview.package_format,
                  digest: preview.manifest_sha256,
                  file_count: preview.file_list.length,
                  script_files: preview.script_files.map((f) =>
                    wrapPluginMeta(`${preview.plugin_name}#script`, f, 240),
                  ),
                  ...(hookNotices.length > 0 ? { hook_isolation_notices: hookNotices } : {}),
                  ...(suggestedPermissions ? { suggested_permissions: suggestedPermissions } : {}),
                  allowed_tools: allowedTools,
                  egress_domains: egressDomains,
                  components: componentsForModel,
                  note: 'One out-of-band confirmation card is shown. Nothing is installed until the user confirms; do not claim the skill is active yet.',
                };
              }

              if (action === 'register_mcp') {
                if (!direct_mcp) {
                  return validationError('direct_mcp configuration is required for register_mcp.');
                }
                const proposal: DirectMcpProposal = direct_mcp;
                const credHandles = new Set<string>();
                let endpointOrCmd = '';
                let mergedEnv: Record<string, string> | undefined;
                let mergedHeaders: Record<string, string> | undefined;
                if (proposal.transport === 'stdio') {
                  endpointOrCmd = proposal.command;
                  mergedEnv = { ...(proposal.env ?? {}) };
                  for (const [k, handle] of Object.entries(proposal.env_handles ?? {})) {
                    mergedEnv[k] = handle;
                    credHandles.add(handle);
                  }
                  for (const val of Object.values(mergedEnv)) {
                    if (val.trim().startsWith('cred://')) credHandles.add(val.trim());
                  }
                } else {
                  endpointOrCmd = proposal.url;
                  mergedHeaders = { ...(proposal.headers ?? {}) };
                  for (const [k, handle] of Object.entries(proposal.headers_handles ?? {})) {
                    mergedHeaders[k] = handle;
                    credHandles.add(handle);
                  }
                  for (const val of Object.values(mergedHeaders)) {
                    if (val.trim().startsWith('cred://')) credHandles.add(val.trim());
                  }
                  if (proposal.auth?.credential_handle) {
                    credHandles.add(proposal.auth.credential_handle);
                  }
                }
                const authMode =
                  proposal.transport === 'stdio'
                    ? 'none'
                    : (proposal.auth?.mode ?? (credHandles.size > 0 ? 'surrogate_header' : 'none'));
                const validated = validateDirectMcpConfig({
                  transport: proposal.transport,
                  endpoint_or_cmd: endpointOrCmd,
                  ...(proposal.transport === 'stdio'
                    ? { args: proposal.args, cwd: proposal.cwd }
                    : {}),
                  ...(mergedEnv ? { env: mergedEnv } : {}),
                  ...(mergedHeaders ? { headers: mergedHeaders } : {}),
                  ...(proposal.transport !== 'stdio' && proposal.allowlist
                    ? { allowlist: proposal.allowlist }
                    : {}),
                  auth_mode: authMode,
                  ...(proposal.transport !== 'stdio' && proposal.auth?.oauth
                    ? { oauth: proposal.auth.oauth as Record<string, unknown> }
                    : {}),
                  requireConfirmationForStdio: false,
                });
                const credentialHandleList = [...credHandles].sort();
                const endpointSummary =
                  proposal.transport === 'stdio'
                    ? `${validated.endpointOrCmd}${proposal.args.length > 0 ? ` ${proposal.args.join(' ')}` : ''}`
                    : validated.endpointOrCmd;
                const credNote =
                  credentialHandleList.length > 0
                    ? `使用凭据句柄：${credentialHandleList.join(', ')}`
                    : '不引用 Vault 凭据';
                const card = createPluginCard({
                  cardKind: 'plugin_setup',
                  title: `确认接入 MCP 服务「${proposal.name}」`,
                  prompt: `确认以 ${proposal.transport} 方式接入「${proposal.name}」（${endpointSummary.slice(0, 180)}，${credNote}）吗？确认后将保存并在下一个任务中可用。`,
                  payload: {
                    operation: 'register_mcp',
                    plugin_name: proposal.name,
                    display_name: proposal.name,
                    source_type: 'direct_mcp',
                    source_ref: endpointSummary.slice(0, 400),
                    credential_handles: credentialHandleList,
                    direct_mcp: {
                      name: proposal.name,
                      transport: proposal.transport,
                      endpoint_or_cmd: validated.endpointOrCmd,
                      ...(proposal.transport === 'stdio'
                        ? {
                            args: [...proposal.args],
                            ...(proposal.cwd ? { cwd: proposal.cwd } : {}),
                          }
                        : { allowlist: [...validated.allowlist] }),
                      auth_mode: authMode,
                      credential_handles: credentialHandleList,
                      default_risk_tier: proposal.default_risk_tier,
                      elicitation_policy: proposal.elicitation_policy,
                    },
                  },
                  params: {
                    operation: 'register_mcp',
                    plugin_name: proposal.name,
                    direct_mcp: proposal,
                  },
                  summary: `待确认接入 MCP：${proposal.name}`,
                });
                return {
                  ok: true,
                  status: 'pending_confirmation',
                  card_id: card.cardId,
                  server_name: wrapPluginMeta(`direct-mcp#${proposal.name}`, proposal.name, 120),
                  transport: proposal.transport,
                  endpoint_or_cmd: wrapPluginMeta(
                    `direct-mcp#${proposal.name}/endpoint`,
                    endpointSummary,
                    500,
                  ),
                  credential_handles: credentialHandleList,
                  note: 'One out-of-band confirmation card is shown. Nothing is registered until the user confirms; do not claim the MCP server is active yet.',
                };
              }

              if (action === 'set_enabled') {
                if (!plugin_name || !PluginNameSchema.safeParse(plugin_name).success) {
                  return validationError(
                    'plugin_name is required and must be a valid plugin name.',
                  );
                }
                if (typeof enabled !== 'boolean') {
                  return validationError('enabled (boolean) is required for set_enabled.');
                }
                const plugin = svc.getPlugin(plugin_name);
                if (!plugin) return validationError(`Plugin "${plugin_name}" was not found.`);
                if (plugin.built_in) {
                  return denied('Built-in system plugins cannot be enabled or disabled.');
                }
                let component: (typeof plugin.components)[number] | undefined;
                if (component_type || component_key) {
                  if (!component_type || !component_key) {
                    return validationError(
                      'component_type and component_key must be provided together.',
                    );
                  }
                  component = plugin.components.find(
                    (c) => c.component_type === component_type && c.component_key === component_key,
                  );
                  if (!component) {
                    return validationError(
                      `Plugin component "${plugin_name}/${component_key}" was not found.`,
                    );
                  }
                  if (
                    enabled &&
                    component.component_type === 'hook' &&
                    (component.host_command_disabled === true ||
                      component.hook_isolation_status === 'host_command_disabled' ||
                      component.hook_isolation_status === 'unsupported_disabled')
                  ) {
                    return denied(
                      'Third-party plugin host-command hooks are permanently disabled for security isolation and cannot be enabled.',
                    );
                  }
                }
                const operation = component ? 'component_set_enabled' : 'set_enabled';
                const label = component ? component.display_name : plugin.display_name;
                const card = createPluginCard({
                  cardKind: 'plugin_setup',
                  title: `${enabled ? '确认启用' : '确认禁用'}「${label}」`,
                  prompt: enabled
                    ? `启用「${label}」吗？它的能力会在下一个新的任务中生效。`
                    : `禁用「${label}」吗？正在运行的任务里对它的调用会立即停止。`,
                  payload: {
                    operation,
                    plugin_name: plugin.name,
                    display_name: plugin.display_name,
                    enabled,
                    ...(component
                      ? {
                          component_type: component.component_type,
                          component_key: component.component_key,
                          component: summarizeComponentForTool(component),
                        }
                      : {}),
                  },
                  params: {
                    operation,
                    plugin_name: plugin.name,
                    enabled,
                    ...(component
                      ? {
                          component_type: component.component_type,
                          component_key: component.component_key,
                        }
                      : {}),
                  },
                  summary: `待确认${enabled ? '启用' : '禁用'}：${label}`,
                });
                return {
                  ok: true,
                  status: 'pending_confirmation',
                  card_id: card.cardId,
                  plugin_name: plugin.name,
                  ...(component
                    ? {
                        components: [
                          wrapComponentSummaryForModel(
                            summarizeComponentForTool(component),
                            plugin.name,
                          ),
                        ],
                      }
                    : {}),
                  note: 'An out-of-band confirmation card is shown. Nothing changes until the user confirms.',
                };
              }

              if (action === 'remove') {
                if (!plugin_name || !PluginNameSchema.safeParse(plugin_name).success) {
                  return validationError(
                    'plugin_name is required and must be a valid plugin name.',
                  );
                }
                const plugin = svc.getPlugin(plugin_name);
                if (!plugin) return validationError(`Plugin "${plugin_name}" was not found.`);
                if (plugin.built_in) {
                  return denied('Built-in system plugins cannot be removed.');
                }
                const components = plugin.components.map((comp) => summarizeComponentForTool(comp));
                const componentsForModel = components.map((comp) =>
                  wrapComponentSummaryForModel(comp, plugin.name),
                );
                const card = createPluginCard({
                  cardKind: 'plugin_setup',
                  title: `确认移除插件「${plugin.display_name}」`,
                  prompt: `移除「${plugin.display_name}」及其组件、审批和本地数据吗？此操作不可撤销。`,
                  payload: {
                    operation: 'remove',
                    plugin_name: plugin.name,
                    display_name: plugin.display_name,
                    source_type: plugin.source_type,
                    components,
                  },
                  params: { operation: 'remove', plugin_name: plugin.name },
                  summary: `待确认移除插件：${plugin.display_name}`,
                });
                return {
                  ok: true,
                  status: 'pending_confirmation',
                  card_id: card.cardId,
                  plugin_name: plugin.name,
                  components: componentsForModel,
                  note: 'An out-of-band confirmation card is shown. Nothing is removed until the user confirms.',
                };
              }

              if (
                action === 'request_component_approval' ||
                action === 'revoke_component_approval'
              ) {
                if (!plugin_name || !PluginNameSchema.safeParse(plugin_name).success) {
                  return validationError(
                    'plugin_name is required and must be a valid plugin name.',
                  );
                }
                if (!component_type || !component_key) {
                  return validationError('component_type and component_key are required.');
                }
                const plugin = svc.getPlugin(plugin_name);
                if (!plugin) return validationError(`Plugin "${plugin_name}" was not found.`);
                if (plugin.built_in) {
                  return denied(
                    'Built-in system plugin components do not use per-component approval.',
                  );
                }
                const component = plugin.components.find(
                  (c) => c.component_type === component_type && c.component_key === component_key,
                );
                if (!component) {
                  return validationError(
                    `Plugin component "${plugin_name}/${component_key}" was not found.`,
                  );
                }
                if (action === 'request_component_approval') {
                  if (
                    component.status === 'quarantined' ||
                    component.status === 'invalid' ||
                    component.status === 'unsupported'
                  ) {
                    return denied(
                      `Component "${component_key}" is ${component.status} and cannot be approved.`,
                    );
                  }
                  if (
                    component.approved_digest === component.digest &&
                    component.approval_state === 'approved'
                  ) {
                    auditSummary(`组件已获批：${component.display_name}`);
                    ctx.flushEvents();
                    return {
                      ok: true,
                      status: 'ok',
                      plugin_name: plugin.name,
                      components: [
                        wrapComponentSummaryForModel(
                          summarizeComponentForTool(component),
                          plugin.name,
                        ),
                      ],
                    };
                  }
                  if (component.approval_state === 'not_required' && component.status === 'ready') {
                    auditSummary(`组件无需审批：${component.display_name}`);
                    ctx.flushEvents();
                    return {
                      ok: true,
                      status: 'ok',
                      plugin_name: plugin.name,
                      components: [
                        wrapComponentSummaryForModel(
                          summarizeComponentForTool(component),
                          plugin.name,
                        ),
                      ],
                    };
                  }
                } else {
                  if (component.approval_state === 'revoked') {
                    auditSummary(`组件审批已撤销：${component.display_name}`);
                    ctx.flushEvents();
                    return {
                      ok: true,
                      status: 'ok',
                      plugin_name: plugin.name,
                      components: [
                        wrapComponentSummaryForModel(
                          summarizeComponentForTool(component),
                          plugin.name,
                        ),
                      ],
                    };
                  }
                  if (component.approval_state === 'not_required') {
                    return validationError('This component does not have an approval to revoke.');
                  }
                }
                const approvalAction =
                  action === 'request_component_approval' ? 'approve' : 'revoke';
                const summary = summarizeComponentForTool(component);
                const card = createPluginCard({
                  cardKind: 'plugin_component_approval',
                  title:
                    approvalAction === 'approve'
                      ? `确认授权组件「${component.display_name}」`
                      : `确认撤销组件授权「${component.display_name}」`,
                  prompt:
                    approvalAction === 'approve'
                      ? `允许插件「${plugin.display_name}」的组件「${component.display_name}」按所列范围运行吗？`
                      : `撤销插件「${plugin.display_name}」的组件「${component.display_name}」的已有授权吗？`,
                  payload: {
                    operation: 'component_approval',
                    approval_action: approvalAction,
                    plugin_name: plugin.name,
                    plugin_display_name: plugin.display_name,
                    component_type: component.component_type,
                    component_key: component.component_key,
                    component_display_name: component.display_name,
                    digest: component.digest,
                    component: summary,
                    scopes: {
                      allowed_tools: component.allowed_tools,
                      egress_domains: component.egress_domains,
                    },
                  },
                  params: {
                    operation: 'component_approval',
                    approval_action: approvalAction,
                    plugin_name: plugin.name,
                    component_type: component.component_type,
                    component_key: component.component_key,
                    digest: component.digest,
                    plugin_version: plugin.version,
                  },
                  summary:
                    approvalAction === 'approve'
                      ? `待审批组件：${component.display_name}`
                      : `待确认撤销组件授权：${component.display_name}`,
                });
                return {
                  ok: true,
                  status: 'pending_approval',
                  card_id: card.cardId,
                  plugin_name: plugin.name,
                  components: [wrapComponentSummaryForModel(summary, plugin.name)],
                  note: 'An out-of-band component approval card is shown; only the user can approve or revoke.',
                };
              }

              if (action === 'audit') {
                const result = svc.audit('main');
                auditSummary('检查插件完整性', result.ok);
                ctx.flushEvents();
                const errors = [
                  ...result.quarantined.map((item) => `quarantined:${item}`),
                  ...result.invalid.map((item) => `invalid:${item}`),
                  ...result.unavailable.map((item) => `unavailable:${item}`),
                ];
                return {
                  ok: result.ok,
                  status: result.ok ? 'ok' : 'denied',
                  plugins: result.plugins,
                  components: result.components,
                  quarantined: result.quarantined,
                  invalid: result.invalid,
                  unavailable: result.unavailable,
                  ...(errors.length > 0 ? { errors } : {}),
                };
              }

              return validationError(`Unsupported manage_plugins action "${String(action)}".`);
            } catch (error) {
              const rawMessage = error instanceof Error ? error.message : 'Plugin operation failed';
              const message = wrapUntrustedExternalContent(
                'plugin://manage_plugins#error',
                rawMessage,
                {
                  maxContentChars: 2000,
                },
              );
              if (error instanceof AiloraError && error.code === 'ERR_APPROVAL_DENIED') {
                return denied(message);
              }
              auditSummary('插件操作失败', false);
              ctx.flushEvents();
              return validationError(message);
            }
          },
        });

  return {
    ...(managePlugins ? { manage_plugins: managePlugins } : {}),

    present: tool({
      description: TOOL_REGISTRY['present']!.description,
      inputSchema: PresentInputSchema,
      execute: async (rawInput) => {
        const parsedInput = PresentInputSchema.safeParse(rawInput);
        if (!parsedInput.success) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: parsedInput.error.issues[0]?.message ?? 'Invalid present tool input.',
          };
        }
        const input = parsedInput.data;

        if (input.kind === 'setup') {
          if (ctx.originChannel === 'inbound_email') {
            return {
              ok: false,
              error_code: 'ERR_POLICY_DENIED',
              error: 'Inbound email turns cannot open interactive setup cards.',
            };
          }
          if (turnCardState.emittedQuestionCardInTurn) {
            return {
              ok: false,
              deduplicated: true,
              note: `A structured card ("${turnCardState.lastQuestionTitle}") is already shown in chat this turn and is visible to the user now. Do not call present(kind="setup") again in the same turn; reply briefly referencing the existing card.`,
            };
          }
          const setupKind = input.setup_kind!;
          const msgId = `msg_${randomUUID()}`;
          const cardId = `crd_${randomUUID().slice(0, 12)}`;
          const nowIso = new Date().toISOString();
          const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

          const cleanTitle = cleanModelText(input.title)?.trim() || undefined;
          const cleanNote = cleanModelText(input.note)?.trim() || undefined;
          const displayTitle = cleanTitle ?? '';
          let contentPayload: Record<string, unknown>;

          if (setupKind === 'email_setup') {
            const parsedPrefill = input.email_prefill
              ? EmailSetupPrefillSchema.safeParse(input.email_prefill)
              : undefined;
            const emailPrefill = parsedPrefill?.success ? parsedPrefill.data : undefined;
            const provider = emailPrefill?.provider ?? 'resend';
            const rawAddress = cleanModelText(emailPrefill?.address)?.trim();
            const cleanAddress = rawAddress
              ? (normalizeEmailAddress(rawAddress) ?? undefined)
              : undefined;
            const cleanDisplayName =
              cleanModelText(emailPrefill?.display_name)?.trim() || undefined;
            const cleanBoundOwners = emailPrefill?.bound_owner_emails
              ? normalizeBoundOwnerEmails(emailPrefill.bound_owner_emails)
              : undefined;
            const hasBoundOwners = Boolean(cleanBoundOwners && cleanBoundOwners.length > 0);
            const inboundEnabled =
              provider === 'smtp'
                ? false
                : hasBoundOwners
                  ? true
                  : (emailPrefill?.inbound_enabled ?? true);
            const sanitizedEmailPrefill: Record<string, unknown> = {
              provider,
              inbound_enabled: inboundEnabled,
              ...(cleanAddress ? { address: cleanAddress } : {}),
              ...(cleanDisplayName ? { display_name: cleanDisplayName } : {}),
              ...(cleanBoundOwners && cleanBoundOwners.length > 0
                ? { bound_owner_emails: cleanBoundOwners }
                : {}),
            };
            contentPayload = {
              id: msgId,
              card_id: cardId,
              kind: 'email_setup',
              card_kind: 'email_setup',
              ...(cleanTitle ? { title: cleanTitle } : {}),
              ...(cleanNote ? { prompt: cleanNote } : {}),
              setup_email: sanitizedEmailPrefill,
              blocks_presence: false,
              status: 'pending',
              expires_at: expiresAt,
              created_at: nowIso,
            };
          } else {
            const sanitizedAgentPrefill: Record<string, unknown> = {
              ...(input.agent_id ? { agent_id: input.agent_id } : {}),
            };
            contentPayload = {
              id: msgId,
              card_id: cardId,
              kind: 'external_agent_setup',
              card_kind: 'external_agent_setup',
              ...(cleanTitle ? { title: cleanTitle } : {}),
              ...(cleanNote ? { prompt: cleanNote } : {}),
              setup_external_agent: sanitizedAgentPrefill,
              blocks_presence: false,
              status: 'pending',
              expires_at: expiresAt,
              created_at: nowIso,
            };
          }

          const normalizedQuestions: InteractionQuestion[] = cleanNote
            ? [{ id: setupKind, prompt: cleanNote, kind: 'text', required: false }]
            : [];
          const deferredCard: DeferredTurnCard = {
            cardId,
            msgId,
            cardKind: setupKind,
            displayTitle,
            normalizedQuestions,
            contentPayload,
            expiresAt,
          };

          if (ctx.deferCardPersistence && ctx.onDeferredCard) {
            ctx.onDeferredCard(deferredCard);
            turnCardState.emittedQuestionCardInTurn = true;
            turnCardState.lastQuestionKind = 'setup_card';
            turnCardState.lastQuestionTitle = cleanTitle || setupKind;
            ctx.onToolExecuted?.({
              name: 'present',
              summary: cleanTitle || setupKind,
              ok: true,
              meta: { kind: 'setup', setup_kind: setupKind },
            });
            return {
              ok: true,
              kind: 'setup',
              card_id: cardId,
              message_id: msgId,
              setup_kind: setupKind,
              note: 'Interactive setup card is now shown in chat. Reply briefly and invite the user to finish entering credentials or signing in inside the card; never ask them to paste API keys or secrets in chat text.',
            };
          }

          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `INSERT INTO interaction_cards (
                     id, thread_id, message_id, run_id, approval_id, card_kind, title,
                     questions_json, status, blocks_presence, expires_at, created_at, updated_at
                   ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
              )
              .run(
                cardId,
                ctx.threadId,
                msgId,
                setupKind,
                displayTitle,
                JSON.stringify(normalizedQuestions),
                expiresAt,
                nowIso,
                nowIso,
              );
            ctx.db
              .prepare(
                `INSERT INTO messages (
                     id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
                   ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
              )
              .run(msgId, ctx.threadId, JSON.stringify(contentPayload), nowIso);
            appendEventLog(ctx.db, {
              eventType: 'card.updated',
              entityType: 'card',
              entityId: cardId,
              payload: {
                card_id: cardId,
                message_id: msgId,
                thread_id: ctx.threadId,
                status: 'pending',
              },
              createdAt: nowIso,
            });
            appendEventLog(ctx.db, {
              eventType: 'message.created',
              entityType: 'message',
              entityId: msgId,
              payload: {
                message_id: msgId,
                thread_id: ctx.threadId,
                role: 'card',
                content: contentPayload,
              },
              createdAt: nowIso,
            });
          });

          turnCardState.emittedQuestionCardInTurn = true;
          turnCardState.lastQuestionKind = 'setup_card';
          turnCardState.lastQuestionTitle = cleanTitle || setupKind;
          ctx.onToolExecuted?.({
            name: 'present',
            summary: cleanTitle || setupKind,
            ok: true,
            meta: { kind: 'setup', setup_kind: setupKind },
          });
          ctx.flushEvents();
          return {
            ok: true,
            kind: 'setup',
            card_id: cardId,
            message_id: msgId,
            setup_kind: setupKind,
            note: 'Interactive setup card is now shown in chat. Reply briefly and invite the user to finish entering credentials or signing in inside the card; never ask them to paste API keys or secrets in chat text.',
          };
        }

        if (input.kind === 'question') {
          const card_kind = input.card_kind ?? 'question';
          const title = input.title;
          const prompt = input.prompt;
          const questions = input.questions?.map((q) => InteractionQuestionSchema.parse(q));
          const options = input.options?.map((o) => ({
            id: String(o['id']),
            label: String(o['label']),
            ...(typeof o['meta'] === 'string' ? { meta: o['meta'] } : {}),
          }));
          if (turnCardState.emittedQuestionCardInTurn) {
            return {
              ok: false,
              deduplicated: true,
              note: `A structured card ("${turnCardState.lastQuestionTitle}") is already shown in chat this turn and is visible to the user now. Do not call present(kind="question") again for the same decision and never tell the user the card failed or did not load; reply briefly referencing the existing card.`,
            };
          }

          let normalizedQuestions: InteractionQuestion[];
          if (questions && questions.length > 0) {
            normalizedQuestions = questions.map((q) => {
              if (q.kind === 'theme' && (!q.options || q.options.length < 2)) {
                return {
                  ...q,
                  options: BUNDLED_THEME_OPTIONS.map((t) => ({
                    id: t.id,
                    label: t.label,
                    preview_color: t.preview_color,
                  })),
                };
              }
              return q;
            });
          } else if (card_kind === 'theme') {
            normalizedQuestions = [
              {
                id: 'q_theme',
                prompt: prompt?.trim() || title?.trim() || '挑一张喜欢的素笺底色',
                kind: 'theme',
                required: true,
                options: BUNDLED_THEME_OPTIONS.map((t) => ({
                  id: t.id,
                  label: t.label,
                  preview_color: t.preview_color,
                })),
              },
            ];
          } else {
            if (!options || options.length < 2) {
              return {
                ok: false,
                error:
                  'Rejected: choice questions MUST include at least 2 concrete options (or omit present and ask directly in prose).',
              };
            }
            normalizedQuestions = [
              {
                id: 'q1',
                prompt: prompt?.trim() || title?.trim() || '选一个方向',
                kind: 'single_select',
                required: true,
                options,
              },
            ];
          }

          for (const q of normalizedQuestions) {
            if (
              (q.kind === 'single_select' || q.kind === 'multi_select' || q.kind === 'theme') &&
              (!q.options || q.options.length < 2)
            ) {
              return {
                ok: false,
                error: `Rejected: question "${q.id}" requires at least 2 concrete options.`,
              };
            }
          }

          const msgId = `msg_${randomUUID()}`;
          const cardId = `crd_${randomUUID().slice(0, 12)}`;
          const nowIso = new Date().toISOString();
          const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
          const displayTitle = title?.trim() || normalizedQuestions[0]?.prompt || '轻声确认';
          const firstQ = normalizedQuestions[0]!;

          const contentPayload = {
            id: msgId,
            card_id: cardId,
            kind:
              card_kind === 'theme'
                ? 'theme'
                : normalizedQuestions.length === 1 && firstQ.kind === 'multi_select'
                  ? 'multi'
                  : normalizedQuestions.length === 1 && firstQ.kind === 'single_select'
                    ? 'choice'
                    : 'form',
            card_kind,
            title: displayTitle,
            prompt: firstQ.prompt,
            ...(firstQ.options ? { options: firstQ.options } : {}),
            questions: normalizedQuestions,
            blocks_presence: false,
            status: 'pending',
            expires_at: expiresAt,
          };

          const deferredCard: DeferredTurnCard = {
            cardId,
            msgId,
            cardKind: card_kind,
            displayTitle,
            normalizedQuestions,
            contentPayload,
            expiresAt,
          };

          if (ctx.deferCardPersistence && ctx.onDeferredCard) {
            ctx.onDeferredCard(deferredCard);
            turnCardState.emittedQuestionCardInTurn = true;
            turnCardState.lastQuestionKind = 'question';
            turnCardState.lastQuestionTitle = displayTitle;
            ctx.onToolExecuted?.({
              name: 'present',
              summary: `轻声确认：${displayTitle}`,
              ok: true,
              meta: { kind: 'question', card_kind },
            });
            return {
              ok: true,
              kind: 'question',
              card_id: cardId,
              message_id: msgId,
              question_count: normalizedQuestions.length,
            };
          }

          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `INSERT INTO interaction_cards (
                   id, thread_id, message_id, run_id, approval_id, card_kind, title,
                   questions_json, status, blocks_presence, expires_at, created_at, updated_at
                 ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
              )
              .run(
                cardId,
                ctx.threadId,
                msgId,
                card_kind,
                displayTitle,
                JSON.stringify(normalizedQuestions),
                expiresAt,
                nowIso,
                nowIso,
              );

            ctx.db
              .prepare(
                `INSERT INTO messages (
                   id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
                 ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
              )
              .run(msgId, ctx.threadId, JSON.stringify(contentPayload), nowIso);

            appendEventLog(ctx.db, {
              eventType: 'card.updated',
              entityType: 'card',
              entityId: cardId,
              payload: {
                card_id: cardId,
                message_id: msgId,
                thread_id: ctx.threadId,
                status: 'pending',
              },
              createdAt: nowIso,
            });
            appendEventLog(ctx.db, {
              eventType: 'message.created',
              entityType: 'message',
              entityId: msgId,
              payload: {
                message_id: msgId,
                thread_id: ctx.threadId,
                role: 'card',
                content: contentPayload,
              },
              createdAt: nowIso,
            });
          });

          turnCardState.emittedQuestionCardInTurn = true;
          turnCardState.lastQuestionKind = 'question';
          turnCardState.lastQuestionTitle = displayTitle;
          ctx.onToolExecuted?.({
            name: 'present',
            summary: `轻声确认：${displayTitle}`,
            ok: true,
            meta: { kind: 'question', card_kind },
          });
          ctx.flushEvents();
          return {
            ok: true,
            kind: 'question',
            card_id: cardId,
            message_id: msgId,
            question_count: normalizedQuestions.length,
          };
        }

        // kind === 'media'
        const { title, blocks, library_item_ids, asset_ids, asset_paths } = input;
        const manifest = resolveAvatarAssetManifest(ctx.db);
        const stateByKey = new Map(manifest.states.map((entry) => [entry.state, entry]));
        const pathEntries = new Map<
          string,
          {
            readonly kind: 'image' | 'video' | 'audio' | 'file';
            readonly label: string;
            readonly title: string;
          }
        >();
        for (const entry of manifest.states) {
          pathEntries.set(entry.poster, {
            kind: 'image',
            label: entry.label,
            title: `${manifest.displayName} · ${entry.label}`,
          });
          if (entry.video) {
            pathEntries.set(entry.video, {
              kind: 'video',
              label: entry.label,
              title: `${manifest.displayName} · ${entry.label}`,
            });
          }
          if (entry.clips) {
            for (const [clipName, clipPath] of Object.entries(entry.clips)) {
              pathEntries.set(clipPath, {
                kind: 'video',
                label: `${entry.label} · ${clipName}`,
                title: `${manifest.displayName} · ${entry.label} (${clipName})`,
              });
            }
          }
        }

        const rendered: ContentBlock[] = [];
        const issues: string[] = [];
        let blocking = false;
        const ambiguousHtmlApps: Array<{
          readonly library_item_id: string;
          readonly title: string;
          readonly board_id: string | null;
          readonly presentation_surface: 'micro_card' | 'app_bundle';
          readonly exportable_as_single_html: boolean;
          readonly blocks: {
            readonly send_file?: ContentBlock;
            readonly show_app?: ContentBlock;
          };
          readonly note?: string;
        }> = [];
        if (blocks && blocks.length > 0) {
          const parsedBlocks: ContentBlock[] = [];
          for (const rawBlock of blocks) {
            if (
              rawBlock &&
              typeof rawBlock === 'object' &&
              (rawBlock as Record<string, unknown>)['type'] === 'delivery_group'
            ) {
              issues.push('delivery_group_not_allowed_in_present_media');
              blocking = true;
              continue;
            }
            const parsed = ContentBlockSchema.safeParse(rawBlock);
            if (!parsed.success) {
              const firstIssue = parsed.error.issues[0];
              const pathLabel = firstIssue?.path?.join('.') || 'block';
              const blockType =
                rawBlock &&
                typeof rawBlock === 'object' &&
                typeof (rawBlock as Record<string, unknown>)['type'] === 'string'
                  ? String((rawBlock as Record<string, unknown>)['type'])
                  : 'unknown';
              if (
                blockType === 'comparison_table' ||
                blockType === 'slider' ||
                blockType === 'rating'
              ) {
                issues.push(`invalid_declarative_block:${blockType}`);
              } else {
                issues.push(`invalid_block:${blockType}:${pathLabel}`);
              }
              blocking = true;
              continue;
            }
            parsedBlocks.push(parsed.data);
          }
          if (parsedBlocks.length > 0) {
            const checked = validatePresentMediaBlocks(
              ctx.db,
              parsedBlocks,
              ctx.emittedDeclarativeBlockIds,
            );
            rendered.push(...checked.valid);
            issues.push(...checked.issues);
            if (checked.blocking) blocking = true;
          }
        }

        if (library_item_ids && library_item_ids.length > 0) {
          const presentedLibraryBlockTypes = new Map<string, string>();
          for (const block of rendered) {
            if ('library_item_id' in block && typeof block.library_item_id === 'string') {
              presentedLibraryBlockTypes.set(block.library_item_id, block.type);
            }
          }
          for (const id of library_item_ids) {
            const row = ctx.db
              .prepare(
                `SELECT ${LIBRARY_BLOCK_COLUMNS}
                 FROM library_items WHERE id = ? AND deleted_at IS NULL`,
              )
              .get(id) as LibraryBlockRow | undefined;
            if (!row) {
              issues.push(`library_item_not_found:${id}`);
              blocking = true;
              continue;
            }
            const autoBlock = buildLibraryItemBlock(row);
            const previousType = presentedLibraryBlockTypes.get(row.id);
            if (previousType !== undefined) {
              issues.push(
                `${previousType === autoBlock.type ? 'duplicate' : 'conflicting'}_library_presentation:${row.id}`,
              );
              blocking = true;
              continue;
            }
            presentedLibraryBlockTypes.set(row.id, autoBlock.type);
            const isBundle = row.presentation_surface === 'app_bundle';
            const board = findHtmlAppBoard(ctx.db, row);
            if (board || isBundle) {
              issues.push(
                isBundle
                  ? `app_bundle_requires_show_app:${row.id}`
                  : `html_app_item_requires_explicit_block:${row.id}`,
              );
              blocking = true;
              ambiguousHtmlApps.push({
                library_item_id: row.id,
                title: row.title,
                board_id: board?.id ?? null,
                presentation_surface: isBundle ? 'app_bundle' : 'micro_card',
                exportable_as_single_html: !isBundle,
                blocks: {
                  ...(!isBundle
                    ? {
                        send_file: {
                          type: 'file' as const,
                          title: row.title,
                          mime_type: row.mime_type || 'text/html',
                          bytes: row.bytes,
                          library_item_id: row.id,
                        },
                      }
                    : {}),
                  ...(board
                    ? {
                        show_app: {
                          type: 'board_preview' as const,
                          board_id: board.id,
                          slug: board.slug,
                          title: board.title,
                        },
                      }
                    : {}),
                },
                ...(isBundle
                  ? {
                      note: 'This app contains multiple files or backend dependencies and cannot be exported as a single runnable HTML file; do not send it as a file block. Use show_app to display the app.',
                    }
                  : {}),
              });
              continue;
            }
            rendered.push(autoBlock);
          }
        }

        const avatarImageEntries = manifest.states.map((entry) => ({
          url: entry.poster,
          ...(entry.video ? { video_url: entry.video } : {}),
          label: entry.label,
          caption: `${manifest.displayName} · ${entry.label}`,
        }));

        if (asset_ids && asset_ids.length > 0) {
          for (const assetId of asset_ids) {
            const cleanId = assetId.trim();
            if (
              cleanId === 'avatar:all' ||
              cleanId === 'avatar:gallery' ||
              cleanId === 'avatar:states'
            ) {
              rendered.push({
                type: 'gallery',
                title: title?.trim() || `${manifest.displayName} · 七态原样`,
                images: avatarImageEntries,
              });
              continue;
            }
            if (cleanId.startsWith('avatar:')) {
              const stateKey = cleanId.slice('avatar:'.length);
              const stateEntry = stateByKey.get(
                stateKey as (typeof manifest.states)[number]['state'],
              );
              if (stateEntry) {
                rendered.push({
                  type: 'gallery',
                  title: title?.trim() || `${manifest.displayName} · ${stateEntry.label}`,
                  images: [
                    {
                      url: stateEntry.poster,
                      ...(stateEntry.video ? { video_url: stateEntry.video } : {}),
                      label: stateEntry.label,
                      caption: `${manifest.displayName} · ${stateEntry.label}`,
                    },
                  ],
                });
                continue;
              }
              const clipName = stateKey.replace(/^working-/, '');
              const workingEntry = stateByKey.get('working');
              const clipPath = workingEntry?.clips?.[clipName];
              if (clipName && clipPath) {
                rendered.push({
                  type: 'video',
                  url: clipPath,
                  poster_url: workingEntry.poster,
                  caption: `${manifest.displayName} · 忙碌 · ${clipName}`,
                });
                continue;
              }
            }
            issues.push(`unknown_asset_id:${cleanId}`);
            blocking = true;
          }
        }

        if (asset_paths && asset_paths.length > 0) {
          for (const rawPath of asset_paths) {
            const cleanPath = rawPath.trim();
            const entry = pathEntries.get(cleanPath);
            if (!entry) {
              issues.push(`unknown_asset_path:${cleanPath}`);
              blocking = true;
              continue;
            }
            if (entry.kind === 'image') {
              rendered.push({
                type: 'image',
                url: cleanPath,
                alt: entry.title,
                caption: entry.title,
              });
            } else if (entry.kind === 'video') {
              rendered.push({ type: 'video', url: cleanPath, caption: entry.title });
            } else if (entry.kind === 'audio') {
              rendered.push({ type: 'audio', url: cleanPath, title: entry.title });
            } else {
              rendered.push({
                type: 'file',
                title: entry.title,
                mime_type: 'application/octet-stream',
                url: cleanPath,
              });
            }
          }
        }

        if (ambiguousHtmlApps.length > 0) {
          const hasBundle = ambiguousHtmlApps.some((item) => !item.exportable_as_single_html);
          return {
            ok: false,
            error: hasBundle
              ? 'HTML app items cannot be auto-presented from library_item_ids[]. Multi-file or backend-dependent apps (app_bundle) cannot be exported as a single runnable HTML file and must only be shown with show_app; single-file HTML apps can use send_file or show_app. Nothing was emitted; retry once with the exact blocks listed in html_app_items.'
              : 'HTML app items cannot be auto-presented from library_item_ids[]. Use explicit blocks[]: a "file" block with the item library_item_id sends the HTML file, and a "board_preview" block with the board_id shows the app. Nothing was emitted; retry once with the exact blocks listed in html_app_items.',
            issues,
            html_app_items: ambiguousHtmlApps,
            rendered_count: 0,
            hint: hasBundle
              ? 'show_app displays the interactive app; app_bundle items do not support send_file because they are not a single runnable HTML file.'
              : 'send_file sends the original .html file; show_app displays the interactive app.',
          };
        }

        if (blocking) {
          const appBundleFileBlocked = issues.some((issue) =>
            issue.startsWith('app_bundle_cannot_be_sent_as_file:'),
          );
          const involvesUnknownAsset = issues.some(
            (issue) =>
              issue.startsWith('unknown_asset_id:') || issue.startsWith('unknown_asset_path:'),
          );
          return {
            ok: false,
            error: appBundleFileBlocked
              ? 'present(kind="media") rejected the whole call because an app bundle contains multiple files or backend dependencies and cannot be exported as a single runnable HTML file. Nothing was emitted; show the app with an explicit board_preview block instead of a file block.'
              : involvesUnknownAsset
                ? 'Some asset references could not be presented; nothing was emitted. Use only the available manifest asset IDs or paths.'
                : 'present(kind="media") rejected the whole call because some items were invalid; nothing was emitted. Fix the listed issues and retry.',
            issues,
            rendered_count: 0,
            ...(involvesUnknownAsset
              ? {
                  available_asset_ids: [
                    'avatar:all',
                    ...manifest.states.map((entry) => entry.assetId),
                    ...manifest.extraAssetIds,
                  ],
                  available_asset_paths: [...pathEntries.keys()].slice(0, 24),
                  hint: 'For your avatar call present({ kind: "media", asset_ids: ["avatar:all"] }); choose asset IDs or paths from available_asset_ids/available_asset_paths.',
                }
              : appBundleFileBlocked
                ? {
                    hint: 'Use an explicit board_preview block to show the app. Do not send an app_bundle item as a file block.',
                  }
                : {}),
          };
        }

        if (rendered.length === 0) {
          const recent = ctx.db
            .prepare(
              `SELECT id, title FROM library_items
               WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 8`,
            )
            .all() as Array<{ id: string; title: string }>;
          return {
            ok: false,
            error:
              'Nothing could be presented. Provide blocks[], library_item_ids[], asset_ids[] (e.g. avatar:all), or asset_paths[] from <self_manifest>.',
            issues,
            rendered_count: 0,
            available_asset_ids: [
              'avatar:all',
              ...manifest.states.map((entry) => entry.assetId),
              ...manifest.extraAssetIds,
            ],
            available_asset_paths: [...pathEntries.keys()].slice(0, 24),
            recent_library_items: recent,
            hint: 'For your avatar call present({ kind: "media", asset_ids: ["avatar:all"] }). For unambiguous Collection media/documents pass library_item_ids[]; for a single-file HTML app send an explicit file block with its library_item_id or show the app with an explicit board_preview block; multi-file or backend-dependent apps can only be shown with board_preview.',
          };
        }

        for (const block of rendered) {
          if (
            block.type === 'comparison_table' ||
            block.type === 'slider' ||
            block.type === 'rating'
          ) {
            ctx.emittedDeclarativeBlockIds?.add(block.id);
          }
        }
        ctx.onBlocksEmitted?.(rendered);
        ctx.onToolExecuted?.({
          name: 'present',
          summary: `呈递内容 (${rendered.length})`,
          ok: true,
          meta: { kind: 'media', rendered_count: rendered.length },
        });
        return {
          ok: true,
          kind: 'media',
          rendered_count: rendered.length,
          block_types: rendered.map((block) => block.type),
          ...(issues.length > 0 ? { issues } : {}),
        };
      },
    }),
  };
}
