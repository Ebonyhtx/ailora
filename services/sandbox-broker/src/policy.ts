import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import {
  AiloraError,
  BrokerExecRequestSchema,
  BrokerJobStartRequestSchema,
  DEFAULT_SANDBOX_IMAGE,
  SANDBOX_APPROVAL_TOKEN_MAX_TTL_MS,
  type BrokerExecRequest,
  type BrokerJobStartRequest,
} from '@ailora/protocol';

export { DEFAULT_SANDBOX_IMAGE };
export const MAX_SANDBOX_OUTPUT_BYTES = 512 * 1024;
export const MAX_CONCURRENT_SANDBOX_JOBS = 2;
export const MAX_CONCURRENT_PERSISTENT_SANDBOX_JOBS = 4;
export const BROWSER_IDLE_REAP_MS = 5 * 60 * 1000;
export const PERSISTENT_JOB_EXPIRED_RETENTION_MS = 60 * 1000;

const APPROVAL_TOKEN_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Constant-time SHA-256 digest comparison preventing secret length/content timing leaks.
 */
export function verifyBrokerToken(
  providedHeader: string | string[] | undefined,
  expectedSecret: string,
): boolean {
  if (!expectedSecret) return false;
  const provided = Array.isArray(providedHeader) ? providedHeader[0] : providedHeader;
  if (!provided) return false;

  const expectedDigest = createHash('sha256').update(expectedSecret, 'utf8').digest();
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Verifies an HMAC-SHA256 approval token bound to the canonical request payload and signed with
 * the broker secret. Format is validated before constant-time comparison (ADR-0034).
 */
export function verifyBrokerApprovalToken(
  brokerSecret: string,
  payload: string,
  token: string | undefined,
): boolean {
  if (!brokerSecret || !token || !APPROVAL_TOKEN_HEX_PATTERN.test(token)) {
    return false;
  }
  const expected = createHmac('sha256', brokerSecret).update(payload, 'utf8').digest();
  const provided = Buffer.from(token, 'hex');
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(provided, expected);
}

export interface BrokerApprovalEnvelopeInput {
  readonly token?: string | undefined;
  readonly expiresAtMs?: number | undefined;
}

/**
 * Fail-closed envelope validation for every approval-gated broker job route. Rejects missing,
 * malformed, tampered, expired or over-long-lived approval envelopes before any runtime work.
 */
export function verifyApprovalEnvelope(
  brokerSecret: string,
  payload: string,
  envelope: BrokerApprovalEnvelopeInput,
  nowMs: number = Date.now(),
): void {
  const token = envelope.token;
  if (typeof token !== 'string' || token.length === 0) {
    throw new AiloraError('ERR_APPROVAL_REQUIRED', 'Sandbox request requires an approval token');
  }
  if (!verifyBrokerApprovalToken(brokerSecret, payload, token)) {
    throw new AiloraError(
      'ERR_APPROVAL_MISMATCH',
      'Sandbox approval token is invalid or does not match the request payload',
    );
  }

  const expiresAtMs = envelope.expiresAtMs;
  if (
    typeof expiresAtMs !== 'number' ||
    !Number.isFinite(expiresAtMs) ||
    !Number.isInteger(expiresAtMs) ||
    expiresAtMs <= 0
  ) {
    throw new AiloraError(
      'ERR_APPROVAL_MISMATCH',
      'Sandbox approval expiry is missing or malformed',
    );
  }
  if (expiresAtMs > nowMs + SANDBOX_APPROVAL_TOKEN_MAX_TTL_MS) {
    throw new AiloraError(
      'ERR_APPROVAL_MISMATCH',
      'Sandbox approval expiry exceeds the maximum allowed token TTL',
    );
  }
  if (expiresAtMs <= nowMs) {
    throw new AiloraError('ERR_APPROVAL_EXPIRED', 'Sandbox approval token has expired');
  }
}

/**
 * Validates a controlled package registry mirror URL. Empty values are a distinct configuration
 * error from malformed URLs so startup/health can explain the missing setting (ADR-0066).
 */
export function isValidPackageRegistryUrl(raw: string | undefined): boolean {
  if (!raw || raw.trim().length === 0) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function validatePackageRegistryUrl(raw: string | undefined): string {
  if (!raw || raw.trim().length === 0) {
    throw new AiloraError(
      'ERR_SANDBOX_PACKAGE_REGISTRY_MISSING',
      'Package network profile requires AILORA_SANDBOX_PACKAGE_REGISTRY to be configured',
    );
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('unsupported protocol');
    }
    return parsed.toString();
  } catch {
    throw new AiloraError(
      'ERR_SANDBOX_PACKAGE_REGISTRY_INVALID',
      'Package registry mirror URL is invalid',
    );
  }
}

export function directoryBytes(dir: string): number {
  let total = 0;
  const walk = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(current, entry.name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        total += st.size;
      }
    }
  };
  walk(dir);
  return total;
}

/**
 * Validates and builds immutable, privilege-dropped Docker CLI flags for untrusted execution.
 */
export function buildHardenedDockerArgs(
  rawRequest: BrokerExecRequest,
  options: {
    readonly dataHostDir: string;
    /** Container-local view of the same data tree (defaults to dataHostDir outside compose). */
    readonly dataContainerDir?: string | undefined;
    readonly allowedImages: readonly string[];
    readonly allowPackageNetwork?: boolean | undefined;
    readonly packageCacheHostDir?: string | undefined;
    /** Host path Docker daemon resolves for the package cache bind (defaults to the local dir). */
    readonly packageCacheBindHostDir?: string | undefined;
    readonly packageRegistryUrl?: string | undefined;
  },
): {
  readonly request: BrokerExecRequest;
  readonly containerName: string;
  readonly dockerArgs: readonly string[];
  readonly pluginDataGuard?: { readonly hostDir: string; readonly quotaBytes: number } | undefined;
} {
  const parsed = BrokerExecRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid sandbox job execution request', {
      details: { issues: parsed.error.issues },
    });
  }
  const req = parsed.data;

  if (!options.allowedImages.includes(req.image)) {
    throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `Disallowed sandbox image "${req.image}"`);
  }

  const normalizedSubdir = posix.normalize(req.workspace_subdir);
  if (
    normalizedSubdir !== req.workspace_subdir ||
    !/^tasks\/[a-zA-Z0-9_-]+$/.test(normalizedSubdir)
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Invalid workspace_subdir "${req.workspace_subdir}"`,
    );
  }

  const hostDirClean = options.dataHostDir.replace(/\/+$/, '') || '/var/lib/ailora';
  const containerDir =
    (options.dataContainerDir ?? options.dataHostDir).replace(/\/+$/, '') || '/var/lib/ailora';
  const hostWorkspaceBind = `${hostDirClean}/${normalizedSubdir}:/workspace:rw`;
  const containerName = `ailora-sbx-${req.job_id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const wantsPackageNetwork = req.network_profile === 'package';
  if (wantsPackageNetwork && options.allowPackageNetwork !== true) {
    throw new AiloraError(
      'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
      'Package network profile is disabled by broker configuration',
    );
  }
  let packageRegistryUrl: string | undefined;
  if (wantsPackageNetwork) {
    // The package network profile is fail-closed unless the broker has a pinned controlled
    // package mirror; managers are steered to that mirror inside the container.
    packageRegistryUrl = validatePackageRegistryUrl(options.packageRegistryUrl);
  }
  if (req.package_cache === true && !options.packageCacheHostDir) {
    throw new AiloraError(
      'ERR_SANDBOX_PACKAGE_CACHE_MISSING',
      'Package cache volume is not configured on this broker',
    );
  }

  const envFlags: string[] = [];
  for (const key of Object.keys(req.env_safe).sort()) {
    const val = req.env_safe[key];
    if (val !== undefined) {
      envFlags.push('-e', `${key}=${val}`);
    }
  }
  const volumeFlags: string[] = ['-v', hostWorkspaceBind];
  let containerWorkdir = '/workspace';
  let pluginDataGuard: { readonly hostDir: string; readonly quotaBytes: number } | undefined;
  if (req.plugin_mount) {
    if (req.network_profile === 'package') {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        'Plugin stdio execution cannot use the package network profile',
      );
    }
    const pluginName = req.plugin_mount.name;
    // Validate containment against the broker's container-local view of the data tree; bind
    // sources use the resolved real paths mapped back onto the host tree so a symlink swap
    // cannot redirect the Docker daemon to a different host directory.
    const realContainerRoot = realpathSync(containerDir);
    const mapResolvedToHost = (resolvedPath: string): string => {
      if (resolvedPath === realContainerRoot) return hostDirClean;
      if (!resolvedPath.startsWith(realContainerRoot + sep)) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Resolved plugin mount path escapes the data root`,
        );
      }
      return join(hostDirClean, relative(realContainerRoot, resolvedPath));
    };
    const localPluginsRoot = join(containerDir, 'workspace', 'plugins');
    const localPluginRoot = join(localPluginsRoot, pluginName);
    if (!existsSync(localPluginRoot) || !statSync(localPluginRoot).isDirectory()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Plugin snapshot "${pluginName}" is not mounted on the broker host`,
      );
    }
    const realPluginsRoot = realpathSync(localPluginsRoot);
    const realPluginRoot = realpathSync(localPluginRoot);
    if (
      (realPluginsRoot !== realContainerRoot &&
        !realPluginsRoot.startsWith(realContainerRoot + sep)) ||
      !realPluginRoot.startsWith(realPluginsRoot + sep)
    ) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Plugin snapshot "${pluginName}" escapes the plugin root`,
      );
    }
    const hostPluginRoot = mapResolvedToHost(realPluginRoot);
    const localPluginData = join(containerDir, 'workspace', 'plugin-data', pluginName);
    mkdirSync(localPluginData, { recursive: true });
    try {
      // Sandbox jobs run as uid 10001 while the broker runs as uid 65532; keep this dedicated
      // plugin-data bind writable for the sandbox process without exposing the rest of the tree.
      chmodSync(localPluginData, 0o777);
    } catch {
      // Best-effort; jobs fail closed if the bind is not writable.
    }
    const realDataRoot = realpathSync(localPluginData);
    const localPluginDataBase = join(containerDir, 'workspace', 'plugin-data');
    const realDataBase = existsSync(localPluginDataBase)
      ? realpathSync(localPluginDataBase)
      : realDataRoot;
    if (
      (realDataBase !== realContainerRoot && !realDataBase.startsWith(realContainerRoot + sep)) ||
      (realDataRoot !== realDataBase && !realDataRoot.startsWith(realDataBase + sep))
    ) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Plugin data directory "${pluginName}" escapes the plugin-data root`,
      );
    }
    const quotaMb = Math.min(512, Math.max(1, Math.trunc(req.plugin_mount.data_quota_mb ?? 64)));
    const quotaBytes = quotaMb * 1024 * 1024;
    if (directoryBytes(realDataRoot) > quotaBytes) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Plugin data directory "${pluginName}" already exceeds its ${quotaMb} MB quota`,
      );
    }
    pluginDataGuard = { hostDir: realDataRoot, quotaBytes };
    const hostPluginData = mapResolvedToHost(realDataRoot);
    volumeFlags.push(
      '-v',
      `${hostPluginRoot}:/plugin-root:ro`,
      '-v',
      `${hostPluginData}:/plugin-data:rw`,
    );
    envFlags.push(
      '-e',
      'AILORA_PLUGIN_ROOT=/plugin-root',
      '-e',
      'AILORA_PLUGIN_DATA=/plugin-data',
      '-e',
      `AILORA_PLUGIN_DATA_QUOTA_MB=${quotaMb}`,
    );
    containerWorkdir = `/plugin-root${req.plugin_mount.cwd ? `/${req.plugin_mount.cwd.replace(/\\/g, '/')}` : ''}`;
  }
  if (req.package_cache === true && options.packageCacheHostDir) {
    const bindDir = options.packageCacheBindHostDir ?? options.packageCacheHostDir;
    volumeFlags.push('-v', `${bindDir}:/cache:rw`);
    envFlags.push('-e', 'AILORA_PACKAGE_CACHE=/cache');
  }
  if (wantsPackageNetwork && packageRegistryUrl) {
    envFlags.push('-e', `AILORA_PACKAGE_REGISTRY=${packageRegistryUrl}`);
    envFlags.push('-e', `NPM_CONFIG_REGISTRY=${packageRegistryUrl}`);
    envFlags.push('-e', `PIP_INDEX_URL=${packageRegistryUrl}`);
    envFlags.push('-e', `UV_INDEX_URL=${packageRegistryUrl}`);
    envFlags.push('-e', `GOPROXY=${packageRegistryUrl}`);
  }

  const dockerArgs: string[] = [
    'run',
    ...(req.stdin_text !== undefined ? ['-i'] : []),
    '--rm',
    '--init',
    '--pull=never',
    wantsPackageNetwork ? '--network=bridge' : '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--user=10001:10001',
    '--tmpfs=/tmp:rw,noexec,nosuid,size=64m',
    '--memory',
    `${req.memory_mb}m`,
    '--cpus',
    String(req.cpus),
    '--pids-limit',
    String(req.pids_limit),
    ...volumeFlags,
    '-w',
    containerWorkdir,
    '--name',
    containerName,
    ...envFlags,
    req.image,
    ...req.command,
  ];

  return {
    request: req,
    containerName,
    dockerArgs,
    ...(pluginDataGuard ? { pluginDataGuard } : {}),
  };
}

/**
 * Validates and builds hardened Docker flags for a long-lived interactive sandbox container.
 * The isolation flags are identical to one-shot exec jobs; only `-i` (stdin kept open) differs.
 */
export function buildHardenedPersistentDockerArgs(
  rawRequest: BrokerJobStartRequest,
  options: {
    readonly dataHostDir: string;
    readonly allowedImages: readonly string[];
  },
): {
  readonly request: BrokerJobStartRequest;
  readonly containerName: string;
  readonly dockerArgs: readonly string[];
} {
  const parsed = BrokerJobStartRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid persistent sandbox job request', {
      details: { issues: parsed.error.issues },
    });
  }
  const req = parsed.data;

  if (!options.allowedImages.includes(req.image)) {
    throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `Disallowed sandbox image "${req.image}"`);
  }

  const normalizedSubdir = posix.normalize(req.workspace_subdir);
  if (
    normalizedSubdir !== req.workspace_subdir ||
    !/^tasks\/[a-zA-Z0-9_-]+$/.test(normalizedSubdir)
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Invalid workspace_subdir "${req.workspace_subdir}"`,
    );
  }

  const hostDirClean = options.dataHostDir.replace(/\/+$/, '') || '/var/lib/ailora';
  const hostWorkspaceBind = `${hostDirClean}/${normalizedSubdir}:/workspace:rw`;
  const containerName = `ailora-job-${req.job_id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const envFlags: string[] = [];
  for (const key of Object.keys(req.env_safe).sort()) {
    const val = req.env_safe[key];
    if (val !== undefined) {
      envFlags.push('-e', `${key}=${val}`);
    }
  }

  const dockerArgs: string[] = [
    'run',
    '-i',
    '--rm',
    '--init',
    '--pull=never',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--user=10001:10001',
    '--tmpfs=/tmp:rw,noexec,nosuid,size=64m',
    '--memory',
    `${req.memory_mb}m`,
    '--cpus',
    String(req.cpus),
    '--pids-limit',
    String(req.pids_limit),
    '-v',
    hostWorkspaceBind,
    '-w',
    '/workspace',
    '--name',
    containerName,
    ...envFlags,
    req.image,
    ...req.command,
  ];

  return {
    request: req,
    containerName,
    dockerArgs,
  };
}
