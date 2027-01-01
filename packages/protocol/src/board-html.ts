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
 * `spawn_subagent`, self-handbook, and subagent runtime/skills (ADR-0086/ADR-0088/ADR-0123).
 * Prompt text is projected from this contract so runtime isolation, build-time bundling,
 * and unavailable-dependency honesty cannot drift across surfaces.
 */
export const APP_DELIVERY_CONTRACT = {
  version: '2026-12-25.v2',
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
    'App delivery: sandboxed iframe under strict CSP (no CDN/external scripts/runtime network); ' +
    'deliver single-file HTML (`html_path`, <= 1 MiB) or relative-asset `bundle_dir` (`index.html`). ' +
    'Bundle deps at build time in sandbox (`shell`/`run_build`), never CDN; ' +
    'report `runtime_capabilities` (`sandbox=unavailable`/`build_network=disabled`) honestly.'
  );
}

export function formatAppDeliveryContractForWorker(
  options: {
    readonly sandboxAvailable?: boolean | undefined;
    readonly buildNetworkAvailable?: boolean | undefined;
    /** @deprecated Historical alias for `buildNetworkAvailable` kept for call-site compatibility. */
    readonly packageInstallAvailable?: boolean | undefined;
    readonly executionMode?: 'docker_container' | 'local_process' | undefined;
  } = {},
): string {
  const sandboxAvailable = options.sandboxAvailable !== false;
  const resolvedBuildFlag =
    options.buildNetworkAvailable !== undefined
      ? options.buildNetworkAvailable
      : options.packageInstallAvailable;
  const buildNetworkAvailable = sandboxAvailable && resolvedBuildFlag !== false;
  const isLocalProcess = options.executionMode === 'local_process';
  const depGuidance = buildNetworkAvailable
    ? isLocalProcess
      ? 'Build-time dependencies & toolchains: when the task uses third-party libraries or build tools (such as Chart.js, Three.js, Vite, esbuild, Python, Go, or Rust), probe installed tools first (`command -v`, `--version`), query live upstream versions/metadata via `shell` (`npm view <pkg> version`, `pip index versions`, `git ls-remote`, etc.) instead of guessing stale versions from memory, install dependencies inside `tasks/<run-id>/` with standard toolchains via `shell`, and bundle or inline the installed code (`esbuild --bundle --minify` or `vite build --base=./ --outDir dist` strips library comment URLs automatically) into either a self-contained single-file HTML (`html_path`, <= 1 MiB) or a local relative-asset bundle (`bundle_dir` with `index.html` entry). Never waste turns inspecting `node_modules` LICENSE files/JSDoc comment URLs or running `find /` to hunt for browser binaries — verify built HTML via `browser(action="smoke_test_html")`. If a specialized system binary is missing and cannot be installed in user space, report the missing host tool honestly.'
      : 'Build-time dependencies & toolchains: when the task uses third-party libraries or build tools (such as Three.js, Vite, esbuild, Python generators, or Git packages), probe installed tools first (`command -v`, `--version`), query live upstream versions/metadata via `shell` (`npm view <pkg> version`, `pip index versions`, `git ls-remote`, etc.) instead of guessing stale versions from memory, install dependencies inside `tasks/<run-id>/` with standard toolchains via `shell`, and bundle or inline the installed code (`esbuild --bundle --minify` or `vite build --base=./ --outDir dist` strips library comment URLs automatically) into either a self-contained single-file HTML (`html_path`, <= 1 MiB) or a local relative-asset bundle (`bundle_dir` with `index.html` entry). Never waste turns inspecting `node_modules` LICENSE files/JSDoc comment URLs or running `find /` to hunt for browser binaries — verify built HTML via `browser(action="smoke_test_html")`. If a specialized system binary is missing and cannot be installed in user space (`/sandbox-home/.local/bin` or workspace), report honestly that the deployment sandbox image (`AILORA_SANDBOX_IMAGE`) does not include it.'
    : 'Build-time dependencies: sandbox build network is DISABLED in this deployment (`--network=none`). If the user explicitly requires an external library such as Three.js that is not already present locally, report the environment blocker honestly and offer concrete alternatives — NEVER fall back to CDN URLs, NEVER fabricate a "Three.js-style" or mock replacement pretending to be that library, and NEVER claim you used a library that was not actually bundled.';
  return [
    'App delivery & environment contract (single authoritative source):',
    '- Runtime isolation: every delivered app runs in a sandboxed iframe with strict CSP; external `<script src>`, CDN links, remote stylesheets/fonts, `eval()`, `new Function()`, `Function()`, string timers, and runtime outbound network requests are strictly forbidden (small inline `data:`/`blob:` images are allowed under micro-card CSP).',
    '- Delivery forms: deliver either a self-contained single-file HTML (`apps/<deliverable_key>/index.html`, <= 1 MiB, using `window.ailoraBoard.storage` when state persistence is needed — it persists across reloads in both the live micro-card bridge and the isolated verification browser) OR a local relative-asset multi-file bundle (`bundle_dir` with `index.html` entry and relative `./` asset paths, using standard `localStorage`/`sessionStorage`, no `window.ailoraBoard`). For self-contained vanilla single-file HTML apps (no external npm packages required), write `apps/<deliverable_key>/index.html` directly in one file — do NOT scaffold multi-file `src/`, custom build scripts, test harnesses, or negative-control probe HTMLs; verify once with `browser(action="smoke_test_html", html_path="apps/<deliverable_key>/index.html")` (never verify HTML with `shell`/`jsdom`/`grep`; if `browser_unavailable: true` / offline static check passed, accept it), publish via `publish(kind="app", html_path=..., title=...)`, and report back via `send_message(to="main", kind="done", ...)` when `ok: true`. HTML apps publish solely via `publish(kind="app", ...)` — never write or publish unrequested verification `.md` reports (`publish(kind="file", ...)` is only for explicit user-requested documents).',
    `- ${depGuidance}`,
    `- Sandbox network facts upfront: ${
      !sandboxAvailable
        ? 'no isolated sandbox is attached in this run.'
        : buildNetworkAvailable
          ? isLocalProcess
            ? 'task sandbox commands (`shell`, `shell_job`, `run_tests`, `run_build`) run inside the zero-Docker local workspace executor (`network_profile: "build"`) with SSRF-guarded egress to public registries, Git hosts, and HTTPS endpoints, unless restricted by an active custom skill manifest.'
            : 'task sandbox commands (`shell`, `shell_job`, `run_tests`, `run_build`) reach public registries, Git hosts, and HTTPS endpoints through the SSRF-guarded egress proxy (`network_profile: "build"`, persistent `$HOME=/sandbox-home`, shared cache `/cache`), unless restricted by an active custom skill manifest.'
          : 'task sandbox commands run strictly offline (`--network=none`); do not run `shell` commands (`curl`, `fetch`, DNS lookups) to probe internet connectivity.'
    } \`web_fetch\` returns a read-only text preview capped at 50,000 characters and is NOT a file or library downloader.`,
  ].join('\n');
}

export function formatAppDeliveryContractForVerifier(): string {
  return '- App delivery contract: delivered apps may be either a self-contained single-file HTML (`<= 1 MiB`, `micro_card`) or a local relative-asset `bundle_dir` (`app_bundle` with `index.html` entry). Both forms run offline under strict CSP with zero external CDN scripts or runtime network calls; third-party libraries (e.g. Three.js) must be bundled or inlined into the frozen artifact at build time (never loaded from a CDN, and never faked by claiming an uninstalled library is present). If a 3D/WebGL criterion cannot run because `verify_browser` reports `webgl_available: false` in the verification browser environment, report `verdict="unavailable"` with `unavailable_reason="browser_unavailable"` instead of blaming a legitimate app.';
}
