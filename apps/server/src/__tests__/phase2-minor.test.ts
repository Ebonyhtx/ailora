import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadServerConfig } from '../config/env.js';
import { buildOfficeOrTextPreview } from '../interaction/office-preview.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('ADR-0069 Phase 2 minor hardening', () => {
  it('enforces browser sidecar token minimum length 32 in core config', () => {
    for (const length of [1, 16, 31]) {
      expect(() =>
        loadServerConfig({
          NODE_ENV: 'test',
          AILORA_BROWSER_CDP_TOKEN: 'x'.repeat(length),
        }),
      ).toThrow();
    }
    const cfg = loadServerConfig({
      NODE_ENV: 'test',
      AILORA_BROWSER_CDP_TOKEN: 'x'.repeat(32),
    });
    expect(cfg.browserCdpToken).toBe('x'.repeat(32));
    expect(loadServerConfig({ NODE_ENV: 'test' }).browserCdpToken).toBeUndefined();
  });

  it('builds a minimal Chromium environment without AILORA_*, secret, proxy or unknown variables', async () => {
    const helperPath = pathToFileURL(
      resolve(ROOT, 'deploy/browser-sidecar/sanitized-env.mjs'),
    ).href;
    const helper = (await import(helperPath)) as {
      buildChromiumEnv: (
        source?: Readonly<Record<string, string | undefined>>,
      ) => Record<string, string>;
    };
    const out = helper.buildChromiumEnv({
      PATH: '/usr/bin',
      HOME: '/tmp',
      TMPDIR: '/tmp',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      DISPLAY: ':99',
      AILORA_BROWSER_CDP_TOKEN: 'secret-token',
      AILORA_MASTER_KEY: 'master-key',
      AILORA_BROKER_SECRET: 'broker-secret',
      BROWSER_TOKEN: 'nope',
      API_KEY: 'provider-key',
      HTTP_PROXY: 'http://user:pass@proxy:3128',
      HTTPS_PROXY: 'http://user:pass@proxy:3128',
      UNKNOWN_VAR: 'ignored',
      EMPTY: '',
    });
    expect(out).toEqual({
      PATH: '/usr/bin',
      HOME: '/tmp',
      TMPDIR: '/tmp',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      DISPLAY: ':99',
    });
    for (const key of Object.keys(out)) {
      expect(key.startsWith('AILORA_')).toBe(false);
      expect(key).not.toMatch(/TOKEN|SECRET|PASSWORD|PROXY|KEY/i);
    }
    const sidecarSource = readFileSync(resolve(ROOT, 'deploy/browser-sidecar/server.mjs'), 'utf8');
    expect(sidecarSource).toContain("from './sanitized-env.mjs'");
    expect(sidecarSource).toContain('env: buildChromiumEnv(process.env)');
  });

  it('rejects a 31-character token in the browser sidecar process', () => {
    const result = spawnSync(
      process.execPath,
      [resolve(ROOT, 'deploy/browser-sidecar/server.mjs')],
      {
        env: { ...process.env, AILORA_BROWSER_CDP_TOKEN: 'x'.repeat(31) },
        encoding: 'utf8',
        timeout: 5_000,
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('>=32');
  });

  it('never leaks raw OOXML ZIP bytes as text when .docx/.xlsx/.pptx extraction yields no content', () => {
    const fakeZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const docxPreview = buildOfficeOrTextPreview({
      title: 'empty-or-image-only.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: fakeZip,
    });
    expect(docxPreview).toEqual({
      kind: 'binary',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    const xlsxPreview = buildOfficeOrTextPreview({
      title: 'empty.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      bytes: fakeZip,
    });
    expect(xlsxPreview.kind).toBe('binary');

    const pptxPreview = buildOfficeOrTextPreview({
      title: 'empty.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      bytes: fakeZip,
    });
    expect(pptxPreview.kind).toBe('binary');

    const plainXml = buildOfficeOrTextPreview({
      title: 'feed.xml',
      mimeType: 'application/xml',
      bytes: Buffer.from('<root>ok</root>', 'utf8'),
    });
    expect(plainXml).toEqual({ kind: 'text', text: '<root>ok</root>', truncated: false });
  });
});
