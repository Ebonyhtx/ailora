import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  AiloraError,
  CANONICAL_SKILL_TOOL_NAMES,
  MAX_SKILL_EGRESS_DOMAINS,
  isValidEgressDomain,
  normalizeEgressDomain,
  type PluginComponentStatus,
  type PluginComponentType,
  type PluginDetail,
  type PluginSourceType,
} from '@ailora/protocol';
import {
  assertSafeRelativePluginPath,
  parsePluginFiles,
  readPluginArchiveToFiles,
  readPluginDirectoryToFiles,
  sha256Hex,
  type ParsedPluginPackage,
} from '../../config/plugin-format.js';
import {
  appendAuditLog,
  appendEventLog,
  onImmediateTxCommit,
  onImmediateTxRollback,
  withImmediateTxIfNeeded,
} from '../tx.js';
import {
  componentRowFromParsed,
  getComponentRow,
  isApprovalState,
  isHookIsolationBlocked,
  parseJson,
  previewFromParsed,
  refreshPluginStatus,
  secureDir,
  stagingRoot,
  upsertPluginRow,
} from './helpers.js';
import { ensureMigrated, requirePlugin } from './migration.js';
import {
  activateStagedSnapshot,
  pruneHistorySnapshots,
  readHistoryFiles,
  readHistorySnapshot,
  readSnapshotFiles,
  rollbackActivatedSnapshot,
  stageSnapshotFiles,
  writeHistorySnapshot,
} from './snapshots.js';
import {
  BUILTIN_PLUGIN_NAME,
  type ComponentRow,
  type ConfirmStagedImportResult,
  type PluginRow,
  type PluginSourceMeta,
  type PluginStagePreview,
  type PluginStoreContext,
  type StagedImportMeta,
} from './types.js';

export function upsertParsedComponents(
  ctx: PluginStoreContext,
  pluginName: string,
  pluginVersion: string,
  parsed: ParsedPluginPackage,
  nowIso: string,
  existingByKey: Map<string, ComponentRow>,
  options?: {
    readonly preserveApprovals?: boolean | undefined;
    readonly previousApprovedByKey?:
      ReadonlyMap<string, { readonly digest: string; readonly at: string }> | undefined;
  },
): void {
  const seen = new Set<string>();
  for (const comp of parsed.components) {
    const keyId = `${comp.componentType}:${comp.componentKey}`;
    seen.add(keyId);
    const prev = existingByKey.get(keyId);
    const sameDigest = prev !== undefined && prev.digest === comp.digest;
    let approvalState = comp.approvalState;
    let approvalId: string | null = null;
    let approvedAt: string | null = null;
    let approvedDigest: string | null = null;
    let status = comp.status;
    let enabled = comp.enabled;
    if (options?.preserveApprovals && prev && sameDigest) {
      const prevApproval = isApprovalState(prev.approval_state)
        ? prev.approval_state
        : 'not_required';
      approvalState = comp.approvalState === 'not_required' ? 'not_required' : prevApproval;
      if (
        prev.status === 'quarantined' &&
        prev.vetting_status === 'verified' &&
        prev.quarantine_reason === 'consecutive_failures_3'
      ) {
        status = 'quarantined';
        enabled = false;
      } else if (comp.status === 'invalid' || comp.status === 'unsupported') {
        // Reinstalling the same digest never launders invalid/unsupported components into
        // disabled/ready; they must keep blocking until the package itself is fixed.
        status = comp.status;
        enabled = false;
        approvalState = comp.approvalState;
        approvalId = null;
        approvedAt = null;
        approvedDigest = null;
      } else if (comp.approvalState === 'not_required') {
        enabled = prev.enabled === 1;
        status = comp.status === 'quarantined' ? 'quarantined' : enabled ? comp.status : 'disabled';
      } else {
        if (prevApproval === 'approved' && prev.approved_digest === comp.digest) {
          approvalId = prev.approval_id;
          approvedAt = prev.approved_at;
          approvedDigest = prev.approved_digest;
          status = prev.enabled === 1 ? 'ready' : 'disabled';
          enabled = prev.enabled === 1;
        } else if (prevApproval === 'revoked') {
          status =
            comp.status === 'quarantined'
              ? 'quarantined'
              : prev.enabled === 1
                ? 'needs_approval'
                : 'disabled';
          enabled = prev.enabled === 1;
        } else if (prevApproval === 'pending') {
          status =
            comp.status === 'quarantined'
              ? 'quarantined'
              : prev.enabled === 1
                ? 'needs_approval'
                : 'disabled';
          enabled = prev.enabled === 1;
        } else if (prevApproval === 'approved') {
          status = comp.status === 'quarantined' ? 'quarantined' : comp.status;
        }
      }
    }
    if (
      comp.componentType === 'mcp' &&
      status !== 'needs_approval' &&
      status !== 'invalid' &&
      status !== 'unsupported'
    ) {
      if (approvalState === 'approved' && approvedDigest === comp.digest) {
        status = enabled ? 'ready' : 'disabled';
      } else if (comp.status === 'needs_approval' && !options?.preserveApprovals) {
        status = 'needs_approval';
        approvalState = 'pending';
      }
    }
    if (comp.componentType === 'hook' && isHookIsolationBlocked(comp.config)) {
      enabled = false;
      status = 'disabled';
      approvalState = 'not_required';
      approvalId = null;
      approvedAt = null;
      approvedDigest = null;
    }
    if (comp.componentType === 'skill') {
      const broader = Boolean(comp.config['broader_scope']);
      if (broader && comp.status !== 'quarantined' && comp.status !== 'invalid') {
        if (approvalState === 'approved' && approvedDigest === comp.digest) {
          status = enabled ? 'ready' : 'disabled';
        } else if (!options?.preserveApprovals) {
          approvalState = 'pending';
          status = enabled ? 'needs_approval' : 'disabled';
        }
      }
    }
    const config =
      comp.componentType === 'skill'
        ? {
            ...comp.config,
            skill_sha256:
              comp.config['skill_sha256'] ??
              (() => {
                const rootRel =
                  typeof comp.config['skill_root_rel'] === 'string'
                    ? comp.config['skill_root_rel']
                    : null;
                const skillMdPath =
                  rootRel === '.'
                    ? 'SKILL.md'
                    : rootRel
                      ? `${rootRel}/SKILL.md`
                      : `skills/${String(comp.config['skill_dir'] ?? comp.componentKey)}/SKILL.md`;
                const bytes = parsed.files.get(skillMdPath);
                return bytes ? sha256Hex(bytes) : undefined;
              })(),
          }
        : comp.config;
    const previousFromUpdate = options?.previousApprovedByKey?.get(keyId);
    const previousDigest = previousFromUpdate
      ? previousFromUpdate.digest
      : sameDigest && prev
        ? prev.previous_approved_digest
        : null;
    const previousAt = previousFromUpdate
      ? previousFromUpdate.at
      : sameDigest && prev
        ? prev.previous_approved_at
        : null;
    const nextTrialStatus = sameDigest && prev ? prev.trial_status : null;
    const nextTrialResultJson = sameDigest && prev ? prev.trial_result_json : '{}';
    const nextConsecutiveFailures = sameDigest && prev ? prev.consecutive_failures : 0;
    const row = componentRowFromParsed(pluginName, pluginVersion, comp, nowIso, {
      approvalState,
      approvalId,
      approvedAt,
      approvedDigest,
      status,
      enabled,
      configPatch: config,
    });
    if (prev) {
      ctx.db
        .prepare(
          `UPDATE plugin_components SET
             source_path = ?, display_name = ?, digest = ?, enabled = ?, status = ?,
             config_json = ?, allowed_tools_json = ?, egress_domains_json = ?,
             vetting_status = ?, quarantine_reason = ?, approval_state = ?,
             approved_digest = ?, approval_id = ?, approved_at = ?, error_json = ?,
             previous_approved_digest = ?, previous_approved_at = ?,
             trial_status = ?, trial_result_json = ?, consecutive_failures = ?,
             updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(
          row['source_path'] as string,
          row['display_name'] as string,
          row['digest'] as string,
          row['enabled'] as number,
          row['status'] as string,
          row['config_json'] as string,
          row['allowed_tools_json'] as string,
          row['egress_domains_json'] as string,
          row['vetting_status'] as string | null,
          row['quarantine_reason'] as string | null,
          row['approval_state'] as string,
          row['approved_digest'] as string | null,
          row['approval_id'] as string | null,
          row['approved_at'] as string | null,
          row['error_json'] as string,
          previousDigest,
          previousAt,
          nextTrialStatus,
          nextTrialResultJson,
          nextConsecutiveFailures,
          nowIso,
          pluginName,
          comp.componentType,
          comp.componentKey,
        );
    } else {
      ctx.db
        .prepare(
          `INSERT INTO plugin_components (
             plugin_name, component_type, component_key, source_path, display_name, digest,
             enabled, status, config_json, allowed_tools_json, egress_domains_json,
             vetting_status, quarantine_reason, approval_state, approved_digest,
             approval_id, approved_at, error_json, usage_count, success_count,
             failure_count, score, last_used_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1.0, NULL, ?, ?)`,
        )
        .run(
          row['plugin_name'] as string,
          row['component_type'] as string,
          row['component_key'] as string,
          row['source_path'] as string,
          row['display_name'] as string,
          row['digest'] as string,
          row['enabled'] as number,
          row['status'] as string,
          row['config_json'] as string,
          row['allowed_tools_json'] as string,
          row['egress_domains_json'] as string,
          row['vetting_status'] as string | null,
          row['quarantine_reason'] as string | null,
          row['approval_state'] as string,
          row['approved_digest'] as string | null,
          row['approval_id'] as string | null,
          row['approved_at'] as string | null,
          row['error_json'] as string,
          nowIso,
          nowIso,
        );
    }
  }
  for (const [keyId, prev] of existingByKey) {
    if (seen.has(keyId)) continue;
    ctx.db
      .prepare(
        'DELETE FROM plugin_components WHERE plugin_name = ? AND component_type = ? AND component_key = ?',
      )
      .run(pluginName, prev.component_type, prev.component_key);
  }
}

export function commitPackage(
  ctx: PluginStoreContext,
  parsed: ParsedPluginPackage,
  meta: {
    readonly sourceType: PluginSourceType;
    readonly sourceRef: string | null;
    readonly archiveSha256?: string | null | undefined;
  },
  actor: string,
  nowIso: string,
): PluginDetail {
  if (parsed.manifest.name === BUILTIN_PLUGIN_NAME) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugin name is reserved');
  }
  const existing = ctx.db
    .prepare('SELECT * FROM plugins WHERE name = ?')
    .get(parsed.manifest.name) as PluginRow | undefined;
  if (existing?.source_type === 'builtin') {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugins are read-only');
  }
  const existingCompRows = existing
    ? (ctx.db
        .prepare('SELECT * FROM plugin_components WHERE plugin_name = ?')
        .all(parsed.manifest.name) as unknown as ComponentRow[])
    : [];
  const existingByKey = new Map<string, ComponentRow>();
  for (const row of existingCompRows) {
    existingByKey.set(`${row.component_type}:${row.component_key}`, row);
  }
  const existingFiles = existing ? readSnapshotFiles(ctx.dataDir, parsed.manifest.name) : null;
  const previousApprovedByKey = new Map<string, { readonly digest: string; readonly at: string }>();
  const keepHistoryDigests: string[] = [];
  if (existing && existingFiles) {
    for (const row of existingCompRows) {
      const keyId = `${row.component_type}:${row.component_key}`;
      if (row.approval_state === 'approved' && row.previous_approved_digest) {
        keepHistoryDigests.push(row.previous_approved_digest);
      }
      const approvedDigest =
        row.approval_state === 'approved' && row.approved_digest ? row.approved_digest : null;
      if (!approvedDigest) continue;
      const nextComp = parsed.components.find(
        (comp) =>
          comp.componentType === row.component_type && comp.componentKey === row.component_key,
      );
      if (nextComp && nextComp.digest === approvedDigest) continue;
      if (writeHistorySnapshot(ctx.dataDir, parsed.manifest.name, approvedDigest, existingFiles)) {
        previousApprovedByKey.set(keyId, {
          digest: approvedDigest,
          at: row.approved_at ?? nowIso,
        });
        keepHistoryDigests.push(approvedDigest);
      }
    }
  }
  if (existing) pruneHistorySnapshots(ctx.dataDir, parsed.manifest.name, keepHistoryDigests);
  const filesForStaging = new Map<string, Buffer>(parsed.files);
  const refreshedHistory = existing
    ? readHistoryFiles(ctx.dataDir, parsed.manifest.name)
    : new Map<string, Buffer>();
  for (const [rel, data] of refreshedHistory) {
    filesForStaging.set(rel, data);
  }
  const stagedSnapshot = stageSnapshotFiles(ctx.dataDir, parsed.manifest.name, filesForStaging);
  let snapshotActivated = false;
  try {
    withImmediateTxIfNeeded(ctx.db, () => {
      const enabled = existing ? existing.enabled === 1 : true;
      upsertPluginRow(ctx.db, {
        name: parsed.manifest.name,
        displayName: parsed.displayName,
        description: parsed.description,
        version: parsed.version,
        sourceType: meta.sourceType,
        sourceRef: meta.sourceRef,
        archiveSha256: meta.archiveSha256 ?? parsed.archiveSha256,
        manifestSha256: parsed.manifestSha256,
        enabled,
        status: 'ready',
        error: parsed.warnings.length > 0 ? { warnings: parsed.warnings } : {},
        nowIso,
      });
      upsertParsedComponents(
        ctx,
        parsed.manifest.name,
        parsed.version,
        parsed,
        nowIso,
        existingByKey,
        {
          preserveApprovals: Boolean(existing),
          ...(previousApprovedByKey.size > 0 ? { previousApprovedByKey } : {}),
        },
      );
      refreshPluginStatus(ctx.db, parsed.manifest.name, nowIso);
      appendAuditLog(ctx.db, {
        actor,
        plane: 'capabilities',
        action: existing ? 'plugin.updated' : 'plugin.installed',
        targetRef: parsed.manifest.name,
        metadata: {
          source_type: meta.sourceType,
          source_ref: meta.sourceRef,
          archive_sha256: meta.archiveSha256 ?? parsed.archiveSha256,
          manifest_sha256: parsed.manifestSha256,
          components: parsed.components.map((c) => ({
            type: c.componentType,
            key: c.componentKey,
            status: c.status,
            approval_state: c.approvalState,
          })),
        },
        timestamp: nowIso,
      });
      appendEventLog(ctx.db, {
        eventType: 'settings.updated',
        entityType: 'plugin',
        entityId: parsed.manifest.name,
        payload: { plugin_name: parsed.manifest.name, status: 'installed' },
        createdAt: nowIso,
      });
      const activated = activateStagedSnapshot(stagedSnapshot);
      snapshotActivated = true;
      onImmediateTxRollback(ctx.db, () => rollbackActivatedSnapshot(activated));
      onImmediateTxCommit(ctx.db, () => {
        if (activated.hadTarget && existsSync(activated.backupDir)) {
          rmSync(activated.backupDir, { recursive: true, force: true });
        }
      });
    });
  } catch (err) {
    if (!snapshotActivated) {
      rmSync(stagedSnapshot.stagingDir, { recursive: true, force: true });
    }
    throw err;
  }
  return requirePlugin(ctx, parsed.manifest.name);
}

export function stageFiles(
  ctx: PluginStoreContext,
  files: ReadonlyMap<string, Buffer>,
  meta: PluginSourceMeta,
  nowIso = new Date().toISOString(),
): PluginStagePreview {
  ctx.ensureSchema();
  const parsed = parsePluginFiles(files, {
    archiveSha256: meta.archiveSha256,
    preferredSkillName: meta.preferredSkillName,
    packageFormatHint: meta.packageFormatHint,
  });
  if (parsed.manifest.name === BUILTIN_PLUGIN_NAME) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugin name is reserved');
  }
  const ticketId = `plt_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const stageDir = join(stagingRoot(ctx.dataDir), ticketId);
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  secureDir(stageDir);
  for (const [relRaw, bytes] of files) {
    const rel = assertSafeRelativePluginPath(relRaw);
    const abs = resolve(stageDir, 'files', rel);
    const base = resolve(stageDir, 'files');
    if (!abs.startsWith(base + sep)) {
      throw new AiloraError('ERR_VALIDATION', `Staged plugin path escapes directory: "${relRaw}"`);
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
  }
  const archiveSha = meta.archiveSha256 ?? parsed.archiveSha256;
  const fileList = [...files.keys()]
    .filter((p) => p !== '.history' && !p.startsWith('.history/'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const scriptFiles = fileList.filter((p) => p.startsWith('scripts/') || p.includes('/scripts/'));
  const stageMeta: StagedImportMeta = {
    ticket_id: ticketId,
    source_type: meta.sourceType,
    source_ref: meta.sourceRef,
    archive_sha256: archiveSha,
    package_format: parsed.packageFormat,
    ...(meta.preferredSkillName ? { preferred_skill_name: meta.preferredSkillName } : {}),
    expected_manifest_sha256: parsed.manifestSha256,
    created_at: nowIso,
  };
  writeFileSync(join(stageDir, 'meta.json'), JSON.stringify(stageMeta, null, 2));
  return {
    ticket_id: ticketId,
    plugin_name: parsed.manifest.name,
    display_name: parsed.displayName,
    version: parsed.version,
    description: parsed.description,
    package_format: parsed.packageFormat,
    source_type: meta.sourceType,
    source_ref: meta.sourceRef,
    archive_sha256: archiveSha,
    manifest_sha256: parsed.manifestSha256,
    file_list: fileList,
    script_files: scriptFiles,
    hook_isolation_notices: parsed.hookIsolationNotices ?? [],
    ...(parsed.suggestedPermissions ? { suggested_permissions: parsed.suggestedPermissions } : {}),
    warnings: parsed.warnings,
    components: previewFromParsed(parsed),
    requires_confirmation: true,
  };
}

export function stageArchive(
  ctx: PluginStoreContext,
  zipBuffer: Buffer,
  meta: PluginSourceMeta,
): PluginStagePreview {
  const { files, archiveSha256 } = readPluginArchiveToFiles(zipBuffer);
  return stageFiles(ctx, files, {
    sourceType: meta.sourceType,
    sourceRef: meta.sourceRef,
    archiveSha256: meta.archiveSha256 ?? archiveSha256,
    preferredSkillName: meta.preferredSkillName,
    packageFormatHint: meta.packageFormatHint,
  });
}

export function stageDirectory(
  ctx: PluginStoreContext,
  directoryPath: string,
  sourceType: PluginSourceType = 'directory',
  options?: {
    readonly preferredSkillName?: string | undefined;
    readonly packageFormatHint?: PluginSourceMeta['packageFormatHint'];
    readonly sourceRef?: string | null | undefined;
  },
): PluginStagePreview {
  const files = readPluginDirectoryToFiles(directoryPath);
  return stageFiles(ctx, files, {
    sourceType,
    sourceRef: options?.sourceRef ?? directoryPath,
    archiveSha256: undefined,
    preferredSkillName: options?.preferredSkillName,
    packageFormatHint: options?.packageFormatHint,
  });
}

function loadStagedImport(
  dataDir: string,
  ticketId: string,
): {
  readonly meta: StagedImportMeta;
  readonly files: Map<string, Buffer>;
} {
  if (!/^plt_[a-zA-Z0-9]{6,32}$/.test(ticketId)) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid plugin confirmation ticket');
  }
  const stageDir = join(stagingRoot(dataDir), ticketId);
  const metaPath = join(stageDir, 'meta.json');
  if (!existsSync(metaPath)) {
    throw new AiloraError('ERR_NOT_FOUND', `Plugin import ticket "${ticketId}" not found`);
  }
  let meta: StagedImportMeta;
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8')) as StagedImportMeta;
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Invalid plugin import staging metadata');
  }
  const filesRoot = join(stageDir, 'files');
  const files = new Map<string, Buffer>();
  if (existsSync(filesRoot)) {
    const walk = (dir: string, relDir: string): void => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, ent.name);
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) {
          throw new AiloraError('ERR_VALIDATION', `Staged plugin contains symlink "${rel}"`);
        }
        if (st.isDirectory()) walk(abs, rel);
        else if (st.isFile()) files.set(assertSafeRelativePluginPath(rel), readFileSync(abs));
      }
    };
    walk(filesRoot, '');
  }
  return { meta, files };
}

export function confirmStagedImport(
  ctx: PluginStoreContext,
  ticketId: string,
  decision: 'confirm' | 'cancel',
  actor: string,
  nowIso = new Date().toISOString(),
  options?: {
    readonly approveSkillsOnConfirm?: boolean | undefined;
    readonly approveSandboxShell?: boolean | undefined;
    readonly approvedEgressDomains?: readonly string[] | undefined;
    readonly approvalId?: string | undefined;
    readonly expectedManifestSha256?: string | undefined;
  },
): ConfirmStagedImportResult {
  const { meta, files } = loadStagedImport(ctx.dataDir, ticketId);
  const stageDir = join(stagingRoot(ctx.dataDir), ticketId);
  if (decision === 'cancel') {
    rmSync(stageDir, { recursive: true, force: true });
    withImmediateTxIfNeeded(ctx.db, () => {
      appendAuditLog(ctx.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.import_cancelled',
        targetRef: ticketId,
        metadata: { source_type: meta.source_type, source_ref: meta.source_ref },
        timestamp: nowIso,
      });
    });
    return { ok: true, cancelled: true, ticket_id: ticketId };
  }
  const parsed = parsePluginFiles(files, {
    archiveSha256: meta.archive_sha256,
    preferredSkillName: meta.preferred_skill_name,
    packageFormatHint: meta.package_format,
  });
  const expectedSha = options?.expectedManifestSha256 ?? meta.expected_manifest_sha256;
  if (expectedSha && parsed.manifestSha256 !== expectedSha) {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      'Staged skill/plugin digest changed before confirmation; please re-stage and inspect again',
    );
  }
  const validatedApprovedDomains: string[] = [];
  if (options?.approvedEgressDomains !== undefined) {
    const seen = new Set<string>();
    for (const rawDomain of options.approvedEgressDomains) {
      const clean = normalizeEgressDomain(rawDomain);
      if (!clean || clean.includes('*') || !isValidEgressDomain(clean)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Invalid approved egress domain "${rawDomain}" (wildcards and non-hostnames are forbidden)`,
        );
      }
      if (!seen.has(clean)) {
        seen.add(clean);
        validatedApprovedDomains.push(clean);
      }
    }
    if (validatedApprovedDomains.length > MAX_SKILL_EGRESS_DOMAINS) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `At most ${MAX_SKILL_EGRESS_DOMAINS} approved egress domains are allowed`,
      );
    }
  }
  let detail: PluginDetail = commitPackage(
    ctx,
    parsed,
    {
      sourceType: meta.source_type,
      sourceRef: meta.source_ref,
      archiveSha256: meta.archive_sha256,
    },
    actor,
    nowIso,
  );
  const hasExplicitPermissionGrants =
    options?.approveSandboxShell === true || validatedApprovedDomains.length > 0;
  if (options?.approveSkillsOnConfirm || hasExplicitPermissionGrants) {
    const skillApprovalId =
      options?.approvalId ?? `psa_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    withImmediateTxIfNeeded(ctx.db, () => {
      for (const comp of detail.components) {
        if (comp.component_type !== 'skill') continue;
        if (comp.status === 'quarantined' || comp.status === 'invalid') continue;
        const nextAllowedTools = [...comp.allowed_tools];
        let scopeExpanded = false;
        if (options?.approveSandboxShell === true && !nextAllowedTools.includes('shell')) {
          for (const shellTool of ['shell', 'shell_job'] as const) {
            if (
              CANONICAL_SKILL_TOOL_NAMES.has(shellTool) &&
              !nextAllowedTools.includes(shellTool)
            ) {
              nextAllowedTools.push(shellTool);
              scopeExpanded = true;
            }
          }
        }
        const nextEgressDomains = [...comp.egress_domains];
        for (const domain of validatedApprovedDomains) {
          if (
            !nextEgressDomains.includes(domain) &&
            nextEgressDomains.length < MAX_SKILL_EGRESS_DOMAINS
          ) {
            nextEgressDomains.push(domain);
            scopeExpanded = true;
          }
        }
        const needsApprovalUpdate =
          scopeExpanded || comp.approval_state === 'pending' || comp.status === 'needs_approval';
        if (needsApprovalUpdate) {
          const nextConfig = scopeExpanded
            ? {
                ...parseJson<Record<string, unknown>>(JSON.stringify(comp.config), {}),
                broader_scope: true,
              }
            : comp.config;
          ctx.db
            .prepare(
              `UPDATE plugin_components
               SET allowed_tools_json = ?, egress_domains_json = ?, config_json = ?,
                   approval_state = 'approved', approved_digest = ?, approval_id = ?,
                   approved_at = ?, enabled = 1, status = 'ready', error_json = '{}',
                   updated_at = ?
               WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?`,
            )
            .run(
              JSON.stringify(nextAllowedTools),
              JSON.stringify(nextEgressDomains),
              JSON.stringify(nextConfig),
              comp.digest,
              skillApprovalId,
              nowIso,
              nowIso,
              detail.name,
              comp.component_key,
            );
          appendAuditLog(ctx.db, {
            actor,
            plane: 'capabilities',
            action: 'plugin.component.approved',
            targetRef: `${detail.name}/${comp.component_key}`,
            metadata: {
              plugin_name: detail.name,
              component_type: 'skill',
              component_key: comp.component_key,
              digest: comp.digest,
              via_single_card_install: true,
              approve_sandbox_shell: options?.approveSandboxShell === true,
              approved_egress_domains: validatedApprovedDomains,
            },
            timestamp: nowIso,
          });
        }
      }
      refreshPluginStatus(ctx.db, detail.name, nowIso);
    });
    detail = requirePlugin(ctx, detail.name);
  }
  rmSync(stageDir, { recursive: true, force: true });
  return detail;
}

export function installFiles(
  ctx: PluginStoreContext,
  files: ReadonlyMap<string, Buffer>,
  meta: PluginSourceMeta,
  actor: string,
  nowIso = new Date().toISOString(),
): PluginDetail {
  ctx.ensureSchema();
  const parsed = parsePluginFiles(files, {
    archiveSha256: meta.archiveSha256,
    preferredSkillName: meta.preferredSkillName,
    packageFormatHint: meta.packageFormatHint,
  });
  return commitPackage(ctx, parsed, meta, actor, nowIso);
}

export function installArchive(
  ctx: PluginStoreContext,
  zipBuffer: Buffer,
  meta: PluginSourceMeta,
  actor: string,
  nowIso = new Date().toISOString(),
): PluginDetail {
  const { files, archiveSha256 } = readPluginArchiveToFiles(zipBuffer);
  return installFiles(
    ctx,
    files,
    {
      sourceType: meta.sourceType,
      sourceRef: meta.sourceRef,
      archiveSha256: meta.archiveSha256 ?? archiveSha256,
    },
    actor,
    nowIso,
  );
}

/**
 * Single-level rollback to the previously approved version of a component. The historical
 * snapshot is a whole plugin package captured at that approval, so restoring it restores the
 * plugin's files, components and approvals atomically to that snapshot (other components
 * return to the same point); requires `.history/<previous_approved_digest>/` to exist and
 * match the recorded digest, and throws a structured conflict without touching the current
 * version on any mismatch.
 */
export function rollbackComponent(
  ctx: PluginStoreContext,
  pluginName: string,
  componentType: PluginComponentType,
  key: string,
  actor: string,
  nowIso = new Date().toISOString(),
): PluginDetail {
  ensureMigrated(ctx, nowIso);
  const plugin = requirePlugin(ctx, pluginName);
  if (plugin.built_in) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
  }
  const row = getComponentRow(ctx.db, pluginName, componentType, key);
  const previousDigest = row.previous_approved_digest;
  if (!previousDigest) {
    throw new AiloraError('ERR_CONFLICT', 'No previous approved version is available to roll back');
  }
  const historyFiles = readHistorySnapshot(ctx.dataDir, pluginName, previousDigest);
  if (!historyFiles || historyFiles.size === 0) {
    throw new AiloraError(
      'ERR_CONFLICT',
      'Previous approved snapshot is missing or unreadable; current version was not changed',
    );
  }
  let parsed: ParsedPluginPackage;
  try {
    parsed = parsePluginFiles(historyFiles);
  } catch {
    throw new AiloraError(
      'ERR_CONFLICT',
      'Previous approved snapshot is invalid; current version was not changed',
    );
  }
  if (parsed.manifest.name !== pluginName) {
    throw new AiloraError(
      'ERR_CONFLICT',
      'Previous approved snapshot belongs to a different plugin; current version was not changed',
    );
  }
  const rolledComponent = parsed.components.find(
    (comp) => comp.componentType === componentType && comp.componentKey === key,
  );
  if (!rolledComponent || rolledComponent.digest !== previousDigest) {
    throw new AiloraError(
      'ERR_CONFLICT',
      'Previous approved snapshot digest mismatch; current version was not changed',
    );
  }
  const existingCompRows = ctx.db
    .prepare('SELECT * FROM plugin_components WHERE plugin_name = ?')
    .all(pluginName) as unknown as ComponentRow[];
  const existingByKey = new Map<string, ComponentRow>();
  for (const existing of existingCompRows) {
    existingByKey.set(`${existing.component_type}:${existing.component_key}`, existing);
  }
  // Preserve the current version in local history before swapping files, then carry every
  // existing `.history/` snapshot into the staged tree so rolling back one component never
  // destroys other components' rollback snapshots or the current version.
  const currentFiles = readSnapshotFiles(ctx.dataDir, pluginName);
  if (!currentFiles || currentFiles.size === 0) {
    throw new AiloraError(
      'ERR_CONFLICT',
      'Current plugin files are missing or unreadable; current version was not changed',
    );
  }
  if (!writeHistorySnapshot(ctx.dataDir, pluginName, row.digest, currentFiles)) {
    throw new AiloraError(
      'ERR_CONFLICT',
      'Could not preserve the current plugin version in local history; current version was not changed',
    );
  }
  const preservedHistory = readHistoryFiles(ctx.dataDir, pluginName);
  const filesForStaging = new Map<string, Buffer>(historyFiles);
  for (const [rel, data] of preservedHistory) {
    filesForStaging.set(rel, data);
  }
  const staged = stageSnapshotFiles(ctx.dataDir, pluginName, filesForStaging);
  let snapshotActivated = false;
  try {
    withImmediateTxIfNeeded(ctx.db, () => {
      upsertPluginRow(ctx.db, {
        name: pluginName,
        displayName: parsed.displayName,
        description: parsed.description,
        version: parsed.version,
        sourceType: plugin.source_type,
        sourceRef: plugin.source_ref ?? null,
        archiveSha256: plugin.archive_sha256 ?? null,
        manifestSha256: parsed.manifestSha256,
        enabled: plugin.enabled,
        status: 'ready',
        error: parsed.warnings.length > 0 ? { warnings: parsed.warnings } : {},
        nowIso,
      });
      upsertParsedComponents(ctx, pluginName, parsed.version, parsed, nowIso, existingByKey, {
        preserveApprovals: true,
      });
      const enabled = row.enabled === 1;
      const status: PluginComponentStatus = enabled ? 'ready' : 'disabled';
      ctx.db
        .prepare(
          `UPDATE plugin_components
           SET approval_state = 'approved', approved_digest = ?, approved_at = ?,
               status = ?, enabled = ?, previous_approved_digest = NULL,
               previous_approved_at = NULL, consecutive_failures = 0,
               trial_status = NULL, trial_result_json = '{}',
               quarantine_reason = NULL, vetting_status = ?,
               error_json = '{}', updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(
          previousDigest,
          row.previous_approved_at ?? nowIso,
          status,
          enabled ? 1 : 0,
          rolledComponent.vettingStatus ?? 'verified',
          nowIso,
          pluginName,
          componentType,
          key,
        );
      // Reconcile rollback pointers for every component after the snapshot swap: any pointer
      // whose `.history/<digest>` snapshot is missing/unreadable is cleared rather than left
      // dangling (non-restored components keep valid snapshots preserved above).
      const pointerRows = ctx.db
        .prepare(
          `SELECT component_type, component_key, previous_approved_digest
           FROM plugin_components
           WHERE plugin_name = ? AND previous_approved_digest IS NOT NULL`,
        )
        .all(pluginName) as Array<{
        component_type: string;
        component_key: string;
        previous_approved_digest: string;
      }>;
      for (const pointerRow of pointerRows) {
        const pointerSnapshot = readHistorySnapshot(
          ctx.dataDir,
          pluginName,
          pointerRow.previous_approved_digest,
        );
        if (!pointerSnapshot || pointerSnapshot.size === 0) {
          ctx.db
            .prepare(
              `UPDATE plugin_components
               SET previous_approved_digest = NULL, previous_approved_at = NULL, updated_at = ?
               WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
            )
            .run(nowIso, pluginName, pointerRow.component_type, pointerRow.component_key);
        }
      }
      refreshPluginStatus(ctx.db, pluginName, nowIso);
      appendAuditLog(ctx.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.component.rolled_back',
        targetRef: `${pluginName}/${key}`,
        metadata: {
          plugin_name: pluginName,
          component_type: componentType,
          component_key: key,
          from_digest: row.digest,
          to_digest: previousDigest,
        },
        timestamp: nowIso,
      });
      appendEventLog(ctx.db, {
        eventType: 'settings.updated',
        entityType: 'plugin_component',
        entityId: `${pluginName}:${key}`,
        payload: {
          plugin_name: pluginName,
          component_key: key,
          rolled_back_digest: previousDigest,
        },
        createdAt: nowIso,
      });
      const activated = activateStagedSnapshot(staged);
      snapshotActivated = true;
      onImmediateTxRollback(ctx.db, () => rollbackActivatedSnapshot(activated));
      onImmediateTxCommit(ctx.db, () => {
        if (activated.hadTarget && existsSync(activated.backupDir)) {
          rmSync(activated.backupDir, { recursive: true, force: true });
        }
      });
    });
  } catch (err) {
    if (!snapshotActivated) {
      rmSync(staged.stagingDir, { recursive: true, force: true });
    }
    throw err;
  }
  return requirePlugin(ctx, pluginName);
}
