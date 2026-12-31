import {
  AiloraError,
  AutonomyGrantSchema,
  EmailAccountCreateSchema,
  normalizeBoundOwnerEmails,
  resolveEmailProviderEndpoint,
  safeJsonParse,
  type AutonomyGrantSpec,
  type EmailProvider,
} from '@ailora/protocol';
import { normalizeAutonomyGrantSpec } from '../../approval/index.js';
import { validateProvidersV2Payload, type ProvidersConfigV2 } from '../../llm/index.js';
import type {
  BackupScope,
  RestoreBackupOptions,
  RestoredAutonomyGrantEntry,
  RestoredEmailAccountRow,
  ScopedSnapshotPayload,
} from './types.js';

export async function validateRestoredModelConfig(
  scopeSet: ReadonlySet<BackupScope>,
  snapshot: ScopedSnapshotPayload,
  options: RestoreBackupOptions,
): Promise<ProvidersConfigV2 | null> {
  if (!scopeSet.has('settings')) return null;
  const rawModelConfig = (snapshot.settings as { model_config?: unknown } | undefined)
    ?.model_config;
  // Old backups without `model_config` (or explicit null) leave the current config untouched.
  if (rawModelConfig === undefined || rawModelConfig === null) return null;
  const validator =
    options.validateModelConfig ?? ((raw: unknown) => validateProvidersV2Payload(raw, []));
  try {
    return await validator(rawModelConfig);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'invalid model configuration';
    if (err instanceof AiloraError) {
      throw new AiloraError(err.code, `Backup contains invalid model_config: ${message}`, {
        ...(err.details !== undefined ? { details: err.details } : {}),
        cause: err,
      });
    }
    throw new AiloraError('ERR_VALIDATION', `Backup contains invalid model_config: ${message}`);
  }
}

export function parseRestoredAutonomyGrants(
  scopeSet: ReadonlySet<BackupScope>,
  snapshot: ScopedSnapshotPayload,
): {
  readonly grants: RestoredAutonomyGrantEntry[];
  readonly runnerWorkspaceGrantsSkipped: number;
} {
  const grants: RestoredAutonomyGrantEntry[] = [];
  let runnerWorkspaceGrantsSkipped = 0;
  if (!scopeSet.has('settings')) return { grants, runnerWorkspaceGrantsSkipped };

  const rawGrants = (snapshot.settings as { autonomy_grants?: unknown } | undefined)
    ?.autonomy_grants;
  if (!Array.isArray(rawGrants)) return { grants, runnerWorkspaceGrantsSkipped };

  for (const rawGrant of rawGrants) {
    if (!rawGrant || typeof rawGrant !== 'object' || Array.isArray(rawGrant)) continue;
    const row = rawGrant as Record<string, unknown>;
    const readJsonField = (objectKey: string, textKey: string): unknown => {
      if (row[objectKey] !== undefined) return row[objectKey];
      if (typeof row[textKey] !== 'string') return null;
      try {
        return JSON.parse(row[textKey] as string) as unknown;
      } catch {
        return null;
      }
    };
    const parsed = AutonomyGrantSchema.safeParse({
      id: row['id'],
      kind: row['kind'],
      scope: readJsonField('scope', 'scope_json'),
      constraints: readJsonField('constraints', 'constraints_json'),
      source_kind: row['source_kind'],
      source_ref: row['source_ref'] ?? null,
      created_by_device_id: row['created_by_device_id'] ?? null,
      created_at: row['created_at'],
      expires_at: row['expires_at'] ?? null,
      max_actions: row['max_actions'] ?? null,
      used_count: row['used_count'] ?? 0,
      last_used_at: row['last_used_at'] ?? null,
      revoked_at: row['revoked_at'] ?? null,
      revoked_by_device_id: row['revoked_by_device_id'] ?? null,
    });
    if (!parsed.success) continue;
    try {
      const spec = normalizeAutonomyGrantSpec({
        kind: parsed.data.kind,
        scope: parsed.data.scope,
        constraints: parsed.data.constraints,
      } as AutonomyGrantSpec);
      // ADR-0071 / ADR-0093: runner_devices are excluded from backups and restored MCP
      // servers always return unapproved (needs_approval), so neither runner-workspace nor
      // mcp_tool grants may survive backup restore as active authorizations.
      if (spec.kind === 'project' && spec.scope.target_kind === 'runner_workspace') {
        runnerWorkspaceGrantsSkipped += 1;
        continue;
      }
      if (spec.kind === 'mcp_tool') {
        continue;
      }
      grants.push({ grant: parsed.data, spec });
    } catch {
      // Invalid or tampered grants are ignored instead of aborting the whole restore.
    }
  }
  return { grants, runnerWorkspaceGrantsSkipped };
}

export function parseRestoredEmailAccounts(
  scopeSet: ReadonlySet<BackupScope>,
  snapshot: ScopedSnapshotPayload,
): RestoredEmailAccountRow[] {
  const restoredEmailAccounts: RestoredEmailAccountRow[] = [];
  if (!scopeSet.has('settings')) return restoredEmailAccounts;

  const rawAccounts = (snapshot.settings as { email_accounts?: unknown } | undefined)
    ?.email_accounts;
  if (!Array.isArray(rawAccounts)) return restoredEmailAccounts;

  for (const rawAccount of rawAccounts) {
    if (!rawAccount || typeof rawAccount !== 'object' || Array.isArray(rawAccount)) continue;
    const row = rawAccount as Record<string, unknown>;
    const id = typeof row['id'] === 'string' ? row['id'].trim() : '';
    const vaultHandle = typeof row['vault_handle'] === 'string' ? row['vault_handle'].trim() : '';
    const createdAt = typeof row['created_at'] === 'string' ? row['created_at'] : '';
    const updatedAt = typeof row['updated_at'] === 'string' ? row['updated_at'] : createdAt;
    if (!/^eml_[A-Za-z0-9_-]{1,120}$/.test(id)) continue;
    if (!/^cred:\/\/email_(?!wh_)[A-Za-z0-9._-]{1,120}$/.test(vaultHandle)) continue;
    if (!createdAt || !updatedAt) continue;
    if (Number.isNaN(Date.parse(createdAt)) || Number.isNaN(Date.parse(updatedAt))) continue;
    const rawProvider = typeof row['provider'] === 'string' ? row['provider'].trim() : 'smtp';
    if (rawProvider !== 'smtp' && rawProvider !== 'resend' && rawProvider !== 'agentmail') {
      continue;
    }
    const provider: EmailProvider = rawProvider;
    const endpoint = resolveEmailProviderEndpoint(provider);
    const inboundEnabled =
      provider !== 'smtp' &&
      (row['inbound_enabled'] === true ||
        row['inbound_enabled'] === 1 ||
        row['inbound_enabled'] === '1');
    const ownerAutoRoute = !(
      row['owner_auto_route'] === false ||
      row['owner_auto_route'] === 0 ||
      row['owner_auto_route'] === '0'
    );
    const rawBound =
      typeof row['bound_owner_emails_json'] === 'string'
        ? safeJsonParse<unknown>(row['bound_owner_emails_json'])
        : row['bound_owner_emails'];
    const boundOwnerEmails = Array.isArray(rawBound)
      ? normalizeBoundOwnerEmails(
          rawBound.filter((item): item is string => typeof item === 'string'),
        )
      : [];
    const rawWebhookHandle =
      typeof row['webhook_secret_handle'] === 'string' ? row['webhook_secret_handle'].trim() : '';
    const webhookSecretHandle =
      provider !== 'smtp' && /^cred:\/\/email_wh_[A-Za-z0-9._-]{1,100}$/.test(rawWebhookHandle)
        ? rawWebhookHandle
        : null;
    const parsed = EmailAccountCreateSchema.safeParse({
      provider,
      address: row['address'],
      display_name: typeof row['display_name'] === 'string' ? row['display_name'] : '',
      smtp_host: endpoint ? endpoint.host : row['smtp_host'],
      smtp_port: endpoint ? endpoint.port : row['smtp_port'],
      secure: endpoint
        ? endpoint.secure
        : row['secure'] === true || row['secure'] === 1 || row['secure'] === '1',
      username: typeof row['username'] === 'string' ? row['username'] : '',
      auth_code: 'restored-from-backup',
      inbound_enabled: inboundEnabled,
      bound_owner_emails: boundOwnerEmails,
      owner_auto_route: ownerAutoRoute,
    });
    if (!parsed.success) continue;
    const host = endpoint
      ? endpoint.host
      : parsed.data.smtp_host!.trim().toLowerCase().replace(/\.$/, '');
    if (
      !host ||
      host.length > 253 ||
      host.includes('/') ||
      host.includes('@') ||
      host.includes('*') ||
      host.includes('?') ||
      /\s/.test(host) ||
      /^[a-z][a-z0-9+.-]*:\/\//.test(host)
    ) {
      continue;
    }
    const safeBoundOwnerEmails = normalizeBoundOwnerEmails(parsed.data.bound_owner_emails).filter(
      (addr) => addr !== parsed.data.address,
    );
    restoredEmailAccounts.push({
      row: {
        id,
        provider,
        address: parsed.data.address,
        display_name: parsed.data.display_name,
        smtp_host: host,
        smtp_port: endpoint ? endpoint.port : parsed.data.smtp_port!,
        secure: (endpoint ? endpoint.secure : parsed.data.secure) ? 1 : 0,
        username: endpoint ? parsed.data.address : parsed.data.username || parsed.data.address,
        vault_handle: vaultHandle,
        inbound_enabled: inboundEnabled ? 1 : 0,
        webhook_secret_handle: webhookSecretHandle,
        bound_owner_emails_json: JSON.stringify(safeBoundOwnerEmails),
        owner_auto_route: ownerAutoRoute ? 1 : 0,
        created_at: createdAt,
        updated_at: updatedAt,
      },
    });
  }

  return restoredEmailAccounts;
}
