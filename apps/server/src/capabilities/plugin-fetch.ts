import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { AiloraError, normalizeEgressHostname, type SkillInstallSource } from '@ailora/protocol';
import { buildWorkerChildEnv } from '../config/child-env.js';
import {
  SKILL_DIR_LIMITS,
  assertSafeRelativePluginPath,
  readPluginArchiveToFiles,
  readPluginDirectoryToFiles,
} from '../config/plugin-format.js';
import {
  fetchWithSsrfGuard,
  validateOutboundUrl,
  type DnsLookupFn,
  type TransportFetchFn,
} from '../vault/index.js';
import {
  resolveHostHttpProxyUrl,
  startLocalBrowserSsrfProxy,
  type BrowserSsrfProxyHandle,
} from './browser-ssrf-proxy.js';

const execFileAsync = promisify(execFile);
const MAX_PLUGIN_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const GIT_CLONE_TIMEOUT_MS = 60_000;

async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const header = response.headers.get('content-length');
  if (header) {
    const declared = Number.parseInt(header, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new AiloraError('ERR_VALIDATION', 'Plugin download exceeds size limit');
    }
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new AiloraError('ERR_VALIDATION', 'Plugin download exceeds size limit');
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          throw new AiloraError('ERR_VALIDATION', 'Plugin download exceeds size limit');
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // stream already closed
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Downloads a plugin archive from an HTTPS URL with mandatory pinned SHA-256, SSRF/redirect
 * validation, and bounded size. Bare URLs without a pinned digest are rejected upstream.
 */
export async function fetchPluginArchiveFromUrl(
  input: {
    readonly url: string;
    readonly sha256: string;
    readonly maxBytes?: number | undefined;
  },
  options: {
    readonly allowPrivateHosts?: readonly string[] | undefined;
    readonly dnsLookup?: DnsLookupFn | undefined;
    readonly transportFetch?: TransportFetchFn | undefined;
  } = {},
): Promise<Buffer> {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Invalid plugin URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new AiloraError('ERR_VALIDATION', 'Plugin URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new AiloraError('ERR_VALIDATION', 'Plugin URL credentials are forbidden');
  }
  if (!/^[a-f0-9]{64}$/.test(input.sha256)) {
    throw new AiloraError('ERR_VALIDATION', 'Plugin URL install requires a pinned sha256 digest');
  }
  const maxBytes = Math.min(input.maxBytes ?? MAX_PLUGIN_DOWNLOAD_BYTES, MAX_PLUGIN_DOWNLOAD_BYTES);
  const { response, finalTarget } = await fetchWithSsrfGuard(input.url, {
    allowPrivateHosts: options.allowPrivateHosts,
    dnsLookup: options.dnsLookup,
    transport: options.transportFetch,
    init: { method: 'GET', signal: AbortSignal.timeout(30_000) },
  });
  if (finalTarget.url.protocol !== 'https:') {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Plugin download redirect must remain HTTPS');
  }
  if (!response.ok) {
    throw new AiloraError('ERR_VALIDATION', `Plugin download failed with HTTP ${response.status}`);
  }
  const bytes = await readBoundedBody(response, maxBytes);
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== input.sha256) {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `Plugin archive sha256 mismatch (expected ${input.sha256}, got ${actualSha})`,
    );
  }
  return bytes;
}

export interface FetchedSkillSourceResult {
  readonly files: ReadonlyMap<string, Buffer>;
  readonly sourceType: 'git' | 'url';
  readonly sourceRef: string;
  readonly archiveSha256?: string | undefined;
  readonly preferredSkillName?: string | undefined;
  readonly resolvedCommitSha?: string | undefined;
}

export interface FetchSkillSourceOptions {
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly transportFetch?: TransportFetchFn | undefined;
  readonly gitBin?: string | undefined;
  readonly execGit?:
    | ((
        args: readonly string[],
        opts: {
          readonly env: NodeJS.ProcessEnv;
          readonly timeoutMs: number;
          readonly cwd?: string | undefined;
        },
      ) => Promise<{ readonly stdout: string; readonly stderr: string }>)
    | undefined;
}

function isZipArchiveBytes(bytes: Buffer): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06)
  );
}

/**
 * Fetches an `agentskills.io` skill package (either a ZIP archive or raw `SKILL.md`) over
 * HTTPS with DNS-pinned SSRF protection, optional pinned SHA-256 verification, and bounded size.
 */
export async function fetchSkillFromHttpsUrl(
  input: {
    readonly url: string;
    readonly sha256?: string | undefined;
    readonly skill_name?: string | undefined;
    readonly maxBytes?: number | undefined;
  },
  options: FetchSkillSourceOptions = {},
): Promise<FetchedSkillSourceResult> {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Invalid skill URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new AiloraError('ERR_VALIDATION', 'Skill URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new AiloraError('ERR_VALIDATION', 'Skill URL credentials are forbidden');
  }
  if (input.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(input.sha256)) {
    throw new AiloraError('ERR_VALIDATION', 'Skill sha256 must be a 64-char lowercase hex digest');
  }
  const maxBytes = Math.min(
    input.maxBytes ?? SKILL_DIR_LIMITS.maxTotalBytes,
    MAX_PLUGIN_DOWNLOAD_BYTES,
  );
  const { response, finalTarget } = await fetchWithSsrfGuard(input.url, {
    allowPrivateHosts: options.allowPrivateHosts,
    dnsLookup: options.dnsLookup,
    transport: options.transportFetch,
    init: { method: 'GET', signal: AbortSignal.timeout(30_000) },
  });
  if (finalTarget.url.protocol !== 'https:') {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Skill download redirect must remain HTTPS');
  }
  if (!response.ok) {
    throw new AiloraError('ERR_VALIDATION', `Skill download failed with HTTP ${response.status}`);
  }
  const bytes = await readBoundedBody(response, maxBytes);
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (input.sha256 && actualSha !== input.sha256) {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `Skill download sha256 mismatch (expected ${input.sha256}, got ${actualSha})`,
    );
  }
  if (isZipArchiveBytes(bytes)) {
    const extracted = readPluginArchiveToFiles(bytes);
    return {
      files: extracted.files,
      sourceType: 'url',
      sourceRef: finalTarget.url.toString(),
      archiveSha256: extracted.archiveSha256,
      preferredSkillName: input.skill_name,
    };
  }
  if (bytes.length > SKILL_DIR_LIMITS.maxSkillMdBytes) {
    throw new AiloraError('ERR_VALIDATION', 'Downloaded SKILL.md exceeds 128 KiB limit');
  }
  if (bytes.includes(0)) {
    throw new AiloraError('ERR_VALIDATION', 'Downloaded SKILL.md contains binary NUL bytes');
  }
  return {
    files: new Map<string, Buffer>([['SKILL.md', bytes]]),
    sourceType: 'url',
    sourceRef: finalTarget.url.toString(),
    archiveSha256: actualSha,
    preferredSkillName: input.skill_name,
  };
}

function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    trimmed.startsWith('-') ||
    /[\0\r\n\s~^:?*[\]\\]/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('@{')
  ) {
    throw new AiloraError('ERR_VALIDATION', `Invalid git ref "${ref}"`);
  }
  return trimmed;
}

/**
 * Shallow-clones an HTTPS git skill repository into an isolated temp directory with SSRF
 * validation, `shell: false`, sanitized child env, symlinks & hooks disabled, and reads
 * strictly regular files under the requested subpath (skipping `.git`).
 */
export async function fetchSkillFromGitRepo(
  input: {
    readonly git_url: string;
    readonly ref?: string | undefined;
    readonly subpath?: string | undefined;
    readonly commit_sha?: string | undefined;
  },
  options: FetchSkillSourceOptions = {},
): Promise<FetchedSkillSourceResult> {
  let parsed: URL;
  try {
    parsed = new URL(input.git_url);
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Invalid git skill URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new AiloraError('ERR_VALIDATION', 'Git skill URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new AiloraError('ERR_VALIDATION', 'Git skill URL credentials are forbidden');
  }
  const normalizedUrl = parsed.toString();
  if (normalizedUrl.startsWith('-') || /[\0\r\n]/.test(normalizedUrl)) {
    throw new AiloraError('ERR_VALIDATION', 'Unsafe git skill URL');
  }
  const cleanRef = input.ref !== undefined ? assertSafeGitRef(input.ref) : undefined;
  if (input.commit_sha !== undefined && !/^[a-f0-9]{7,40}$/.test(input.commit_sha)) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid git commit_sha');
  }
  const cleanSubpath =
    input.subpath !== undefined ? assertSafeRelativePluginPath(input.subpath) : undefined;

  // Fail closed on private/loopback/metadata IPs before spawning git.
  await validateOutboundUrl(normalizedUrl, {
    allowPrivateHosts: options.allowPrivateHosts,
    dnsLookup: options.dnsLookup,
  });

  // Route git HTTPS traffic through an ephemeral DNS-pinned SSRF proxy so HTTP redirects or
  // DNS rebinding cannot reach loopback, link-local metadata, or RFC1918 targets pre-approval.
  // Only bypass the proxy when the target URL's own hostname is explicitly listed in
  // `allowPrivateHosts` (never when unrelated hosts like local Ollama are allowlisted).
  const targetHost = normalizeEgressHostname(parsed.hostname);
  const allowPrivateSet = new Set(
    (options.allowPrivateHosts ?? []).map((h) => normalizeEgressHostname(h)).filter(Boolean),
  );
  const targetExplicitlyAllowlisted = Boolean(targetHost) && allowPrivateSet.has(targetHost);

  let ssrfProxy: BrowserSsrfProxyHandle | null = null;
  let tempDir: string | null = null;
  try {
    if (!targetExplicitlyAllowlisted) {
      const upstreamProxyUrl = resolveHostHttpProxyUrl(process.env);
      ssrfProxy = await startLocalBrowserSsrfProxy({
        host: '127.0.0.1',
        port: 0,
        ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
        ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
      });
    }

    const proxyUrl = ssrfProxy ? `http://127.0.0.1:${ssrfProxy.port}` : undefined;
    const gitBin = options.gitBin ?? 'git';
    const safeEnv: NodeJS.ProcessEnv = {
      ...buildWorkerChildEnv(),
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: 'https',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ASKPASS: 'echo',
      ...(proxyUrl
        ? {
            HTTP_PROXY: proxyUrl,
            HTTPS_PROXY: proxyUrl,
            http_proxy: proxyUrl,
            https_proxy: proxyUrl,
            NO_PROXY: '',
            no_proxy: '',
          }
        : {}),
    };
    const runGit = async (args: readonly string[], cwd?: string) => {
      if (options.execGit) {
        return options.execGit(args, { env: safeEnv, timeoutMs: GIT_CLONE_TIMEOUT_MS, cwd });
      }
      try {
        const res = await execFileAsync(gitBin, [...args], {
          cwd,
          env: safeEnv,
          timeout: GIT_CLONE_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        });
        return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new AiloraError('ERR_VALIDATION', `Git skill fetch failed: ${msg.slice(0, 300)}`);
      }
    };

    tempDir = mkdtempSync(join(tmpdir(), 'ailora-git-skill-'));
    const baseConfigFlags = [
      '-c',
      'core.symlinks=false',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'credential.helper=',
      '-c',
      'http.followRedirects=false',
      '-c',
      'protocol.http.allow=never',
      '-c',
      'protocol.file.allow=never',
      '-c',
      'protocol.ext.allow=never',
      '-c',
      'protocol.ssh.allow=never',
      '-c',
      'protocol.git.allow=never',
      '-c',
      'submodule.recurse=false',
    ];
    const cloneArgs = [
      ...baseConfigFlags,
      'clone',
      '--depth=1',
      '--no-tags',
      '--single-branch',
      ...(cleanRef ? ['--branch', cleanRef] : []),
      '--',
      normalizedUrl,
      tempDir,
    ];
    await runGit(cloneArgs);

    let resolvedCommitSha: string | undefined;
    try {
      const head = await runGit(['rev-parse', 'HEAD'], tempDir);
      const sha = head.stdout.trim().toLowerCase();
      if (/^[a-f0-9]{40}$/.test(sha)) resolvedCommitSha = sha;
    } catch {
      resolvedCommitSha = undefined;
    }

    if (input.commit_sha) {
      const expected = input.commit_sha.toLowerCase();
      if (!resolvedCommitSha || !resolvedCommitSha.startsWith(expected)) {
        await runGit([...baseConfigFlags, 'fetch', '--depth=1', 'origin', expected], tempDir);
        await runGit([...baseConfigFlags, 'checkout', '--detach', expected], tempDir);
        const verified = await runGit(['rev-parse', 'HEAD'], tempDir);
        const actualSha = verified.stdout.trim().toLowerCase();
        if (!actualSha.startsWith(expected)) {
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `Git commit_sha mismatch (expected prefix ${expected}, got ${actualSha || 'unknown'})`,
          );
        }
        resolvedCommitSha = actualSha;
      }
    }

    const tempReal = realpathSync(tempDir);
    let targetDir = tempReal;
    if (cleanSubpath) {
      let cursor = tempReal;
      for (const seg of cleanSubpath.split('/')) {
        cursor = join(cursor, seg);
        let st;
        try {
          st = lstatSync(cursor);
        } catch {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Git skill subpath "${cleanSubpath}" does not exist in repository`,
          );
        }
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Git skill subpath "${cleanSubpath}" cannot be or traverse a symlink`,
          );
        }
        const real = realpathSync(cursor);
        if (real !== tempReal && !real.startsWith(tempReal + sep)) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Git skill subpath "${cleanSubpath}" escapes cloned repository`,
          );
        }
        cursor = real;
      }
      targetDir = cursor;
    }

    const files = readPluginDirectoryToFiles(targetDir);
    const refTag = resolvedCommitSha
      ? `@${resolvedCommitSha.slice(0, 12)}`
      : cleanRef
        ? `@${cleanRef}`
        : '';
    return {
      files,
      sourceType: 'git',
      sourceRef: `${normalizedUrl}${cleanSubpath ? `#${cleanSubpath}` : ''}${refTag}`,
      resolvedCommitSha,
    };
  } finally {
    if (ssrfProxy) {
      await ssrfProxy.close().catch(() => undefined);
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

export async function fetchRemoteSkillSource(
  source: Extract<SkillInstallSource, { readonly kind: 'git' | 'https_skill' }>,
  options: FetchSkillSourceOptions = {},
): Promise<FetchedSkillSourceResult> {
  if (source.kind === 'git') {
    return fetchSkillFromGitRepo(
      {
        git_url: source.git_url,
        ref: source.ref,
        subpath: source.subpath,
        commit_sha: source.commit_sha,
      },
      options,
    );
  }
  return fetchSkillFromHttpsUrl(
    {
      url: source.url,
      sha256: source.sha256,
      skill_name: source.skill_name,
    },
    options,
  );
}
