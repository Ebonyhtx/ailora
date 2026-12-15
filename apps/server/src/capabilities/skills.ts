import { createHash } from 'node:crypto';
import { AiloraError, SkillManifestSchema, type SkillManifest } from '@ailora/protocol';

const DANGEROUS_SKILL_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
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

export interface SkillVettingReport {
  readonly manifest: SkillManifest;
  readonly vettingStatus: 'verified' | 'untrusted_quarantined';
  readonly computedSha256: string;
  readonly findings: readonly string[];
}

/**
 * Performs static pre-install security vetting on `SKILL.md` bundles
 * (`docs/07` Section 2.4 & `docs/schemas/skill.schema.json`).
 */
export function vetSkillBundle(
  rawManifest: unknown,
  bundleBytes: string | Buffer,
): SkillVettingReport {
  const parsed = SkillManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Skill manifest failed schema validation', {
      details: { issues: parsed.error.issues },
    });
  }

  const manifest = parsed.data;
  const computedSha256 = createHash('sha256').update(bundleBytes).digest('hex');
  const findings: string[] = [];

  if (computedSha256 !== manifest.sha256) {
    findings.push(`sha256_mismatch: expected ${manifest.sha256}, computed ${computedSha256}`);
  }

  const text = typeof bundleBytes === 'string' ? bundleBytes : bundleBytes.toString('utf8');
  for (const rule of DANGEROUS_SKILL_PATTERNS) {
    if (rule.re.test(text)) {
      findings.push(rule.label);
    }
  }

  const vettingStatus =
    findings.length === 0 && manifest.vetting_status === 'verified'
      ? 'verified'
      : 'untrusted_quarantined';

  return {
    manifest: {
      ...manifest,
      vetting_status: vettingStatus,
    },
    vettingStatus,
    computedSha256,
    findings,
  };
}

export interface SkillAuthorizationScope {
  readonly name: string;
  readonly allowed_tools: readonly string[];
  readonly egress_domains: readonly string[];
  readonly verified?: boolean | undefined;
  readonly vetting_status?: SkillManifest['vetting_status'] | undefined;
}

/**
 * Enforces least-privilege skill authorization against any declared skill scope
 * (custom manifest-derived scope or read-only system playbook scope).
 */
export function assertSkillScopeAuthorized(
  scopeLike: SkillAuthorizationScope,
  toolScope: string,
  egressDomain?: string,
): void {
  const verified =
    scopeLike.verified !== undefined ? scopeLike.verified : scopeLike.vetting_status === 'verified';
  if (!verified) {
    const status =
      scopeLike.vetting_status ?? (scopeLike.verified ? 'verified' : 'untrusted_quarantined');
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `Skill "${scopeLike.name}" is quarantined (${status})`,
    );
  }
  if (!scopeLike.allowed_tools.includes(toolScope)) {
    throw new AiloraError(
      'ERR_APPROVAL_MISMATCH',
      `Skill "${scopeLike.name}" is not authorized for tool "${toolScope}"`,
    );
  }
  if (egressDomain !== undefined) {
    const cleanHost = egressDomain.trim().toLowerCase();
    const domainAllowed =
      cleanHost.length > 0 &&
      scopeLike.egress_domains.some((domainRaw) => {
        const domain = domainRaw.trim().toLowerCase();
        if (!domain) return false;
        return cleanHost === domain || cleanHost.endsWith(`.${domain}`);
      });
    if (!domainAllowed) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        `Skill "${scopeLike.name}" cannot access non-allowlisted domain "${cleanHost}"`,
      );
    }
  }
}

/**
 * Enforces least-privilege skill authorization before executing any declared tool or domain request.
 */
export function assertSkillAuthorized(
  manifest: SkillManifest,
  toolScope: string,
  egressDomain?: string,
): void {
  assertSkillScopeAuthorized(
    {
      name: manifest.name,
      allowed_tools: manifest.allowed_tools,
      egress_domains: manifest.egress_domains,
      verified: manifest.vetting_status === 'verified',
      vetting_status: manifest.vetting_status,
    },
    toolScope,
    egressDomain,
  );
}
