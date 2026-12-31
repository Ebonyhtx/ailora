import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { storeBundleDirectory } from '../config/bundle-static.js';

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
  it('changes manifest digest and storage path when a same-byte bundle is modified', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-bundle-digest-'));
    try {
      const bundleA = storeBundle(dir, 'bundle-a', 'A');
      const bundleB = storeBundle(dir, 'bundle-b', 'B');
      expect(bundleA.manifest.total_bytes).toBe(bundleB.manifest.total_bytes);
      expect(bundleA.storagePath).not.toBe(bundleB.storagePath);
      expect(sha256(bundleA.manifestJson)).not.toBe(sha256(bundleB.manifestJson));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
