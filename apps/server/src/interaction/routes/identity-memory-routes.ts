import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { AiloraError } from '@ailora/protocol';
import { withImmediateTx } from '../../db/index.js';
import {
  decidePersonalityProposal,
  getPersonalityProposal,
  readAlignmentDocument,
  renderAlignmentDocument,
  type IdentityDocKey,
} from '../../steward/index.js';
import {
  buildRangedFileResponse,
  buildRawFileSecurityHeaders,
  guessMimeType,
  listSafeDirectory,
  readSafeFilePreview,
  resolveSafeDataPath,
} from '../library-fs.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const IdentityPutSchema = z
  .object({
    content_md: z.string().min(1).max(64_000),
  })
  .strict();

const IdentityProposalDecisionSchema = z
  .object({
    decision: z.enum(['approve', 'reject']),
  })
  .strict();

const RollbackBodySchema = z
  .object({
    claim_id: z.string().min(1),
    target_version: z.number().int().positive(),
    reason: z.string().max(240).optional(),
  })
  .strict();

export function registerIdentityMemoryRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const workspaceDataDir = deps.workspaceDataDir;
  app.get('/api/fs/tree', (c) => {
    const reqPath = c.req.query('path') ?? '/';
    const listing = listSafeDirectory(workspaceDataDir, reqPath);
    return c.json({ root_label: 'workspace', ...listing });
  });

  app.get('/api/fs/read', (c) => {
    const reqPath = c.req.query('path') ?? '';
    if (!reqPath) throw new AiloraError('ERR_VALIDATION', 'Query param "path" is required');
    return c.json(readSafeFilePreview(workspaceDataDir, reqPath));
  });

  app.get('/api/fs/raw', (c) => {
    const reqPath = c.req.query('path') ?? '';
    if (!reqPath) throw new AiloraError('ERR_VALIDATION', 'Query param "path" is required');
    const { absPath, relPosix } = resolveSafeDataPath(workspaceDataDir, reqPath);
    if (!existsSync(absPath)) {
      throw new AiloraError('ERR_NOT_FOUND', `File "${relPosix}" not found`);
    }
    const st = statSync(absPath);
    if (!st.isFile()) {
      throw new AiloraError('ERR_VALIDATION', `Path "${relPosix}" is not a file`);
    }
    const name = basename(absPath);
    const mimeType = guessMimeType(name);
    return buildRangedFileResponse(
      absPath,
      mimeType,
      c.req.header('range'),
      buildRawFileSecurityHeaders(mimeType, {
        filename: name,
        forceDownload: c.req.query('download') === '1',
      }),
    );
  });

  app.get('/api/identity/files', (c) => {
    return c.json({ items: deps.projector.getIdentityDocs() });
  });

  app.put('/api/identity/files/:name', async (c) => {
    const name = c.req.param('name');
    if (
      name !== 'IDENTITY.md' &&
      name !== 'SOUL.md' &&
      name !== 'USER.md' &&
      name !== 'MEMORY.md'
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Identity file must be IDENTITY.md, SOUL.md, USER.md, or MEMORY.md',
      );
    }
    const body = await parseJsonRequest(c, IdentityPutSchema);
    const result = deps.projector.reconcileUserEdit(name as IdentityDocKey, body.content_md);
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

  app.get('/api/identity/files/:name/history', (c) => {
    const name = c.req.param('name');
    if (
      name !== 'IDENTITY.md' &&
      name !== 'SOUL.md' &&
      name !== 'USER.md' &&
      name !== 'MEMORY.md'
    ) {
      throw new AiloraError('ERR_VALIDATION', 'Unknown identity document');
    }
    return c.json({ items: deps.projector.getIdentityDocHistory(name as IdentityDocKey) });
  });

  app.post('/api/identity/files/:name/undo', (c) => {
    const name = c.req.param('name');
    if (
      name !== 'IDENTITY.md' &&
      name !== 'SOUL.md' &&
      name !== 'USER.md' &&
      name !== 'MEMORY.md'
    ) {
      throw new AiloraError('ERR_VALIDATION', 'Unknown identity document');
    }
    const result = deps.projector.undoLastIdentityDocEdit(name as IdentityDocKey);
    if (!result.ok) throw new AiloraError('ERR_CONFLICT', result.error ?? 'Nothing to undo');
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

  app.get('/api/identity/proposals', (c) => {
    const status = c.req.query('status');
    const rows = status
      ? (deps.db
          .prepare(
            `SELECT id, doc_key, reason_md, status, decided_at, card_id, card_message_id,
                  created_at, updated_at
           FROM personality_proposals WHERE status = ? ORDER BY created_at DESC LIMIT 100`,
          )
          .all(status) as unknown[])
      : (deps.db
          .prepare(
            `SELECT id, doc_key, reason_md, status, decided_at, card_id, card_message_id,
                  created_at, updated_at
           FROM personality_proposals ORDER BY created_at DESC LIMIT 100`,
          )
          .all() as unknown[]);
    return c.json({ items: rows });
  });

  app.get('/api/identity/proposals/:id', (c) => {
    const proposal = getPersonalityProposal(deps.db, c.req.param('id'));
    if (!proposal) throw new AiloraError('ERR_NOT_FOUND', 'Proposal not found');
    return c.json(proposal);
  });

  app.post('/api/identity/proposals/:id/decide', async (c) => {
    const body = await parseJsonRequest(c, IdentityProposalDecisionSchema);
    const result = decidePersonalityProposal({
      db: deps.db,
      projector: deps.projector,
      proposalId: c.req.param('id'),
      decision: body.decision,
    });
    if (result.status === 'missing') {
      throw new AiloraError('ERR_NOT_FOUND', 'Proposal not found');
    }
    if (result.status === 'stale') {
      throw new AiloraError('ERR_CONFLICT', 'This document changed after the proposal was made');
    }
    if (result.status === 'already_decided') {
      throw new AiloraError('ERR_CONFLICT', 'This proposal was already decided');
    }
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

  app.get('/api/memory/claims', (c) => {
    const query = c.req.query('q') ?? '';
    return c.json({ items: deps.steward.recallClaims({ query, limit: 30 }) });
  });

  app.delete('/api/memory/claims/:id', (c) => {
    const forgotten = deps.steward.forgetClaim(c.req.param('id'));
    deps.wsHub.flushPendingEvents();
    return c.json(forgotten);
  });

  app.post('/api/memory/rollback', async (c) => {
    const body = await parseJsonRequest(c, RollbackBodySchema);
    const restored = deps.steward.rollbackClaimToVersion(
      body.claim_id,
      body.target_version,
      body.reason,
    );
    deps.wsHub.flushPendingEvents();
    return c.json(restored);
  });

  app.get('/api/memory/claims/:id/explain', (c) => {
    return c.json(deps.steward.explainClaim(c.req.param('id')));
  });

  app.get('/api/memory/alignment', (c) => {
    const alignment = readAlignmentDocument(workspaceDataDir);
    return c.json({
      content_md: alignment.content_md,
      version: alignment.version,
      inferred: true,
    });
  });

  app.put('/api/memory/alignment', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ content_md: z.string().min(1).max(20_000) }).strict(),
    );
    const nowIso = new Date().toISOString();
    const abs = join(workspaceDataDir, 'memory', 'ALIGNMENT.md');
    mkdirSync(join(workspaceDataDir, 'memory'), { recursive: true });
    const existing = readAlignmentDocument(workspaceDataDir);
    if (existing.exists) {
      const prior = existing.content_md;
      withImmediateTx(deps.db, () => {
        deps.db
          .prepare(
            `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
           VALUES (?, 'memory/ALIGNMENT.md', ?, ?, 'user', 'alignment_user_edit', ?)`,
          )
          .run(
            `snp_${randomUUID()}`,
            createHash('sha256').update(prior, 'utf8').digest('hex'),
            JSON.stringify({ content_md: prior }),
            nowIso,
          );
      });
    }
    const nextVersion = existing.version + 1;
    const rendered = renderAlignmentDocument(body.content_md.trim(), nextVersion, nowIso);
    writeFileSync(abs, rendered, 'utf8');
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, version: nextVersion, content_md: rendered });
  });
}
