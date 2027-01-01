import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import {
  AiloraError,
  BrokerExecRequestSchema,
  BrokerJobStartRequestSchema,
  CLAUDE_PLUGIN_MANIFEST_REL_PATH,
  DEFAULT_SANDBOX_IMAGE,
  SANDBOX_APPROVAL_TOKEN_MAX_TTL_MS,
  SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR,
  SANDBOX_PROFILE_PRESETS,
  SANDBOX_SKILLS_ENV_VAR,
  SANDBOX_SKILLS_MOUNT_ROOT,
  isEgressEligibleHostname,
  normalizeEgressHostname,
  resolveBrokerExecRequest,
  resolveBrokerJobStartRequest,
  type BrokerExecRequest,
  type BrokerJobStartRequest,
  type ResolvedBrokerExecRequest,
  type ResolvedBrokerJobStartRequest,
  type SandboxProfile,
} from '@ailora/protocol';

export { DEFAULT_SANDBOX_IMAGE };

/**
 * Deterministic Docker container name for persistent jobs. Shared with the runtime so a job
 * record can be registered before any await (closing the start/terminate race) while Docker
 * args are still resolved later with the per-job egress proxy URL.
 */
export function persistentJobContainerName(jobId: string): string {
  return `ailora-job-${jobId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

export const MAX_SANDBOX_OUTPUT_BYTES = 512 * 1024;
export const MAX_CONCURRENT_SANDBOX_JOBS = 2;
export const MAX_CONCURRENT_PERSISTENT_SANDBOX_JOBS = 4;
export const MAX_CONCURRENT_BUILD_JOBS = 1;
export const BROWSER_IDLE_REAP_MS = 5 * 60 * 1000;
export const PERSISTENT_JOB_EXPIRED_RETENTION_MS = 60 * 1000;
export const DEFAULT_EVIDENCE_QUOTA_MB = 64;
export const SANDBOX_UID = 10001;
export const SANDBOX_GID = 10001;

/**
 * Uses the broker/core primary gid as the sandbox primary gid on POSIX hosts so files created
 * in shared workspaces inherit the host group (0660/0770); falls back to 10001 when unavailable.
 */
export function resolveSandboxPrimaryGid(brokerGid: number | undefined): number {
  return brokerGid !== undefined && Number.isInteger(brokerGid) && brokerGid > 0
    ? brokerGid
    : SANDBOX_GID;
}

const APPROVAL_TOKEN_HEX_PATTERN = /^[0-9a-f]{64}$/;
const RESERVED_PROXY_ENV_KEYS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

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
 * Parses and validates a controlled package registry mirror URL. The URL must be a
 * credential-free http(s) origin that the hardened egress proxy can actually reach:
 * DNS-eligible hostname (no IP literals / localhost / `.local` / `.internal` / `.home.arpa`)
 * and a real port. Empty values are a distinct configuration error from malformed URLs so
 * startup/health can explain the missing setting (ADR-0066/ADR-0086).
 */
function parseEligiblePackageRegistryUrl(raw: string | undefined): URL | null {
  if (!raw || raw.trim().length === 0) return null;
  try {
    const trimmed = raw.trim();
    if (trimmed.includes('?') || trimmed.includes('#')) return null;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const host = normalizeEgressHostname(parsed.hostname);
    if (!isEgressEligibleHostname(host)) return null;
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'http:'
        ? 80
        : 443;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isValidPackageRegistryUrl(raw: string | undefined): boolean {
  return parseEligiblePackageRegistryUrl(raw) !== null;
}

export function validatePackageRegistryUrl(raw: string | undefined): string {
  if (!raw || raw.trim().length === 0) {
    throw new AiloraError(
      'ERR_SANDBOX_PACKAGE_REGISTRY_MISSING',
      'Package network profile requires AILORA_SANDBOX_PACKAGE_REGISTRY to be configured',
    );
  }
  const parsed = parseEligiblePackageRegistryUrl(raw);
  if (!parsed) {
    throw new AiloraError(
      'ERR_SANDBOX_PACKAGE_REGISTRY_INVALID',
      'Package registry must be a credential-free http(s) URL with an egress-eligible hostname, valid port, and no query or fragment',
    );
  }
  return parsed.toString();
}

export function parseBuildEgressAllowlist(raw: string | undefined): readonly string[] | null {
  if (!raw || raw.trim().length === 0) return ['*'];
  const entries = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  if (entries.length === 0 || entries.length > 64) return null;
  const normalized: string[] = [];
  for (const entry of entries) {
    if (entry === '*') {
      if (!normalized.includes('*')) normalized.push('*');
      continue;
    }
    const wildcard = entry.startsWith('*.');
    const hostCandidate = normalizeEgressHostname(wildcard ? entry.slice(2) : entry);
    if (!isEgressEligibleHostname(hostCandidate)) return null;
    const finalEntry = wildcard ? `*.${hostCandidate}` : hostCandidate;
    if (!normalized.includes(finalEntry)) normalized.push(finalEntry);
  }
  return normalized;
}

export function parseBuildEgressPorts(raw: string | undefined): readonly number[] | null {
  if (!raw || raw.trim().length === 0) return [80, 443];
  const tokens = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (tokens.length === 0 || tokens.length > 8) return null;
  const ports: number[] = [];
  for (const token of tokens) {
    if (!/^\d{1,5}$/.test(token)) return null;
    const port = Number.parseInt(token, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (!ports.includes(port)) ports.push(port);
  }
  return ports;
}

export interface NetworkProfilePreflightInput {
  readonly networkProfile: 'none' | 'build' | 'package' | 'egress';
  readonly packageCache?: boolean | undefined;
  readonly egressAllowlist?: readonly string[] | undefined;
  readonly allowBuildNetwork?: boolean | undefined;
  readonly buildEgressAllowlist?: readonly string[] | undefined;
  readonly buildEgressPorts?: readonly number[] | undefined;
  readonly allowPackageNetwork: boolean;
  readonly packageRegistryUrl?: string | undefined;
  readonly packageCacheHostDir?: string | undefined;
}

export interface NetworkProfilePreflightResult {
  readonly allowlist: readonly string[];
  readonly allowedPorts?: readonly number[] | undefined;
  readonly packageRegistryUrl?: string | undefined;
}

/**
 * Single ordered network-profile preflight (ADR-0086/ADR-0088): runs before egress token issuance
 * and Docker arg assembly so a disabled build/package network is never masked by egress-proxy
 * unavailability or downstream errors.
 */
function normalizeAllowlistRule(rule: string): string {
  return rule.trim().toLowerCase().replace(/\.+$/, '');
}

/**
 * Computes the exact hostname intersection of two egress allowlists containing `*`,
 * `*.suffix`, or exact hostnames so per-job skill `egress_allowlist` strictly narrows
 * (and can never widen) operator `AILORA_SANDBOX_BUILD_EGRESS_ALLOWLIST` policy (ADR-0088).
 */
export function intersectEgressAllowlists(
  operatorAllowlist: readonly string[],
  requestedAllowlist: readonly string[],
): string[] {
  const ops = operatorAllowlist.map(normalizeAllowlistRule).filter(Boolean);
  const reqs = requestedAllowlist.map(normalizeAllowlistRule).filter(Boolean);
  const out = new Set<string>();

  for (const op of ops) {
    for (const req of reqs) {
      if (op === '*') {
        out.add(req);
        continue;
      }
      if (req === '*') {
        out.add(op);
        continue;
      }
      const opWildcard = op.startsWith('*.');
      const reqWildcard = req.startsWith('*.');
      if (!opWildcard && !reqWildcard) {
        if (op === req) out.add(op);
        continue;
      }
      if (!opWildcard && reqWildcard) {
        const suffix = req.slice(2);
        if (op.length > suffix.length + 1 && op.endsWith(`.${suffix}`)) {
          out.add(op);
        }
        continue;
      }
      if (opWildcard && !reqWildcard) {
        const suffix = op.slice(2);
        if (req.length > suffix.length + 1 && req.endsWith(`.${suffix}`)) {
          out.add(req);
        }
        continue;
      }
      const opSuffix = op.slice(2);
      const reqSuffix = req.slice(2);
      if (opSuffix === reqSuffix) {
        out.add(op);
      } else if (opSuffix.endsWith(`.${reqSuffix}`)) {
        out.add(op);
      } else if (reqSuffix.endsWith(`.${opSuffix}`)) {
        out.add(req);
      }
    }
  }
  return [...out];
}

export function preflightNetworkProfile(
  input: NetworkProfilePreflightInput,
): NetworkProfilePreflightResult {
  let allowlist: string[] = [];
  let allowedPorts: number[] | undefined;
  let packageRegistryUrl: string | undefined;

  if (input.networkProfile === 'build') {
    if (input.allowBuildNetwork !== true) {
      throw new AiloraError(
        'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
        'Build network profile is disabled by broker configuration',
      );
    }
    const configuredAllowlist =
      input.buildEgressAllowlist && input.buildEgressAllowlist.length > 0
        ? [...input.buildEgressAllowlist]
        : ['*'];
    if (input.egressAllowlist && input.egressAllowlist.length > 0) {
      allowlist = intersectEgressAllowlists(configuredAllowlist, input.egressAllowlist);
      if (allowlist.length === 0) {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          'Requested egress_allowlist has an empty intersection with broker build egress allowlist',
          { httpStatus: 403 },
        );
      }
    } else {
      allowlist = configuredAllowlist;
    }
    allowedPorts =
      input.buildEgressPorts && input.buildEgressPorts.length > 0
        ? [...input.buildEgressPorts]
        : [80, 443];
  } else if (input.networkProfile === 'package') {
    if (input.allowPackageNetwork !== true) {
      throw new AiloraError(
        'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
        'Package network profile is disabled by broker configuration',
      );
    }
    packageRegistryUrl = validatePackageRegistryUrl(input.packageRegistryUrl);
    const parsed = new URL(packageRegistryUrl);
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'http:'
        ? 80
        : 443;
    allowlist = [host];
    allowedPorts = [port];
  } else if (input.networkProfile === 'egress') {
    allowlist = [...(input.egressAllowlist ?? [])];
    if (allowlist.length === 0) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'network_profile "egress" requires a non-empty egress_allowlist',
      );
    }
  }

  if (input.packageCache === true) {
    if (!input.packageCacheHostDir || input.packageCacheHostDir.trim().length === 0) {
      throw new AiloraError(
        'ERR_SANDBOX_PACKAGE_CACHE_MISSING',
        'Package cache volume is not configured on this broker',
      );
    }
  }

  return {
    allowlist,
    ...(allowedPorts ? { allowedPorts } : {}),
    ...(packageRegistryUrl ? { packageRegistryUrl } : {}),
  };
}

const MAX_DIRECTORY_BYTES_ENTRIES = 20_000;
const MAX_DIRECTORY_BYTES_DEPTH = 256;

export function directoryBytes(dir: string): number {
  let rootStat;
  try {
    rootStat = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    return Number.POSITIVE_INFINITY;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return Number.POSITIVE_INFINITY;
  }
  let total = 0;
  let visitedEntries = 0;
  const stack: Array<{ readonly dir: string; readonly depth: number }> = [{ dir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > MAX_DIRECTORY_BYTES_DEPTH) return Number.POSITIVE_INFINITY;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return Number.POSITIVE_INFINITY;
    }
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > MAX_DIRECTORY_BYTES_ENTRIES) return Number.POSITIVE_INFINITY;
      const abs = join(current.dir, entry.name);
      let st;
      try {
        st = lstatSync(abs);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return Number.POSITIVE_INFINITY;
      }
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) {
        return Number.POSITIVE_INFINITY;
      }
      if (st.isDirectory()) {
        stack.push({ dir: abs, depth: current.depth + 1 });
      } else {
        total += st.size;
      }
    }
  }
  return total;
}

/**
 * Sandbox-writable directories (evidence, plugin data) are bind-mounted read-write, so the
 * sandbox can plant symlinks inside them. Never follow or skip those links on the host: any
 * symlink or special file makes the directory unsafe for host-side reads/writes or mounts.
 */
export function directorySafetyViolation(dir: string, label = 'Sandbox directory'): string | null {
  let rootStat;
  try {
    rootStat = lstatSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    return `${label} could not be inspected safely`;
  }
  if (rootStat.isSymbolicLink()) {
    return `${label} cannot be or traverse a symbolic link`;
  }
  if (!rootStat.isDirectory()) {
    return `${label} must be a directory`;
  }
  let visitedEntries = 0;
  const stack: Array<{ readonly dir: string; readonly depth: number }> = [{ dir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > MAX_DIRECTORY_BYTES_DEPTH) {
      return `${label} exceeds the safe directory depth`;
    }
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return `${label} could not be inspected safely`;
    }
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > MAX_DIRECTORY_BYTES_ENTRIES) {
        return `${label} exceeds the safe entry limit`;
      }
      const abs = join(current.dir, entry.name);
      const rel = relative(dir, abs).split(sep).join('/');
      let st;
      try {
        st = lstatSync(abs);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return `${label} could not be inspected safely`;
      }
      if (st.isSymbolicLink()) {
        return `${label} contains a symbolic link at "${rel}"`;
      }
      if (st.isDirectory()) {
        stack.push({ dir: abs, depth: current.depth + 1 });
      } else if (!st.isFile()) {
        return `${label} contains an unsupported special file at "${rel}"`;
      }
    }
  }
  return null;
}

export function assertDirectorySafe(dir: string, label = 'Sandbox directory'): void {
  const violation = directorySafetyViolation(dir, label);
  if (violation) {
    throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', violation);
  }
}

/** Returns sorted relative file descriptors; rejects symlinks/special files in read-only artifacts. */
function buildDirectoryManifest(dir: string): string {
  const rows: string[] = [];
  const walk = (current: string, relPrefix: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const abs = join(current, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Artifact snapshot contains a symbolic link at "${rel}"`,
        );
      }
      if (st.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!st.isFile()) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Artifact snapshot contains an unsupported special file at "${rel}"`,
        );
      }
      const digest = createHash('sha256').update(readFileSync(abs)).digest('hex');
      rows.push(`${rel}\0${st.size}\0${digest}\n`);
    }
  };
  walk(dir, '');
  return createHash('sha256').update(rows.join(''), 'utf8').digest('hex');
}

export function artifactManifestSha256(dir: string): string {
  return buildDirectoryManifest(dir);
}

function mapResolvedToHost(
  realContainerRoot: string,
  hostDirClean: string,
  resolvedPath: string,
): string {
  if (resolvedPath === realContainerRoot) return hostDirClean;
  if (!resolvedPath.startsWith(realContainerRoot + sep)) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      'Resolved sandbox mount path escapes the data root',
    );
  }
  const relPath = relative(realContainerRoot, resolvedPath);
  // Preserve POSIX host paths verbatim when a container-local tree maps onto a POSIX host root;
  // path.join on Windows would rewrite '/' into '\'.
  if (hostDirClean.startsWith('/')) {
    return posix.join(hostDirClean, relPath.split(sep).join('/'));
  }
  return join(hostDirClean, relPath);
}

/**
 * Prepares a broker-owned writable directory with least-privilege modes (no world-writable
 * 0777). The sandbox runs as uid 10001 and is granted the broker's primary gid via
 * `--group-add`, so dirs owned by the broker with 0770 remain writable inside the sandbox while
 * staying unreadable to unrelated host users. On Windows Docker Desktop bind ownership is mapped
 * by the engine.
 */
export function prepareSandboxWritableDir(dirPath: string): void {
  const created: string[] = [];
  let cursor = resolve(dirPath);
  while (!existsSync(cursor)) {
    created.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  mkdirSync(dirPath, { recursive: true });
  if (process.platform === 'win32') return;
  const targets = [...created.reverse(), dirPath];
  const seen = new Set<string>();
  for (const target of targets) {
    const key = resolve(target);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const st = statSync(target);
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        chownSync(target, SANDBOX_UID, SANDBOX_GID);
        chmodSync(target, 0o750);
        continue;
      }
      // Prefer shared group if the broker process can assign group records.
      try {
        if (typeof process.getuid === 'function' && st.uid === process.getuid()) {
          chownSync(target, st.uid, SANDBOX_GID);
        }
      } catch {
        // Group handoff is deployment-specific; fall through to broker-owned group mode.
      }
      chmodSync(target, 0o770);
    } catch {
      // Best-effort; Docker bind mounts on Windows do not expose POSIX modes.
    }
  }
}

interface ContainedDirResult {
  readonly localDir: string;
  readonly hostDir: string;
}

function assertSafeRelativeMountPath(relPath: string, label: string): string[] {
  if (
    relPath.length === 0 ||
    relPath.startsWith('/') ||
    relPath.includes('\\') ||
    relPath.includes('\0')
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `${label} mount path "${relPath}" is invalid`,
    );
  }
  const segments = relPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `${label} mount path "${relPath}" is invalid`,
    );
  }
  return segments;
}

/**
 * Walks every existing component with lstat (never following symlinks) so dangling symlinks
 * cannot hide behind existsSync's false result and be handed to Docker as a bind source.
 */
function inspectContainedDirPath(
  containerRoot: string,
  relPath: string,
  label: string,
): { readonly exists: boolean; readonly localPath: string } {
  const segments = assertSafeRelativeMountPath(relPath, label);
  let current = containerRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let st;
    try {
      st = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { exists: false, localPath: join(containerRoot, relPath) };
      }
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `${label} mount "${relPath}" could not be inspected safely`,
      );
    }
    if (st.isSymbolicLink()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `${label} mount "${relPath}" cannot be or traverse a symbolic link`,
      );
    }
    if (!st.isDirectory()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `${label} mount "${relPath}" must be a directory`,
      );
    }
  }
  return { exists: true, localPath: join(containerRoot, relPath) };
}

function resolveContainedMountDir(input: {
  readonly containerRoot: string;
  readonly realContainerRoot: string;
  readonly hostRoot: string;
  readonly relPath: string;
  readonly mustExist: boolean;
  readonly create: boolean;
  readonly label: string;
}): ContainedDirResult {
  const inspected = inspectContainedDirPath(input.containerRoot, input.relPath, input.label);
  if (inspected.exists) {
    const realPath = realpathSync(inspected.localPath);
    if (
      realPath !== input.realContainerRoot &&
      !realPath.startsWith(input.realContainerRoot + sep)
    ) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `${input.label} mount "${input.relPath}" escapes the data root`,
      );
    }
    if (!statSync(realPath).isDirectory()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `${input.label} mount "${input.relPath}" must be a directory`,
      );
    }
    return {
      localDir: realPath,
      hostDir: mapResolvedToHost(input.realContainerRoot, input.hostRoot, realPath),
    };
  }
  if (input.mustExist) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `${input.label} snapshot "${input.relPath}" is not present on the broker host`,
    );
  }
  if (!input.create) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `${input.label} mount "${input.relPath}" is not present on the broker host`,
    );
  }
  try {
    prepareSandboxWritableDir(inspected.localPath);
  } catch {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `${input.label} mount "${input.relPath}" could not be created safely`,
    );
  }
  const created = inspectContainedDirPath(input.containerRoot, input.relPath, input.label);
  if (!created.exists) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `${input.label} mount "${input.relPath}" could not be prepared on the broker host`,
    );
  }
  const realPath = realpathSync(created.localPath);
  if (realPath !== input.realContainerRoot && !realPath.startsWith(input.realContainerRoot + sep)) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `${input.label} mount "${input.relPath}" escapes the data root`,
    );
  }
  if (!statSync(realPath).isDirectory()) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `${input.label} mount "${input.relPath}" must be a directory`,
    );
  }
  return {
    localDir: realPath,
    hostDir: mapResolvedToHost(input.realContainerRoot, input.hostRoot, realPath),
  };
}

function assertProfileCaps(input: {
  readonly profile: SandboxProfile | undefined;
  readonly memory_mb: number;
  readonly cpus: number;
  readonly pids_limit: number;
  readonly scratch_mb: number;
  readonly timeout_ms: number;
  readonly timeoutLabel: string;
}): void {
  const exceeds = (message: string): never => {
    throw new AiloraError('ERR_VALIDATION', message);
  };
  if (input.profile) {
    const preset = SANDBOX_PROFILE_PRESETS[input.profile];
    if (input.memory_mb > preset.memory_mb) {
      exceeds(`memory_mb ${input.memory_mb} exceeds sandbox_profile "${input.profile}" cap`);
    }
    if (input.cpus > preset.cpus) {
      exceeds(`cpus ${input.cpus} exceeds sandbox_profile "${input.profile}" cap`);
    }
    if (input.pids_limit > preset.pids_limit) {
      exceeds(`pids_limit ${input.pids_limit} exceeds sandbox_profile "${input.profile}" cap`);
    }
    if (input.scratch_mb > preset.scratch_mb) {
      exceeds(`scratch_mb ${input.scratch_mb} exceeds sandbox_profile "${input.profile}" cap`);
    }
    if (input.timeout_ms > preset.timeout_ms) {
      exceeds(
        `${input.timeoutLabel} ${input.timeout_ms} exceeds sandbox_profile "${input.profile}" cap`,
      );
    }
    return;
  }
  // Legacy requests without a profile retain the historical upper bounds.
  if (input.memory_mb > 1024) {
    exceeds('memory_mb exceeds the legacy 1024 MB cap without sandbox_profile');
  }
  if (input.cpus > 2) {
    exceeds('cpus exceeds the legacy 2 CPU cap without sandbox_profile');
  }
  if (input.pids_limit > 256) {
    exceeds('pids_limit exceeds the legacy 256 PID cap without sandbox_profile');
  }
  if (input.scratch_mb > 1024) {
    exceeds('scratch_mb exceeds the 1024 MB cap without sandbox_profile');
  }
}

export interface SandboxPolicyOptions {
  readonly dataHostDir: string;
  /** Container-local view of the same data tree (defaults to dataHostDir outside compose). */
  readonly dataContainerDir?: string | undefined;
  readonly allowedImages: readonly string[];
  readonly allowBuildNetwork?: boolean | undefined;
  readonly cacheHostDir?: string | undefined;
  readonly cacheBindHostDir?: string | undefined;
  readonly allowPackageNetwork?: boolean | undefined;
  readonly packageCacheHostDir?: string | undefined;
  /** Host path Docker daemon resolves for the package cache bind (defaults to the local dir). */
  readonly packageCacheBindHostDir?: string | undefined;
  readonly packageRegistryUrl?: string | undefined;
  /** Legacy ADR-0086 controlled registry preserved into generic build jobs on upgrade. */
  readonly buildPackageRegistryUrl?: string | undefined;
  /** Singleton internal network jobs attach to for build/package/egress profiles. */
  readonly egressNetworkName?: string | undefined;
  /** Per-job proxy URL (includes one-time credentials) when network_profile is build/package/egress. */
  readonly egressProxyUrl?: string | undefined;
  /** Evidence directory quota in MB (default 64, range 1..512). */
  readonly evidenceQuotaMb?: number | undefined;
}

export interface BuiltExecContainer {
  readonly request: ResolvedBrokerExecRequest;
  readonly containerName: string;
  readonly dockerArgs: readonly string[];
  readonly pluginDataGuard?: { readonly localDir: string; readonly quotaBytes: number } | undefined;
  readonly evidenceGuard?: { readonly localDir: string; readonly quotaBytes: number } | undefined;
  readonly artifactGuard?:
    { readonly localDir: string; readonly manifestSha256: string } | undefined;
}

export interface BuiltPersistentContainer {
  readonly request: ResolvedBrokerJobStartRequest;
  readonly containerName: string;
  readonly dockerArgs: readonly string[];
  readonly pluginDataGuard?: { readonly localDir: string; readonly quotaBytes: number } | undefined;
  readonly evidenceGuard?: { readonly localDir: string; readonly quotaBytes: number } | undefined;
  readonly artifactGuard?:
    { readonly localDir: string; readonly manifestSha256: string } | undefined;
}

interface DockerSpecOptions {
  readonly dataHostDir: string;
  readonly dataContainerDir?: string | undefined;
  readonly allowedImages: readonly string[];
  readonly allowBuildNetwork?: boolean | undefined;
  readonly cacheHostDir?: string | undefined;
  readonly cacheBindHostDir?: string | undefined;
  readonly allowPackageNetwork?: boolean | undefined;
  readonly packageCacheHostDir?: string | undefined;
  readonly packageCacheBindHostDir?: string | undefined;
  readonly packageRegistryUrl?: string | undefined;
  /** Legacy ADR-0086 controlled registry preserved into generic build jobs on upgrade. */
  readonly buildPackageRegistryUrl?: string | undefined;
  readonly egressNetworkName?: string | undefined;
  readonly egressProxyUrl?: string | undefined;
  readonly evidenceQuotaMb?: number | undefined;
}

function buildSandboxContainerSpec(
  req: ResolvedBrokerExecRequest | ResolvedBrokerJobStartRequest,
  options: DockerSpecOptions,
  kind: 'exec' | 'persistent',
): BuiltExecContainer | BuiltPersistentContainer {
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

  const isCleanRoom = req.clean_room === true;
  if (isCleanRoom) {
    if (req.network_profile !== 'none') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'clean_room sandbox requests require network_profile "none"',
      );
    }
    if ((req.egress_allowlist?.length ?? 0) > 0) {
      throw new AiloraError('ERR_VALIDATION', 'clean_room sandbox requests cannot use egress');
    }
    if (req.package_cache === true) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'clean_room sandbox requests cannot use package_cache',
      );
    }
    if (req.plugin_mount) {
      throw new AiloraError('ERR_VALIDATION', 'clean_room sandbox requests cannot mount plugins');
    }
    if (req.skill_mounts && req.skill_mounts.length > 0) {
      throw new AiloraError('ERR_VALIDATION', 'clean_room sandbox requests cannot mount skills');
    }
    if (!req.mounts.artifact_subdir) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'clean_room sandbox requests require an /artifact read-only mount',
      );
    }
  }

  const timeoutMs =
    kind === 'exec'
      ? (req as ResolvedBrokerExecRequest).timeout_ms
      : (req as ResolvedBrokerJobStartRequest).ttl_ms;
  assertProfileCaps({
    profile: req.sandbox_profile,
    memory_mb: req.memory_mb,
    cpus: req.cpus,
    pids_limit: req.pids_limit,
    scratch_mb: req.mounts.scratch_mb,
    timeout_ms: timeoutMs,
    timeoutLabel: kind === 'exec' ? 'timeout_ms' : 'ttl_ms',
  });

  const hostDirClean = options.dataHostDir.replace(/\/+$/, '') || '/var/lib/ailora';
  const containerDir =
    (options.dataContainerDir ?? options.dataHostDir).replace(/\/+$/, '') || '/var/lib/ailora';
  if (!existsSync(containerDir)) {
    mkdirSync(containerDir, { recursive: true });
  }
  const realContainerRoot = realpathSync(containerDir);

  const containerName =
    kind === 'exec'
      ? `ailora-sbx-${req.job_id.replace(/[^a-zA-Z0-9_-]/g, '')}`
      : persistentJobContainerName(req.job_id);

  const networkProfile = req.network_profile;
  const egressAllowlist = req.egress_allowlist ?? [];
  if (networkProfile === 'egress' && egressAllowlist.length === 0) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'network_profile "egress" requires a non-empty egress_allowlist',
    );
  }
  if (networkProfile !== 'egress' && networkProfile !== 'build' && egressAllowlist.length > 0) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'egress_allowlist is only permitted with network_profile "build" or "egress"',
    );
  }

  const envFlags: string[] = [];
  for (const key of Object.keys(req.env_safe).sort()) {
    const val = req.env_safe[key];
    if (val !== undefined) {
      envFlags.push('-e', `${key}=${val}`);
    }
  }

  const volumeFlags: string[] = [];
  let containerWorkdir = '/scratch';
  if (!isCleanRoom) {
    const workspace = resolveContainedMountDir({
      containerRoot: containerDir,
      realContainerRoot,
      hostRoot: hostDirClean,
      relPath: normalizedSubdir,
      mustExist: false,
      create: true,
      label: 'Workspace',
    });
    volumeFlags.push('-v', `${workspace.hostDir}:/workspace:rw`);
    containerWorkdir = '/workspace';

    // ADR-0088: persistent per-task writable & executable HOME sibling (`tasks/<run-id>-home`)
    // outside `/workspace` so user-space toolchains (`~/.local/bin`, `~/.cargo`, `~/.npmrc`,
    // `~/.gitconfig`, build helpers) survive across shell calls without hitting `/tmp` (64 MiB
    // noexec). Symlinks always fail closed; read-only fixtures without a pre-created `-home`
    // fall back to `/scratch/.ailora-home` (`exec`-enabled tmpfs).
    if (!req.plugin_mount) {
      const homeRel = `${normalizedSubdir}-home`;
      const inspectedHome = inspectContainedDirPath(containerDir, homeRel, 'Home');
      let mountedHome: ContainedDirResult | null = null;
      if (inspectedHome.exists) {
        mountedHome = resolveContainedMountDir({
          containerRoot: containerDir,
          realContainerRoot,
          hostRoot: hostDirClean,
          relPath: homeRel,
          mustExist: true,
          create: false,
          label: 'Home',
        });
      } else {
        try {
          mountedHome = resolveContainedMountDir({
            containerRoot: containerDir,
            realContainerRoot,
            hostRoot: hostDirClean,
            relPath: homeRel,
            mustExist: false,
            create: true,
            label: 'Home',
          });
        } catch {
          mountedHome = null;
        }
      }
      if (mountedHome) {
        volumeFlags.push('-v', `${mountedHome.hostDir}:/sandbox-home:rw`);
        if (req.env_safe['HOME'] === undefined) {
          envFlags.push('-e', 'HOME=/sandbox-home');
        }
        if (req.env_safe['PATH'] === undefined) {
          envFlags.push(
            '-e',
            'PATH=/sandbox-home/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          );
        }
      } else if (req.env_safe['HOME'] === undefined) {
        envFlags.push('-e', 'HOME=/scratch/.ailora-home');
      }
    }
  }

  // /artifact — read-only snapshot with pre/post manifest verification.
  let artifactGuard: BuiltExecContainer['artifactGuard'];
  if (req.mounts.artifact_subdir) {
    const artifact = resolveContainedMountDir({
      containerRoot: containerDir,
      realContainerRoot,
      hostRoot: hostDirClean,
      relPath: req.mounts.artifact_subdir,
      mustExist: true,
      create: false,
      label: 'Artifact',
    });
    const manifestSha256 = buildDirectoryManifest(artifact.localDir);
    artifactGuard = { localDir: artifact.localDir, manifestSha256 };
    volumeFlags.push('-v', `${artifact.hostDir}:/artifact:ro`);
    envFlags.push('-e', 'AILORA_ARTIFACT_DIR=/artifact');
  }

  // /scratch — tmpfs hard quota, no noexec (esbuild/Vite need exec).
  const scratchMb = req.mounts.scratch_mb;
  const scratchFlag = `--tmpfs=/scratch:rw,nosuid,nodev,exec,size=${scratchMb}m,mode=1777`;

  // /evidence — persistent sibling directory outside the sandbox-writable workspace tree,
  // with broker-side quota guard. Keeping it outside /workspace removes the mount-source
  // TOCTOU where a sandbox job could swap its own evidence directory for a symlink.
  const evidenceRel = req.mounts.evidence_subdir ?? `${normalizedSubdir}-evidence`;
  if (
    req.mounts.evidence_subdir !== undefined &&
    evidenceRel !== `${normalizedSubdir}-evidence` &&
    evidenceRel !== `tasks/${req.run_id}-evidence`
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Evidence mount "${evidenceRel}" must match the request workspace or run evidence path`,
    );
  }
  const evidence = resolveContainedMountDir({
    containerRoot: containerDir,
    realContainerRoot,
    hostRoot: hostDirClean,
    relPath: evidenceRel,
    mustExist: false,
    create: true,
    label: 'Evidence',
  });
  const evidenceQuotaMb = Math.min(
    512,
    Math.max(1, Math.trunc(options.evidenceQuotaMb ?? DEFAULT_EVIDENCE_QUOTA_MB)),
  );
  const evidenceGuard = {
    localDir: evidence.localDir,
    quotaBytes: evidenceQuotaMb * 1024 * 1024,
  };
  volumeFlags.push('-v', `${evidence.hostDir}:/evidence:rw`);
  envFlags.push('-e', 'AILORA_EVIDENCE_DIR=/evidence');

  let pluginDataGuard: BuiltExecContainer['pluginDataGuard'];
  if (req.plugin_mount) {
    if (req.network_profile === 'package' || req.network_profile === 'build') {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        'Plugin stdio execution cannot use the build or package network profile',
      );
    }
    const pluginName = req.plugin_mount.name;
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
    const hostPluginRoot = mapResolvedToHost(realContainerRoot, hostDirClean, realPluginRoot);

    const localPluginData = join(containerDir, 'workspace', 'plugin-data', pluginName);
    prepareSandboxWritableDir(localPluginData);
    const realDataRoot = realpathSync(localPluginData);
    const localPluginDataBase = join(containerDir, 'workspace', 'plugin-data');
    if (!existsSync(localPluginDataBase)) {
      mkdirSync(localPluginDataBase, { recursive: true });
    }
    const realDataBase = realpathSync(localPluginDataBase);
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
    pluginDataGuard = { localDir: realDataRoot, quotaBytes };
    const hostPluginData = mapResolvedToHost(realContainerRoot, hostDirClean, realDataRoot);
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
      `${SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR}=/plugin-root`,
      '-e',
      'AILORA_PLUGIN_DATA=/plugin-data',
      '-e',
      `AILORA_PLUGIN_DATA_QUOTA_MB=${quotaMb}`,
    );
    containerWorkdir = `/plugin-root${req.plugin_mount.cwd ? `/${req.plugin_mount.cwd.replace(/\\/g, '/')}` : ''}`;
  }

  // ADR-0122: Cross-run persistent read-only skill asset mounts under `/skills/<mount_name>:ro`.
  if (req.skill_mounts && req.skill_mounts.length > 0) {
    const pluginsMount = resolveContainedMountDir({
      containerRoot: containerDir,
      realContainerRoot,
      hostRoot: hostDirClean,
      relPath: 'workspace/plugins',
      mustExist: true,
      create: false,
      label: 'Plugins',
    });
    const realPluginsRoot = realpathSync(pluginsMount.localDir);
    const seenMountNames = new Set<string>();
    let claudePluginRootHostDir: string | undefined;
    for (const mount of req.skill_mounts) {
      const mountName = mount.mount_name ?? mount.skill_key;
      if (!/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(mountName) || mountName.includes('..')) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Invalid skill mount name "${mountName}"`,
        );
      }
      if (seenMountNames.has(mountName)) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Duplicate skill mount name "${mountName}"`,
        );
      }
      const pluginDir = resolveContainedMountDir({
        containerRoot: containerDir,
        realContainerRoot,
        hostRoot: hostDirClean,
        relPath: `workspace/plugins/${mount.plugin_name}`,
        mustExist: true,
        create: false,
        label: `Skill plugin "${mount.plugin_name}"`,
      });
      const realPluginDir = realpathSync(pluginDir.localDir);
      if (realPluginDir !== realPluginsRoot && !realPluginDir.startsWith(realPluginsRoot + sep)) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Skill plugin "${mount.plugin_name}" escapes the plugins root`,
        );
      }
      let resolvedSkillDir: ContainedDirResult | null = null;
      const nestedRel = `workspace/plugins/${mount.plugin_name}/skills/${mount.skill_key}`;
      const nestedCheck = inspectContainedDirPath(
        containerDir,
        nestedRel,
        `Skill "${mount.plugin_name}/${mount.skill_key}"`,
      );
      if (nestedCheck.exists) {
        resolvedSkillDir = resolveContainedMountDir({
          containerRoot: containerDir,
          realContainerRoot,
          hostRoot: hostDirClean,
          relPath: nestedRel,
          mustExist: true,
          create: false,
          label: `Skill "${mount.plugin_name}/${mount.skill_key}"`,
        });
      } else {
        const rootSkillMd = join(realPluginDir, 'SKILL.md');
        if (existsSync(rootSkillMd)) {
          const mdStat = lstatSync(rootSkillMd);
          if (mdStat.isSymbolicLink() || !mdStat.isFile()) {
            throw new AiloraError(
              'ERR_SANDBOX_PATH_VIOLATION',
              `Skill "${mount.plugin_name}" SKILL.md cannot be a symlink`,
            );
          }
          resolvedSkillDir = pluginDir;
        }
      }
      if (!resolvedSkillDir) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Skill "${mount.plugin_name}/${mount.skill_key}" is not mounted on the broker host`,
        );
      }
      const realSkillDir = realpathSync(resolvedSkillDir.localDir);
      if (realSkillDir !== realPluginsRoot && !realSkillDir.startsWith(realPluginsRoot + sep)) {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Skill "${mount.plugin_name}/${mount.skill_key}" escapes the plugins root`,
        );
      }
      assertDirectorySafe(realSkillDir, `Skill "${mount.plugin_name}/${mount.skill_key}"`);
      // ADR-0124 WS2: Align Docker broker with LocalWorkspaceExecClient — when the first mounted
      // skill belongs to a `.claude-plugin/plugin.json` package and no explicit `plugin_mount` is
      // attached, mount that plugin's root directory read-only at `/plugin-root:ro` and inject
      // `CLAUDE_PLUGIN_ROOT=/plugin-root` after strict containment & symlink checks.
      if (!req.plugin_mount && !claudePluginRootHostDir) {
        const claudeMetaDir = join(realPluginDir, '.claude-plugin');
        let metaStat: ReturnType<typeof lstatSync> | null = null;
        try {
          metaStat = lstatSync(claudeMetaDir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new AiloraError(
              'ERR_SANDBOX_PATH_VIOLATION',
              `Claude plugin "${mount.plugin_name}" metadata could not be inspected safely`,
            );
          }
        }
        if (metaStat) {
          if (metaStat.isSymbolicLink() || !metaStat.isDirectory()) {
            throw new AiloraError(
              'ERR_SANDBOX_PATH_VIOLATION',
              `Claude plugin "${mount.plugin_name}" .claude-plugin cannot be a symlink`,
            );
          }
          const claudeManifestPath = join(realPluginDir, CLAUDE_PLUGIN_MANIFEST_REL_PATH);
          let manifestStat: ReturnType<typeof lstatSync> | null = null;
          try {
            manifestStat = lstatSync(claudeManifestPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw new AiloraError(
                'ERR_SANDBOX_PATH_VIOLATION',
                `Claude plugin "${mount.plugin_name}" manifest could not be inspected safely`,
              );
            }
          }
          if (manifestStat) {
            if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
              throw new AiloraError(
                'ERR_SANDBOX_PATH_VIOLATION',
                `Claude plugin "${mount.plugin_name}" manifest cannot be a symlink`,
              );
            }
            if (!realPluginDir.startsWith(realPluginsRoot + sep)) {
              throw new AiloraError(
                'ERR_SANDBOX_PATH_VIOLATION',
                `Claude plugin "${mount.plugin_name}" escapes the plugins root`,
              );
            }
            assertDirectorySafe(realPluginDir, `Claude plugin "${mount.plugin_name}"`);
            claudePluginRootHostDir = pluginDir.hostDir;
          }
        }
      }
      seenMountNames.add(mountName);
      volumeFlags.push(
        '-v',
        `${resolvedSkillDir.hostDir}:${SANDBOX_SKILLS_MOUNT_ROOT}/${mountName}:ro`,
      );
    }
    envFlags.push('-e', `${SANDBOX_SKILLS_ENV_VAR}=${SANDBOX_SKILLS_MOUNT_ROOT}`);
    if (claudePluginRootHostDir) {
      volumeFlags.push('-v', `${claudePluginRootHostDir}:/plugin-root:ro`);
      envFlags.push('-e', `${SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR}=/plugin-root`);
    }
  }

  const networkArgs: string[] = [];
  let packageRegistryUrl: string | undefined;
  let buildPackageRegistryUrl: string | undefined;
  if (req.network_profile === 'build') {
    if (options.allowBuildNetwork !== true) {
      throw new AiloraError(
        'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
        'Build network profile is disabled by broker configuration',
      );
    }
    if (options.buildPackageRegistryUrl) {
      buildPackageRegistryUrl = validatePackageRegistryUrl(options.buildPackageRegistryUrl);
    }
  } else if (req.network_profile === 'package') {
    if (options.allowPackageNetwork !== true) {
      throw new AiloraError(
        'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
        'Package network profile is disabled by broker configuration',
      );
    }
    packageRegistryUrl = validatePackageRegistryUrl(options.packageRegistryUrl);
  }

  const effectiveCacheHostDir = options.cacheHostDir ?? options.packageCacheHostDir;
  const effectiveCacheBindHostDir =
    options.cacheBindHostDir ?? options.packageCacheBindHostDir ?? effectiveCacheHostDir;
  if (req.package_cache === true || (req.network_profile === 'build' && effectiveCacheHostDir)) {
    if (!effectiveCacheHostDir) {
      throw new AiloraError(
        'ERR_SANDBOX_PACKAGE_CACHE_MISSING',
        'Package cache volume is not configured on this broker',
      );
    }
    const bindDir = effectiveCacheBindHostDir ?? effectiveCacheHostDir;
    try {
      mkdirSync(effectiveCacheHostDir, { recursive: true });
      if (req.network_profile === 'package' || req.network_profile === 'build') {
        prepareSandboxWritableDir(effectiveCacheHostDir);
      }
    } catch {
      // Cache directory creation is best-effort; jobs fail closed if bind is unavailable.
    }
    // Build/package jobs mount shared cache writable; evaluation/prewarmed reads mount read-only.
    const cacheMode =
      req.network_profile === 'package' || req.network_profile === 'build' ? 'rw' : 'ro';
    volumeFlags.push('-v', `${bindDir}:/cache:${cacheMode}`);
    if (req.network_profile === 'build') {
      if (req.env_safe['AILORA_CACHE_DIR'] === undefined) {
        envFlags.push('-e', 'AILORA_CACHE_DIR=/cache');
      }
      if (req.env_safe['XDG_CACHE_HOME'] === undefined) {
        envFlags.push('-e', 'XDG_CACHE_HOME=/cache/xdg');
      }
    } else {
      envFlags.push('-e', 'AILORA_PACKAGE_CACHE=/cache');
    }
  }

  if (req.network_profile === 'none') {
    networkArgs.push('--network=none');
  } else {
    if (!options.egressNetworkName || !options.egressProxyUrl) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Egress proxy is unavailable; package/egress network profile is fail-closed',
      );
    }
    if (!/^[a-zA-Z0-9_.-]+$/.test(options.egressNetworkName)) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid egress network name');
    }
    networkArgs.push(`--network=${options.egressNetworkName}`);
    const proxyUrl = options.egressProxyUrl;
    for (const key of Object.keys(req.env_safe)) {
      if (RESERVED_PROXY_ENV_KEYS.has(key)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `env_safe cannot override proxy variable "${key}" with a controlled network profile`,
        );
      }
    }
    envFlags.push(
      '-e',
      `HTTP_PROXY=${proxyUrl}`,
      '-e',
      `HTTPS_PROXY=${proxyUrl}`,
      '-e',
      `http_proxy=${proxyUrl}`,
      '-e',
      `https_proxy=${proxyUrl}`,
    );
  }

  if (req.network_profile === 'package' && packageRegistryUrl) {
    // ADR-0086: Node manager contract; all supported managers consume the same
    // npm-compatible controlled registry (npm/pnpm/bun honor NPM_CONFIG_REGISTRY,
    // yarn v1 honors YARN_REGISTRY).
    envFlags.push('-e', `AILORA_PACKAGE_REGISTRY=${packageRegistryUrl}`);
    envFlags.push('-e', `NPM_CONFIG_REGISTRY=${packageRegistryUrl}`);
    envFlags.push('-e', `YARN_REGISTRY=${packageRegistryUrl}`);
  }
  if (req.network_profile === 'build' && buildPackageRegistryUrl) {
    // ADR-0088 upgrade compatibility: a legacy controlled registry deployment maps to a
    // restricted host:port allowlist, so build jobs must target that registry by default.
    envFlags.push('-e', `AILORA_PACKAGE_REGISTRY=${buildPackageRegistryUrl}`);
    envFlags.push('-e', `NPM_CONFIG_REGISTRY=${buildPackageRegistryUrl}`);
    envFlags.push('-e', `YARN_REGISTRY=${buildPackageRegistryUrl}`);
  }

  const brokerGid = typeof process.getgid === 'function' ? process.getgid() : undefined;
  // Use the broker/core group as the sandbox primary gid so files created in shared
  // workspaces inherit the host group (0660/0770) instead of requiring world-writable modes.
  const sandboxPrimaryGid = resolveSandboxPrimaryGid(brokerGid);
  const keepStdinOpen =
    kind === 'persistent' || (req as ResolvedBrokerExecRequest).stdin_text !== undefined;
  const dockerArgs: string[] = [
    'run',
    ...(keepStdinOpen ? ['-i'] : []),
    '--rm',
    '--init',
    '--pull=never',
    ...networkArgs,
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--user=${SANDBOX_UID}:${sandboxPrimaryGid}`,
    ...(sandboxPrimaryGid !== SANDBOX_GID ? ['--group-add', String(SANDBOX_GID)] : []),
    '--tmpfs=/tmp:rw,noexec,nosuid,size=64m',
    scratchFlag,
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
    '--label',
    'ailora.role=sandbox-job',
    '--label',
    `ailora.job_id=${req.job_id}`,
    '--label',
    `ailora.run_id=${req.run_id}`,
    req.image,
    ...req.command,
  ];

  return {
    request: req,
    containerName,
    dockerArgs,
    ...(pluginDataGuard ? { pluginDataGuard } : {}),
    evidenceGuard,
    ...(artifactGuard ? { artifactGuard } : {}),
  } as BuiltExecContainer | BuiltPersistentContainer;
}

/**
 * Validates and builds immutable, privilege-dropped Docker CLI flags for untrusted execution.
 */
export function buildHardenedDockerArgs(
  rawRequest: BrokerExecRequest,
  options: SandboxPolicyOptions,
): BuiltExecContainer {
  const parsed = BrokerExecRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid sandbox job execution request', {
      details: { issues: parsed.error.issues },
    });
  }
  const resolved = resolveBrokerExecRequest(parsed.data);
  return buildSandboxContainerSpec(resolved, options, 'exec') as BuiltExecContainer;
}

/**
 * Validates and builds hardened Docker flags for a long-lived interactive sandbox container.
 * Uses the same mounts/profile/network/plugin/package assembly as one-shot exec jobs.
 */
export function buildHardenedPersistentDockerArgs(
  rawRequest: BrokerJobStartRequest,
  options: SandboxPolicyOptions,
): BuiltPersistentContainer {
  const parsed = BrokerJobStartRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid persistent sandbox job request', {
      details: { issues: parsed.error.issues },
    });
  }
  const resolved = resolveBrokerJobStartRequest(parsed.data);
  return buildSandboxContainerSpec(resolved, options, 'persistent') as BuiltPersistentContainer;
}
