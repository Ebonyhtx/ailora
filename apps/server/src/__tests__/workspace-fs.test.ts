import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
});
