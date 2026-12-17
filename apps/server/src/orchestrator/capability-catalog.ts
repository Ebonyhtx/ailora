import type { DatabaseSync } from 'node:sqlite';
import {
  CapabilityDescriptorSchema,
  CapabilityDetailSchema,
  allToolDefinitions,
  type CapabilityDescriptor,
  type CapabilityDetail,
} from '@ailora/protocol';
import type { ConnectorPolicyStore as PolicyStore } from '../approval/index.js';

type ConnectorPolicyStore = PolicyStore;

interface CatalogEntry {
  readonly descriptor: CapabilityDescriptor;
  readonly docs_md: string;
  readonly tool_schema: Record<string, unknown> | null;
  readonly actions: readonly string[];
}

function describePolicy(policyStore: PolicyStore, connector: string): 'allow' | 'ask' | 'deny' {
  return policyStore.get(connector);
}

function baseEntries(db: DatabaseSync, policyStore: PolicyStore): CatalogEntry[] {
  const entries: CatalogEntry[] = [
    {
      descriptor: CapabilityDescriptorSchema.parse({
        id: 'connector:http',
        kind: 'connector',
        name: '网页与接口访问',
        summary: '受 SSRF 防护、审批门禁与 vault 替身保护的 HTTP 连接器。',
        status: 'ready',
        policy: describePolicy(policyStore, 'http'),
        schema_version: '1.0',
      }),
      docs_md: [
        '# HTTP connector',
        '',
        '- Connector policy for HTTP has only one effective switch: `deny` blocks all requests. `allow`/`ask` are not supported for HTTP and read back as the default action-gated mode.',
        '- Public GET/HEAD reads are allowed unless connector policy is `deny`.',
        '- Mutating requests and credentialed requests require an approval grant matching connector `http`, destination host, and use case.',
        '- Responses are redacted and wrapped as untrusted external data.',
        '- HTTP 429 / risk-control challenges cause a non-retryable hard stop.',
      ].join('\n'),
      tool_schema: {
        type: 'object',
        properties: {
          url: { type: 'string', format: 'uri' },
          method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          use_case: { type: 'string' },
          approval_id: { type: 'string' },
        },
        required: ['url'],
      },
      actions: ['web_fetch', 'web_search', 'host_http_request'],
    },
    {
      descriptor: CapabilityDescriptorSchema.parse({
        id: 'connector:browser',
        kind: 'browser',
        name: '浏览器',
        summary: '统一 BrowserBroker：受管 Chromium、桌面扩展标签页、手机查看接管与本地桥接。',
        status: 'ready',
        policy: describePolicy(policyStore, 'browser'),
        schema_version: '1.0',
      }),
      docs_md: [
        '# BrowserBroker',
        '',
        '- Providers: `server-headless`, `extension-tab`, `mobile-viewer`, `local-headed`.',
        '- Connector policy tri-state applies to browser actions: `allow` default-allows benign click/type, `ask` asks (or reuses same-run/same-site session grants), `deny` blocks; detected send/delete/payment intents always require a fresh high-risk `once` approval regardless of policy.',
        '- Actions: `inspect_url`, `smoke_test_html`, `navigate`, `snapshot`, `click`, `type`, `scroll`, `screenshot`, `takeover`, `handback`, `close`.',
        '- HTML verification (`smoke_test_html`) runs on a transient BrowserBroker CDP page. When the managed browser/sidecar is unavailable, a CSP-safe parseable self-contained app passes the deterministic static floor with `smokeTestedInBrowser: false` and an explicit warning; real errors reported by a running browser still fail verification.',
        '- Live session cards stay alive when dismissed; only `停止` closes the session.',
        '- CAPTCHA/login pauses for user takeover; purchases require a range-bound pre-approval plus a fresh `once` approval.',
        '- Downloads are validated into `tasks/<run-id>/quarantine/`; 429 is a hard stop.',
      ].join('\n'),
      tool_schema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'inspect_url',
              'smoke_test_html',
              'navigate',
              'snapshot',
              'click',
              'type',
              'scroll',
              'screenshot',
              'takeover',
              'handback',
              'close',
            ],
          },
          url: { type: 'string', format: 'uri' },
          session_id: { type: 'string' },
          selector: { type: 'string' },
          text: { type: 'string' },
          approval_id: { type: 'string' },
          preapproval_id: { type: 'string' },
        },
        required: ['action'],
      },
      actions: [
        'inspect_url',
        'smoke_test_html',
        'navigate',
        'snapshot',
        'click',
        'type',
        'scroll',
        'screenshot',
        'takeover',
        'handback',
        'close',
      ],
    },
    {
      descriptor: CapabilityDescriptorSchema.parse({
        id: 'connector:email',
        kind: 'connector',
        name: '邮件',
        summary: '邮件收发连接器（计划中，任何对外发送始终需要逐次审批）。',
        status: 'planned',
        policy: 'ask',
        schema_version: '1.0',
      }),
      docs_md:
        '# Email connector\n\nPlanned typed host connector. External sends always require explicit once approval.',
      tool_schema: null,
      actions: [],
    },
    {
      descriptor: CapabilityDescriptorSchema.parse({
        id: 'connector:github',
        kind: 'connector',
        name: 'GitHub',
        summary: 'GitHub 仓库连接器：受审批保护的分支创建、Pull Request 与文件提交推送。',
        status: 'ready',
        policy: describePolicy(policyStore, 'github'),
        schema_version: '1.0',
      }),
      docs_md: [
        '# GitHub connector',
        '',
        'Typed host connector backed by `HostHttpConnector` (Vault surrogate injection, SSRF guard, response redaction and untrusted wrapping).',
        '- Operations: `create_branch`, `create_pull_request`, `push_files` (Git Data API multi-file commit + ref update).',
        '- Every write requires an explicit high-risk `github` approval grant bound to `api.github.com`; the grant is verified by `ActionAuthorizer` once per operation and re-validated on each internal REST call.',
        '- Tokens stay in the sealed Vault behind `cred://` handles; models and workspaces never see raw credentials.',
      ].join('\n'),
      tool_schema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create_branch', 'create_pull_request', 'push_files'],
          },
          owner: { type: 'string' },
          repo: { type: 'string' },
          credential_handle: { type: 'string' },
          branch: { type: 'string' },
          approval_id: { type: 'string' },
        },
        required: ['action', 'owner', 'repo', 'credential_handle'],
      },
      actions: ['create_branch', 'create_pull_request', 'push_files'],
    },
    {
      descriptor: CapabilityDescriptorSchema.parse({
        id: 'connector:sandbox',
        kind: 'connector',
        name: '沙箱执行',
        summary: '经 sandbox-broker 隔离执行的命令与代码检查。',
        status: 'ready',
        policy: describePolicy(policyStore, 'sandbox'),
        schema_version: '1.0',
      }),
      docs_md: [
        '# Sandbox connector',
        '',
        'All untrusted compute runs in the broker hard-isolated container with a pinned image allowlist.',
        '- Connector policy for sandbox supports only `deny` (blocks exec, job start, and job control calls); `allow`/`ask` are not supported and read back as the default action-gated mode.',
        '- Every exec/job call is authorized by `ActionAuthorizer` in core and carries a short-lived HMAC approval token verified by sandbox-broker.',
        '- Persistent jobs: `shell_job_start`, `shell_job_poll`, `shell_job_write`, `shell_job_kill`, `shell_job_list` (metadata persisted in `sandbox_jobs`).',
        '- Project checks: `package_install` (only when broker package profile and cache are configured), `run_tests`, `run_build`, plus declared package.json checks.',
        '- Default network is `none`; the optional `package` profile requires broker opt-in and mounts the shared package cache.',
      ].join('\n'),
      tool_schema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout_ms: { type: 'number' },
          approval_id: { type: 'string' },
          use_case: { type: 'string' },
        },
        required: ['command'],
      },
      actions: [
        'shell',
        'shell_job_start',
        'shell_job_poll',
        'shell_job_write',
        'shell_job_kill',
        'shell_job_list',
        'package_install',
        'run_tests',
        'run_build',
        'acceptance_checks',
      ],
    },
    (() => {
      const workerTools = allToolDefinitions().filter((definition) =>
        definition.metadata.profile.includes('worker'),
      );
      return {
        descriptor: CapabilityDescriptorSchema.parse({
          id: 'tool:worker-toolchain',
          kind: 'tool',
          name: 'Worker 通用工具链',
          summary:
            '单一协议注册表驱动的持久化 Worker 角色工具集（ADR-0040/ADR-0047）：文件、检索、Git、快照、沙箱/后台任务、包与测试、浏览器与 MCP；worker 不可派发子代理，presentation 工具只属于 main。',
          status: 'ready',
          policy: describePolicy(policyStore, 'sandbox'),
          schema_version: '1.0',
        }),
        docs_md: [
          '# Worker toolchain',
          '',
          'Generated from `@ailora/protocol` `TOOL_REGISTRY` (ADR-0034). Approval columns are enforced by `ActionAuthorizer` / `approval/`, never by optional tool arguments.',
          '',
          ...workerTools.map((definition) => {
            const approval = definition.approval
              ? `approval=${definition.approval.connector}:${definition.approval.use_case ?? definition.approval.conditional ?? 'always'}`
              : 'approval=none';
            return `- \`${definition.metadata.name}\`${definition.mutating ? ' (mutating)' : ' (read-only)'} — ${approval}; ${definition.description}`;
          }),
        ].join('\n'),
        tool_schema: null,
        actions: workerTools.map((definition) => definition.metadata.name),
      };
    })(),
  ];

  const mcpRows = db
    .prepare('SELECT id, name, transport, enabled FROM mcp_servers ORDER BY name ASC LIMIT 100')
    .all() as Array<{ id: string; name: string; transport: string; enabled: number }>;
  for (const row of mcpRows) {
    entries.push({
      descriptor: CapabilityDescriptorSchema.parse({
        id: `mcp:${row.id}`,
        kind: 'mcp',
        name: row.name,
        summary: `MCP 服务器（${row.transport}，${row.enabled === 1 ? '已启用' : '已停用'}）。`,
        status: row.enabled === 1 ? 'ready' : 'disabled',
        policy: describePolicy(policyStore, `mcp:${row.id}`),
        schema_version: '1.0',
      }),
      docs_md: `# MCP ${row.name}\n\nTransport: \`${row.transport}\`. Connector policy for MCP supports only \`deny\` (blocks all calls); \`allow\`/\`ask\` are not supported and read back as the default action-gated mode. Discover tools with \`mcp_list_tools({ server_id })\` or \`GET /api/capabilities/mcp:${row.id}\`; non-read-only or non-low-risk tools always require approval.`,
      tool_schema: {
        server_id: row.id,
        transport: row.transport,
        call_via: 'mcp_call',
        list_via: 'mcp_list_tools',
      },
      actions: ['mcp_call', 'mcp_list_tools'],
    });
  }

  const skillRows = db
    .prepare(
      "SELECT slug, name, description, status, source FROM skill_registry WHERE status = 'active' ORDER BY source ASC, slug ASC LIMIT 100",
    )
    .all() as Array<{
    slug: string;
    name: string;
    description: string;
    status: string;
    source: string;
  }>;
  for (const row of skillRows) {
    entries.push({
      descriptor: CapabilityDescriptorSchema.parse({
        id: `skill:${row.slug}`,
        kind: 'skill',
        name: row.name,
        summary: row.description.slice(0, 360),
        status: 'ready',
        policy: 'ask',
        schema_version: '1.0',
      }),
      docs_md: `# Skill ${row.name}\n\nSlug: \`${row.slug}\` (${row.source}).\n\n${row.description}\n\nLoad with \`read_skill({ slug })\`; while active, every tool call and egress domain is checked against the manifest's \`allowed_tools\` and \`egress_domains\`. Save reusable workflows through \`save_skill(...)\`.`,
      tool_schema: null,
      actions: ['read_skill', 'save_skill'],
    });
  }

  return entries;
}

export function listCapabilities(
  db: DatabaseSync,
  policyStore: ConnectorPolicyStore,
): readonly CapabilityDescriptor[] {
  return baseEntries(db, policyStore).map((e) => e.descriptor);
}

export function getCapabilityDetail(
  db: DatabaseSync,
  policyStore: ConnectorPolicyStore,
  id: string,
): CapabilityDetail | null {
  const entry = baseEntries(db, policyStore).find((e) => e.descriptor.id === id);
  if (!entry) return null;
  return CapabilityDetailSchema.parse({
    ...entry.descriptor,
    docs_md: entry.docs_md,
    tool_schema: entry.tool_schema,
    actions: [...entry.actions],
  });
}
