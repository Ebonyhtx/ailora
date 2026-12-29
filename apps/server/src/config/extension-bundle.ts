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
  'lib/url-policy.js',
  'lib/key-map.js',
  'lib/redline-inspector.js',
  'sidepanel.html',
  'sidepanel.js',
  'sidepanel.css',
  'server-defaults.json',
  'README.md',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
  'assets/ailora-avatar.png',
];

export interface ExtensionServerDefaults {
  readonly app_origin: string;
  readonly bridge_url: string;
}

export interface BuildBrowserExtensionZipOptions {
  /** Optional non-secret public origin of this Ailora instance baked into `server-defaults.json` (ADR-0107). */
  readonly appOrigin?: string | undefined;
}

/**
 * Derives non-secret connection defaults (`app_origin`, `bridge_url`) for the downloadable
 * Chrome extension ZIP from the server's configured public origin. Never embeds tokens or
 * credentials, and rejects non-HTTP(S) origins or embedded userinfo.
 */
export function buildExtensionServerDefaults(
  appOrigin?: string | undefined,
): ExtensionServerDefaults | null {
  const raw = appOrigin?.trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return {
    app_origin: parsed.origin,
    bridge_url: `${wsProtocol}//${parsed.host}/browser-bridge`,
  };
}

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
export function buildBrowserExtensionZip(
  explicitDir?: string,
  options?: BuildBrowserExtensionZipOptions,
): Buffer {
  const rootDir = resolveBrowserExtensionDir(explicitDir);
  if (!rootDir) {
    throw new AiloraError(
      'ERR_NOT_FOUND',
      'Browser extension bundle files are unavailable on this server',
    );
  }
  const synthesizedDefaults = buildExtensionServerDefaults(options?.appOrigin);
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
    const data =
      name === 'server-defaults.json' && synthesizedDefaults
        ? Buffer.from(`${JSON.stringify(synthesizedDefaults, null, 2)}\n`, 'utf8')
        : readFileSync(filePath);
    entries.push({
      path: `ailora-browser/${name}`,
      data,
      mtime: stat.mtime,
    });
  }
  return createZipArchive(entries);
}
