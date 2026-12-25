import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  prepareSandboxWorkspaceDir,
  relaxSandboxWorkspacePath,
  sandboxShellCommand,
  seedWorkspaceFromPriorRun,
} from '../config/workspace-fs.js';
import { atomicWriteUtf8 } from '../worker/file-ops.js';

describe('sandbox shared workspace permissions (ADR-0069)', () => {
  it('pre-creates the evidence bind source and uses a non-world-writable shell umask', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-workspace-fs-'));
    try {
      const workspace = prepareSandboxWorkspaceDir(root, 'tasks/run_permissions');
      expect(workspace).toBe(join(root, 'tasks', 'run_permissions'));
      const shell = sandboxShellCommand('node app.js');
      expect(shell).toEqual(['/bin/sh', '-lc', 'umask 007\nnode app.js']);
      expect(shell[2]).not.toContain('umask 000');
      expect(statSync(join(root, 'tasks', 'run_permissions-evidence')).isDirectory()).toBe(true);
      expect(statSync(join(root, 'tasks', 'run_permissions-home')).isDirectory()).toBe(true);
      expect(existsSync(join(workspace, 'evidence'))).toBe(false);
      expect(existsSync(join(workspace, 'home'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses 0770/0660 instead of world-writable modes for refreshed workspace paths', () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'ailora-workspace-modes-'));
    try {
      const workspace = prepareSandboxWorkspaceDir(root, 'tasks/run_modes');
      const nested = join(workspace, 'nested');
      mkdirSync(nested, { recursive: true });
      chmodSync(workspace, 0o777);
      chmodSync(nested, 0o777);
      const file = join(nested, 'note.txt');
      writeFileSync(file, 'hello');
      chmodSync(file, 0o666);
      relaxSandboxWorkspacePath(file, workspace);
      expect(statSync(file).mode & 0o777).toBe(0o660);
      expect(statSync(nested).mode & 0o777).toBe(0o770);
      expect(statSync(workspace).mode & 0o777).toBe(0o770);
      expect(statSync(join(root, 'tasks', 'run_modes-evidence')).mode & 0o777).toBe(0o770);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects malicious or dangling evidence symlinks without following them', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-workspace-evidence-link-'));
    try {
      const outside = join(root, 'outside');
      mkdirSync(outside, { recursive: true });
      const cases = [
        {
          name: 'existing',
          target: outside,
          type: process.platform === 'win32' ? 'junction' : 'dir',
        },
        { name: 'dangling', target: 'missing-target', type: 'dir' },
      ] as const;
      mkdirSync(join(root, 'tasks'), { recursive: true });
      for (const item of cases) {
        symlinkSync(
          item.target,
          join(root, 'tasks', `run_evidence_${item.name}-evidence`),
          item.type,
        );
        expect(() =>
          prepareSandboxWorkspaceDir(root, `tasks/run_evidence_${item.name}`),
        ).toThrowError(/symbolic link/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes shared workspace files as 0660 without world-writable bits', () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'ailora-workspace-atomic-'));
    try {
      const workspace = prepareSandboxWorkspaceDir(root, 'tasks/run_atomic_modes');
      const target = join(workspace, 'app', 'index.html');
      atomicWriteUtf8(target, '<!doctype html><title>ok</title>', workspace);
      expect(statSync(target).mode & 0o777).toBe(0o660);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('seeds workspaces and dependency trees safely across retries while blocking escaping symlinks and secret paths (ADR-0088)', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-workspace-seed-'));
    try {
      const srcWs = prepareSandboxWorkspaceDir(root, 'tasks/run_seed_src');
      const srcHome = join(root, 'tasks', 'run_seed_src-home');
      mkdirSync(join(srcWs, 'src'), { recursive: true });
      mkdirSync(join(srcWs, 'node_modules', 'three', 'build'), { recursive: true });
      mkdirSync(join(srcWs, 'node_modules', '.bin'), { recursive: true });
      mkdirSync(join(srcWs, 'tool-outputs'), { recursive: true });
      mkdirSync(join(srcWs, '.snapshots'), { recursive: true });
      mkdirSync(join(srcHome, '.local', 'bin'), { recursive: true });

      writeFileSync(
        join(srcWs, 'package.json'),
        '{"name":"demo","dependencies":{"three":"0.170.0"}}',
      );
      writeFileSync(join(srcWs, 'src', 'main.js'), 'console.log("v1");\n');
      writeFileSync(
        join(srcWs, 'node_modules', 'three', 'build', 'three.module.js'),
        'export const REVISION = 170;\n',
      );
      writeFileSync(join(srcWs, 'tool-outputs', 'spill.txt'), 'internal spill');
      writeFileSync(join(srcWs, '.snapshots', 'snap.json'), '{}');
      writeFileSync(join(srcWs, '.env.local'), 'API_KEY=do_not_copy');
      writeFileSync(join(srcHome, '.local', 'bin', 'custom-tool'), '#!/bin/sh\necho ok\n');

      const outsideSecret = join(root, 'outside-secret.txt');
      writeFileSync(outsideSecret, 'TOP_SECRET');

      let symlinksSupported = true;
      try {
        // Safe relative intra-tree symlink (like pnpm/npm .bin)
        symlinkSync(
          '../three/build/three.module.js',
          join(srcWs, 'node_modules', '.bin', 'three-entry'),
        );
        // Unsafe escaping relative symlink
        symlinkSync('../../../outside-secret.txt', join(srcWs, 'escape-rel.txt'));
        // Unsafe absolute symlink
        symlinkSync(outsideSecret, join(srcWs, 'escape-abs.txt'));
      } catch {
        symlinksSupported = false;
      }

      const fullRes = seedWorkspaceFromPriorRun({
        dataDir: root,
        sourceRunId: 'run_seed_src',
        targetRunId: 'run_seed_dst',
        mode: 'full',
      });
      expect(fullRes.seeded).toBe(true);
      expect(fullRes.copiedFiles).toBeGreaterThanOrEqual(4);

      const dstWs = join(root, 'tasks', 'run_seed_dst');
      const dstHome = join(root, 'tasks', 'run_seed_dst-home');
      expect(existsSync(join(dstWs, 'package.json'))).toBe(true);
      expect(existsSync(join(dstWs, 'src', 'main.js'))).toBe(true);
      expect(
        readFileSync(join(dstWs, 'node_modules', 'three', 'build', 'three.module.js'), 'utf8'),
      ).toContain('REVISION = 170');
      expect(existsSync(join(dstHome, '.local', 'bin', 'custom-tool'))).toBe(true);

      // Excluded & secret paths are never copied
      expect(existsSync(join(dstWs, 'tool-outputs'))).toBe(false);
      expect(existsSync(join(dstWs, '.snapshots'))).toBe(false);
      expect(existsSync(join(dstWs, '.env.local'))).toBe(false);

      if (symlinksSupported) {
        expect(fullRes.skippedUnsafeSymlinks).toBe(2);
        expect(existsSync(join(dstWs, 'escape-rel.txt'))).toBe(false);
        expect(existsSync(join(dstWs, 'escape-abs.txt'))).toBe(false);
        const binLink = join(dstWs, 'node_modules', '.bin', 'three-entry');
        expect(lstatSync(binLink).isSymbolicLink()).toBe(true);
        expect(readlinkSync(binLink).replace(/\\/g, '/')).toBe('../three/build/three.module.js');
      }

      // Mutating destination never mutates historical source workspace (no hardlinks)
      writeFileSync(join(dstWs, 'src', 'main.js'), 'console.log("v2");\n');
      expect(readFileSync(join(srcWs, 'src', 'main.js'), 'utf8')).toBe('console.log("v1");\n');

      // dependencies_only mode copies node_modules + -home while leaving source files untouched
      const depOnlyRes = seedWorkspaceFromPriorRun({
        dataDir: root,
        sourceRunId: 'run_seed_src',
        targetRunId: 'run_seed_deponly',
        mode: 'dependencies_only',
      });
      expect(depOnlyRes.seeded).toBe(true);
      const depOnlyWs = join(root, 'tasks', 'run_seed_deponly');
      expect(existsSync(join(depOnlyWs, 'node_modules', 'three', 'build', 'three.module.js'))).toBe(
        true,
      );
      expect(existsSync(join(depOnlyWs, 'package.json'))).toBe(false);
      expect(existsSync(join(depOnlyWs, 'src', 'main.js'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks directory-symlink hop escapes and symlinks targeting blocked or excluded files', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-ws-seed-hops-'));
    try {
      const srcWs = prepareSandboxWorkspaceDir(root, 'tasks/run_hop_src');
      mkdirSync(join(root, 'vault'), { recursive: true });
      writeFileSync(join(root, 'vault', 'vault.enc'), 'SEALED_VAULT_SECRET');
      mkdirSync(join(srcWs, 'a', 'b', 'c'), { recursive: true });
      mkdirSync(join(srcWs, 'tool-outputs'), { recursive: true });
      writeFileSync(join(srcWs, 'safe.txt'), 'safe-payload\n');
      writeFileSync(join(srcWs, '.env.local'), 'SECRET_TOKEN=123\n');
      writeFileSync(join(srcWs, 'tool-outputs', 'spill.txt'), 'spilled\n');

      let symlinksSupported = true;
      try {
        // Directory symlink back to workspace root (lexically contained by itself)
        symlinkSync('../../..', join(srcWs, 'a', 'b', 'c', 'hop'), 'dir');
        // Two escape symlinks (before and after 'a/' alphabetically) that look lexically inside
        // <ws>/a/vault/vault.enc if path.resolve cancels c/hop/../.., but actually hop out to <root>/vault/vault.enc!
        symlinkSync('a/b/c/hop/../../vault/vault.enc', join(srcWs, '0_escape_vault'));
        symlinkSync('a/b/c/hop/../../vault/vault.enc', join(srcWs, 'z_escape_vault'));
        // Symlinks targeting blocked secret files and excluded top-level dirs inside workspace
        symlinkSync('.env.local', join(srcWs, 'leak_env'));
        symlinkSync('tool-outputs/spill.txt', join(srcWs, 'leak_spill'));
      } catch {
        symlinksSupported = false;
      }

      if (symlinksSupported) {
        const res = seedWorkspaceFromPriorRun({
          dataDir: root,
          sourceRunId: 'run_hop_src',
          targetRunId: 'run_hop_dst',
          mode: 'full',
        });
        const dstWs = join(root, 'tasks', 'run_hop_dst');
        expect(existsSync(join(dstWs, 'safe.txt'))).toBe(true);
        expect(lstatSync(join(dstWs, '0_escape_vault'), { throwIfNoEntry: false })).toBeUndefined();
        expect(lstatSync(join(dstWs, 'z_escape_vault'), { throwIfNoEntry: false })).toBeUndefined();
        expect(lstatSync(join(dstWs, 'leak_env'), { throwIfNoEntry: false })).toBeUndefined();
        expect(lstatSync(join(dstWs, 'leak_spill'), { throwIfNoEntry: false })).toBeUndefined();
        expect(res.skippedUnsafeSymlinks).toBeGreaterThanOrEqual(4);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves executable dependency files/venv interpreter links and refuses seeding while source jobs are active', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-ws-seed-exec-'));
    try {
      const srcWs = prepareSandboxWorkspaceDir(root, 'tasks/run_exec_src');
      mkdirSync(join(srcWs, '.venv', 'bin'), { recursive: true });
      mkdirSync(join(srcWs, 'bin'), { recursive: true });
      writeFileSync(join(srcWs, '.venv', 'bin', 'activate'), '#!/bin/sh\nexport VIRTUAL_ENV=1\n');
      writeFileSync(join(srcWs, 'bin', 'tool'), '#!/bin/sh\necho tool\n');
      if (process.platform !== 'win32') {
        chmodSync(join(srcWs, '.venv', 'bin', 'activate'), 0o755);
        chmodSync(join(srcWs, 'bin', 'tool'), 0o755);
      }
      let absoluteLinkSupported = false;
      let relativeChainSupported = false;
      let sourceInterpreterTarget = '';
      try {
        symlinkSync('/usr/local/bin/python3', join(srcWs, '.venv', 'bin', 'python3'));
        sourceInterpreterTarget = readlinkSync(join(srcWs, '.venv', 'bin', 'python3'));
        absoluteLinkSupported = true;
        try {
          symlinkSync('python3', join(srcWs, '.venv', 'bin', 'python'));
          relativeChainSupported = true;
        } catch {
          relativeChainSupported = false;
        }
      } catch {
        absoluteLinkSupported = false;
      }

      const res = seedWorkspaceFromPriorRun({
        dataDir: root,
        sourceRunId: 'run_exec_src',
        targetRunId: 'run_exec_dst',
        mode: 'full',
      });
      expect(res.seeded).toBe(true);
      const dstWs = join(root, 'tasks', 'run_exec_dst');
      // Tool-session creation refreshes workspace modes again; executable bits must survive.
      prepareSandboxWorkspaceDir(root, 'tasks/run_exec_dst');
      if (process.platform !== 'win32') {
        expect(statSync(join(dstWs, '.venv', 'bin', 'activate')).mode & 0o111).not.toBe(0);
        expect(statSync(join(dstWs, 'bin', 'tool')).mode & 0o111).not.toBe(0);
      }
      if (absoluteLinkSupported) {
        const interpreterLink = join(dstWs, '.venv', 'bin', 'python3');
        expect(lstatSync(interpreterLink).isSymbolicLink()).toBe(true);
        expect(readlinkSync(interpreterLink)).toBe(sourceInterpreterTarget);
        if (relativeChainSupported) {
          const pythonAlias = join(dstWs, '.venv', 'bin', 'python');
          expect(lstatSync(pythonAlias).isSymbolicLink()).toBe(true);
          expect(readlinkSync(pythonAlias)).toBe('python3');
        }
      }

      const blocked = seedWorkspaceFromPriorRun({
        dataDir: root,
        sourceRunId: 'run_exec_src',
        targetRunId: 'run_exec_blocked',
        mode: 'full',
        sourceHasActiveJobs: true,
      });
      expect(blocked.seeded).toBe(false);
      expect(blocked.skippedActiveJobs).toBe(true);
      expect(existsSync(join(root, 'tasks', 'run_exec_blocked'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
