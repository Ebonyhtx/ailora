import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { Hono } from 'hono';
import { z } from 'zod';
import { AiloraError, safeJsonParse } from '@ailora/protocol';
import { loadCharacterState } from '../../steward/index.js';
import {
  BACKUP_SCOPES,
  BackupScopeSchema,
  EncryptedBackupEnvelopeSchema,
  computeBackupPreview,
  decryptBackupEnvelope,
  encryptBackupBuffer,
  exportBackupZip,
  parseBackupScopeList,
  planAndRestoreBackup,
} from '../backup.js';
import { resolveSafeDataPath } from '../library-fs.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const MAX_BINARY_BACKUP_RESTORE_BYTES = 64 * 1024 * 1024;

async function readBoundedBinaryBody(req: Request, maxBytes: number): Promise<Buffer> {
  const contentLengthRaw = req.headers.get('content-length');
  if (contentLengthRaw) {
    const declared = Number.parseInt(contentLengthRaw, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup archive exceeds maximum size (${Math.floor(maxBytes / (1024 * 1024))} MiB)`,
        { httpStatus: 413 },
      );
    }
  }
  const stream = req.body;
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup archive exceeds maximum size (${Math.floor(maxBytes / (1024 * 1024))} MiB)`,
          { httpStatus: 413 },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export function registerBackupRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const workspaceDataDir = deps.workspaceDataDir;
  app.get('/api/backup/preview', (c) => {
    return c.json(computeBackupPreview(deps.db, workspaceDataDir));
  });

  app.post('/api/backup/export', async (c) => {
    let rawBody: Record<string, unknown> = {};
    try {
      rawBody = (await c.req.json()) as Record<string, unknown>;
    } catch {
      rawBody = {};
    }
    const parsedReq = z
      .object({
        scopes: z.array(BackupScopeSchema).min(1).max(BACKUP_SCOPES.length).optional(),
        format: z.enum(['zip', 'json', 'encrypted']).default('zip'),
        encrypt: z.boolean().optional(),
        passphrase: z.string().min(8).max(256).optional(),
      })
      .strict()
      .parse(rawBody);

    const scopes = parseBackupScopeList(parsedReq.scopes);
    const encryptedRequested = parsedReq.format === 'encrypted' || parsedReq.encrypt === true;
    if (encryptedRequested) {
      const passphrase = parsedReq.passphrase ?? process.env.AILORA_BACKUP_PASSPHRASE ?? '';
      if (passphrase.length < 8) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Encrypted backup requires a passphrase (min 8 chars) or AILORA_BACKUP_PASSPHRASE',
        );
      }
      const zipResult = exportBackupZip(deps.db, workspaceDataDir, scopes);
      const envelope = await encryptBackupBuffer(zipResult.buffer, passphrase);
      return c.json({
        schema_version: '2.0',
        format: 'ailora-enc-v1',
        filename: zipResult.filename.replace(/\.zip$/, '.enc.json'),
        envelope,
      });
    }
    if (parsedReq.format === 'json') {
      const zipResult = exportBackupZip(deps.db, workspaceDataDir, scopes);
      return c.json({
        schema_version: '2.0',
        manifest: zipResult.manifest,
        zip_b64: zipResult.buffer.toString('base64'),
      });
    }

    const exported = exportBackupZip(deps.db, workspaceDataDir, scopes);
    return new Response(new Uint8Array(exported.buffer), {
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${exported.filename}"`,
        'x-ailora-backup-scopes': scopes.join(','),
        'cache-control': 'no-store',
      },
    });
  });

  app.get('/api/backup/export', (c) => {
    const rawLibRows = deps.db
      .prepare('SELECT * FROM library_items WHERE deleted_at IS NULL')
      .all() as Array<Record<string, unknown>>;
    const libraryWithContent = rawLibRows.map((row) => {
      const storagePath = typeof row['storage_path'] === 'string' ? row['storage_path'] : '';
      let contentB64: string | undefined;
      if (storagePath) {
        try {
          const safe = resolveSafeDataPath(workspaceDataDir, storagePath);
          if (existsSync(safe.absPath)) {
            const st = statSync(safe.absPath);
            if (st.isFile() && st.size <= 256 * 1024) {
              contentB64 = readFileSync(safe.absPath).toString('base64');
            }
          }
        } catch {
          // Skip missing or non-regular files cleanly
        }
      }
      return contentB64 !== undefined ? { ...row, content_b64: contentB64 } : row;
    });

    const themeMeta = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'theme_id'")
      .get() as { value: string } | undefined;
    const prefsRow = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
      .get() as { value: string } | undefined;

    const snapshotData = {
      threads: deps.db.prepare('SELECT * FROM threads').all(),
      messages: deps.db.prepare('SELECT * FROM messages').all(),
      goals: deps.db.prepare('SELECT * FROM goals').all(),
      boards: deps.db.prepare('SELECT * FROM boards WHERE deleted_at IS NULL').all(),
      library_items: libraryWithContent,
      claims: deps.db.prepare('SELECT * FROM claims').all(),
      identity_docs: deps.db.prepare('SELECT * FROM identity_docs').all(),
      routines: deps.db.prepare('SELECT * FROM routines').all(),
      character: loadCharacterState(deps.db),
      theme_id: themeMeta?.value ?? 'cotton-paper',
      ui_prefs: prefsRow ? safeJsonParse<Record<string, unknown>>(prefsRow.value) : null,
    };
    const serialized = JSON.stringify(snapshotData);
    const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
    return c.json({
      schema_version: '1.0',
      exported_at: new Date().toISOString(),
      sha256,
      note: 'Vault encryption keys and raw API secrets reside solely in vault/vault.enc and are excluded cleanly.',
      data: snapshotData,
    });
  });

  app.post('/api/backup/restore', async (c) => {
    const dryRunQuery = c.req.query('dry_run') === 'true';
    const contentType = (c.req.header('content-type') ?? '').toLowerCase();

    const stopActiveSidecars = async () => {
      await deps.localExecCancelAll?.().catch(() => undefined);
      await deps.mcpCloseAll?.().catch(() => undefined);
      await deps.voiceService?.unload().catch(() => undefined);
      await deps.hostAgentLogin?.shutdown().catch(() => undefined);
      await deps.hostAgentInstaller?.shutdown().catch(() => undefined);
      await deps.sameHostRunner?.disable({ skipRevoke: true }).catch(() => undefined);
    };

    const finalizeRestore = () => {
      deps.runnerRegistry?.revokeAllOnlineDevices();
      deps.invalidateHostAgents?.();
      deps.gateway.reloadModelConfig();
      deps.wsHub.flushPendingEvents();
    };

    if (
      contentType.includes('application/zip') ||
      contentType.includes('application/octet-stream')
    ) {
      const scopesParam = c.req.query('scopes');
      const scopes = scopesParam ? parseBackupScopeList(scopesParam) : undefined;
      const zipBuffer = await readBoundedBinaryBody(c.req.raw, MAX_BINARY_BACKUP_RESTORE_BYTES);
      if (!dryRunQuery) await stopActiveSidecars();
      const result = await planAndRestoreBackup(
        deps.db,
        workspaceDataDir,
        {
          format: 'zip',
          zipBuffer,
          ...(scopes ? { scopes } : {}),
        },
        dryRunQuery,
        {
          validateModelConfig: (raw) => deps.gateway.validateModelConfigPayload(raw),
          deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
        },
      );
      if (!dryRunQuery) {
        finalizeRestore();
      }
      return c.json(result);
    }

    const body = await parseJsonRequest(
      c,
      z
        .object({
          format: z.enum(['zip', 'json', 'encrypted']).optional(),
          zip_b64: z.string().min(16).max(60_000_000).optional(),
          envelope: EncryptedBackupEnvelopeSchema.optional(),
          encrypted_b64: z.string().min(16).max(90_000_000).optional(),
          passphrase: z.string().min(1).max(256).optional(),
          scopes: z.array(BackupScopeSchema).optional(),
          dry_run: z.boolean().optional(),
          schema_version: z.literal('1.0').optional(),
          data: z.record(z.unknown()).optional(),
        })
        .passthrough(),
    );
    const isDryRun = dryRunQuery || Boolean(body.dry_run);
    if (body.format === 'encrypted' || body.envelope || typeof body.encrypted_b64 === 'string') {
      let envelopeRaw: unknown = body.envelope;
      if (!envelopeRaw && typeof body.encrypted_b64 === 'string') {
        try {
          const parsed = JSON.parse(
            Buffer.from(body.encrypted_b64, 'base64').toString('utf8'),
          ) as unknown;
          envelopeRaw =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'envelope' in parsed
              ? (parsed as { envelope: unknown }).envelope
              : parsed;
        } catch {
          throw new AiloraError('ERR_VALIDATION', 'encrypted_b64 must contain a JSON envelope');
        }
      }
      const passphrase = body.passphrase ?? process.env.AILORA_BACKUP_PASSPHRASE ?? '';
      const zipBuffer = await decryptBackupEnvelope(envelopeRaw, passphrase);
      if (!isDryRun) await stopActiveSidecars();
      const result = await planAndRestoreBackup(
        deps.db,
        workspaceDataDir,
        {
          format: 'zip',
          zipBuffer,
          ...(body.scopes ? { scopes: body.scopes } : {}),
        },
        isDryRun,
        {
          validateModelConfig: (raw) => deps.gateway.validateModelConfigPayload(raw),
          deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
        },
      );
      if (!isDryRun) {
        finalizeRestore();
      }
      return c.json(result);
    }
    if (body.format === 'zip' || typeof body.zip_b64 === 'string') {
      if (!body.zip_b64) {
        throw new AiloraError('ERR_VALIDATION', 'zip_b64 is required for ZIP restore');
      }
      if (!isDryRun) await stopActiveSidecars();
      const result = await planAndRestoreBackup(
        deps.db,
        workspaceDataDir,
        {
          format: 'zip',
          zipBuffer: Buffer.from(body.zip_b64, 'base64'),
          ...(body.scopes ? { scopes: body.scopes } : {}),
        },
        isDryRun,
        {
          validateModelConfig: (raw) => deps.gateway.validateModelConfigPayload(raw),
          deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
        },
      );
      if (!isDryRun) {
        finalizeRestore();
      }
      return c.json(result);
    }

    if (!body.data) {
      throw new AiloraError('ERR_VALIDATION', 'Restore payload requires zip_b64 or data');
    }
    if (!isDryRun) await stopActiveSidecars();
    const result = await planAndRestoreBackup(
      deps.db,
      workspaceDataDir,
      {
        format: 'legacy_json',
        data: body.data,
        ...(body.scopes ? { scopes: body.scopes } : {}),
      },
      isDryRun,
      {
        validateModelConfig: (raw) => deps.gateway.validateModelConfigPayload(raw),
        deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
      },
    );
    if (!isDryRun) {
      finalizeRestore();
    }
    return c.json(result);
  });
}
