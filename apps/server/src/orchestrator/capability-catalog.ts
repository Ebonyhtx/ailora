import type { DatabaseSync } from 'node:sqlite';
import {
  CapabilityDescriptorSchema,
  CapabilityDetailSchema,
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
        '- Actions: `navigate`, `snapshot`, `click`, `type`, `scroll`, `screenshot`, `takeover`, `handback`, `close`.',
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
              'navigate',
              'snapshot',
              'click',
              'type',
              'scroll',
              'screenshot',
              'takeover',
              'handback',
              'close',
              'inspect_url',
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
        summary: 'GitHub 仓库与议题连接器（计划中，写操作需要审批）。',
        status: 'planned',
        policy: 'ask',
        schema_version: '1.0',
      }),
      docs_md:
        '# GitHub connector\n\nPlanned typed host connector. Mutating operations require approval.',
      tool_schema: null,
      actions: [],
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
      docs_md:
        '# Sandbox connector\n\nAll untrusted compute runs in the broker hard-isolated container with no network and a pinned image allowlist.',
      tool_schema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout_ms: { type: 'number' },
          approval_id: { type: 'string' },
        },
        required: ['command'],
      },
      actions: ['shell', 'acceptance_checks'],
    },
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
      docs_md: `# MCP ${row.name}\n\nTransport: \`${row.transport}\`. Tool schemas load on demand via \`GET /api/capabilities/mcp:${row.id}\`; high-risk tools require approval.`,
      tool_schema: {
        server_id: row.id,
        transport: row.transport,
        call_via: 'mcp_call',
      },
      actions: ['mcp_call', 'list_tools'],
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
      docs_md: `# Skill ${row.name}\n\nSlug: \`${row.slug}\` (${row.source}).\n\n${row.description}`,
      tool_schema: null,
      actions: ['read_skill'],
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
