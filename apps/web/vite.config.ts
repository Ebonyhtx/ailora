import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const WEB_ROOT = fileURLToPath(new URL('.', import.meta.url));

const CRITICAL_FONT_PREFIXES = ['inter-latin-', 'newsreader-latin-', 'jetbrains-mono-latin-'];

function inlineThemeInitPlugin(): Plugin {
  return {
    name: 'ailora-inline-theme-init',
    apply: 'build',
    transformIndexHtml(html) {
      const themeInitPath = resolve(WEB_ROOT, 'public/theme-init.js');
      if (!existsSync(themeInitPath)) {
        throw new Error('ailora-inline-theme-init: public/theme-init.js is missing');
      }
      const scriptTag = '<script src="/theme-init.js"></script>';
      if (!html.includes(scriptTag)) {
        throw new Error(
          `ailora-inline-theme-init: expected ${scriptTag} placeholder in index.html`,
        );
      }
      const rawScript = readFileSync(themeInitPath, 'utf8')
        .replace(/<\/script/gi, '<\\/script')
        .replace(/<!--/g, '<\\!--');
      return html.replace(scriptTag, () => `<script>${rawScript.trim()}</script>`);
    },
  };
}

function swPrecachePlugin(): Plugin {
  return {
    name: 'ailora-sw-precache',
    apply: 'build',
    closeBundle() {
      const outDir = resolve(WEB_ROOT, 'dist');
      const indexPath = join(outDir, 'index.html');
      const swPath = join(outDir, 'sw.js');
      if (!existsSync(indexPath) || !existsSync(swPath)) {
        throw new Error('ailora-sw-precache: dist/index.html or dist/sw.js is missing');
      }
      const html = readFileSync(indexPath, 'utf8');
      const urls = new Set<string>([
        '/',
        '/manifest.webmanifest',
        '/assets/brand/ailora-icon-64.png',
        '/assets/brand/ailora-icon-256.png',
        '/assets/companion/ailora-idle-poster.jpg',
      ]);
      for (const match of html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)) {
        const ref = match[1];
        if (ref) urls.add(ref);
      }
      for (const match of html.matchAll(
        /<link[^>]+rel="(?:modulepreload|stylesheet)"[^>]+href="([^"]+\.(?:js|css))"|<link[^>]+href="([^"]+\.(?:js|css))"[^>]+rel="(?:modulepreload|stylesheet)"/g,
      )) {
        const ref = match[1] ?? match[2];
        if (ref) urls.add(ref);
      }
      const assetsDir = join(outDir, 'assets');
      if (existsSync(assetsDir)) {
        for (const name of readdirSync(assetsDir)) {
          if (!name.endsWith('.woff2')) continue;
          if (CRITICAL_FONT_PREFIXES.some((prefix) => name.startsWith(prefix))) {
            urls.add(`/assets/${name}`);
          }
        }
      }
      const precacheUrls = [...urls].sort();
      const versionHash = createHash('sha256').update(JSON.stringify(precacheUrls)).update(html);
      for (const ref of precacheUrls) {
        if (ref === '/') continue;
        const filePath = join(outDir, ref.replace(/^\//, ''));
        if (!existsSync(filePath)) {
          throw new Error(`ailora-sw-precache: precached asset is missing (${ref})`);
        }
        versionHash.update(ref).update(readFileSync(filePath));
      }
      const version = versionHash.digest('hex').slice(0, 12);
      const source = readFileSync(swPath, 'utf8');
      if (
        !source.includes('__AILORA_PRECACHE_VERSION__') ||
        !source.includes("const PRECACHE_URLS = ['__AILORA_PRECACHE_URLS__'];")
      ) {
        throw new Error('ailora-sw-precache: sw.js placeholder tokens are missing');
      }
      const emitted = source
        .replace('__AILORA_PRECACHE_VERSION__', version)
        .replace(
          "const PRECACHE_URLS = ['__AILORA_PRECACHE_URLS__'];",
          `const PRECACHE_URLS = ${JSON.stringify(precacheUrls)};`,
        );
      writeFileSync(swPath, emitted, 'utf8');
    },
  };
}

type ModuleInfoLookup = (id: string) => {
  readonly isEntry: boolean;
  readonly importers: readonly string[];
} | null;

const entryReachabilityByBuild = new WeakMap<ModuleInfoLookup, Map<string, boolean>>();

function isStaticallyReachableFromEntry(id: string, getModuleInfo: ModuleInfoLookup): boolean {
  let cache = entryReachabilityByBuild.get(getModuleInfo);
  if (!cache) {
    cache = new Map<string, boolean>();
    entryReachabilityByBuild.set(getModuleInfo, cache);
  }
  const cached = cache.get(id);
  if (cached !== undefined) return cached;

  const visited = new Set<string>([id]);
  const queue: string[] = [id];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) break;
    const currentCached = cache.get(current);
    if (currentCached === true) {
      cache.set(id, true);
      return true;
    }
    if (currentCached === false) continue;
    const info = getModuleInfo(current);
    if (!info) continue;
    if (info.isEntry) {
      cache.set(id, true);
      return true;
    }
    for (const importer of info.importers) {
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }
  cache.set(id, false);
  return false;
}

const apiTarget = `http://127.0.0.1:${process.env['AILORA_PORT'] ?? '8080'}`;

export default defineConfig({
  plugins: [react(), tailwindcss(), inlineThemeInitPlugin(), swPrecachePlugin()],
  resolve: {
    alias: {
      '@': resolve(WEB_ROOT, 'src'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': apiTarget,
      '/healthz': apiTarget,
      '/bundle-preview': apiTarget,
      '/ws': {
        target: apiTarget.replace(/^http/u, 'ws'),
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id, meta) {
          const normalized = id.replace(/\\/g, '/');
          if (
            normalized.includes('/node_modules/react-markdown/') ||
            normalized.includes('/node_modules/remark-') ||
            normalized.includes('/node_modules/mdast-') ||
            normalized.includes('/node_modules/micromark') ||
            normalized.includes('/node_modules/hast-') ||
            normalized.includes('/node_modules/unified/')
          ) {
            return 'vendor-markdown';
          }
          if (
            normalized.includes('/node_modules/react/') ||
            normalized.includes('/node_modules/react-dom/') ||
            normalized.includes('/node_modules/scheduler/') ||
            normalized.includes('/node_modules/use-sync-external-store/')
          ) {
            return 'vendor-react';
          }
          if (
            normalized.includes('/node_modules/motion/') ||
            normalized.includes('/node_modules/framer-motion/') ||
            normalized.includes('/node_modules/motion-dom/') ||
            normalized.includes('/node_modules/motion-utils/')
          ) {
            return 'vendor-motion';
          }
          // Only pull additional vendor families into eager vendor chunks when they are
          // statically reachable from the entry bundle; lazy-only subcomponents stay lazy.
          if (!isStaticallyReachableFromEntry(id, meta.getModuleInfo)) {
            return undefined;
          }
          if (
            normalized.includes('/node_modules/@base-ui/') ||
            normalized.includes('/node_modules/@floating-ui/') ||
            normalized.includes('/node_modules/tailwind-merge/') ||
            normalized.includes('/node_modules/class-variance-authority/') ||
            normalized.includes('/node_modules/clsx/')
          ) {
            return 'vendor-ui';
          }
          if (
            normalized.includes('/node_modules/@tanstack/') ||
            normalized.includes('/node_modules/zustand/') ||
            normalized.includes('/node_modules/wouter/') ||
            normalized.includes('/node_modules/regexparam/') ||
            normalized.includes('/node_modules/zod/')
          ) {
            return 'vendor-data';
          }
          if (
            normalized.includes('/packages/protocol/') ||
            normalized.includes('/packages/design-tokens/')
          ) {
            return 'vendor-protocol';
          }
          if (
            normalized.includes('/node_modules/lucide-react/') ||
            normalized.includes('/src/components/icons/lucide-animated/')
          ) {
            return 'vendor-icons';
          }
          return undefined;
        },
      },
    },
  },
});
