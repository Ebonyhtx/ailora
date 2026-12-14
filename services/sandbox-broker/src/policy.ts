import { createHash, timingSafeEqual } from 'node:crypto';
import { posix } from 'node:path';
import {
  AiloraError,
  BrokerExecRequestSchema,
  DEFAULT_SANDBOX_IMAGE,
  type BrokerExecRequest,
} from '@ailora/protocol';

export { DEFAULT_SANDBOX_IMAGE };
export const MAX_SANDBOX_OUTPUT_BYTES = 512 * 1024;
export const MAX_CONCURRENT_SANDBOX_JOBS = 2;
export const BROWSER_IDLE_REAP_MS = 5 * 60 * 1000;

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
 * Validates and builds immutable, privilege-dropped Docker CLI flags for untrusted execution.
 */
export function buildHardenedDockerArgs(
  rawRequest: BrokerExecRequest,
  options: {
    readonly dataHostDir: string;
    readonly allowedImages: readonly string[];
  },
): {
  readonly request: BrokerExecRequest;
  readonly containerName: string;
  readonly dockerArgs: readonly string[];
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
  const hostWorkspaceBind = `${hostDirClean}/${normalizedSubdir}:/workspace:rw`;
  const containerName = `ailora-sbx-${req.job_id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const envFlags: string[] = [];
  for (const key of Object.keys(req.env_safe).sort()) {
    const val = req.env_safe[key];
    if (val !== undefined) {
      envFlags.push('-e', `${key}=${val}`);
    }
  }

  const dockerArgs: string[] = [
    'run',
    ...(req.stdin_text !== undefined ? ['-i'] : []),
    '--rm',
    '--init',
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
