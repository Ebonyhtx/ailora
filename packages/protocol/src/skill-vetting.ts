/**
 * Explicit minimal read-only scope for standard Agent Skills without Ailora scope fields.
 * Structural safety is enforced via untrusted delimiters, SHA-256 tamper checks, explicit
 * non-wildcard tool scopes, and sandbox/PermissionEngine boundaries — never text regexes (ADR-0093).
 */
export const DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS: readonly string[] = ['read', 'glob', 'grep'];

/** Canonical worker tool scope names allowed in skill bundles (ADR-0034/ADR-0062). */
export const CANONICAL_SKILL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'git_status',
  'git_diff',
  'git',
  'shell',
  'shell_job',
  'shell_job_start',
  'shell_job_poll',
  'shell_job_write',
  'shell_job_kill',
  'shell_job_list',
  'web_fetch',
  'web_search',
  'browser',
  'mcp_call',
  'mcp_list_tools',
  'update_plan',
  'request_human_checkpoint',
  'present_media',
  'read_library',
  'publish_to_collection',
  'publish_board',
  'send_message',
  'workspace_snapshot',
  'workspace_checkpoint',
  'workspace_restore',
  'workspace_diff',
  'run_tests',
  'run_build',
  // Historical retired tool name kept so stored plugin/skill manifests and backups still parse (ADR-0088).
  'package_install',
  'github',
  'read_skill',
  'save_skill',
  'inspect_image',
  'transcribe_audio',
  'finish',
]);

export const MAX_SKILL_EGRESS_DOMAINS = 32;

/**
 * Explicit RFC-valid hostname suffix (no wildcard characters, leading/trailing hyphens,
 * >63-char labels, schemes, ports or paths) for skill egress, aligned with `EgressHostSchema`.
 */
export const EGRESS_DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeEgressDomain(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidEgressDomain(value: string): boolean {
  const normalized = normalizeEgressDomain(value);
  return (
    normalized.length > 0 && normalized.length <= 253 && EGRESS_DOMAIN_PATTERN.test(normalized)
  );
}
