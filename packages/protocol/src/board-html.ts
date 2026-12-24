/**
 * Single-source presentation constants for interactive micro-cards (ADR-0069). Boards always
 * render as a null-origin `<iframe sandbox="allow-scripts">`; `MICRO_CARD_CSP` is consumed by
 * both the web board bridge and the server browser smoke page so the rendering policy cannot
 * drift between preview and verification. Small inline `data:`/`blob:` images are allowed;
 * external resources, frames, and dynamic evaluation remain blocked.
 */
export const MICRO_CARD_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:;";

export const MICRO_CARD_SANDBOX = 'allow-scripts';

/**
 * Shared board HTML sanitization contract used by both the worker publisher and the
 * read-only deterministic acceptance catalog. Boards always render inside a null-origin
 * `<iframe sandbox="allow-scripts">`, so external script references and nested frames are
 * stripped before rendering and CSP-forbidden dynamic evaluation is detected statically.
 */
export function sanitizeBoardHtml(rawHtml: string): string {
  return rawHtml
    .replace(/<script\b[^>]*\bsrc\s*=[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .trim();
}

export function containsCspBlockedEval(html: string): boolean {
  return (
    /\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(/.test(html) ||
    /\bset(?:Timeout|Interval)\s*\(\s*['"`]/.test(html)
  );
}

/**
 * Single authoritative application delivery contract shared across the main Agent,
 * `delegate_worker`, self-handbook, worker runtime/skills, and clean-room verifier (ADR-0086).
 * Prompt text is projected from this contract so runtime isolation, build-time bundling,
 * and unavailable-dependency honesty cannot drift across surfaces.
 */
export const APP_DELIVERY_CONTRACT = {
  version: '2026-12-25.v1',
  runtime_csp: MICRO_CARD_CSP,
  runtime_sandbox: MICRO_CARD_SANDBOX,
  max_single_html_bytes: 1_048_576,
  web_fetch_max_chars: 50_000,
  delivery_forms: ['single_file_html', 'bundle_dir'] as const,
  forbids_external_cdn: true,
  forbids_runtime_network: true,
  allows_build_time_bundling: true,
} as const;

export function formatAppDeliveryContractForMain(): string {
  return (
    'App delivery contract (shared runtime law): interactive apps execute in a sandboxed iframe under strict CSP with zero external scripts, zero CDN URLs, zero remote fonts/stylesheets, and zero runtime outbound network requests. ' +
    'Two delivery forms are supported: a self-contained single-file HTML (`html_path`, <= 1 MiB) or a multi-file local relative-asset bundle (`bundle_dir` with `index.html` entry). ' +
    'Third-party libraries (such as Three.js, Vite, or ESM packages) MUST be installed at build time inside the task sandbox via `package_install` and bundled or inlined into the offline deliverable — NEVER instruct a worker to fall back to a CDN URL. ' +
    'Check `runtime_capabilities` in the current turn context before promising third-party packages: when `package_install` is unavailable in this deployment, explain the limitation honestly and offer concrete options (configure a controlled package registry, or build without third-party packages) instead of promising installation or CDN fallback.'
  );
}

export function formatAppDeliveryContractForWorker(
  options: {
    readonly sandboxAvailable?: boolean | undefined;
    readonly packageInstallAvailable?: boolean | undefined;
  } = {},
): string {
  const sandboxAvailable = options.sandboxAvailable !== false;
  const packageInstallAvailable = sandboxAvailable && options.packageInstallAvailable !== false;
  const depGuidance = packageInstallAvailable
    ? 'Build-time dependencies: when the task requires third-party packages (such as Three.js or Vite), declare a manifest/lockfile, install them inside `tasks/<run-id>/` with `package_install` (uses the controlled package registry automatically without an approval card), and bundle or inline the installed library into either a self-contained single-file HTML (`html_path`, <= 1 MiB) or a local relative-asset bundle (`bundle_dir` with `index.html` entry; e.g. `vite build --base=./ --outDir dist`).'
    : 'Build-time dependencies: controlled package installation is UNAVAILABLE in this deployment (`package_install` is disabled/hidden). If the user explicitly requires an external library such as Three.js that is not already present locally, report the environment blocker honestly and offer concrete alternatives — NEVER fall back to CDN URLs, NEVER fabricate a "Three.js-style" or mock replacement pretending to be that library, and NEVER claim you used a library that was not actually bundled.';
  return [
    'App delivery & environment contract (single authoritative source):',
    '- Runtime isolation: every delivered app runs in a sandboxed iframe with strict CSP; external `<script src>`, CDN links, remote stylesheets/fonts, `eval()`, `new Function()`, `Function()`, string timers, and runtime outbound network requests are strictly forbidden (small inline `data:`/`blob:` images are allowed under micro-card CSP).',
    '- Delivery forms: deliver either a self-contained single-file HTML (`apps/<deliverable_key>/index.html`, <= 1 MiB, using `window.ailoraBoard` if state persistence is needed) OR a local relative-asset multi-file bundle (`bundle_dir` with `index.html` entry and relative `./` asset paths, using standard `localStorage`/`sessionStorage`, no `window.ailoraBoard`).',
    `- ${depGuidance}`,
    `- Sandbox network facts upfront: general task sandbox commands run offline (\`--network=none\`); ${
      packageInstallAvailable
        ? 'only `package_install` reaches the operator-configured controlled package registry.'
        : 'no package registry network is enabled in this run.'
    } \`web_fetch\` returns a read-only text preview capped at 50,000 characters and is NOT a file or library downloader. Never run \`shell\` commands (\`curl\`, \`node fetch\`, \`python urllib\`, DNS lookups) to probe general internet connectivity.`,
  ].join('\n');
}

export function formatAppDeliveryContractForVerifier(): string {
  return '- App delivery contract: delivered apps may be either a self-contained single-file HTML (`<= 1 MiB`, `micro_card`) or a local relative-asset `bundle_dir` (`app_bundle` with `index.html` entry). Both forms run offline under strict CSP with zero external CDN scripts or runtime network calls; third-party libraries (e.g. Three.js) must be bundled or inlined into the frozen artifact at build time (never loaded from a CDN, and never faked by claiming an uninstalled library is present). If a 3D/WebGL criterion cannot run because `verify_browser` reports `webgl_available: false` in the verification browser environment, report `verdict="unavailable"` with `unavailable_reason="browser_unavailable"` instead of blaming a legitimate app.';
}
