/* global process */
/**
 * Builds the minimal environment for the Chromium child process. The sidecar itself receives
 * secrets such as `AILORA_BROWSER_CDP_TOKEN`; none of those may be inherited by Chromium.
 * Only an explicit allowlist of non-secret runtime variables is forwarded.
 */
const ALLOWED_KEYS = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'FONTCONFIG_PATH',
  'XDG_RUNTIME_DIR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
]);

const SECRET_KEY_PATTERN = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API[_-]?KEY|AUTH|PROXY)/i;

export function buildChromiumEnv(source = process.env) {
  const out = {};
  for (const key of ALLOWED_KEYS) {
    if (key.startsWith('AILORA_')) continue;
    if (SECRET_KEY_PATTERN.test(key)) continue;
    const value = source?.[key];
    if (typeof value === 'string' && value.length > 0) out[key] = value;
  }
  return out;
}
