/**
 * Minimal explicit allowlists of environment variables passed to host child processes
 * (`rg`, `git`, local headless Chromium, direct MCP stdio servers). Never spread `process.env`:
 * secrets such as API keys, broker secrets, vault master keys, tokens, proxies, and cloud
 * credentials must never leak into child processes or appear in crash/debug output.
 */
const WORKER_CHILD_ENV_ALLOWLIST = new Set([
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

const BROWSER_EXTRA_ALLOWLIST = new Set([
  'FONTCONFIG_PATH',
  'XDG_RUNTIME_DIR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
]);

const SENSITIVE_KEY_RE =
  /(KEY|TOKEN|SECRET|PASS|PASSWD|PASSWORD|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|DATABASE|MASTER|PROXY)/i;

function filterChildEnv(
  source: NodeJS.ProcessEnv,
  allowlist: ReadonlySet<string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.platform === 'win32') {
    const allowedLower = new Map<string, string>();
    for (const key of allowlist) {
      if (key.startsWith('AILORA_') || SENSITIVE_KEY_RE.test(key)) continue;
      const lower = key.toLowerCase();
      if (!allowedLower.has(lower)) allowedLower.set(lower, key);
    }
    const seenLower = new Set<string>();
    for (const [rawKey, value] of Object.entries(source)) {
      if (value === undefined) continue;
      const lower = rawKey.toLowerCase();
      const canonical = allowedLower.get(lower);
      if (!canonical || seenLower.has(lower)) continue;
      seenLower.add(lower);
      env[canonical] = value;
    }
    return env;
  }
  for (const key of allowlist) {
    if (key.startsWith('AILORA_')) continue;
    if (SENSITIVE_KEY_RE.test(key)) continue;
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function buildWorkerChildEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return filterChildEnv(source, WORKER_CHILD_ENV_ALLOWLIST);
}

/**
 * Minimal sanitized environment for the on-demand local headless Chromium child process
 * (ADR-0092). Forwards OS/font/display basics while stripping all `AILORA_*` vars, API keys,
 * vault keys, tokens, and proxy credentials.
 */
export function buildBrowserChildEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return filterChildEnv(
    source,
    new Set([...WORKER_CHILD_ENV_ALLOWLIST, ...BROWSER_EXTRA_ALLOWLIST]),
  );
}
