import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AiloraError } from '@ailora/protocol';
import { createZipArchive, type ZipInputEntry } from './zip.js';

/**
 * Explicit allowlist of static MV3 extension files packaged into `ailora-chrome-extension.zip`
 * (`GET /api/browser/bridge/extension.zip`, ADR-0105). Never walks arbitrary directories or
 * follows symlinks.
 */
export const BROWSER_EXTENSION_BUNDLE_FILES: readonly string[] = [
  'manifest.json',
  'background.js',
  'sidepanel.html',
  'sidepanel.js',
  'sidepanel.css',
  'README.md',
];

export function resolveBrowserExtensionDir(explicitDir?: string): string | null {
  const candidates: string[] = [];
  if (explicitDir?.trim()) {
    candidates.push(resolve(explicitDir.trim()));
  } else {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    for (const rel of [
      resolve(moduleDir, '..', 'extensions', 'ailora-browser'),
      resolve(moduleDir, '..', '..', 'extensions', 'ailora-browser'),
      resolve(moduleDir, '..', '..', '..', '..', 'extensions', 'ailora-browser'),
      resolve(process.cwd(), 'extensions', 'ailora-browser'),
    ]) {
      if (!candidates.includes(rel)) candidates.push(rel);
    }
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, 'manifest.json'))) {
      return dir;
    }
  }
  return null;
}

/**
 * Builds a deterministic, pure-Node ZIP archive containing the Ailora Chrome/Edge MV3
 * Browser Bridge extension under `ailora-browser/` so remote users can download and
 * load it in `chrome://extensions` without cloning the repository.
 */
export function buildBrowserExtensionZip(explicitDir?: string): Buffer {
  const rootDir = resolveBrowserExtensionDir(explicitDir);
  if (!rootDir) {
    throw new AiloraError(
      'ERR_NOT_FOUND',
      'Browser extension bundle files are unavailable on this server',
    );
  }
  const entries: ZipInputEntry[] = [];
  for (const name of BROWSER_EXTENSION_BUNDLE_FILES) {
    const filePath = join(rootDir, name);
    let stat;
    try {
      stat = lstatSync(filePath);
    } catch {
      throw new AiloraError('ERR_NOT_FOUND', `Browser extension file missing from bundle: ${name}`);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Browser extension entry must be a regular file: ${name}`,
      );
    }
    entries.push({
      path: `ailora-browser/${name}`,
      data: readFileSync(filePath),
      mtime: stat.mtime,
    });
  }
  return createZipArchive(entries);
}
