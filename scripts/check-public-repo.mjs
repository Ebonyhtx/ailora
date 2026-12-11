#!/usr/bin/env node
/**
 * Public-repository security, privacy, and workflow hygiene gate.
 *
 * Intentionally dependency-free so it can execute prior to `pnpm install`.
 * Inspired by NIBI / NIBI-GO public-repo hygiene gates.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.mdx',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
  '.yml',
  '.yaml',
  '.sh',
  '.bash',
  '.ps1',
  '.cmd',
  '.bat',
  '.py',
  '.toml',
  '.txt',
  '.css',
  '.html',
  '.svg',
  '.sql',
  '.xml',
  '.plist',
]);

export const SKIP_FILES = new Set([
  'scripts/check-public-repo.mjs',
  'pnpm-lock.yaml',
]);

const BINARY_KEY_EXTENSIONS = new Set([
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
]);

// Explicitly permitted documentation placeholders or synthetic test fixtures
export const ALLOWED_SNIPPETS = [
  'sk-1234567890abcdefghijklmnopqrstuv',
  'ghp_123456789012345678901234567890',
  'AKIAIOSFODNN7EXAMPLE',
  'FAKE_SECRET',
  '127.0.0.1',
  '0.0.0.0',
  'localhost',
  '/Users/<name>/',
  '/home/<user>/',
  '<workspace-root>',
  'C:\\Users\\<name>\\',
];

export const RULES = [
  {
    name: 'raw public IPv4 URL',
    re: /https?:\/\/(?!127\.|0\.0\.0\.0|localhost|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|203\.0\.113\.|198\.51\.100\.|192\.0\.2\.)\d{1,3}(?:\.\d{1,3}){3}/i,
  },
  {
    name: 'workspace or personal absolute path',
    re: /(?:[A-Za-z]:[\\/]Users[\\/]|[A-Za-z]:[\\/]Ailora\b|\/Users\/|\/home\/[A-Za-z])/,
  },
  {
    name: 'private key material',
    re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  {
    name: 'internal container registry',
    re: /\b[A-Za-z0-9.-]+\.(?:cr\.aliyuncs\.com|tencentcloudcr\.com)\b/,
  },
  {
    name: 'GitHub token',
    re: /\bgh[pousr]_[A-Za-z0-9]{12,}\b/,
  },
  {
    name: 'fine-grained GitHub token',
    re: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/,
  },
  {
    name: 'openai-style key',
    re: /\bsk-[A-Za-z0-9]{32,}\b/,
  },
  {
    name: 'anthropic-style key',
    re: /\bsk-ant-[A-Za-z0-9_-]{24,}\b/,
  },
  {
    name: 'AWS access key',
    re: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    name: 'Alibaba Cloud access key',
    re: /\bLTAI[A-Za-z0-9]{16,24}\b/,
  },
  {
    name: 'signed JWT token',
    re: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/,
  },
  {
    name: 'keystore password assignment',
    re: /(?:storePassword|keyPassword)\s*[:=]\s*["'][^"']{4,}["']/,
  },
];

export function isAllowed(line) {
  return ALLOWED_SNIPPETS.some((snippet) => line.includes(snippet));
}

function listWorkspaceFiles() {
  const tracked = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
  })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);

  const untracked = execFileSync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '-z'],
    {
      cwd: ROOT,
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024,
    },
  )
    .toString('utf8')
    .split('\0')
    .filter(Boolean);

  return [...new Set([...tracked, ...untracked])].filter((f) => existsSync(join(ROOT, f)));
}

function isTextFile(file) {
  if (SKIP_FILES.has(file)) return false;
  if (file.split('/').some((part) => part === 'node_modules' || part === 'dist' || part === 'build')) {
    return false;
  }
  const base = file.split('/').pop() ?? '';
  if (base === 'Caddyfile' || base.startsWith('Dockerfile')) return true;
  return TEXT_EXTENSIONS.has(extname(file).toLowerCase());
}

function scanWorkflowShape(file, lines) {
  const violations = [];
  const isWorkflow = file.startsWith('.github/workflows/') && /\.ya?ml$/.test(file);
  if (!isWorkflow) return violations;

  const fullText = lines.join('\n');
  const allowsGithubTokenOnly = !/\bpull_request\b/.test(fullText);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*#/.test(line)) continue;
    const uses = line.match(/^\s*(?:-\s*)?uses:\s*(\S+)/);
    if (uses) {
      const spec = uses[1];
      const isLocal = spec.startsWith('./') || spec.startsWith('docker://');
      const isPinned = /@[0-9a-f]{40}$/.test(spec);
      if (!isLocal && !isPinned) {
        violations.push({
          file,
          line: index + 1,
          rule: 'action not pinned to a full commit SHA',
          text: line.trim(),
        });
      }
    }
    const secretMatches = line.match(/\bsecrets\.([A-Za-z0-9_]+)/g) ?? [];
    for (const match of secretMatches) {
      if (!(allowsGithubTokenOnly && match === 'secrets.GITHUB_TOKEN')) {
        violations.push({
          file,
          line: index + 1,
          rule: 'public workflow references disallowed secret',
          text: line.trim(),
        });
      }
    }
    if (/\bself-hosted\b/.test(line)) {
      violations.push({
        file,
        line: index + 1,
        rule: 'public workflow uses a self-hosted runner',
        text: line.trim(),
      });
    }
    if (/\bpull_request_target\b/.test(line)) {
      violations.push({
        file,
        line: index + 1,
        rule: 'public workflow uses pull_request_target',
        text: line.trim(),
      });
    }
    if (/\bpermissions\s*:\s*write-all\b/.test(line)) {
      violations.push({
        file,
        line: index + 1,
        rule: 'public workflow requests write-all permissions',
        text: line.trim(),
      });
    }
  }
  return violations;
}

function checkRequiredFiles() {
  const required = [
    'LICENSE',
    'LICENSING.md',
    'NOTICE.md',
    'THIRD-PARTY-NOTICES.md',
    'TRADEMARKS.md',
    'DESIGN.md',
    'AGENTS.md',
    'README.md',
    'README.en.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    'CHANGELOG.md',
    'mise.toml',
    '.nvmrc',
    '.npmrc',
    '.architecture-baseline.json',
    'docs/README.md',
    'docs/adr/ADR-INDEX.md',
  ];
  return required
    .filter((file) => !existsSync(join(ROOT, file)))
    .map((file) => ({
      file,
      line: 0,
      rule: 'required public file is missing',
      text: file,
    }));
}

function checkKeyFiles(files, violations) {
  for (const file of files) {
    const extension = extname(file).toLowerCase();
    let containsPrivateKey = BINARY_KEY_EXTENSIONS.has(extension);
    if (!containsPrivateKey && ['.pem', '.crt', '.cer'].includes(extension)) {
      try {
        const content = readFileSync(join(ROOT, file), 'utf8');
        containsPrivateKey = /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/.test(content);
      } catch {
        continue;
      }
    }
    if (containsPrivateKey) {
      violations.push({
        file,
        line: 0,
        rule: 'key material must not be committed',
        text: file,
      });
    }
  }
}

function checkRepoHygiene(files, violations) {
  for (const file of files) {
    if (file === 'reference' || file.startsWith('reference/')) {
      violations.push({
        file,
        line: 0,
        rule: 'local reference checkout must not be tracked',
        text: file,
      });
    }
    const name = file.split('/').pop() ?? '';
    if (/^\.env($|\.)/.test(name) && !name.endsWith('.example')) {
      violations.push({
        file,
        line: 0,
        rule: 'env file must not be committed (use .env.example)',
        text: file,
      });
    }
  }
}

function checkAssetHygiene(files, violations) {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const MAX_DOC_ASSET_BYTES = 5 * 1024 * 1024;
  for (const file of files) {
    const ext = extname(file).toLowerCase();
    if (!['.png', '.gif', '.svg'].includes(ext)) continue;
    let buf;
    try {
      buf = readFileSync(join(ROOT, file));
    } catch {
      continue;
    }
    if (file.startsWith('docs/assets/') && buf.length > MAX_DOC_ASSET_BYTES) {
      violations.push({
        file,
        line: 0,
        rule: 'doc asset exceeds 5 MiB limit',
        text: `${buf.length} bytes`,
      });
    }
    if (ext === '.svg' && file.startsWith('docs/assets/')) {
      const svg = buf.toString('utf8');
      if (/<script\b/i.test(svg)) {
        violations.push({
          file,
          line: 0,
          rule: 'SVG asset must not contain script tags',
          text: file,
        });
      }
      if (/(?:xlink:)?href\s*=\s*["']https?:\/\//i.test(svg)) {
        violations.push({
          file,
          line: 0,
          rule: 'SVG asset must not reference external remote URLs',
          text: file,
        });
      }
      continue;
    }
    if (ext === '.png' && buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
      let offset = 8;
      while (offset + 12 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + len;
        if (dataEnd + 4 > buf.length) break;
        if (type === 'eXIf') {
          violations.push({
            file,
            line: 0,
            rule: 'PNG contains EXIF metadata (strip before committing)',
            text: 'eXIf chunk',
          });
        } else if (type === 'tEXt' || type === 'iTXt') {
          const text = buf.subarray(dataStart, dataEnd).toString('utf8').replace(/\0/g, ' ');
          if (!isAllowed(text)) {
            for (const rule of RULES) {
              if (rule.re.test(text)) {
                violations.push({
                  file,
                  line: 0,
                  rule: `PNG ${type} metadata matched ${rule.name}`,
                  text: text.trim().slice(0, 160),
                });
                break;
              }
            }
          }
        }
        offset = dataEnd + 4;
      }
    }
  }
}

function main() {
  const files = listWorkspaceFiles();
  const textFiles = files.filter(isTextFile);
  const violations = [];
  let scanned = 0;

  for (const file of textFiles) {
    let content;
    try {
      content = readFileSync(join(ROOT, file), 'utf8');
    } catch {
      continue;
    }
    scanned += 1;
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (isAllowed(line)) continue;
      for (const rule of RULES) {
        if (rule.re.test(line)) {
          violations.push({
            file,
            line: index + 1,
            rule: rule.name,
            text: line.trim().slice(0, 200),
          });
          break;
        }
      }
    }
    violations.push(...scanWorkflowShape(file, lines));
  }

  violations.push(...checkRequiredFiles());
  checkKeyFiles(files, violations);
  checkRepoHygiene(files, violations);
  checkAssetHygiene(files, violations);

  const unique = [];
  const seen = new Set();
  for (const v of violations) {
    const key = `${v.file}:${v.line}:${v.rule}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(v);
    }
  }

  if (unique.length === 0) {
    console.log(`[public-repo] OK: scanned ${scanned} text files, 0 policy violations.`);
    return;
  }

  console.error(`[public-repo] FAILED: ${unique.length} violation(s) in ${scanned} files.\n`);
  for (const v of unique.slice(0, 80)) {
    const loc = v.line ? `${v.file}:${v.line}` : v.file;
    console.error(`- ${loc} [${v.rule}]`);
    if (v.text) console.error(`    ${v.text}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
