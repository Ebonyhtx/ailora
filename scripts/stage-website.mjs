#!/usr/bin/env node
/**
 * Stages the static website bundle into `_site/` for Cloudflare Workers Static Assets
 * and GitHub Pages. Only approved brand, companion, and editorial assets are copied.
 */

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, '_site');
const ASSET_DIRS = ['brand', 'companion', 'editorial'];

function main() {
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(join(OUT_DIR, 'assets'), { recursive: true });

  cpSync(join(ROOT, 'website'), OUT_DIR, { recursive: true });

  for (const dir of ASSET_DIRS) {
    const src = join(ROOT, 'docs', 'assets', dir);
    if (!existsSync(src)) {
      throw new Error(`Missing required asset directory: docs/assets/${dir}`);
    }
    cpSync(src, join(OUT_DIR, 'assets', dir), { recursive: true });
  }

  for (const file of [
    'ailora-desk-chat.png',
    'ailora-desk-collection.png',
    'ailora-desk-dark.png',
    'ailora-desk-settings.png',
    'ailora-desk-mobile.png',
  ]) {
    const src = join(ROOT, 'docs', 'assets', file);
    if (existsSync(src)) {
      cpSync(src, join(OUT_DIR, 'assets', file));
    }
  }

  writeFileSync(join(OUT_DIR, '.nojekyll'), '');
  console.log('[stage-website] OK: staged clean website bundle into _site/.');
}

main();
