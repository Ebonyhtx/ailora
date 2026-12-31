import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { AiloraError, PluginNameSchema } from '@ailora/protocol';
import { assertSafeRelativePluginPath } from '../../config/plugin-format.js';
import {
  historyRoot,
  historySnapshotDir,
  pluginDataDir,
  pluginRoot,
  pluginsRoot,
  secureDir,
} from './helpers.js';
import type { ActivatedSnapshotSwap, StagedSnapshotPaths } from './types.js';

export function stageSnapshotFiles(
  dataDir: string,
  name: string,
  files: ReadonlyMap<string, Buffer>,
): StagedSnapshotPaths {
  PluginNameSchema.parse(name);
  const root = pluginsRoot(dataDir);
  mkdirSync(root, { recursive: true });
  const suffix = randomUUID().slice(0, 8);
  const stagingDir = join(root, `.staging-${name}-${suffix}`);
  const targetDir = join(root, name);
  const backupDir = join(root, `.backup-${name}-${suffix}`);
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });
  secureDir(stagingDir);
  try {
    for (const [relRaw, data] of files) {
      const rel = assertSafeRelativePluginPath(relRaw);
      const abs = resolve(stagingDir, rel);
      if (!abs.startsWith(resolve(stagingDir) + sep)) {
        throw new AiloraError('ERR_VALIDATION', `Plugin path escapes snapshot: "${relRaw}"`);
      }
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, data);
    }
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
  return { name, stagingDir, targetDir, backupDir };
}

export function activateStagedSnapshot(staged: {
  readonly stagingDir: string;
  readonly targetDir: string;
  readonly backupDir: string;
}): ActivatedSnapshotSwap {
  let hadTarget = false;
  if (existsSync(staged.targetDir)) {
    if (lstatSync(staged.targetDir).isSymbolicLink()) {
      throw new AiloraError('ERR_VALIDATION', 'Plugin snapshot directory cannot be a symlink');
    }
    renameSync(staged.targetDir, staged.backupDir);
    hadTarget = true;
  }
  try {
    renameSync(staged.stagingDir, staged.targetDir);
  } catch (err) {
    if (hadTarget && existsSync(staged.backupDir) && !existsSync(staged.targetDir)) {
      try {
        renameSync(staged.backupDir, staged.targetDir);
      } catch {
        // Preserve original failure
      }
    }
    throw err;
  }
  return { targetDir: staged.targetDir, backupDir: staged.backupDir, hadTarget };
}

export function rollbackActivatedSnapshot(swap: ActivatedSnapshotSwap): void {
  try {
    if (existsSync(swap.targetDir)) rmSync(swap.targetDir, { recursive: true, force: true });
    if (swap.hadTarget && existsSync(swap.backupDir)) {
      renameSync(swap.backupDir, swap.targetDir);
    }
  } catch {
    // Best-effort rollback; original database failure remains primary.
  }
}

export function writeSnapshotFiles(
  dataDir: string,
  name: string,
  files: ReadonlyMap<string, Buffer>,
): void {
  PluginNameSchema.parse(name);
  const root = pluginsRoot(dataDir);
  mkdirSync(root, { recursive: true });
  const suffix = randomUUID().slice(0, 8);
  const stagingDir = join(root, `.staging-${name}-${suffix}`);
  const targetDir = join(root, name);
  const backupDir = join(root, `.backup-${name}-${suffix}`);
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });
  secureDir(stagingDir);
  try {
    for (const [relRaw, data] of files) {
      const rel = assertSafeRelativePluginPath(relRaw);
      const abs = resolve(stagingDir, rel);
      if (!abs.startsWith(resolve(stagingDir) + sep)) {
        throw new AiloraError('ERR_VALIDATION', `Plugin path escapes snapshot: "${relRaw}"`);
      }
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, data);
    }
    let hadTarget = false;
    if (existsSync(targetDir)) {
      if (lstatSync(targetDir).isSymbolicLink()) {
        throw new AiloraError('ERR_VALIDATION', 'Plugin snapshot directory cannot be a symlink');
      }
      renameSync(targetDir, backupDir);
      hadTarget = true;
    }
    try {
      renameSync(stagingDir, targetDir);
      if (hadTarget) rmSync(backupDir, { recursive: true, force: true });
    } catch (err) {
      if (hadTarget && existsSync(backupDir) && !existsSync(targetDir)) {
        try {
          renameSync(backupDir, targetDir);
        } catch {
          // Preserve original failure
        }
      }
      throw err;
    }
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

export function readSnapshotFiles(dataDir: string, name: string): Map<string, Buffer> | null {
  const root = pluginRoot(dataDir, name);
  if (!existsSync(root)) return null;
  const out = new Map<string, Buffer>();
  const walk = (dir: string, relDir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (relDir === '' && ent.name === '.history') continue;
      const abs = join(dir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink()) {
        throw new AiloraError('ERR_VALIDATION', `Plugin snapshot contains symlink "${rel}"`);
      }
      if (stat.isDirectory()) {
        walk(abs, rel);
      } else if (stat.isFile()) {
        out.set(assertSafeRelativePluginPath(rel), readFileSync(abs));
      }
    }
  };
  walk(root, '');
  return out;
}

export function readHistoryFiles(dataDir: string, name: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const root = historyRoot(dataDir, name);
  if (!existsSync(root) || lstatSync(root).isSymbolicLink()) return out;
  let total = 0;
  const MAX_HISTORY_TOTAL = 100 * 1024 * 1024;
  const walk = (dir: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const abs = join(dir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!st.isFile() || st.size > 10 * 1024 * 1024) continue;
      if (total + st.size > MAX_HISTORY_TOTAL) continue;
      try {
        out.set(`.history/${rel}`, readFileSync(abs));
        total += st.size;
      } catch {
        // Skip unreadable history entries.
      }
    }
  };
  walk(root, '');
  return out;
}

export function readHistorySnapshot(
  dataDir: string,
  name: string,
  digest: string,
): Map<string, Buffer> | null {
  const dir = historySnapshotDir(dataDir, name, digest);
  if (!dir || !existsSync(dir) || lstatSync(dir).isSymbolicLink()) return null;
  const out = new Map<string, Buffer>();
  const walk = (current: string, relDir: string): boolean => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const ent of entries) {
      const abs = join(current, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        return false;
      }
      if (st.isSymbolicLink()) return false;
      if (st.isDirectory()) {
        if (!walk(abs, rel)) return false;
        continue;
      }
      if (!st.isFile() || st.size > 10 * 1024 * 1024) return false;
      try {
        out.set(assertSafeRelativePluginPath(rel), readFileSync(abs));
      } catch {
        return false;
      }
    }
    return true;
  };
  return walk(dir, '') ? out : null;
}

export function writeHistorySnapshot(
  dataDir: string,
  name: string,
  digest: string,
  files: ReadonlyMap<string, Buffer>,
): boolean {
  const dir = historySnapshotDir(dataDir, name, digest);
  if (!dir) return false;
  let tmp: string | null = null;
  try {
    const expected = new Map<string, Buffer>();
    for (const [relRaw, data] of files) {
      if (relRaw.startsWith('.history/')) continue;
      expected.set(assertSafeRelativePluginPath(relRaw), data);
    }
    const rootDir = pluginRoot(dataDir, name);
    const pluginStat = lstatSync(rootDir);
    if (pluginStat.isSymbolicLink() || !pluginStat.isDirectory()) return false;
    const root = historyRoot(dataDir, name);
    let rootStat;
    try {
      rootStat = lstatSync(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      mkdirSync(root);
      try {
        rootStat = lstatSync(root);
      } catch {
        return false;
      }
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
    try {
      const existing = lstatSync(dir);
      if (existing.isSymbolicLink() || !existing.isDirectory()) return false;
      // A digest directory already present is only accepted when every expected file matches
      // byte-for-byte and no extra/symlinked/corrupt entry exists; never trust a same-named dir.
      const existingFiles = readHistorySnapshot(dataDir, name, digest);
      if (!existingFiles || existingFiles.size !== expected.size) return false;
      for (const [rel, data] of expected) {
        const recorded = existingFiles.get(rel);
        if (!recorded || !recorded.equals(data)) return false;
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    tmp = join(root, `.tmp-${digest}-${randomUUID().slice(0, 8)}`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: false });
    const tmpStat = lstatSync(tmp);
    if (tmpStat.isSymbolicLink() || !tmpStat.isDirectory()) return false;
    for (const [rel, data] of expected) {
      const abs = resolve(tmp, rel);
      if (!abs.startsWith(tmp + sep)) return false;
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, data);
    }
    try {
      const raced = lstatSync(dir);
      if (raced.isSymbolicLink() || !raced.isDirectory()) return false;
      // Another writer won the race; accept it only if its contents match byte-for-byte.
      const racedFiles = readHistorySnapshot(dataDir, name, digest);
      if (!racedFiles || racedFiles.size !== expected.size) return false;
      for (const [rel, data] of expected) {
        const recorded = racedFiles.get(rel);
        if (!recorded || !recorded.equals(data)) return false;
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    renameSync(tmp, dir);
    tmp = null;
    return true;
  } catch {
    return false;
  } finally {
    if (tmp) {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

export function pruneHistorySnapshots(
  dataDir: string,
  name: string,
  keepDigests: readonly string[],
): void {
  const root = historyRoot(dataDir, name);
  if (!existsSync(root) || lstatSync(root).isSymbolicLink()) return;
  try {
    const keep = new Set(keepDigests.filter(Boolean));
    const entries = readdirSync(root, { withFileTypes: true })
      .filter((ent) => ent.isDirectory() && /^[a-f0-9]{64}$/.test(ent.name))
      .map((ent) => {
        const abs = join(root, ent.name);
        let mtime = 0;
        try {
          mtime = lstatSync(abs).mtimeMs;
        } catch {
          // ignore race
        }
        return { name: ent.name, abs, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    const protectedDigests = new Set(keep);
    const remaining: string[] = [];
    for (const entry of entries) {
      if (protectedDigests.has(entry.name)) continue;
      remaining.push(entry.abs);
    }
    // Keep at most two history snapshots per plugin (referenced ones + newest unreferenced).
    const allowedExtra = Math.max(0, 2 - Math.min(2, keep.size));
    for (const abs of remaining.slice(allowedExtra)) {
      rmSync(abs, { recursive: true, force: true });
    }
  } catch {
    // Best-effort pruning.
  }
}

export function ensurePluginDataDir(dataDir: string, name: string): string {
  const dir = pluginDataDir(dataDir, name);
  mkdirSync(dir, { recursive: true });
  secureDir(dir);
  return dir;
}

export function ensurePluginRootDir(dataDir: string, name: string): string {
  const dir = pluginRoot(dataDir, name);
  if (!existsSync(dir)) {
    throw new AiloraError('ERR_NOT_FOUND', `Plugin snapshot "${name}" is missing`);
  }
  return dir;
}
