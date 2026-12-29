import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveRouteDecision } from '@ailora/protocol';
import { storeBundleDirectory } from '../config/bundle-static.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { RunStore } from '../orchestrator/index.js';
import { collectArtifacts, type BriefJson } from '../orchestrator/acceptance/artifacts.js';
import { resolveHumanDeliveryGate } from '../orchestrator/acceptance/human-gate.js';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function storeBundle(dir: string, name: string, label: 'A' | 'B') {
  const sourceDir = join(dir, name);
  mkdirSync(join(sourceDir, 'assets'), { recursive: true });
  writeFileSync(
    join(sourceDir, 'index.html'),
    `<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body><button id="go">Go ${label}</button><script type="module" src="/assets/app.js"></script></body></html>`,
    'utf8',
  );
  writeFileSync(join(sourceDir, 'assets/app.css'), 'body { color: #222; }\n', 'utf8');
  writeFileSync(
    join(sourceDir, 'assets/app.js'),
    'document.getElementById("go").addEventListener("click", () => console.log(1));\n',
    'utf8',
  );
  return storeBundleDirectory(dir, sourceDir);
}

describe('ADR-0069 Phase 3 deterministic app bundle digest', () => {
  it('changes the human delivery checkpoint when a same-byte, same-id bundle is modified', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-bundle-digest-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const brief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['视觉质感'],
        human_checkpoints: [{ id: 'delivery-visual', kind: 'delivery', title: '确认视觉质感' }],
      } satisfies BriefJson;
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'bundle-digest-human-gate',
        trace_id: 'tr_bundle_digest',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '应用交付',
        intent: '做一个小应用',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: {
          max_rounds: 4,
          max_cost_usd: 1.0,
          timeout_ms: 60_000,
          durability: 'async',
        },
        input_refs: [],
        verification_brief: brief,
      }).run;
      const routeDecision = deriveRouteDecision(brief);
      expect(routeDecision.human_checkpoint_required).toBe(true);

      const bundleA = storeBundle(dir, 'bundle-a', 'A');
      const bundleB = storeBundle(dir, 'bundle-b', 'B');
      expect(bundleA.manifest.total_bytes).toBe(bundleB.manifest.total_bytes);
      expect(bundleA.storagePath).not.toBe(bundleB.storagePath);
      const libraryId = 'lib_bundle_same_id';
      const now = '2026-12-20T00:00:00.000Z';
      const upsertBundleRow = (bundle: typeof bundleA) => {
        db.prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash,
             storage_path, bytes, tags_json, created_at, presentation_surface,
             bundle_manifest_json
           ) VALUES (?, ?, 'Bundle App', 'html_preview', 'text/html', ?, ?, ?, '[]', ?, 'app_bundle', ?)
           ON CONFLICT(id) DO UPDATE SET
             storage_path = excluded.storage_path,
             content_hash = excluded.content_hash,
             bytes = excluded.bytes,
             bundle_manifest_json = excluded.bundle_manifest_json`,
        ).run(
          libraryId,
          run.id,
          sha256(bundle.manifestJson),
          bundle.storagePath,
          bundle.manifest.total_bytes,
          now,
          bundle.manifestJson,
        );
      };

      upsertBundleRow(bundleA);
      const artifactsA = collectArtifacts({
        db,
        dataDir: dir,
        runId: run.id,
        workspaceSubdir: `tasks/${run.id}`,
        resArtifacts: [],
        includeTree: false,
      });
      expect(artifactsA).toHaveLength(1);
      expect(artifactsA[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(artifactsA[0]?.bytes).toBe(bundleA.manifest.total_bytes);

      const gateParams = (artifacts: typeof artifactsA) => ({
        db,
        run,
        brief,
        routeDecision,
        artifacts,
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      });
      const firstGate = resolveHumanDeliveryGate(gateParams(artifactsA));
      expect(firstGate.kind).toBe('suspend');
      const firstKey = firstGate.request?.checkpoint_key;
      expect(firstKey).toMatch(/^delivery:/);

      db.prepare(
        `INSERT INTO human_checkpoints (
           id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt,
           evidence_json, allow_comment, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'delivery', '确认交付', '确认', '[]', 1, 'approved', ?, ?)`,
      ).run('chk_bundle_a', run.id, run.thread_id, 'msg_chk_bundle_a', firstKey!, now, now);
      expect(resolveHumanDeliveryGate(gateParams(artifactsA)).kind).toBe('satisfied');

      upsertBundleRow(bundleB);
      const artifactsB = collectArtifacts({
        db,
        dataDir: dir,
        runId: run.id,
        workspaceSubdir: `tasks/${run.id}`,
        resArtifacts: [],
        includeTree: false,
      });
      expect(artifactsB[0]?.libraryItemId).toBe(artifactsA[0]?.libraryItemId);
      expect(artifactsB[0]?.bytes).toBe(artifactsA[0]?.bytes);
      expect(artifactsB[0]?.kind).toBe(artifactsA[0]?.kind);
      expect(artifactsB[0]?.sha256).not.toBe(artifactsA[0]?.sha256);

      const secondGate = resolveHumanDeliveryGate(gateParams(artifactsB));
      expect(secondGate.kind).toBe('suspend');
      expect(secondGate.request?.checkpoint_key).not.toBe(firstKey);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
