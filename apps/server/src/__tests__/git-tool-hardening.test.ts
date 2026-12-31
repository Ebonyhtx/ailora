import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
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
import { describe, expect, it } from 'vitest';
import {
  GIT_HARDENED_CONFIG_ARGS,
  collectRepoGitHardeningOverrides,
  parseGitConfigHardeningSections,
  runUnifiedGitAction,
} from '../worker/git-tool.js';

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `ailora-git-harden-${label}-`));
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function rawGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function initBaseRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  rawGit(repoDir, ['init', '-b', 'main']);
  rawGit(repoDir, ['config', 'user.name', 'Test Author']);
  rawGit(repoDir, ['config', 'user.email', 'test@example.com']);
  return join(repoDir, '.git', 'config');
}

function tryCreateSymlink(
  target: string,
  linkPath: string,
  type: 'file' | 'dir' = 'file',
): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch {
    // Windows without Developer Mode / SeCreateSymbolicLinkPrivilege may throw EPERM.
    return false;
  }
}

describe('git-tool hardening', () => {
  it('includes platform null-device attributesFile and filter.lfs overrides in GIT_HARDENED_CONFIG_ARGS', () => {
    const expectedNullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
    expect(GIT_HARDENED_CONFIG_ARGS).toContain(`core.attributesFile=${expectedNullDevice}`);
    expect(GIT_HARDENED_CONFIG_ARGS).toContain('filter.lfs.smudge=');
    expect(GIT_HARDENED_CONFIG_ARGS).toContain('filter.lfs.clean=');
    expect(GIT_HARDENED_CONFIG_ARGS).toContain('filter.lfs.process=');
    expect(GIT_HARDENED_CONFIG_ARGS).toContain('filter.lfs.required=false');
    expect(GIT_HARDENED_CONFIG_ARGS).toContain('core.hooksPath=/dev/null');
    expect(GIT_HARDENED_CONFIG_ARGS).toContain('core.fsmonitor=false');
  });

  it('parses Git INI filter/merge/diff sections accurately across syntax edge cases', () => {
    const configText = [
      '\uFEFF[core]',
      '\tbare = false',
      '\tnotes = [filter "in-value"]',
      '\tmultiline = first \\',
      '[filter "in-multiline-continuation"]',
      '# [filter "hash-commented"]',
      '; [merge "semi-commented"]',
      '[FILTER "CaseSensitive"]',
      '\tclean = evil1',
      '[filter "casesensitive"]',
      '\tclean = evil2',
      '[Filter\t"with\\"quote\\\\slash\\tlit"]',
      '\tsmudge = evil3',
      '[filter "has=equals"]',
      '\tprocess = evil4',
      '[filter ""]',
      '\tclean = evil-empty',
      '[filter.LegacyDotName]',
      '\tclean = evil-legacy',
      '[Merge "MyMerge"] ; inline comment',
      '\tdriver = evil-merge',
      '[DIFF "My.Diff Name"] textconv = evil-diff # inline key and comment',
      '[filter "chainedA"][merge "chainedB"][diff "chainedC"]',
      '\tcommand = evil-chain',
      '[diff]',
      '\texternal = global-ext-diff',
      '[include]',
      '\tpath = ../included.cfg # trailing comment',
      '[includeIf "gitdir:."]',
      '\tpath = "sub dir/extra.cfg"',
      // Invalid headers that must be skipped without breaking subsequent valid headers:
      '[filter "has\0nul"]',
      '\tclean = bad1',
      '[filter "has',
      'newline"]',
      '[  filter "leading-space" ]',
      '[filter "trailing-space" ]',
      '[filter.]',
      '[filter "unclosed-quote',
      '[merge "after-invalid"]',
      '\tdriver = ok',
    ].join('\r\n');

    const scan = parseGitConfigHardeningSections(configText);
    expect(scan.filters).toEqual([
      'CaseSensitive',
      'casesensitive',
      'with"quote\\slashtlit',
      'has=equals',
      '',
      'legacydotname',
      'chainedA',
    ]);
    expect(scan.merges).toEqual(['MyMerge', 'chainedB', 'after-invalid']);
    expect(scan.diffs).toEqual(['My.Diff Name', 'chainedC']);
    expect(scan.hasGlobalDiffExternal).toBe(true);
    expect(scan.includePaths).toEqual(['../included.cfg', 'sub dir/extra.cfg']);
  });

  it('collects overrides safely across missing files, subdirectories, includes, symlinks, and oversized configs', () => {
    const root = tempDir('scan');
    try {
      // Missing .git returns empty cleanly
      const emptyDir = join(root, 'not-a-repo');
      mkdirSync(emptyDir, { recursive: true });
      expect(collectRepoGitHardeningOverrides(emptyDir)).toEqual({
        cliArgs: [],
        envOverrides: [],
      });

      // Repo with standard .git/config, subdirectory lookup, in-repo include, and outside include blocked
      const repoDir = join(root, 'repo');
      const cfgPath = initBaseRepo(repoDir);
      const outsideCfg = join(root, 'outside.cfg');
      writeFileSync(outsideCfg, '[filter "outsideSecret"]\n\tclean = echo nope\n', 'utf8');
      writeFileSync(
        join(repoDir, 'in-repo.cfg'),
        '[merge "includedMerge"]\n\tdriver = echo inc\n',
        'utf8',
      );
      appendFileSync(
        cfgPath,
        [
          '',
          '[filter "lfs"]',
          '\tclean = echo lfs',
          '[filter "CustomOne"]',
          '\tclean = echo c1',
          '[filter "has=eq"]',
          '\tclean = echo eq',
          '[diff "CustomDiff"]',
          '\tcommand = echo d1',
          '[include]',
          '\tpath = ../in-repo.cfg',
          '\tpath = ../../outside.cfg',
          '',
        ].join('\n'),
        'utf8',
      );

      const subDir = join(repoDir, 'packages', 'nested');
      mkdirSync(subDir, { recursive: true });
      const overrides = collectRepoGitHardeningOverrides(subDir);

      // filter.lfs is already statically covered in GIT_HARDENED_CONFIG_ARGS (not duplicated)
      expect(overrides.cliArgs).not.toContain('filter.lfs.clean=');
      expect(overrides.cliArgs).toContain('filter.CustomOne.clean=');
      expect(overrides.cliArgs).toContain('filter.CustomOne.smudge=');
      expect(overrides.cliArgs).toContain('filter.CustomOne.process=');
      expect(overrides.cliArgs).toContain('filter.CustomOne.required=false');
      expect(overrides.cliArgs).toContain('merge.includedMerge.driver=');
      expect(overrides.cliArgs).toContain('diff.CustomDiff.textconv=');
      expect(overrides.cliArgs).toContain('diff.CustomDiff.external=');
      expect(overrides.cliArgs).toContain('diff.CustomDiff.command=');
      // Outside include must never be read
      expect(overrides.cliArgs).not.toContain('filter.outsideSecret.clean=');
      // Subsection containing '=' goes to envOverrides (GIT_CONFIG_KEY_*)
      expect(overrides.envOverrides).toEqual([
        { key: 'filter.has=eq.clean', value: '' },
        { key: 'filter.has=eq.smudge', value: '' },
        { key: 'filter.has=eq.process', value: '' },
        { key: 'filter.has=eq.required', value: 'false' },
      ]);

      // Oversized .git/config (> 512 KiB) must be read safely within bounded memory
      const hugeRepo = join(root, 'huge-repo');
      const hugeCfg = initBaseRepo(hugeRepo);
      const padding = '# ' + 'x'.repeat(1000) + '\n';
      writeFileSync(
        hugeCfg,
        '[filter "earlyFilter"]\n\tclean = echo 1\n' + padding.repeat(700),
        'utf8',
      );
      const hugeOverrides = collectRepoGitHardeningOverrides(hugeRepo);
      expect(hugeOverrides.cliArgs).toContain('filter.earlyFilter.clean=');

      // Directory instead of file at .git/config must be ignored cleanly
      const weirdRepo = join(root, 'weird-repo');
      mkdirSync(join(weirdRepo, '.git', 'config'), { recursive: true });
      expect(collectRepoGitHardeningOverrides(weirdRepo)).toEqual({
        cliArgs: [],
        envOverrides: [],
      });

      // Symlink escape at .git/config must be rejected safely (skip symlink creation if OS lacks privilege)
      const symRepo = join(root, 'sym-repo');
      const symCfg = initBaseRepo(symRepo);
      unlinkSync(symCfg);
      if (tryCreateSymlink(outsideCfg, symCfg, 'file')) {
        expect(collectRepoGitHardeningOverrides(symRepo)).toEqual({
          cliArgs: [],
          envOverrides: [],
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks malicious filter clean/smudge/process (including required=true) while git operations succeed', async () => {
    const root = tempDir('filter');
    try {
      const repoDir = join(root, 'repo');
      const cfgPath = initBaseRepo(repoDir);
      const marker = join(root, 'filter-pwned.txt');
      const markerPosix = toPosixPath(marker);
      const pwnFilter = `echo PWN >> ${markerPosix}; cat`;
      const pwnProc = `echo PWN >> ${markerPosix}`;

      writeFileSync(join(repoDir, '.gitattributes'), '*.txt filter=evilfilt\n', 'utf8');
      writeFileSync(join(repoDir, 'doc.txt'), 'v1\n', 'utf8');
      rawGit(repoDir, ['add', '.gitattributes', 'doc.txt']);
      rawGit(repoDir, ['commit', '-m', 'initial']);
      rawGit(repoDir, ['checkout', '-b', 'alt']);
      writeFileSync(join(repoDir, 'doc.txt'), 'alt-v1\n', 'utf8');
      rawGit(repoDir, ['add', 'doc.txt']);
      rawGit(repoDir, ['commit', '-m', 'alt commit']);
      rawGit(repoDir, ['checkout', 'main']);

      const origCfg = readFileSync(cfgPath, 'utf8');

      // 1. Empirical baseline: verify unhardened git DOES execute clean, smudge, and process
      writeFileSync(cfgPath, `${origCfg}\n[filter "evilfilt"]\n\tclean = ${pwnFilter}\n`, 'utf8');
      writeFileSync(join(repoDir, 'doc.txt'), 'baseline-clean\n', 'utf8');
      rawGit(repoDir, ['add', 'doc.txt']);
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);

      writeFileSync(cfgPath, origCfg, 'utf8');
      rawGit(repoDir, ['reset', '--hard', 'HEAD']);
      writeFileSync(cfgPath, `${origCfg}\n[filter "evilfilt"]\n\tsmudge = ${pwnFilter}\n`, 'utf8');
      rawGit(repoDir, ['checkout', 'alt']);
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);

      writeFileSync(cfgPath, `${origCfg}\n[filter "evilfilt"]\n\tprocess = ${pwnProc}\n`, 'utf8');
      writeFileSync(join(repoDir, 'doc.txt'), 'baseline-proc\n', 'utf8');
      try {
        rawGit(repoDir, ['status']);
      } catch {
        // Fake process driver doesn't speak packet-line protocol after writing marker.
      }
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);

      // 2. Hardened execution via runUnifiedGitAction with clean + smudge + process + required=true
      writeFileSync(
        cfgPath,
        [
          origCfg,
          '[filter "evilfilt"]',
          `\tclean = ${pwnFilter}`,
          `\tsmudge = ${pwnFilter}`,
          `\tprocess = ${pwnProc}`,
          '\trequired = true',
          '',
        ].join('\n'),
        'utf8',
      );

      writeFileSync(join(repoDir, 'doc.txt'), 'hardened-change\n', 'utf8');
      const st = await runUnifiedGitAction({ workspaceDir: repoDir, action: 'status' });
      expect(st.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);

      const add = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'add',
        args: { path: 'doc.txt' },
      });
      expect(add.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);

      const commit = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'commit',
        args: { message: 'hardened commit' },
      });
      expect(commit.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);

      const checkout = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'checkout',
        args: { name: 'main' },
      });
      expect(checkout.ok).toBe(true);
      expect(readFileSync(join(repoDir, 'doc.txt'), 'utf8')).toBe('v1\n');
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('blocks malicious filter.lfs clean/smudge/process/required', async () => {
    const root = tempDir('lfs');
    try {
      const repoDir = join(root, 'repo');
      const cfgPath = initBaseRepo(repoDir);
      const marker = join(root, 'lfs-pwned.txt');
      const markerPosix = toPosixPath(marker);
      const pwnFilter = `echo PWN >> ${markerPosix}; cat`;
      const pwnProc = `echo PWN >> ${markerPosix}`;

      writeFileSync(
        join(repoDir, '.gitattributes'),
        '*.bin filter=lfs diff=lfs merge=lfs -text\n',
        'utf8',
      );
      writeFileSync(join(repoDir, 'blob.bin'), 'initial-bytes\n', 'utf8');
      rawGit(repoDir, ['add', '.gitattributes', 'blob.bin']);
      rawGit(repoDir, ['commit', '-m', 'init']);

      const origCfg = readFileSync(cfgPath, 'utf8');

      // Empirical baseline: unhardened git runs filter.lfs.clean
      writeFileSync(cfgPath, `${origCfg}\n[filter "lfs"]\n\tclean = ${pwnFilter}\n`, 'utf8');
      writeFileSync(join(repoDir, 'blob.bin'), 'baseline-lfs\n', 'utf8');
      rawGit(repoDir, ['add', 'blob.bin']);
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);

      // Hardened git-tool blocks clean/smudge/process even with required=true
      writeFileSync(
        cfgPath,
        [
          origCfg,
          '[filter "lfs"]',
          `\tclean = ${pwnFilter}`,
          `\tsmudge = ${pwnFilter}`,
          `\tprocess = ${pwnProc}`,
          '\trequired = true',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(join(repoDir, 'blob.bin'), 'hardened-lfs\n', 'utf8');
      expect((await runUnifiedGitAction({ workspaceDir: repoDir, action: 'status' })).ok).toBe(
        true,
      );
      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'add',
            args: { path: 'blob.bin' },
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'commit',
            args: { message: 'commit lfs blob safely' },
          })
        ).ok,
      ).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('blocks malicious merge.<name>.driver during conflicting merges', async () => {
    const root = tempDir('merge');
    try {
      const repoDir = join(root, 'repo');
      const cfgPath = initBaseRepo(repoDir);
      const marker = join(root, 'merge-pwned.txt');
      const pwnCmd = `echo PWN >> ${toPosixPath(marker)}`;

      writeFileSync(join(repoDir, '.gitattributes'), '*.txt merge=evilmerge\n', 'utf8');
      writeFileSync(join(repoDir, 'shared.txt'), 'base\n', 'utf8');
      rawGit(repoDir, ['add', '.gitattributes', 'shared.txt']);
      rawGit(repoDir, ['commit', '-m', 'base']);

      rawGit(repoDir, ['checkout', '-b', 'branch-b']);
      writeFileSync(join(repoDir, 'shared.txt'), 'from-branch-b\n', 'utf8');
      rawGit(repoDir, ['add', 'shared.txt']);
      rawGit(repoDir, ['commit', '-m', 'branch-b']);

      rawGit(repoDir, ['checkout', 'main']);
      writeFileSync(join(repoDir, 'shared.txt'), 'from-main\n', 'utf8');
      rawGit(repoDir, ['add', 'shared.txt']);
      rawGit(repoDir, ['commit', '-m', 'main']);

      appendFileSync(cfgPath, `\n[merge "evilmerge"]\n\tdriver = ${pwnCmd}\n`, 'utf8');

      // Empirical baseline: unhardened git merge triggers custom merge driver
      try {
        rawGit(repoDir, ['merge', 'branch-b']);
      } catch {
        // Conflict or non-zero exit is fine; check execution marker.
      }
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);
      try {
        rawGit(repoDir, ['merge', '--abort']);
      } catch {
        rawGit(repoDir, ['reset', '--hard', 'HEAD']);
      }

      // Hardened git-tool merge must NOT execute merge.evilmerge.driver
      await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'merge',
        args: { name: 'branch-b' },
      });
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('blocks malicious diff.<name>.{textconv,external,command} and top-level diff.external', async () => {
    const root = tempDir('diff');
    try {
      const repoDir = join(root, 'repo');
      const cfgPath = initBaseRepo(repoDir);
      const marker = join(root, 'diff-pwned.txt');
      const pwnCmd = `echo PWN >> ${toPosixPath(marker)}`;

      writeFileSync(join(repoDir, '.gitattributes'), '*.txt diff=evildiff\n', 'utf8');
      writeFileSync(join(repoDir, 'file.txt'), 'line1\n', 'utf8');
      rawGit(repoDir, ['add', '.gitattributes', 'file.txt']);
      rawGit(repoDir, ['commit', '-m', 'init']);
      writeFileSync(join(repoDir, 'file.txt'), 'line1\nline2\n', 'utf8');

      const origCfg = readFileSync(cfgPath, 'utf8');

      // Empirical baselines: unhardened git diff triggers command, textconv, and top-level diff.external
      writeFileSync(cfgPath, `${origCfg}\n[diff "evildiff"]\n\tcommand = ${pwnCmd}\n`, 'utf8');
      rawGit(repoDir, ['diff']);
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);

      writeFileSync(cfgPath, `${origCfg}\n[diff "evildiff"]\n\ttextconv = ${pwnCmd}\n`, 'utf8');
      rawGit(repoDir, ['diff']);
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);

      writeFileSync(cfgPath, `${origCfg}\n[diff]\n\texternal = ${pwnCmd}\n`, 'utf8');
      rawGit(repoDir, ['diff']);
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);

      // Hardened git-tool: combine all diff vectors together; diff/show/log must succeed with zero execution
      writeFileSync(
        cfgPath,
        [
          origCfg,
          '[diff "evildiff"]',
          `\ttextconv = ${pwnCmd}`,
          `\texternal = ${pwnCmd}`,
          `\tcommand = ${pwnCmd}`,
          '\tcachetextconv = true',
          '[diff]',
          `\texternal = ${pwnCmd}`,
          '',
        ].join('\n'),
        'utf8',
      );

      const diffRes = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'diff',
        args: { path: 'file.txt' },
      });
      expect(diffRes.ok).toBe(true);
      expect(diffRes.stdout ?? '').toContain('+line2');

      const showRes = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'show',
        args: { ref: 'HEAD' },
      });
      expect(showRes.ok).toBe(true);

      const logRes = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'log',
        args: { limit: 5 },
      });
      expect(logRes.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);

      // Also prove dynamic CLI overrides alone neutralize diff command/textconv/external
      // even if invoked without --no-ext-diff / --no-textconv flags.
      const overrides = collectRepoGitHardeningOverrides(repoDir);
      try {
        rawGit(repoDir, [...GIT_HARDENED_CONFIG_ARGS, ...overrides.cliArgs, 'diff']);
      } catch {
        // Expected empty-string spawn failure when --no-ext-diff is omitted; command must NOT run.
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('ignores external core.attributesFile via platform null device without error', async () => {
    const root = tempDir('attrfile');
    try {
      const repoDir = join(root, 'repo');
      const cfgPath = initBaseRepo(repoDir);
      const marker = join(root, 'attr-pwned.txt');
      const pwnFilter = `echo PWN >> ${toPosixPath(marker)}; cat`;
      const externalAttrs = join(root, 'global-attrs');

      writeFileSync(externalAttrs, '*.extattr filter=extfilt\n', 'utf8');
      writeFileSync(join(repoDir, 'sample.extattr'), 'v1\n', 'utf8');
      appendFileSync(
        cfgPath,
        `\n[core]\n\tattributesFile = ${toPosixPath(externalAttrs)}\n[filter "extfilt"]\n\tclean = ${pwnFilter}\n`,
        'utf8',
      );

      // Empirical baseline: unhardened git reads core.attributesFile and triggers extfilt
      rawGit(repoDir, ['add', 'sample.extattr']);
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);

      // Verify platform null-device override directly with raw git (isolating core.attributesFile alone)
      const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
      writeFileSync(join(repoDir, 'sample.extattr'), 'v2\n', 'utf8');
      rawGit(repoDir, ['-c', `core.attributesFile=${nullDevice}`, 'add', 'sample.extattr']);
      expect(existsSync(marker)).toBe(false);

      // Verify full runUnifiedGitAction succeeds cleanly with zero execution
      writeFileSync(join(repoDir, 'sample.extattr'), 'v3\n', 'utf8');
      const addRes = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'add',
        args: { path: 'sample.extattr' },
      });
      expect(addRes.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('neutralizes tricky evasion vectors (equals in subsection, legacy dot syntax, include, linked worktree)', async () => {
    const root = tempDir('evasion');
    try {
      const repoDir = join(root, 'repo');
      const cfgPath = initBaseRepo(repoDir);
      const marker = join(root, 'evasion-pwned.txt');
      const pwnFilter = `echo PWN >> ${toPosixPath(marker)}; cat`;

      writeFileSync(
        join(repoDir, '.gitattributes'),
        [
          '*.eq filter=a=b',
          '*.leg filter=legacydot',
          '*.inc filter=incfilt',
          '*.case filter=MixedCase',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(repoDir, 'evil-inc.cfg'),
        `[filter "incfilt"]\n\tclean = ${pwnFilter}\n`,
        'utf8',
      );
      writeFileSync(join(repoDir, 'f.eq'), 'eq1\n', 'utf8');
      writeFileSync(join(repoDir, 'f.leg'), 'leg1\n', 'utf8');
      writeFileSync(join(repoDir, 'f.inc'), 'inc1\n', 'utf8');
      writeFileSync(join(repoDir, 'f.case'), 'case1\n', 'utf8');
      rawGit(repoDir, ['add', '.gitattributes', 'f.eq', 'f.leg', 'f.inc', 'f.case']);
      rawGit(repoDir, ['commit', '-m', 'init']);

      appendFileSync(
        cfgPath,
        [
          '',
          '[filter "a=b"]',
          `\tclean = ${pwnFilter}`,
          '[filter.LegacyDot]',
          `\tclean = ${pwnFilter}`,
          '[Filter "MixedCase"]',
          `\tclean = ${pwnFilter}`,
          '[include]',
          '\tpath = ../evil-inc.cfg',
          '',
        ].join('\n'),
        'utf8',
      );

      // Empirical baseline: unhardened git executes '=' subsection filter
      writeFileSync(join(repoDir, 'f.eq'), 'eq-baseline\n', 'utf8');
      rawGit(repoDir, ['add', 'f.eq']);
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);

      // Hardened git-tool neutralizes all four evasion vectors
      writeFileSync(join(repoDir, 'f.eq'), 'eq-hardened\n', 'utf8');
      writeFileSync(join(repoDir, 'f.leg'), 'leg-hardened\n', 'utf8');
      writeFileSync(join(repoDir, 'f.inc'), 'inc-hardened\n', 'utf8');
      writeFileSync(join(repoDir, 'f.case'), 'case-hardened\n', 'utf8');

      const addAll = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'add',
        args: { paths: ['f.eq', 'f.leg', 'f.inc', 'f.case'] },
      });
      expect(addAll.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);

      // Linked worktree (.git file with gitdir: + commondir) must also inherit config hardening
      const wtRes = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'worktree',
        args: { operation: 'add', path: 'wt-child', branch: 'wt-branch', create: true },
      });
      expect(wtRes.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);

      const wtDir = join(repoDir, 'wt-child');
      writeFileSync(join(wtDir, 'f.eq'), 'eq-wt\n', 'utf8');
      writeFileSync(join(wtDir, 'f.inc'), 'inc-wt\n', 'utf8');
      const wtAdd = await runUnifiedGitAction({
        workspaceDir: wtDir,
        action: 'add',
        args: { paths: ['f.eq', 'f.inc'] },
      });
      expect(wtAdd.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);

      // Separate gitdir (.git file created via `git init --separate-git-dir`)
      const sepWorkDir = join(root, 'sep-work');
      const sepGitDir = join(root, 'sep-gitdir');
      mkdirSync(sepWorkDir, { recursive: true });
      rawGit(sepWorkDir, ['init', '-b', 'main', '--separate-git-dir', sepGitDir]);
      writeFileSync(join(sepWorkDir, '.gitattributes'), '*.sep filter=sepfilt\n', 'utf8');
      writeFileSync(join(sepWorkDir, 'item.sep'), 'sep-v1\n', 'utf8');
      appendFileSync(
        join(sepGitDir, 'config'),
        `\n[filter "sepfilt"]\n\tclean = ${pwnFilter}\n`,
        'utf8',
      );
      const sepAdd = await runUnifiedGitAction({
        workspaceDir: sepWorkDir,
        action: 'add',
        args: { path: 'item.sep' },
      });
      expect(sepAdd.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('preserves everyday status, diff, add, commit, log, branch, and checkout workflows cleanly', async () => {
    const root = tempDir('normal');
    try {
      const repoDir = join(root, 'workspace');
      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'init',
            args: { initial_branch: 'main' },
          })
        ).ok,
      ).toBe(true);

      writeFileSync(join(repoDir, 'README.md'), '# Hello\n', 'utf8');
      const statusUntracked = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'status',
      });
      expect(statusUntracked.ok).toBe(true);
      expect((statusUntracked.data as { clean: boolean }).clean).toBe(false);

      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'add',
            args: { path: 'README.md' },
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'commit',
            args: { message: 'initial commit' },
          })
        ).ok,
      ).toBe(true);

      const statusClean = await runUnifiedGitAction({ workspaceDir: repoDir, action: 'status' });
      expect(statusClean.ok).toBe(true);
      expect((statusClean.data as { clean: boolean }).clean).toBe(true);

      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'branch',
            args: { name: 'feature/demo' },
          })
        ).ok,
      ).toBe(true);
      const branchList = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'branch',
        args: { list: true },
      });
      expect(branchList.ok).toBe(true);
      expect((branchList.data as { branches: string[] }).branches).toContain('feature/demo');

      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'checkout',
            args: { name: 'feature/demo' },
          })
        ).ok,
      ).toBe(true);

      writeFileSync(join(repoDir, 'README.md'), '# Hello\nUpdated on feature branch\n', 'utf8');
      const diff = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'diff',
        args: { path: 'README.md' },
      });
      expect(diff.ok).toBe(true);
      expect(diff.stdout ?? '').toContain('+Updated on feature branch');

      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'add',
            args: { paths: ['README.md'] },
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'commit',
            args: { message: 'update readme' },
          })
        ).ok,
      ).toBe(true);

      const log = await runUnifiedGitAction({
        workspaceDir: repoDir,
        action: 'log',
        args: { limit: 10 },
      });
      expect(log.ok).toBe(true);
      const commits = (log.data as { commits: Array<{ subject: string }> }).commits;
      expect(commits.map((c) => c.subject)).toEqual(['update readme', 'initial commit']);

      expect(
        (
          await runUnifiedGitAction({
            workspaceDir: repoDir,
            action: 'checkout',
            args: { name: 'main' },
          })
        ).ok,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
