import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isThemeId } from '@ailora/design-tokens';
import { AiloraError } from '@ailora/protocol';
import { appendAuditLog, onImmediateTxCommit } from '../../db/index.js';
import {
  CATALOG_META_KEY,
  MODEL_PROFILES_META_KEY,
  PROVIDERS_V2_META_KEY,
} from '../../llm/index.js';
import {
  RestoredUiPrefsSchema,
  sanitizeVoiceConfigForBackup,
  type RestoreBackupOptions,
  type RestorePreflightPlan,
} from './types.js';

export function restoreSettingsTx(
  db: DatabaseSync,
  plan: RestorePreflightPlan,
  options: RestoreBackupOptions,
): void {
  const {
    scopeSet,
    bundle,
    restoredAutonomyGrants,
    restoredEmailAccounts,
    restoredModelConfig,
    nowIso,
  } = plan;

  if (!scopeSet.has('settings') || !bundle.snapshot.settings) return;

  const st = bundle.snapshot.settings;
  if (typeof st.theme_id === 'string' && isThemeId(st.theme_id)) {
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at) VALUES ('theme_id', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(st.theme_id, nowIso);
  }
  if (st.ui_prefs && typeof st.ui_prefs === 'object') {
    const parsedPrefs = RestoredUiPrefsSchema.safeParse(st.ui_prefs);
    if (parsedPrefs.success) {
      // ADR-0124 WS3: Accept legacy backups containing `false` for retired switches while
      // normalizing restored prefs to always-on so existing users are never locked out.
      const normalizedPrefs = {
        ...parsedPrefs.data,
        proactive_reminders_enabled: true,
        heartbeat_enabled: true,
        auto_approve_personality_edits: true,
      };
      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(JSON.stringify(normalizedPrefs), nowIso);
    }
  }
  if (st.approval_policy && typeof st.approval_policy === 'object') {
    const normalizedApprovalPolicy = {
      web_fetch: 'auto',
      external_message: 'always_ask',
      payment_and_delete: 'always_once',
    };
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at) VALUES ('approval_policy_v1', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(normalizedApprovalPolicy), nowIso);
  }
  if (st.voice_config && typeof st.voice_config === 'object') {
    const sanitizedVoice = sanitizeVoiceConfigForBackup(st.voice_config);
    if (sanitizedVoice) {
      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at) VALUES ('voice_config_v1', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(JSON.stringify(sanitizedVoice), nowIso);
    }
  }

  const deviceExists = (deviceId: string | null): string | null => {
    if (!deviceId) return null;
    const row = db.prepare('SELECT id FROM devices WHERE id = ?').get(deviceId) as
      { id: string } | undefined;
    return row ? deviceId : null;
  };
  for (const { grant, spec } of restoredAutonomyGrants) {
    db.prepare(
      `INSERT INTO autonomy_grants (
         id, kind, scope_json, constraints_json, source_kind, source_ref,
         created_by_device_id, created_at, expires_at, max_actions, used_count,
         last_used_at, revoked_at, revoked_by_device_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind,
         scope_json = excluded.scope_json,
         constraints_json = excluded.constraints_json,
         source_kind = excluded.source_kind,
         source_ref = excluded.source_ref,
         created_by_device_id = excluded.created_by_device_id,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at,
         max_actions = excluded.max_actions,
         used_count = excluded.used_count,
         last_used_at = excluded.last_used_at,
         revoked_at = excluded.revoked_at,
         revoked_by_device_id = excluded.revoked_by_device_id`,
    ).run(
      grant.id,
      grant.kind,
      JSON.stringify(spec.scope),
      JSON.stringify(spec.constraints),
      grant.source_kind,
      grant.source_ref,
      deviceExists(grant.created_by_device_id),
      grant.created_at,
      grant.expires_at,
      grant.max_actions,
      grant.used_count,
      grant.last_used_at,
      grant.revoked_at,
      deviceExists(grant.revoked_by_device_id),
    );
  }

  // Restore must never let restored connection metadata reuse a local vault secret
  // that is not bound to it: only an existing target row with the exact same
  // connection identity may keep its local handle (and webhook secret handle); every
  // other restored/new row gets a fresh unconfigured `cred://email_…` handle and a
  // cleared webhook handle, requiring re-entry of credentials.
  const existingEmailAccounts = db
    .prepare(
      `SELECT id, provider, address, smtp_host, smtp_port, secure, username,
              vault_handle, webhook_secret_handle
       FROM email_accounts`,
    )
    .all() as Array<{
    id: string;
    provider: string;
    address: string;
    smtp_host: string;
    smtp_port: number;
    secure: number;
    username: string;
    vault_handle: string;
    webhook_secret_handle: string | null;
  }>;
  const existingEmailById = new Map(existingEmailAccounts.map((row) => [row.id, row]));
  const existingEmailHandles = [
    ...new Set(
      existingEmailAccounts.flatMap((row) =>
        row.webhook_secret_handle
          ? [row.vault_handle, row.webhook_secret_handle]
          : [row.vault_handle],
      ),
    ),
  ];
  const usedEmailHandles = new Set(existingEmailHandles);
  const freshEmailRestoreHandle = (): string => {
    let candidate = '';
    do {
      candidate = `cred://email_restore_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    } while (usedEmailHandles.has(candidate));
    usedEmailHandles.add(candidate);
    return candidate;
  };
  const emailConnectionIdentity = (row: {
    readonly provider: string;
    readonly address: string;
    readonly smtp_host: string;
    readonly smtp_port: number;
    readonly secure: number;
    readonly username: string;
  }): string =>
    `${row.provider}\u0000${row.address}\u0000${row.smtp_host}\u0000${row.smtp_port}\u0000${row.secure}\u0000${row.username}`;
  const restoredEmailIds = new Set(restoredEmailAccounts.map(({ row }) => row.id));
  const unRestoredEmailRows = existingEmailAccounts.filter((row) => !restoredEmailIds.has(row.id));
  const restoredEmailPlan = restoredEmailAccounts.map(({ row: account }) => {
    const existing = existingEmailById.get(account.id);
    const sameConnection =
      existing !== undefined &&
      existing.provider === account.provider &&
      existing.address === account.address &&
      existing.smtp_host === account.smtp_host &&
      existing.smtp_port === account.smtp_port &&
      existing.secure === account.secure &&
      existing.username === account.username;
    return {
      account,
      existing,
      sameConnection,
      identity: emailConnectionIdentity(account),
    };
  });
  const restoredKeepersByHandle = new Map<string, typeof restoredEmailPlan>();
  const restoredWebhookKeepersByHandle = new Map<string, typeof restoredEmailPlan>();
  for (const item of restoredEmailPlan) {
    if (!item.sameConnection || !item.existing) continue;
    const list = restoredKeepersByHandle.get(item.existing.vault_handle) ?? [];
    list.push(item);
    restoredKeepersByHandle.set(item.existing.vault_handle, list);
    if (item.existing.webhook_secret_handle) {
      const whList = restoredWebhookKeepersByHandle.get(item.existing.webhook_secret_handle) ?? [];
      whList.push(item);
      restoredWebhookKeepersByHandle.set(item.existing.webhook_secret_handle, whList);
    }
  }
  const emailHandlePlan = new Map<string, string>();
  const emailWebhookHandlePlan = new Map<string, string | null>();
  for (const item of restoredEmailPlan) {
    if (!item.sameConnection || !item.existing) {
      emailHandlePlan.set(item.account.id, freshEmailRestoreHandle());
      emailWebhookHandlePlan.set(item.account.id, null);
      continue;
    }
    const handle = item.existing.vault_handle;
    const conflictsUnrestored = unRestoredEmailRows.some(
      (row) => row.vault_handle === handle && emailConnectionIdentity(row) !== item.identity,
    );
    const conflictsRestored = (restoredKeepersByHandle.get(handle) ?? []).some(
      (other) => other.account.id !== item.account.id && other.identity !== item.identity,
    );
    emailHandlePlan.set(
      item.account.id,
      conflictsUnrestored || conflictsRestored ? freshEmailRestoreHandle() : handle,
    );
    const whHandle = item.existing.webhook_secret_handle;
    if (!whHandle || item.account.provider === 'smtp') {
      emailWebhookHandlePlan.set(item.account.id, null);
    } else {
      const whConflictsUnrestored = unRestoredEmailRows.some(
        (row) =>
          row.webhook_secret_handle === whHandle && emailConnectionIdentity(row) !== item.identity,
      );
      const whConflictsRestored = (restoredWebhookKeepersByHandle.get(whHandle) ?? []).some(
        (other) => other.account.id !== item.account.id && other.identity !== item.identity,
      );
      emailWebhookHandlePlan.set(
        item.account.id,
        whConflictsUnrestored || whConflictsRestored ? null : whHandle,
      );
    }
  }
  for (const { row: account } of restoredEmailAccounts) {
    const vaultHandle = emailHandlePlan.get(account.id) ?? freshEmailRestoreHandle();
    const webhookHandle = emailWebhookHandlePlan.get(account.id) ?? null;
    db.prepare(
      `INSERT INTO email_accounts (
         id, provider, address, display_name, smtp_host, smtp_port, secure, username,
         vault_handle, inbound_enabled, webhook_secret_handle, bound_owner_emails_json,
         owner_auto_route, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         provider = excluded.provider,
         address = excluded.address,
         display_name = excluded.display_name,
         smtp_host = excluded.smtp_host,
         smtp_port = excluded.smtp_port,
         secure = excluded.secure,
         username = excluded.username,
         vault_handle = excluded.vault_handle,
         inbound_enabled = excluded.inbound_enabled,
         webhook_secret_handle = excluded.webhook_secret_handle,
         bound_owner_emails_json = excluded.bound_owner_emails_json,
         owner_auto_route = excluded.owner_auto_route,
         updated_at = excluded.updated_at`,
    ).run(
      account.id,
      account.provider,
      account.address,
      account.display_name,
      account.smtp_host,
      account.smtp_port,
      account.secure,
      account.username,
      vaultHandle,
      account.inbound_enabled,
      webhookHandle,
      account.bound_owner_emails_json,
      account.owner_auto_route,
      account.created_at,
      account.updated_at,
    );
  }
  // Rebound or replaced email rows abandon their former local vault handle(s). Delete
  // those secrets only after the restore transaction commits, and never while another
  // email row still references the handle.
  const finalEmailHandles = new Set(
    (
      db.prepare('SELECT vault_handle, webhook_secret_handle FROM email_accounts').all() as Array<{
        vault_handle: string;
        webhook_secret_handle: string | null;
      }>
    ).flatMap((row) =>
      row.webhook_secret_handle
        ? [row.vault_handle, row.webhook_secret_handle]
        : [row.vault_handle],
    ),
  );
  const staleEmailHandles = existingEmailHandles.filter(
    (handle) => handle.startsWith('cred://email_') && !finalEmailHandles.has(handle),
  );
  if (staleEmailHandles.length > 0 && options.deleteSecret) {
    const removeSecret = options.deleteSecret;
    onImmediateTxCommit(db, () => {
      for (const handle of staleEmailHandles) {
        try {
          removeSecret(handle);
        } catch (error) {
          // A locked vault must not make cleanup silently disappear: keep the restore
          // committed, but record an audit trail so maintenance can follow up.
          appendAuditLog(db, {
            actor: 'system:backup-restore',
            plane: 'vault',
            action: 'backup.vault_cleanup_failed',
            targetRef: handle,
            metadata: {
              kind: 'email_account_rebind',
              error_code: error instanceof AiloraError ? error.code : 'unknown',
            },
          });
        }
      }
    });
  }

  if (restoredModelConfig) {
    const serialized = JSON.stringify(restoredModelConfig);
    const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
    const legacyStudio = (
      db.prepare('SELECT value FROM system_meta WHERE key = ?').get(MODEL_PROFILES_META_KEY) as
        { value: string } | undefined
    )?.value;
    const legacyCatalog = (
      db.prepare('SELECT value FROM system_meta WHERE key = ?').get(CATALOG_META_KEY) as
        { value: string } | undefined
    )?.value;
    if (legacyStudio !== undefined || legacyCatalog !== undefined) {
      const archive = JSON.stringify({
        ...(legacyStudio !== undefined ? { llm_profiles_v1: legacyStudio } : {}),
        ...(legacyCatalog !== undefined ? { llm_catalog_v1: legacyCatalog } : {}),
      });
      const archiveSha = createHash('sha256').update(archive, 'utf8').digest('hex');
      db.prepare(
        `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
       VALUES (?, ?, ?, ?, 'user', 'legacy_model_config_archive', ?)`,
      ).run(`cfg_${randomUUID()}`, 'legacy_model_config', archiveSha, archive, nowIso);
    }
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(PROVIDERS_V2_META_KEY, serialized, nowIso);
    db.prepare('DELETE FROM system_meta WHERE key IN (?, ?)').run(
      MODEL_PROFILES_META_KEY,
      CATALOG_META_KEY,
    );
    db.prepare(
      `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
     VALUES (?, ?, ?, ?, 'user', 'backup_restore', ?)`,
    ).run(`cfg_${randomUUID()}`, PROVIDERS_V2_META_KEY, sha256, serialized, nowIso);
  }
}
