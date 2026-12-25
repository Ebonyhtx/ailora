/**
 * Single canonical dangerous-pattern table shared by pre-install vetting, worker load vetting,
 * SkillSteward audits and plugin component parsing (ADR-0062).
 */
export const DANGEROUS_SKILL_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly re: RegExp;
}> = [
  { label: 'docker_socket_access', re: /\/var\/run\/docker\.sock/i },
  { label: 'vault_file_access', re: /vault\.enc\b/i },
  { label: 'master_key_reference', re: /\bAILORA_MASTER_KEY\b/ },
  { label: 'prototype_pollution_token', re: /\b__proto__\b/ },
  { label: 'pipe_remote_shell_exec', re: /(?:curl|wget)[^\n|]{1,120}\|\s*(?:sh|bash|zsh)\b/i },
  {
    label: 'child_process_import',
    re: /\bnode:child_process\b|\brequire\(['"]child_process['"]\)/,
  },
];

/** Explicit minimal read-only scope for standard Agent Skills without Ailora scope fields. */
export const DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS: readonly string[] = ['read', 'glob', 'grep'];

export function findDangerousSkillPatterns(text: string): string[] {
  const findings: string[] = [];
  for (const rule of DANGEROUS_SKILL_PATTERNS) {
    if (rule.re.test(text)) findings.push(rule.label);
  }
  return findings;
}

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
