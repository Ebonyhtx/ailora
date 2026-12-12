#!/usr/bin/env node
/**
 * Import bespoke Character-as-Mark (`ailora-mark.png`), optional dark edition (`dark-mark.*`),
 * optional editorial scene (`desk-reading.*`), and companion state loop videos into
 * `docs/assets/{brand,companion,editorial}/` with metadata stripped.
 *
 * Usage:
 *   node scripts/import-companion-media.mjs <source-dir>
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const ROOT = process.cwd();
const srcDir = process.argv[2];

if (!srcDir || !existsSync(srcDir)) {
  console.error('Usage: node scripts/import-companion-media.mjs <source-dir>');
  console.error(
    'Expected inside <source-dir>: ailora-mark.png (or standard exported image) + optional idle/listening/thinking/working/wait/quiet/done MP4 loops',
  );
  process.exit(1);
}

function findAsset(dir, exactNames, fallbackMatchers) {
  for (const name of exactNames) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const full = join(dir, e.name);
      return { name: e.name, full, mtimeMs: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const re of fallbackMatchers) {
    const hit = entries.find((e) => re.test(e.name));
    if (hit) return hit.full;
  }
  return null;
}

const brandDir = join(ROOT, 'docs/assets/brand');
const compDir = join(ROOT, 'docs/assets/companion');
const editDir = join(ROOT, 'docs/assets/editorial');
mkdirSync(brandDir, { recursive: true });
mkdirSync(compDir, { recursive: true });
mkdirSync(editDir, { recursive: true });

const markSrc = findAsset(
  srcDir,
  ['ailora-mark.png', 'ailora-mark.jpg', 'ailora-mark.webp'],
  [
    /^media-generation-1-1-1-d-timeless-minimalist.*\.(png|jpe?g|webp)$/i,
    /^media-generation-(?!.*(?:dark[-_]?mark|exact[-_]?same|desk[-_]?reading|wider[-_]?m|161412)).*\.(png|jpe?g|webp)$/i,
  ],
);

if (!markSrc) {
  console.error(`Missing ailora-mark.{png,jpg,webp} inside ${srcDir}`);
  process.exit(1);
}
console.log(`USING_MARK_SOURCE: ${basename(markSrc)}`);

function exportPortraitMark(srcPath, masterPrefix, iconPrefix) {
  const pyMark = `
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageOps, PngImagePlugin

src, brand, comp = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
master_prefix, icon_prefix = sys.argv[4], sys.argv[5]
empty_info = PngImagePlugin.PngInfo()

im = ImageOps.exif_transpose(Image.open(src)).convert("RGBA")
w, h = im.size
side = min(w, h)
im = im.crop(((w - side)//2, (h - side)//2, (w + side)//2, (h + side)//2))

im.resize((512, 512), Image.Resampling.LANCZOS).convert("RGB").save(comp / f"{master_prefix}-512.jpg", "JPEG", quality=92, optimize=True)
im.resize((512, 512), Image.Resampling.LANCZOS).save(comp / f"{master_prefix}-512.png", "PNG", optimize=True, pnginfo=empty_info)

for px in (1024, 512, 256, 64):
    tile = im.resize((px, px), Image.Resampling.LANCZOS)
    mask = Image.new("L", (px, px), 0)
    ImageDraw.Draw(mask).rounded_rectangle([(0, 0), (px - 1, px - 1)], radius=round(px * 0.22), fill=255)
    out = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    out.paste(tile, (0, 0), mask)
    out.save(brand / f"{icon_prefix}-{px}.png", "PNG", optimize=True, pnginfo=empty_info)
print(f"IMPORTED_{master_prefix.upper()}_OK")
`;
  execFileSync('python', ['-c', pyMark, srcPath, brandDir, compDir, masterPrefix, iconPrefix], {
    stdio: 'inherit',
  });
}

exportPortraitMark(markSrc, 'ailora-mark', 'ailora-icon');

for (const st of ['idle', 'listening', 'thinking', 'working', 'wait', 'quiet', 'done']) {
  const vid = findAsset(
    srcDir,
    [`${st}.mp4`, `ailora-${st}.mp4`],
    [new RegExp(`(?:^|[-_])${st}(?:[-_.].*)?\\.mp4$`, 'i')],
  );
  if (!vid) continue;
  console.log(`USING_VIDEO_${st.toUpperCase()}: ${basename(vid)}`);
  const outMp4 = join(compDir, `ailora-${st}.mp4`);
  const outPoster = join(compDir, `ailora-${st}-poster.jpg`);
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-i',
      vid,
      '-an',
      '-vf',
      'scale=480:480:force_original_aspect_ratio=increase,crop=480:480',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      '24',
      '-movflags',
      '+faststart',
      outMp4,
    ],
    { stdio: 'inherit' },
  );
  execFileSync('ffmpeg', ['-y', '-i', outMp4, '-vframes', '1', '-q:v', '3', outPoster], {
    stdio: 'inherit',
  });
  console.log(`IMPORTED_VIDEO: ${outMp4}`);
}

const darkMarkSrc = findAsset(
  srcDir,
  [
    'dark-mark.png',
    'dark-mark.jpg',
    'dark-mark.webp',
    'ailora-dark-mark.png',
    'ailora-dark-mark.webp',
  ],
  [
    /^media-generation-.*(?:dark[-_]?mark|exact[-_]?same|161412|midnight[-_]?dark).*\.(png|jpe?g|webp)$/i,
  ],
);
if (darkMarkSrc) {
  console.log(`USING_DARK_MARK: ${basename(darkMarkSrc)}`);
  exportPortraitMark(darkMarkSrc, 'ailora-dark-mark', 'ailora-icon-dark');
}

const deskReadingSrc = findAsset(
  srcDir,
  [
    'desk-reading.png',
    'desk-reading.jpg',
    'desk-reading.webp',
    'ailora-desk-reading.png',
    'ailora-desk-reading.webp',
  ],
  [/^media-generation-.*(?:desk[-_]?reading|wider[-_]?m|reading).*\.(png|jpe?g|webp)$/i],
);
if (deskReadingSrc) {
  console.log(`USING_EDITORIAL_READING: ${basename(deskReadingSrc)}`);
  const pyRead = `
import sys
from pathlib import Path
from PIL import Image, ImageOps, PngImagePlugin
src, edit = Path(sys.argv[1]), Path(sys.argv[2])
im = ImageOps.exif_transpose(Image.open(src)).convert("RGBA")
w, h = im.size
side = min(w, h)
im = im.crop(((w - side)//2, (h - side)//2, (w + side)//2, (h + side)//2)).resize((768, 768), Image.Resampling.LANCZOS)
im.convert("RGB").save(edit / "ailora-desk-reading.jpg", "JPEG", quality=92, optimize=True)
im.save(edit / "ailora-desk-reading.png", "PNG", optimize=True, pnginfo=PngImagePlugin.PngInfo())
print("IMPORTED_EDITORIAL_OK")
`;
  execFileSync('python', ['-c', pyRead, deskReadingSrc, editDir], { stdio: 'inherit' });
}
