/**
 * Minimal explicit allowlist of environment variables passed to host child processes
 * (`rg`, `git`) spawned on behalf of a worker. Never spread `process.env`: secrets such as
 * API keys, broker secrets, vault master keys, tokens, proxies and cloud credentials must
 * not leak into child processes or appear in crash/debug output.
 */
const CHILD_ENV_ALLOWLIST = new Set([
  // Cross-platform runtime basics
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SystemRoot',
  'SYSTEMROOT',
  'SystemDrive',
  'windir',
  'WINDIR',
  'ComSpec',
  'COMSPEC',
  'PATHEXT',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  // Locale / terminal / time
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
]);

const SENSITIVE_KEY_RE =
  /(KEY|TOKEN|SECRET|PASS|PASSWD|PASSWORD|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|DATABASE|MASTER|PROXY)/i;

export function buildWorkerChildEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    if (SENSITIVE_KEY_RE.test(key)) continue;
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}
