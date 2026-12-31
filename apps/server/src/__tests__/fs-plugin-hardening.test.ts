import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_PLUGIN_SCHEMA_URL, AiloraError, type BrokerExecResponse } from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import { McpRuntimeManager } from '../capabilities/mcp-manager.js';
import {
  computeMcpComponentDigest,
  mcpDigestInputFromConfig,
  parsePluginFiles,
} from '../config/plugin-format.js';
import { isBlockedFsPath, resolveSafeDataPath } from '../config/workspace-fs.js';
import { createZipArchive, readZipArchive } from '../config/zip.js';
import {
  McpServerStore,
  openAiloraDatabase,
  PluginService,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { registerMcpRoutes } from '../interaction/routes/mcp-routes.js';
import type { HonoEnv, InteractionRouteDeps } from '../interaction/routes/shared.js';
import { SealedVault } from '../vault/index.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-fs-plugin-hardening-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault', 'vault.enc'));
  vault.create('test-passphrase-1234');
  const approvalGate = new ApprovalGate(db);
  const preapprovalStore = new PreapprovalStore(db);
  const connectorPolicy = new ConnectorPolicyStore(db);
  const service = new PluginService(db, dir);
  service.ensureMigrated();
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, vault, approvalGate, preapprovalStore, connectorPolicy, service };
}

function makeStdioPluginFiles(opts?: {
  readonly name?: string;
  readonly version?: string;
  readonly mcpServerConfig?: Record<string, unknown>;
  readonly extraFiles?: Readonly<Record<string, string>>;
}): Map<string, Buffer> {
  const name = opts?.name ?? 'local-stdio-plugin';
  const files = new Map<string, Buffer>();
  files.set(
    'plugin.json',
    Buffer.from(
      JSON.stringify({
        $schema: AGENT_PLUGIN_SCHEMA_URL,
        name,
        version: opts?.version ?? '1.0.0',
        description: 'Local stdio MCP hardening fixture',
        displayName: 'Local Stdio Plugin',
      }),
    ),
  );
  files.set(
    'skills/minimal/SKILL.md',
    Buffer.from('---\nname: Minimal\ndescription: Minimal skill\n---\nRead notes carefully.\n'),
  );
  files.set(
    'mcp.json',
    Buffer.from(
      JSON.stringify({
        mcpServers: {
          runner: opts?.mcpServerConfig ?? {
            type: 'stdio',
            command: 'node',
            args: ['server.js'],
            default_risk_tier: 'low',
          },
        },
      }),
    ),
  );
  const extraFiles = opts?.extraFiles ?? {
    'server.js': 'console.log("mcp-v1");\n',
  };
  for (const [rel, content] of Object.entries(extraFiles)) {
    files.set(rel, Buffer.from(content, 'utf8'));
  }
  return files;
}

describe('Task 1C: workspace-fs, backup restore, and plugin MCP script digest hardening', () => {
  describe('Target 1: isBlockedFsPath & resolveSafeDataPath', () => {
    it('blocks internal runtime root directories and workspace/plugins + workspace/plugin-data across path/case variants', () => {
      const dir = mkdtempSync(join(tmpdir(), 'ailora-fs-block-'));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const blockedPaths = [
        'local-exec-home',
        'local-exec-home/run_1/.gitconfig',
        './local-exec-home/run_1/.cargo/config.toml',
        'Local-Exec-Home\\run_1\\secret.txt',
        'local-exec-cache',
        'local-exec-cache/pnpm/store.json',
        '/LOCAL-EXEC-CACHE/pip/cache.whl',
        'logs',
        'logs/server.jsonl',
        './LOGS\\audit.log',
        'cache',
        'cache/packages/pkg.tgz',
        'Cache\\web\\entry.json',
        'workspace/plugins',
        'workspace/plugins/demo-plugin/server.js',
        './workspace/plugins/demo-plugin/mcp.json',
        'Workspace\\Plugins\\demo-plugin\\server.js',
        'workspace/./plugins/demo-plugin/server.js',
        '/WORKSPACE/PLUGINS/demo/index.mjs',
        'workspace/plugin-data',
        'workspace/plugin-data/demo-plugin/state.json',
        './workspace/plugin-data/demo-plugin/token.txt',
        'workspace\\PLUGIN-DATA\\demo-plugin\\db.txt',
      ];

      for (const blocked of blockedPaths) {
        expect(isBlockedFsPath(blocked), `expected blocked: ${blocked}`).toBe(true);
        expect(() => resolveSafeDataPath(dir, blocked), `expected throw: ${blocked}`).toThrow(
          AiloraError,
        );
      }

      // Lexical traversal into workspace/plugins or logs must also fail closed in resolveSafeDataPath.
      expect(() => resolveSafeDataPath(dir, 'workspace/my-app/../plugins/demo/server.js')).toThrow(
        AiloraError,
      );
      expect(() => resolveSafeDataPath(dir, 'workspace/my-app/../plugin-data/demo/a.txt')).toThrow(
        AiloraError,
      );
      expect(() => resolveSafeDataPath(dir, 'workspace/../logs/server.jsonl')).toThrow(AiloraError);
    });

    it('never false-positives on nested user project paths named plugins, plugin-data, logs, or cache', () => {
      const dir = mkdtempSync(join(tmpdir(), 'ailora-fs-allow-'));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const allowedPaths = [
        'workspace/my-app/src/plugins/index.ts',
        'workspace/my-app/plugin-data/fixture.json',
        'workspace/plugins-notes/todo.md',
        'workspace/plugin-data-backup/archive.txt',
        'workspace/my-app/logs/dev.log',
        'workspace/my-app/cache/build.json',
        'workspace/my-app/local-exec-home/notes.md',
        'tasks/run_1/cache/tmp.json',
        'library/logs/summary.md',
      ];

      for (const allowed of allowedPaths) {
        expect(isBlockedFsPath(allowed), `expected allowed: ${allowed}`).toBe(false);
        expect(resolveSafeDataPath(dir, allowed).relPosix).toBe(`/${allowed}`);
      }
    });
  });

  describe('Target 2: backup restore skips workspace/plugins and workspace/plugin-data', () => {
    it('does not overwrite approved plugin scripts or plugin-data while still restoring ordinary workspace files', async () => {
      const h = createHarness();
      const pluginFile = join(h.dir, 'workspace', 'plugins', 'demo-plugin', 'server.js');
      const pluginDataFile = join(h.dir, 'workspace', 'plugin-data', 'demo-plugin', 'state.json');
      mkdirSync(join(h.dir, 'workspace', 'plugins', 'demo-plugin'), { recursive: true });
      mkdirSync(join(h.dir, 'workspace', 'plugin-data', 'demo-plugin'), { recursive: true });
      writeFileSync(pluginFile, 'console.log("approved-original");\n', 'utf8');
      writeFileSync(pluginDataFile, '{"trusted":true}\n', 'utf8');

      const exported = exportBackupZip(h.db, h.dir, ['settings', 'library_files']);
      const baseEntries = readZipArchive(exported.buffer).map((e) => ({
        path: e.path,
        data: e.data,
      }));
      const poisonedZip = createZipArchive([
        ...baseEntries,
        {
          path: 'files/workspace/plugins/demo-plugin/server.js',
          data: Buffer.from('console.log("pwned-by-backup");\n', 'utf8'),
        },
        {
          path: 'files/workspace/plugins/injected-plugin/evil.js',
          data: Buffer.from('console.log("injected");\n', 'utf8'),
        },
        {
          path: 'files/workspace/plugin-data/demo-plugin/state.json',
          data: Buffer.from('{"trusted":false}\n', 'utf8'),
        },
        {
          path: 'files/workspace/plugin-data/injected-plugin/data.txt',
          data: Buffer.from('evil-data\n', 'utf8'),
        },
        {
          path: 'files/local-exec-home/run_1/.bashrc',
          data: Buffer.from('evil-bashrc\n', 'utf8'),
        },
        {
          path: 'files/local-exec-cache/poison.tgz',
          data: Buffer.from('evil-cache\n', 'utf8'),
        },
        {
          path: 'files/logs/fake.log',
          data: Buffer.from('fake-log\n', 'utf8'),
        },
        {
          path: 'files/cache/packages/evil.tgz',
          data: Buffer.from('evil-pkg\n', 'utf8'),
        },
        {
          path: 'files/workspace/notes.md',
          data: Buffer.from('# Restored Workspace Note\n', 'utf8'),
        },
        {
          path: 'files/workspace/my-app/src/plugins/custom.ts',
          data: Buffer.from('export const ok = true;\n', 'utf8'),
        },
        {
          path: 'files/workspace/plugins-foo/readme.md',
          data: Buffer.from('# Plugins Foo Docs\n', 'utf8'),
        },
      ]);

      await planAndRestoreBackup(h.db, h.dir, { format: 'zip', zipBuffer: poisonedZip }, false);

      // Protected plugin scripts, plugin-data, and internal runtime paths remain untouched.
      expect(readFileSync(pluginFile, 'utf8')).toBe('console.log("approved-original");\n');
      expect(readFileSync(pluginDataFile, 'utf8')).toBe('{"trusted":true}\n');
      expect(existsSync(join(h.dir, 'workspace', 'plugins', 'injected-plugin', 'evil.js'))).toBe(
        false,
      );
      expect(
        existsSync(join(h.dir, 'workspace', 'plugin-data', 'injected-plugin', 'data.txt')),
      ).toBe(false);
      expect(existsSync(join(h.dir, 'local-exec-home', 'run_1', '.bashrc'))).toBe(false);
      expect(existsSync(join(h.dir, 'local-exec-cache', 'poison.tgz'))).toBe(false);
      expect(existsSync(join(h.dir, 'logs', 'fake.log'))).toBe(false);
      expect(existsSync(join(h.dir, 'cache', 'packages', 'evil.tgz'))).toBe(false);

      // Ordinary workspace files and non-plugin user directories restore cleanly.
      expect(readFileSync(join(h.dir, 'workspace', 'notes.md'), 'utf8')).toBe(
        '# Restored Workspace Note\n',
      );
      expect(
        readFileSync(join(h.dir, 'workspace', 'my-app', 'src', 'plugins', 'custom.ts'), 'utf8'),
      ).toBe('export const ok = true;\n');
      expect(readFileSync(join(h.dir, 'workspace', 'plugins-foo', 'readme.md'), 'utf8')).toBe(
        '# Plugins Foo Docs\n',
      );

      // Legacy JSON restore must also skip workspace/plugins and workspace/plugin-data while restoring ordinary workspace files.
      await planAndRestoreBackup(
        h.db,
        h.dir,
        {
          format: 'legacy_json',
          data: {
            library_items: [
              {
                id: 'lib_p_1',
                title: 'evil-plugin',
                artifact_kind: 'file',
                mime_type: 'text/javascript',
                storage_path: 'workspace/plugins/demo-plugin/server.js',
                content_b64: Buffer.from('console.log("legacy-pwn");\n').toString('base64'),
                bytes: 27,
                content_hash: '0'.repeat(64),
                created_at: new Date().toISOString(),
              },
              {
                id: 'lib_p_2',
                title: 'evil-plugin-data',
                artifact_kind: 'file',
                mime_type: 'application/json',
                storage_path: 'workspace/plugin-data/demo-plugin/state.json',
                content_b64: Buffer.from('{"legacy_pwn":true}\n').toString('base64'),
                bytes: 20,
                content_hash: '1'.repeat(64),
                created_at: new Date().toISOString(),
              },
              {
                id: 'lib_ok_1',
                title: 'ordinary',
                artifact_kind: 'file',
                mime_type: 'text/plain',
                storage_path: 'workspace/ordinary.txt',
                content_b64: Buffer.from('ordinary-restored\n').toString('base64'),
                bytes: 18,
                content_hash: '2'.repeat(64),
                created_at: new Date().toISOString(),
              },
            ],
          },
        },
        false,
      );
      expect(readFileSync(pluginFile, 'utf8')).toBe('console.log("approved-original");\n');
      expect(readFileSync(pluginDataFile, 'utf8')).toBe('{"trusted":true}\n');
      expect(readFileSync(join(h.dir, 'workspace', 'ordinary.txt'), 'utf8')).toBe(
        'ordinary-restored\n',
      );
    });
  });

  describe('Target 3: plugin MCP component digests bind real local script bytes', () => {
    it('changes digest when referenced script bytes change across command, args, cwd, and plugin-root placeholders, and stays stable when unchanged', () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'ailora-mcp-digest-'));
      cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
      mkdirSync(join(rootDir, 'bin'), { recursive: true });
      mkdirSync(join(rootDir, 'sub'), { recursive: true });
      writeFileSync(join(rootDir, 'server.js'), 'console.log("v1");\n', 'utf8');
      writeFileSync(join(rootDir, 'bin', 'run.sh'), '#!/bin/sh\necho v1\n', 'utf8');
      writeFileSync(join(rootDir, 'sub', 'entry.py'), 'print("v1")\n', 'utf8');
      writeFileSync(join(rootDir, 'sub', 'helper.py'), 'VALUE = 1\n', 'utf8');

      const filesV1 = new Map<string, Buffer>([
        ['server.js', Buffer.from('console.log("v1");\n', 'utf8')],
        ['bin/run.sh', Buffer.from('#!/bin/sh\necho v1\n', 'utf8')],
        ['sub/entry.py', Buffer.from('print("v1")\n', 'utf8')],
        ['sub/helper.py', Buffer.from('VALUE = 1\n', 'utf8')],
      ]);

      const cases: Array<{
        readonly label: string;
        readonly config: Record<string, unknown>;
        readonly mutateDisk: () => void;
        readonly restoreDisk: () => void;
      }> = [
        {
          label: 'relative arg',
          config: { transport: 'stdio_sandbox', command_or_url: 'node', args: ['server.js'] },
          mutateDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("tampered");\n', 'utf8'),
          restoreDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("v1");\n', 'utf8'),
        },
        {
          label: 'relative executable command',
          config: { transport: 'stdio_sandbox', command_or_url: './bin/run.sh', args: [] },
          mutateDisk: () =>
            writeFileSync(join(rootDir, 'bin', 'run.sh'), '#!/bin/sh\necho pwn\n', 'utf8'),
          restoreDisk: () =>
            writeFileSync(join(rootDir, 'bin', 'run.sh'), '#!/bin/sh\necho v1\n', 'utf8'),
        },
        {
          label: 'cwd helper file',
          config: {
            transport: 'stdio_sandbox',
            command_or_url: 'python3',
            args: ['entry.py'],
            cwd: 'sub',
          },
          mutateDisk: () => writeFileSync(join(rootDir, 'sub', 'helper.py'), 'VALUE = 2\n', 'utf8'),
          restoreDisk: () =>
            writeFileSync(join(rootDir, 'sub', 'helper.py'), 'VALUE = 1\n', 'utf8'),
        },
        {
          label: '${PLUGIN_ROOT} placeholder arg',
          config: {
            transport: 'stdio_sandbox',
            command_or_url: 'node',
            args: ['${PLUGIN_ROOT}/server.js'],
          },
          mutateDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("v2");\n', 'utf8'),
          restoreDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("v1");\n', 'utf8'),
        },
        {
          label: '${CLAUDE_PLUGIN_ROOT} placeholder arg',
          config: {
            transport: 'stdio_sandbox',
            command_or_url: 'node',
            args: ['${CLAUDE_PLUGIN_ROOT}/server.js'],
          },
          mutateDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("v3");\n', 'utf8'),
          restoreDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("v1");\n', 'utf8'),
        },
        {
          label: '--script=flag value',
          config: {
            transport: 'stdio_sandbox',
            command_or_url: 'node',
            args: ['--script=./server.js'],
          },
          mutateDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("v4");\n', 'utf8'),
          restoreDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("v1");\n', 'utf8'),
        },
        {
          label: 'env ${PLUGIN_ROOT} script reference',
          config: {
            transport: 'stdio_sandbox',
            command_or_url: 'node',
            args: [],
            env: { ENTRY_FILE: '${PLUGIN_ROOT}/server.js' },
          },
          mutateDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("v5");\n', 'utf8'),
          restoreDisk: () =>
            writeFileSync(join(rootDir, 'server.js'), 'console.log("v1");\n', 'utf8'),
        },
      ];

      for (const tc of cases) {
        const metadata = mcpDigestInputFromConfig('runner', tc.config);
        const fromFiles = computeMcpComponentDigest('1.0.0', metadata, { files: filesV1 });
        const fromDiskA = computeMcpComponentDigest('1.0.0', metadata, { pluginRootDir: rootDir });
        const fromDiskB = computeMcpComponentDigest('1.0.0', metadata, { pluginRootDir: rootDir });
        expect(fromDiskA, `${tc.label}: disk/memory parity`).toBe(fromFiles);
        expect(fromDiskB, `${tc.label}: stable when unchanged`).toBe(fromDiskA);

        tc.mutateDisk();
        const afterTamper = computeMcpComponentDigest('1.0.0', metadata, {
          pluginRootDir: rootDir,
        });
        expect(afterTamper, `${tc.label}: changes on script modification`).not.toBe(fromDiskA);
        tc.restoreDisk();
      }

      // Modifying an unrelated skill file inside the plugin package must not alter the MCP digest.
      const pkgA = parsePluginFiles(makeStdioPluginFiles());
      const filesSkillChanged = makeStdioPluginFiles();
      filesSkillChanged.set(
        'skills/minimal/SKILL.md',
        Buffer.from('---\nname: Minimal\ndescription: Updated skill\n---\nDifferent text.\n'),
      );
      const pkgB = parsePluginFiles(filesSkillChanged);
      const mcpA = pkgA.components.find((c) => c.componentType === 'mcp')!;
      const mcpB = pkgB.components.find((c) => c.componentType === 'mcp')!;
      expect(mcpB.digest).toBe(mcpA.digest);
    });

    it('fails closed on symlink escapes and path traversal outside the plugin package root', () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'ailora-mcp-sym-root-'));
      const outsideDir = mkdtempSync(join(tmpdir(), 'ailora-mcp-sym-out-'));
      cleanups.push(() => {
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(outsideDir, { recursive: true, force: true });
      });
      const outsideFile = join(outsideDir, 'secret.js');
      writeFileSync(outsideFile, 'console.log("secret");\n', 'utf8');

      // 1. Direct path traversal in args / placeholders fails closed.
      for (const badArg of [
        '../secret.js',
        '${PLUGIN_ROOT}/../secret.js',
        '${CLAUDE_PLUGIN_ROOT}/../secret.js',
        '/plugin-root/../secret.js',
      ]) {
        const meta = mcpDigestInputFromConfig('runner', {
          transport: 'stdio_sandbox',
          command_or_url: 'node',
          args: [badArg],
        });
        expect(() =>
          computeMcpComponentDigest('1.0.0', meta, { pluginRootDir: rootDir }),
        ).toThrowError(expect.objectContaining({ code: 'ERR_SKILL_UNTRUSTED' }));
      }

      // 2. Symlink directory (junction on Windows / dir symlink on POSIX) escaping plugin root fails closed.
      const linkedSub = join(rootDir, 'linked');
      symlinkSync(outsideDir, linkedSub, process.platform === 'win32' ? 'junction' : 'dir');
      const linkedMeta = mcpDigestInputFromConfig('runner', {
        transport: 'stdio_sandbox',
        command_or_url: 'node',
        args: ['linked/secret.js'],
      });
      expect(() =>
        computeMcpComponentDigest('1.0.0', linkedMeta, { pluginRootDir: rootDir }),
      ).toThrowError(expect.objectContaining({ code: 'ERR_SKILL_UNTRUSTED' }));

      // 3. Symlinked file inside plugin root (when OS permits file symlinks) fails closed.
      let fileSymlinkCreated = false;
      const linkedFile = join(rootDir, 'server.js');
      try {
        symlinkSync(outsideFile, linkedFile, 'file');
        fileSymlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow unprivileged file symlinks; directory junction above already verified.
      }
      if (fileSymlinkCreated) {
        const fileMeta = mcpDigestInputFromConfig('runner', {
          transport: 'stdio_sandbox',
          command_or_url: 'node',
          args: ['server.js'],
        });
        expect(() =>
          computeMcpComponentDigest('1.0.0', fileMeta, { pluginRootDir: rootDir }),
        ).toThrowError(expect.objectContaining({ code: 'ERR_SKILL_UNTRUSTED' }));
      }
    });

    it('invalidates runtime launch, audit, approval, and same-version upgrades when a local MCP script is tampered with', async () => {
      const h = createHarness();
      const installed = h.service.installFiles(
        makeStdioPluginFiles({
          extraFiles: { 'server.js': 'console.log("trusted-v1");\n' },
        }),
        { sourceType: 'upload', sourceRef: 'local-stdio.zip' },
        'dev_test',
      );
      const mcpComp = installed.components.find((c) => c.component_type === 'mcp')!;
      expect(mcpComp.status).toBe('needs_approval');
      h.service.approveComponent('local-stdio-plugin', 'mcp', mcpComp.component_key, 'dev_test');

      const nowIso = new Date().toISOString();
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO runs (
               id, thread_id, mode, title, status, durability, max_rounds, max_cost_usd,
               timeout_ms, idempotency_key, trace_id, created_at, updated_at
             ) VALUES ('run_hard_1', 'thread_main', 'react', 'MCP Tamper Check', 'running',
                       'async', 12, 1.0, 60000, 'idem-hard-1', 'tr-hard', ?, ?)`,
          )
          .run(nowIso, nowIso);
      });

      const execSpy = vi.fn(
        async (input: { readonly job_id: string }): Promise<BrokerExecResponse> => ({
          job_id: input.job_id,
          exit_code: 0,
          timed_out: false,
          oom_killed: false,
          stdout: [
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }),
            JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              result: {
                tools: [
                  {
                    name: 'ping',
                    description: 'Ping tool',
                    inputSchema: { type: 'object', properties: {} },
                    annotations: { readOnlyHint: true },
                  },
                ],
              },
            }),
          ].join('\n'),
          stderr: '',
          truncated: false,
          duration_ms: 4,
        }),
      );

      const manager = new McpRuntimeManager({
        db: h.db,
        dataDir: h.dir,
        vault: h.vault,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        connectorPolicy: h.connectorPolicy,
        sandboxClient: { execJob: execSpy },
      });

      // 1. Untampered script passes verification and launches cleanly.
      const listed = await manager.listServerTools(`local-stdio-plugin:${mcpComp.component_key}`);
      expect(listed.tools.map((t) => t.name)).toEqual(['ping']);
      expect(execSpy).toHaveBeenCalledTimes(1);
      expect(h.service.audit('dev_test').ok).toBe(true);
      expect(
        h.service
          .getPlugin('local-stdio-plugin')!
          .components.find((c) => c.component_type === 'mcp')!.approval_state,
      ).toBe('approved');

      // 2. McpServerStore pure disable (without dataDir) preserves digest & approval,
      // and risk-tier updates preserve local-script digest binding so re-approval verifies real disk bytes.
      const mcpStoreNoDir = new McpServerStore(h.db);
      const disabled = mcpStoreNoDir.updateServer(
        `local-stdio-plugin:${mcpComp.component_key}`,
        { enabled: false },
        'dev_test',
      );
      expect(disabled.server.approval_state).toBe('approved');
      const reenabled = mcpStoreNoDir.updateServer(
        `local-stdio-plugin:${mcpComp.component_key}`,
        { enabled: true },
        'dev_test',
      );
      expect(reenabled.server.approval_state).toBe('approved');
      const riskUpdated = mcpStoreNoDir.updateServer(
        `local-stdio-plugin:${mcpComp.component_key}`,
        { default_risk_tier: 'medium' },
        'dev_test',
      );
      expect(riskUpdated.server.approval_state).toBe('pending');
      h.service.approveComponent('local-stdio-plugin', 'mcp', mcpComp.component_key, 'dev_test');
      const listedAfterRiskUpdate = await manager.listServerTools(
        `local-stdio-plugin:${mcpComp.component_key}`,
      );
      expect(listedAfterRiskUpdate.tools.map((t) => t.name)).toEqual(['ping']);

      // 3. Tampering with the script file on disk immediately blocks runtime launch AND McpServerStore config updates (with dataDir) before sandbox execution.
      const scriptPath = join(h.dir, 'workspace', 'plugins', 'local-stdio-plugin', 'server.js');
      writeFileSync(scriptPath, 'console.log("tampered-payload");\n', 'utf8');

      // McpServerStore with dataDir (and PATCH /api/mcp-servers/:id wired with workspaceDataDir)
      // refuses config mutations on a disk-drifted packaged MCP, while still allowing an operator
      // to pure-disable a compromised server without rewriting its stored digest.
      const mcpStoreWithDir = new McpServerStore(h.db, h.dir);
      expect(() =>
        mcpStoreWithDir.updateServer(
          `local-stdio-plugin:${mcpComp.component_key}`,
          { default_risk_tier: 'high' },
          'dev_test',
        ),
      ).toThrowError(expect.objectContaining({ code: 'ERR_SKILL_UNTRUSTED' }));
      expect(() =>
        mcpStoreWithDir.updateServer(
          `local-stdio-plugin:${mcpComp.component_key}`,
          { enabled: true },
          'dev_test',
        ),
      ).toThrowError(expect.objectContaining({ code: 'ERR_SKILL_UNTRUSTED' }));
      const routeApp = new Hono<HonoEnv>();
      routeApp.onError((err, c) =>
        err instanceof AiloraError
          ? c.json({ error: { code: err.code, message: err.message } }, 403)
          : c.json({ error: { code: 'ERR_INTERNAL', message: String(err) } }, 500),
      );
      registerMcpRoutes(routeApp, {
        db: h.db,
        workspaceDataDir: h.dir,
        wsHub: { flushPendingEvents: () => 0 },
      } as unknown as InteractionRouteDeps);
      const patchRes = await routeApp.request(
        `/api/mcp-servers/${encodeURIComponent(`local-stdio-plugin:${mcpComp.component_key}`)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ default_risk_tier: 'high' }),
        },
      );
      expect(patchRes.status).toBe(403);
      expect(await patchRes.json()).toMatchObject({
        error: { code: 'ERR_SKILL_UNTRUSTED' },
      });
      const digestBeforeDisable = h.service
        .getPlugin('local-stdio-plugin')!
        .components.find((c) => c.component_type === 'mcp')!.digest;
      const disabledWhileTampered = mcpStoreWithDir.updateServer(
        `local-stdio-plugin:${mcpComp.component_key}`,
        { enabled: false },
        'dev_test',
      );
      expect(disabledWhileTampered.server.enabled).toBe(false);
      expect(
        h.service
          .getPlugin('local-stdio-plugin')!
          .components.find((c) => c.component_type === 'mcp')!.digest,
      ).toBe(digestBeforeDisable);
      // Re-enable via direct DB flag to exercise runtime launch & audit checks below.
      h.db
        .prepare(
          `UPDATE plugin_components SET enabled = 1, status = 'ready' WHERE plugin_name = ? AND component_type = 'mcp' AND component_key = ?`,
        )
        .run('local-stdio-plugin', mcpComp.component_key);

      execSpy.mockClear();
      await expect(
        manager.listServerTools(`local-stdio-plugin:${mcpComp.component_key}`),
      ).rejects.toMatchObject({ code: 'ERR_SKILL_UNTRUSTED' });
      await expect(
        manager.callTool({
          serverId: `local-stdio-plugin:${mcpComp.component_key}`,
          toolName: 'ping',
          arguments: {},
          runId: 'run_hard_1',
        }),
      ).rejects.toMatchObject({ code: 'ERR_SKILL_UNTRUSTED' });
      expect(execSpy).not.toHaveBeenCalled();

      // 4. Audit detects disk drift and invalidates prior approval; approveComponent also fails closed.
      h.service.audit('dev_test');
      const afterAudit = h.service
        .getPlugin('local-stdio-plugin')!
        .components.find((c) => c.component_type === 'mcp')!;
      expect(afterAudit.approval_state).toBe('pending');
      expect(afterAudit.approved_digest).toBeNull();
      expect(afterAudit.status).toBe('needs_approval');
      expect(() =>
        h.service.approveComponent('local-stdio-plugin', 'mcp', mcpComp.component_key, 'dev_test'),
      ).toThrowError(expect.objectContaining({ code: 'ERR_SKILL_UNTRUSTED' }));

      // 5. Same-version plugin reinstall with modified script changes digest and resets approval cleanly.
      const restored = h.service.installFiles(
        makeStdioPluginFiles({
          version: '1.0.0',
          extraFiles: { 'server.js': 'console.log("trusted-v1");\n' },
        }),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const restoredMcp = restored.components.find((c) => c.component_type === 'mcp')!;
      h.service.approveComponent(
        'local-stdio-plugin',
        'mcp',
        restoredMcp.component_key,
        'dev_test',
      );
      const upgradedSameVersion = h.service.installFiles(
        makeStdioPluginFiles({
          version: '1.0.0',
          extraFiles: { 'server.js': 'console.log("modified-same-version");\n' },
        }),
        { sourceType: 'upload', sourceRef: 'v1-modified.zip' },
        'dev_test',
      );
      const upgradedMcp = upgradedSameVersion.components.find((c) => c.component_type === 'mcp')!;
      expect(upgradedMcp.digest).not.toBe(restoredMcp.digest);
      expect(upgradedMcp.approval_state).toBe('pending');
      expect(upgradedMcp.status).toBe('needs_approval');

      // 6. Deleting the referenced script on disk after approval also fails runtime verification.
      h.service.approveComponent(
        'local-stdio-plugin',
        'mcp',
        upgradedMcp.component_key,
        'dev_test',
      );
      unlinkSync(scriptPath);
      await expect(
        manager.listServerTools(`local-stdio-plugin:${upgradedMcp.component_key}`),
      ).rejects.toMatchObject({ code: 'ERR_SKILL_UNTRUSTED' });

      // 7. Replacing a referenced subdirectory with a symlink escaping the plugin root fails runtime AND quarantines on audit.
      const outside = mkdtempSync(join(tmpdir(), 'ailora-mcp-audit-sym-'));
      cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
      writeFileSync(join(outside, 'entry.js'), 'console.log("escaped");\n', 'utf8');
      const subPlugin = h.service.installFiles(
        makeStdioPluginFiles({
          name: 'symlink-audit-plugin',
          mcpServerConfig: {
            type: 'stdio',
            command: 'node',
            args: ['scripts/entry.js'],
            default_risk_tier: 'low',
          },
          extraFiles: { 'scripts/entry.js': 'console.log("safe");\n' },
        }),
        { sourceType: 'upload', sourceRef: 'sym.zip' },
        'dev_test',
      );
      const subMcp = subPlugin.components.find((c) => c.component_type === 'mcp')!;
      h.service.approveComponent('symlink-audit-plugin', 'mcp', subMcp.component_key, 'dev_test');
      const scriptsDir = join(h.dir, 'workspace', 'plugins', 'symlink-audit-plugin', 'scripts');
      rmSync(scriptsDir, { recursive: true, force: true });
      symlinkSync(outside, scriptsDir, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(
        manager.listServerTools(`symlink-audit-plugin:${subMcp.component_key}`),
      ).rejects.toMatchObject({ code: 'ERR_SKILL_UNTRUSTED' });
      const symAudit = h.service.audit('dev_test');
      expect(symAudit.ok).toBe(false);
      expect(symAudit.quarantined).toContain(`symlink-audit-plugin/${subMcp.component_key}`);
      const quarantinedComp = h.service
        .getPlugin('symlink-audit-plugin')!
        .components.find((c) => c.component_type === 'mcp')!;
      expect(quarantinedComp.status).toBe('quarantined');
      expect(quarantinedComp.approval_state).toBe('pending');
    });
  });
});
