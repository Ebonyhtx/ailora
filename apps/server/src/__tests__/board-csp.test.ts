import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MICRO_CARD_CSP, MICRO_CARD_SANDBOX } from '@ailora/protocol';
import { validateMicroCardHtml } from '../config/board-static.js';

const serverSrc = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const read = (file: string): string => readFileSync(file, 'utf8');

describe('ADR-0069 shared micro-card CSP constants', () => {
  it('uses only the single-source CSP constant in board bridge and browser smoke pages', () => {
    expect(MICRO_CARD_CSP).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:;",
    );
    expect(MICRO_CARD_SANDBOX).toBe('allow-scripts');

    const files = [
      ...listSourceFiles(serverSrc),
      ...listSourceFiles(join(repoRoot, 'apps', 'web', 'src')),
    ];
    const usingConstant = files
      .filter((file) => read(file).includes('MICRO_CARD_CSP'))
      .map((file) => posix.normalize(relative(repoRoot, file).replace(/\\/g, '/')))
      .sort();
    expect(usingConstant).toEqual([
      'apps/server/src/capabilities/browser-engine.ts',
      'apps/web/src/lib/board-bridge.ts',
    ]);
    // Raw library downloads must use sandboxed attachment isolation, never same-origin MICRO_CARD_CSP.
    const libraryRoutes = read(join(serverSrc, 'interaction', 'routes', 'library-routes.ts'));
    expect(libraryRoutes).toContain('buildRawFileSecurityHeaders');
    expect(libraryRoutes).not.toContain('MICRO_CARD_CSP');

    // No second hardcoded copy of the full micro-card CSP may exist outside protocol.
    const hardcoded = files
      .filter((file) => {
        const text = read(file);
        return (
          text.includes(
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
          ) && !file.endsWith('board-html.ts')
        );
      })
      .map((file) => posix.normalize(relative(repoRoot, file).replace(/\\/g, '/')));
    expect(hardcoded).toEqual([]);

    // The unrelated settings/character asset CSP stays separate and explicitly labeled.
    const settingsRoute = read(join(serverSrc, 'interaction', 'routes', 'settings-char-routes.ts'));
    expect(settingsRoute).toContain('Non-micro_card CSP');
    expect(settingsRoute).not.toContain('MICRO_CARD_CSP');
  });

  it('rejects external resource bypasses with the shared static floor', () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['unquoted link', '<link rel=preconnect href=https://evil.tld>', 'External <link>'],
      ['unquoted img', '<img src=https://evil.tld/x.png>', 'External media resource'],
      [
        'whitespace-padded quoted img',
        '<img src=" https://evil.tld/x.png">',
        'External media resource',
      ],
      ['srcset', '<img srcset="https://evil.tld/x.png 2x">', 'External srcset resource'],
      ['css import', '<style>@import url(https://evil.tld/x.css);</style>', 'External CSS URL'],
      ['relative css import', '<style>@import "theme.css";</style>', 'External CSS @import'],
      [
        'style attr url',
        '<div style="background:url(https://evil.tld/x.png)">x</div>',
        'External CSS URL',
      ],
      [
        'meta refresh',
        '<meta http-equiv="refresh" content="0;url=https://evil.tld">',
        'Meta refresh navigation',
      ],
      ['base tag', '<base href="https://evil.tld/">', '<base> is not allowed'],
      ['embedded frame', '<iframe src="about:blank"></iframe>', 'Embedded frames/objects'],
    ];
    for (const [label, fragment, expected] of cases) {
      const result = validateMicroCardHtml(
        `<!doctype html><html><body>${fragment}<button type="button">Go</button></body></html>`,
      );
      expect(
        result.errors.some((error) => error.includes(expected)),
        label,
      ).toBe(true);
    }
  });

  it('allows inline data/blob CSS and images while ignoring HTML-like strings inside scripts', () => {
    const result = validateMicroCardHtml(
      '<!doctype html><html><body>' +
        '<img src="data:image/png;base64,AAAA">' +
        '<div style="background:url(blob:https://example.invalid/asset)">x</div>' +
        '<script>const sample = \'<img src="https://not-a-real-tag.example/x.png">\';</script>' +
        '<button type="button">Go</button></body></html>',
    );
    expect(result.errors).toEqual([]);
  });
});
