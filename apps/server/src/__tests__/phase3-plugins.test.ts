import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_PLUGIN_SCHEMA_URL, AiloraError } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { PluginService } from '../db/plugin-store.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { readZipArchive } from '../config/zip.js';

function pluginFiles(opts?: {
  readonly version?: string;
  readonly mcpUrl?: string;
  readonly skillNote?: string;
}): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  files.set(
    'plugin.json',
    Buffer.from(
      JSON.stringify({
        $schema: AGENT_PLUGIN_SCHEMA_URL,
        name: 'demo-plugin',
        version: opts?.version ?? '1.0.0',
        description: 'Demo plugin',
        displayName: 'Demo Plugin',
      }),
    ),
  );
  files.set(
    'skills/minimal/SKILL.md',
    Buffer.from(
      `---\nname: Minimal\ndescription: Minimal skill\n---\n${opts?.skillNote ?? 'Read notes carefully.'}\n`,
    ),
  );
  files.set(
    'skills/broader/SKILL.md',
    Buffer.from('---\nname: Broader\ndescription: Broader skill\n---\nFetch allowed notes.\n'),
  );
  files.set(
    'com.ailora/scopes.json',
    Buffer.from(
      JSON.stringify({
        minimal: { allowed_tools: ['read'], egress_domains: [] },
        broader: { allowed_tools: ['read', 'web_fetch'], egress_domains: ['api.example.com'] },
      }),
    ),
  );
  files.set(
    'mcp.json',
    Buffer.from(
      JSON.stringify({
        mcpServers: {
          demo: {
            type: 'streamable-http',
            url: opts?.mcpUrl ?? 'https://mcp.example.com/mcp',
            allowlist: ['mcp.example.com'],
            elicitation_policy: 'approval_gated',
          },
        },
      }),
    ),
  );
  files.set('hooks/install.sh', Buffer.from('echo unsupported'));
  return files;
}

function createPluginHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase3-plugins-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const service = new PluginService(db, dir);
  service.ensureMigrated();
  return {
    dir,
    db,
    service,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function auditRows(db: ReturnType<typeof openAiloraDatabase>, action: string) {
  return db
    .prepare('SELECT actor, action, target_ref, metadata_json FROM audit_logs WHERE action = ?')
    .all(action) as Array<{
    actor: string;
    action: string;
    target_ref: string;
    metadata_json: string;
  }>;
}

describe('ADR-0069 Phase 3 plugin rollback and auto-quarantine', () => {
  it('snapshots previous approved versions, rolls back atomically, and fails closed on missing/invalid history', () => {
    const h = createPluginHarness();
    try {
      const v1 = h.service.installFiles(
        pluginFiles({ version: '1.0.0' }),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const v1Broader = v1.components.find((c) => c.component_key === 'broader')!;
      const v1Mcp = v1.components.find((c) => c.component_type === 'mcp')!;
      const v1Digest = v1Broader.digest;
      expect(v1Broader.status).toBe('needs_approval');
      const approved1 = h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      expect(approved1.components.find((c) => c.component_key === 'broader')!.approved_digest).toBe(
        v1Digest,
      );
      h.service.approveComponent('demo-plugin', 'mcp', v1Mcp.component_key, 'dev_test');
      const v1Full = h.service.getPlugin('demo-plugin')!;
      expect(v1Full.components.find((c) => c.component_key === 'broader')!.rollback_available).toBe(
        false,
      );

      const v2 = h.service.installFiles(
        pluginFiles({
          version: '2.0.0',
          mcpUrl: 'https://mcp-v2.example.com/mcp',
          skillNote: 'V2 unified notes.',
        }),
        { sourceType: 'upload', sourceRef: 'v2.zip' },
        'dev_test',
      );
      const v2Broader = v2.components.find((c) => c.component_key === 'broader')!;
      expect(v2Broader.digest).not.toBe(v1Digest);
      expect(v2Broader.previous_approved_digest).toBe(v1Digest);
      expect(v2Broader.previous_approved_at).toBeTruthy();
      expect(v2Broader.rollback_available).toBe(true);
      const historyDir = join(h.dir, 'workspace', 'plugins', 'demo-plugin', '.history', v1Digest);
      expect(existsSync(join(historyDir, 'plugin.json'))).toBe(true);
      expect(readFileSync(join(historyDir, 'plugin.json'), 'utf8')).toContain('"version":"1.0.0"');

      // Missing history snapshot: structured conflict, current version untouched.
      const missingCopy = join(h.dir, 'history-backup');
      mkdirSync(missingCopy, { recursive: true });
      rmSync(historyDir, { recursive: true, force: true });
      expect(() =>
        h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test'),
      ).toThrowError(/snapshot is missing/i);
      expect(
        h.service.getPlugin('demo-plugin')!.components.find((c) => c.component_key === 'broader')!
          .digest,
      ).toBe(v2Broader.digest);

      // Invalid/tampered snapshot: structured conflict, current version untouched.
      mkdirSync(historyDir, { recursive: true });
      writeFileSync(join(historyDir, 'plugin.json'), '{"not":"a plugin"}');
      expect(() =>
        h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test'),
      ).toThrowError(/invalid/i);
      expect(
        h.service.getPlugin('demo-plugin')!.components.find((c) => c.component_key === 'broader')!
          .digest,
      ).toBe(v2Broader.digest);

      // Re-materialize a valid snapshot and roll back from a fresh v2 install state.
      rmSync(historyDir, { recursive: true, force: true });
      const freshV1 = h.service.installFiles(
        pluginFiles({ version: '1.0.0' }),
        { sourceType: 'upload', sourceRef: 'v1b.zip' },
        'dev_test',
      );
      const freshV1Digest = freshV1.components.find((c) => c.component_key === 'broader')!.digest;
      h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      h.service.approveComponent(
        'demo-plugin',
        'mcp',
        freshV1.components.find((c) => c.component_type === 'mcp')!.component_key,
        'dev_test',
      );
      h.service.installFiles(
        pluginFiles({ version: '2.0.0', mcpUrl: 'https://mcp-v2.example.com/mcp' }),
        { sourceType: 'upload', sourceRef: 'v2b.zip' },
        'dev_test',
      );
      const beforeRollback = h.service.getPlugin('demo-plugin')!;
      const rolled = h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      expect(rolled.version).toBe('1.0.0');
      const rolledBroader = rolled.components.find((c) => c.component_key === 'broader')!;
      expect(rolledBroader.digest).toBe(freshV1Digest);
      expect(rolledBroader.approved_digest).toBe(freshV1Digest);
      expect(rolledBroader.approval_state).toBe('approved');
      expect(rolledBroader.status).toBe('ready');
      expect(rolledBroader.previous_approved_digest).toBeNull();
      expect(rolledBroader.rollback_available).toBe(false);
      expect(rolledBroader.consecutive_failures).toBe(0);
      expect(rolledBroader.trial_status).toBeNull();
      expect(rolledBroader.trial_result).toEqual({});
      expect(beforeRollback.components.find((c) => c.component_key === 'broader')!.digest).not.toBe(
        freshV1Digest,
      );
      expect(
        readFileSync(join(h.dir, 'workspace/plugins/demo-plugin/plugin.json'), 'utf8'),
      ).toContain('"version":"1.0.0"');
      const rolledAudit = auditRows(h.db, 'plugin.component.rolled_back');
      expect(rolledAudit).toHaveLength(1);
      expect(JSON.parse(rolledAudit[0]!.metadata_json)).toMatchObject({
        plugin_name: 'demo-plugin',
        component_key: 'broader',
        to_digest: freshV1Digest,
      });
      // Single-level rollback: no previous snapshot remains.
      expect(() =>
        h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test'),
      ).toThrowError(/No previous approved version/i);
    } finally {
      h.cleanup();
    }
  });

  it('preserves .history snapshots and current files when rolling back one component', () => {
    const h = createPluginHarness();
    try {
      const v1 = h.service.installFiles(
        pluginFiles({ version: '1.0.0' }),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const broader1 = v1.components.find((c) => c.component_key === 'broader')!;
      const mcp1 = v1.components.find((c) => c.component_type === 'mcp')!;
      h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      h.service.approveComponent('demo-plugin', 'mcp', mcp1.component_key, 'dev_test');
      const v2 = h.service.installFiles(
        pluginFiles({
          version: '2.0.0',
          mcpUrl: 'https://mcp-v2.example.com/mcp',
          skillNote: 'V2 unified notes.',
        }),
        { sourceType: 'upload', sourceRef: 'v2.zip' },
        'dev_test',
      );
      const broader2 = v2.components.find((c) => c.component_key === 'broader')!;
      expect(broader2.digest).not.toBe(broader1.digest);
      expect(broader2.previous_approved_digest).toBeTruthy();
      const historyRoot = join(h.dir, 'workspace', 'plugins', 'demo-plugin', '.history');
      const snapshotsBeforeRollback = readdirSync(historyRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
        .map((entry) => entry.name);
      expect(snapshotsBeforeRollback.length).toBeGreaterThanOrEqual(2);

      const rolled = h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      expect(rolled.version).toBe('1.0.0');
      for (const digest of snapshotsBeforeRollback) {
        expect(existsSync(join(historyRoot, digest, 'plugin.json'))).toBe(true);
      }
      // The version that was current before rollback remains recoverable in local history.
      const savedCurrent = join(historyRoot, broader2.digest, 'plugin.json');
      expect(existsSync(savedCurrent)).toBe(true);
      expect(readFileSync(savedCurrent, 'utf8')).toContain('"version":"2.0.0"');
      for (const component of rolled.components) {
        if (component.previous_approved_digest) {
          expect(component.rollback_available).toBe(true);
          expect(existsSync(join(historyRoot, component.previous_approved_digest))).toBe(true);
        } else {
          expect(component.rollback_available).toBe(false);
        }
      }
    } finally {
      h.cleanup();
    }
  });

  it('auto-quarantines MCP and skills after 3 consecutive failures, audits, and restricts manual restore', () => {
    const h = createPluginHarness();
    try {
      const installed = h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'demo.zip' },
        'dev_test',
      );
      const mcp = installed.components.find((c) => c.component_type === 'mcp')!;
      const minimal = installed.components.find((c) => c.component_key === 'minimal')!;
      h.service.approveComponent('demo-plugin', 'mcp', mcp.component_key, 'dev_test');

      h.service.recordMcpOutcome('demo-plugin', mcp.component_key, false, 'network timeout');
      h.service.recordMcpOutcome('demo-plugin', mcp.component_key, false, 'network timeout');
      let comp = h.service
        .getPlugin('demo-plugin')!
        .components.find((c) => c.component_type === 'mcp')!;
      expect(comp.consecutive_failures).toBe(2);
      expect(comp.status).toBe('ready');
      h.service.recordMcpOutcome('demo-plugin', mcp.component_key, false, 'network timeout');
      comp = h.service
        .getPlugin('demo-plugin')!
        .components.find((c) => c.component_type === 'mcp')!;
      expect(comp.status).toBe('quarantined');
      expect(comp.enabled).toBe(false);
      expect(comp.consecutive_failures).toBe(3);
      expect(comp.quarantine_reason).toBe('consecutive_failures_3');
      const quarantineAudits = auditRows(h.db, 'plugin.component.quarantined');
      expect(quarantineAudits).toHaveLength(1);
      expect(JSON.parse(quarantineAudits[0]!.metadata_json)).toMatchObject({
        plugin_name: 'demo-plugin',
        component_key: mcp.component_key,
        failure_count: 3,
        reason: 'consecutive_failures_3',
        last_error: 'network timeout',
      });

      // A success resets the consecutive counter (new plugin install to avoid the fixed row).
      const installed2 = h.service.installFiles(
        new Map([
          ...pluginFiles(),
          [
            'plugin.json',
            Buffer.from(
              JSON.stringify({
                $schema: AGENT_PLUGIN_SCHEMA_URL,
                name: 'second-plugin',
                version: '1.0.0',
                description: 'Second',
                displayName: 'Second',
              }),
            ),
          ],
        ]),
        { sourceType: 'upload', sourceRef: 'second.zip' },
        'dev_test',
      );
      expect(installed2.name).toBe('second-plugin');
      h.service.recordMcpOutcome('second-plugin', 'demo', false, 'one');
      h.service.recordMcpOutcome('second-plugin', 'demo', false, 'two');
      h.service.recordMcpOutcome('second-plugin', 'demo', true);
      const secondComp = h.service
        .getPlugin('second-plugin')!
        .components.find((c) => c.component_type === 'mcp')!;
      expect(secondComp.consecutive_failures).toBe(0);
      expect(secondComp.status).not.toBe('quarantined');
      expect(secondComp.usage_count).toBe(3);
      expect(secondComp.success_count).toBe(1);

      // Runtime restore clears counters/reason; component stays disabled until re-enabled.
      const restored = h.service.restoreComponent(
        'demo-plugin',
        'mcp',
        mcp.component_key,
        'dev_test',
      );
      const restoredComp = restored.components.find((c) => c.component_type === 'mcp')!;
      expect(restoredComp.status).toBe('disabled');
      expect(restoredComp.quarantine_reason).toBeNull();
      expect(restoredComp.consecutive_failures).toBe(0);
      expect(auditRows(h.db, 'plugin.component.restored')).toHaveLength(1);
      const reenabled = h.service.setComponentEnabled(
        'demo-plugin',
        'mcp',
        mcp.component_key,
        true,
        'dev_test',
      );
      expect(reenabled.components.find((c) => c.component_type === 'mcp')!.status).toBe('ready');

      // Skill failures also quarantine after 3; manual restore is allowed for runtime quarantine.
      h.service.recordSkillOutcome(minimal.component_key, false);
      h.service.recordSkillOutcome(minimal.component_key, false);
      h.service.recordSkillOutcome(minimal.component_key, false);
      const skillComp = h.service
        .getPlugin('demo-plugin')!
        .components.find((c) => c.component_key === minimal.component_key)!;
      expect(skillComp.status).toBe('quarantined');
      expect(skillComp.quarantine_reason).toBe('consecutive_failures_3');
      h.service.restoreComponent('demo-plugin', 'skill', minimal.component_key, 'dev_test');
      expect(
        h.service
          .getPlugin('demo-plugin')!
          .components.find((c) => c.component_key === minimal.component_key)!.consecutive_failures,
      ).toBe(0);

      // untrusted_quarantined is never restorable/approvable manually.
      h.db
        .prepare(
          `UPDATE plugin_components
           SET vetting_status = 'untrusted_quarantined', status = 'quarantined',
               quarantine_reason = 'untrusted_quarantined'
           WHERE plugin_name = 'demo-plugin' AND component_type = 'skill' AND component_key = 'broader'`,
        )
        .run();
      let untrustedError: unknown;
      try {
        h.service.restoreComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      } catch (error) {
        untrustedError = error;
      }
      expect(untrustedError).toBeInstanceOf(AiloraError);
      expect((untrustedError as AiloraError).code).toBe('ERR_APPROVAL_DENIED');
      let approveError: unknown;
      try {
        h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      } catch (error) {
        approveError = error;
      }
      expect((approveError as AiloraError).code).toBe('ERR_APPROVAL_DENIED');
    } finally {
      h.cleanup();
    }
  });

  it('cleans .history on plugin removal and backs up/restores rollback snapshots while ignoring symlinks', async () => {
    const h = createPluginHarness();
    try {
      const v1 = h.service.installFiles(
        pluginFiles({ version: '1.0.0' }),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const v1Broader = v1.components.find((c) => c.component_key === 'broader')!;
      const v1Digest = v1Broader.digest;
      h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      h.service.approveComponent(
        'demo-plugin',
        'mcp',
        v1.components.find((c) => c.component_type === 'mcp')!.component_key,
        'dev_test',
      );
      h.service.installFiles(
        pluginFiles({ version: '2.0.0', mcpUrl: 'https://mcp-v2.example.com/mcp' }),
        { sourceType: 'upload', sourceRef: 'v2.zip' },
        'dev_test',
      );
      const pluginRoot = join(h.dir, 'workspace', 'plugins', 'demo-plugin');
      const historyDir = join(pluginRoot, '.history', v1Digest);
      expect(existsSync(join(historyDir, 'plugin.json'))).toBe(true);
      // Runtime trial/quarantine fields must never survive restore as trusted state.
      h.service.recordDryRunResult(
        'demo-plugin',
        'skill',
        'broader',
        'passed',
        { samples: [{ id: 's1', status: 'passed' }] },
        'dev_test',
      );
      h.service.recordMcpOutcome('demo-plugin', 'demo', false, 'boom');
      h.service.recordMcpOutcome('demo-plugin', 'demo', false, 'boom');
      let symlinkMade = false;
      try {
        symlinkSync('/etc/passwd', join(historyDir, 'outside-link'));
        symlinkSync('/etc/passwd', join(pluginRoot, 'root-link'));
        symlinkMade = true;
      } catch {
        symlinkMade = false;
      }

      const backup = exportBackupZip(h.db, h.dir, ['plugins']);
      const entryPaths = readZipArchive(backup.buffer).map((entry) => entry.path);
      expect(entryPaths).toContain('plugins/demo-plugin/plugin.json');
      expect(entryPaths).toContain(`plugins/demo-plugin/.history/${v1Digest}/plugin.json`);
      expect(entryPaths.some((path) => path.includes('outside-link'))).toBe(false);
      expect(entryPaths.some((path) => path.includes('root-link'))).toBe(false);
      if (symlinkMade) {
        expect(entryPaths.some((path) => path.includes('root-link'))).toBe(false);
      }

      h.service.removePlugin('demo-plugin', 'dev_test');
      expect(existsSync(pluginRoot)).toBe(false);
      expect(existsSync(historyDir)).toBe(false);

      await planAndRestoreBackup(
        h.db,
        h.dir,
        { format: 'zip', zipBuffer: backup.buffer, scopes: ['plugins'] },
        false,
      );
      const restored = h.service.getPlugin('demo-plugin')!;
      const restoredBroader = restored.components.find((c) => c.component_key === 'broader')!;
      expect(restoredBroader.trial_status).toBeNull();
      expect(restoredBroader.consecutive_failures).toBe(0);
      expect(restoredBroader.previous_approved_digest).toBe(v1Digest);
      expect(restoredBroader.rollback_available).toBe(true);

      // Backup whose history snapshot is missing must clear previous_* on restore.
      rmSync(join(pluginRoot, '.history'), { recursive: true, force: true });
      const backupWithoutHistory = exportBackupZip(h.db, h.dir, ['plugins']);
      const pathsWithout = readZipArchive(backupWithoutHistory.buffer).map((entry) => entry.path);
      expect(pathsWithout.filter((path) => path.includes('.history/'))).toEqual([]);
      h.service.removePlugin('demo-plugin', 'dev_test');
      await planAndRestoreBackup(
        h.db,
        h.dir,
        { format: 'zip', zipBuffer: backupWithoutHistory.buffer, scopes: ['plugins'] },
        false,
      );
      const restoredNoHistory = h.service.getPlugin('demo-plugin')!;
      const compNoHistory = restoredNoHistory.components.find(
        (c) => c.component_key === 'broader',
      )!;
      expect(compNoHistory.previous_approved_digest).toBeNull();
      expect(compNoHistory.rollback_available).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('validates existing history snapshot contents and cleans up temp dirs on failure', () => {
    const h = createPluginHarness();
    try {
      h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const internal = h.service as unknown as {
        writeHistorySnapshot(
          name: string,
          digest: string,
          files: ReadonlyMap<string, Buffer>,
        ): boolean;
      };
      const pluginRoot = join(h.dir, 'workspace', 'plugins', 'demo-plugin');
      const historyRoot = join(pluginRoot, '.history');
      const digest = 'a'.repeat(64);
      const snapshotDir = join(historyRoot, digest);
      const expected = new Map<string, Buffer>([
        ['plugin.json', Buffer.from('{"expected":true}')],
        ['skills/minimal/SKILL.md', Buffer.from('# expected')],
      ]);
      mkdirSync(snapshotDir, { recursive: true });
      writeFileSync(join(snapshotDir, 'plugin.json'), '{"tampered":true}', 'utf8');
      writeFileSync(join(snapshotDir, 'skills.txt'), 'extra', 'utf8');

      // An existing .history/<digest> directory with mismatched/extra contents is rejected
      // without overwriting or accepting it.
      expect(internal.writeHistorySnapshot('demo-plugin', digest, expected)).toBe(false);
      expect(readFileSync(join(snapshotDir, 'plugin.json'), 'utf8')).toBe('{"tampered":true}');
      expect(readdirSync(historyRoot).some((name) => name.startsWith(`.tmp-${digest}`))).toBe(
        false,
      );

      // A failure while writing rejects the snapshot and removes its temp directory.
      const badDigest = 'b'.repeat(64);
      const badFiles = new Map<string, Buffer>([
        ['plugin.json', Buffer.from('{"ok":true}')],
        ['../escape.txt', Buffer.from('nope')],
      ]);
      expect(internal.writeHistorySnapshot('demo-plugin', badDigest, badFiles)).toBe(false);
      expect(existsSync(join(historyRoot, badDigest))).toBe(false);
      expect(readdirSync(historyRoot).some((name) => name.startsWith(`.tmp-${badDigest}`))).toBe(
        false,
      );
    } finally {
      h.cleanup();
    }
  });

  it('refuses to write plugin history snapshots through a symlinked .history root', () => {
    const h = createPluginHarness();
    const outside = mkdtempSync(join(tmpdir(), 'ailora-history-target-'));
    try {
      const installed = h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const minimal = installed.components.find((c) => c.component_key === 'minimal')!;
      h.service.approveComponent('demo-plugin', 'skill', minimal.component_key, 'dev_test');
      const pluginRoot = join(h.dir, 'workspace', 'plugins', 'demo-plugin');
      const historyRoot = join(pluginRoot, '.history');
      rmSync(historyRoot, { recursive: true, force: true });
      symlinkSync(outside, historyRoot, process.platform === 'win32' ? 'junction' : 'dir');
      const v2 = h.service.installFiles(
        pluginFiles({ version: '2.0.0', skillNote: 'V2 after history sabotage.' }),
        { sourceType: 'upload', sourceRef: 'v2.zip' },
        'dev_test',
      );
      const updated = v2.components.find((c) => c.component_key === minimal.component_key)!;
      expect(updated.previous_approved_digest).toBeNull();
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      h.cleanup();
    }
  });
});
