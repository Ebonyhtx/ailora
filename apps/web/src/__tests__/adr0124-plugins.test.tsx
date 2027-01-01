import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PluginsSection } from '../components/settings/PluginsSection.js';
import { PluginSlipCard } from '../components/chat/slips/SlipCards.js';
import { getCopy } from '../lib/i18n.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import type { EphemeralSlipPayload, McpServerRecord, PluginRecord } from '../lib/types.js';

afterEach(() => cleanup());

const NOW_ISO = '2026-12-31T00:00:00.000Z';

function makeUnifiedClaudePlugin(): PluginRecord {
  return {
    name: 'unified-devkit',
    display_name: 'Unified DevKit',
    description: '2026 unified plugin with skill, MCP, agent, and isolated hook',
    version: '2.1.0',
    source_type: 'git',
    source_ref: 'https://github.com/example/unified-devkit',
    manifest_sha256: 'a'.repeat(64),
    package_format: 'claude_plugin_v1',
    enabled: true,
    status: 'ready',
    built_in: false,
    installed_at: NOW_ISO,
    updated_at: NOW_ISO,
    hook_isolation_notices: [
      {
        hook_key: 'pre-tool-audit',
        display_name: 'PreToolUse Audit Hook',
        status: 'host_command_disabled',
        host_command_disabled: true,
        isolation_notice:
          'Host command hook disabled for safety: third-party hooks never run shell scripts on this device.',
      },
    ],
    components: [
      {
        plugin_name: 'unified-devkit',
        component_type: 'skill',
        component_key: 'repo-report',
        source_path: 'skills/repo-report/SKILL.md',
        display_name: 'Repo Report',
        digest: 'b'.repeat(64),
        enabled: true,
        status: 'ready',
        config: {},
        allowed_tools: ['sandbox_shell', 'shell_job', 'read_file'],
        egress_domains: ['api.github.com'],
        approval_state: 'approved',
        usage_count: 2,
        success_count: 2,
        failure_count: 0,
        score: 1,
        created_at: NOW_ISO,
        updated_at: NOW_ISO,
      },
      {
        plugin_name: 'unified-devkit',
        component_type: 'mcp',
        component_key: 'docs',
        source_path: '.mcp.json',
        display_name: 'Docs MCP',
        digest: 'c'.repeat(64),
        enabled: true,
        status: 'ready',
        config: {
          transport: 'streamable_http',
          command_or_url: 'https://docs.example.org/mcp',
          elicitation_policy: 'approval_gated',
          default_risk_tier: 'medium',
        },
        allowed_tools: ['mcp_docs_search'],
        egress_domains: ['docs.example.org'],
        approval_state: 'approved',
        usage_count: 1,
        success_count: 1,
        failure_count: 0,
        score: 1,
        created_at: NOW_ISO,
        updated_at: NOW_ISO,
      },
      {
        plugin_name: 'unified-devkit',
        component_type: 'agent',
        component_key: 'code-auditor',
        source_path: 'agents/code-auditor.md',
        display_name: 'Code Auditor',
        digest: 'd'.repeat(64),
        enabled: true,
        status: 'ready',
        config: {},
        allowed_tools: ['read', 'grep', 'glob'],
        egress_domains: [],
        approval_state: 'not_required',
        usage_count: 0,
        success_count: 0,
        failure_count: 0,
        score: 0,
        created_at: NOW_ISO,
        updated_at: NOW_ISO,
      },
      {
        plugin_name: 'unified-devkit',
        component_type: 'hook',
        component_key: 'pre-tool-audit',
        source_path: 'hooks/hooks.json',
        display_name: 'PreToolUse Audit Hook',
        digest: 'e'.repeat(64),
        enabled: false,
        status: 'disabled',
        config: {
          hook_isolation_status: 'host_command_disabled',
          host_command_disabled: true,
          isolation_notice:
            'Host command hook disabled for safety: third-party hooks never run shell scripts on this device.',
        },
        allowed_tools: [],
        egress_domains: [],
        hook_isolation_status: 'host_command_disabled',
        host_command_disabled: true,
        isolation_notice:
          'Host command hook disabled for safety: third-party hooks never run shell scripts on this device.',
        approval_state: 'not_required',
        usage_count: 0,
        success_count: 0,
        failure_count: 0,
        score: 0,
        created_at: NOW_ISO,
        updated_at: NOW_ISO,
      },
    ],
  };
}

describe('ADR-0124 WS2 Web UI: Unified Plugins Tab & Confirmation Card', () => {
  it('renders ONE unified installed-plugins list with capability badges, excludes ailora-builtin, and hides manual add/import forms', () => {
    const builtinNoise: PluginRecord = {
      name: 'ailora-builtin',
      display_name: 'Ailora 内置技能',
      description: 'Internal built-in',
      version: '1.0.0',
      source_type: 'builtin',
      manifest_sha256: '0'.repeat(64),
      enabled: true,
      status: 'ready',
      built_in: true,
      components: [],
      installed_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    const standaloneMcp: McpServerRecord = {
      id: 'mcp_standalone_gh',
      name: 'GitHub Direct',
      transport: 'streamable_http',
      endpoint_or_cmd: 'https://api.githubcopilot.com/mcp',
      manifest_sha256: 'f'.repeat(64),
      allowlist: ['api.githubcopilot.com'],
      enabled: true,
      runtime_status: { state: 'connected', tool_count: 4 },
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };

    const view = render(
      <PluginsSection
        locale="zh-CN"
        plugins={[builtinNoise, makeUnifiedClaudePlugin()]}
        mcpServers={[standaloneMcp]}
        onTogglePlugin={vi.fn(async () => undefined)}
        onDeletePlugin={vi.fn(async () => undefined)}
        onPatchMcpServer={vi.fn(async () => standaloneMcp)}
        onDeleteMcpServer={vi.fn(async () => undefined)}
        onNotify={vi.fn()}
      />,
    );

    // Zero synthetic ailora-builtin, zero manual MCP/import forms
    expect(screen.queryByText('Ailora 内置技能')).toBeNull();
    expect(screen.queryByText('ailora-builtin')).toBeNull();
    expect(screen.queryByTestId('mcp-add-form')).toBeNull();
    expect(screen.queryByTestId('plugin-import-form')).toBeNull();

    // Unified list includes both the 2026 unified plugin and the standalone direct MCP
    const row = screen.getByTestId('plugin-item-unified-devkit');
    expect(within(row).getByText('Unified DevKit')).toBeTruthy();
    expect(within(row).getByText('技能')).toBeTruthy();
    expect(within(row).getByText('MCP')).toBeTruthy();
    expect(within(row).getByText('代理')).toBeTruthy();
    expect(within(row).getByText('钩子')).toBeTruthy();
    expect(within(row).getByText('钩子已隔离')).toBeTruthy();
    expect(screen.getByText('GitHub Direct')).toBeTruthy();

    // NEVER expose raw allowed_tools strings
    expect(view.container.textContent).not.toContain('sandbox_shell');
    expect(view.container.textContent).not.toContain('shell_job');
    expect(view.container.textContent).not.toContain('read_file');
  });

  it('shows calm chat-first empty state when no user plugins or MCP servers are installed', () => {
    render(<PluginsSection locale="zh-CN" plugins={[]} mcpServers={[]} onNotify={vi.fn()} />);
    const empty = screen.getByTestId('plugins-empty-state');
    expect(empty.textContent).toContain('在对话里');
  });

  it('surfaces explicit host_command_disabled hook isolation notice in PluginDetailView without enable/approve controls and never exposes raw allowed_tools', async () => {
    const pluginMcp: McpServerRecord = {
      id: 'mcp_docs_srv',
      name: 'Docs MCP',
      plugin_name: 'unified-devkit',
      component_key: 'docs',
      source_type: 'git',
      transport: 'streamable_http',
      endpoint_or_cmd: 'https://docs.example.org/mcp',
      manifest_sha256: 'c'.repeat(64),
      allowlist: ['docs.example.org'],
      enabled: true,
      approval_state: 'approved',
      runtime_status: { state: 'connected', tool_count: 1 },
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    const onTestMcpServer = vi.fn(async () => ({
      ok: true,
      server_id: 'mcp_docs_srv',
      name: 'Docs MCP',
      latency_ms: 18,
      tools: [
        {
          name: 'search_docs',
          description: 'Search docs',
          read_only_hint: true,
          risk_tier: 'low' as const,
        },
      ],
    }));

    const view = render(
      <PluginsSection
        locale="en-US"
        plugins={[makeUnifiedClaudePlugin()]}
        mcpServers={[pluginMcp]}
        onPluginComponentAction={vi.fn(async () => undefined)}
        onPatchPluginComponent={vi.fn(async () => undefined)}
        onTestMcpServer={onTestMcpServer}
        onPatchMcpServer={vi.fn(async () => pluginMcp)}
        onNotify={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Unified DevKit/ }));
    await waitFor(() => {
      expect(screen.getByTestId('plugin-hook-isolation-notice')).toBeTruthy();
    });

    // Top isolation notice & per-hook isolation notice both visible
    const banner = screen.getByTestId('plugin-hook-isolation-notice');
    expect(banner.textContent).toContain('Host command hook disabled for safety');
    const hookRow = screen.getByTestId('plugin-component-hook-pre-tool-audit');
    expect(hookRow.textContent).toContain('Host command hook disabled for safety');
    // Fail-closed UI: zero Enable or Approve button inside the isolated hook row
    expect(within(hookRow).queryByRole('button', { name: /Enable/i })).toBeNull();
    expect(within(hookRow).queryByRole('button', { name: /Approve/i })).toBeNull();

    // Live MCP Test connection button works in PluginDetailView
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }));
    await waitFor(() => {
      expect(onTestMcpServer).toHaveBeenCalledWith('mcp_docs_srv');
      expect(screen.getByText('search_docs')).toBeTruthy();
    });

    // NEVER expose raw allowed_tools strings AND zero CJK leaks in English
    expect(view.container.textContent).not.toContain('sandbox_shell');
    expect(view.container.textContent).not.toContain('shell_job');
    expect(view.container.textContent).not.toContain('mcp_docs_search');
    expect(view.container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('surfaces hook_isolation_notices and single-card suggested_permissions on PluginSlipCard without exposing raw allowed_tools', () => {
    const onDecide = vi.fn();
    const slip = {
      id: 'crd_unified_1',
      card_id: 'crd_unified_1',
      kind: 'plugin_setup',
      title: '安装插件 Unified DevKit',
      prompt: '请确认安装以下扩展。',
      operation: 'install',
      plugin_name: 'unified-devkit',
      display_name: 'Unified DevKit',
      source_type: 'git',
      archive_sha256: 'a'.repeat(64),
      hook_isolation_notices: [
        {
          hook_key: 'pre-tool-audit',
          display_name: 'PreToolUse Audit Hook',
          status: 'host_command_disabled',
          host_command_disabled: true,
          isolation_notice:
            'Host command hook disabled for safety: third-party hooks never run on this device.',
        },
      ],
      suggested_permissions: {
        sandbox_shell: true,
        egress_domains: ['api.github.com'],
        reasons: ['Bundled Python script calls api.github.com'],
      },
      components: [
        {
          component_type: 'skill',
          component_key: 'repo-report',
          display_name: 'Repo Report',
          status: 'ready',
          allowed_tools: ['sandbox_shell', 'shell_job'],
          egress_domains: ['api.github.com'],
        },
        {
          component_type: 'hook',
          component_key: 'pre-tool-audit',
          display_name: 'PreToolUse Audit Hook',
          status: 'disabled',
          hook_isolation_status: 'host_command_disabled',
          host_command_disabled: true,
          isolation_notice:
            'Host command hook disabled for safety: third-party hooks never run on this device.',
        },
      ],
    } as unknown as EphemeralSlipPayload;

    const view = render(
      <PluginSlipCard slip={slip} copy={getCopy('zh-CN')} busy={false} onDecide={onDecide} />,
    );

    expect(screen.getByTestId('plugin-card-hook-isolation').textContent).toContain(
      'Host command hook disabled for safety',
    );
    expect(screen.getByTestId('plugin-card-suggested-permissions').textContent).toContain(
      'api.github.com',
    );
    // Zero raw allowed_tools strings exposed on confirmation card
    expect(view.container.textContent).not.toContain('sandbox_shell');
    expect(view.container.textContent).not.toContain('shell_job');

    // Confirming forwards single-card permission selections
    fireEvent.click(screen.getByRole('button', { name: '确认安装' }));
    expect(onDecide).toHaveBeenCalledWith('confirm', {
      approve_sandbox_shell: true,
      approved_egress_domains: ['api.github.com'],
    });
  });

  it('Minor QA copy polish: suppresses raw "Direct MCP server (streamable_http)" in list and detail views and drops stale MCP sub-section copy in email note', async () => {
    const standaloneMcp: McpServerRecord = {
      id: 'mcp_direct_1',
      name: 'Linear Direct',
      plugin_name: 'mcp-linear-direct',
      transport: 'streamable_http',
      endpoint_or_cmd: 'https://mcp.linear.app/mcp',
      manifest_sha256: 'e'.repeat(64),
      allowlist: ['mcp.linear.app'],
      enabled: true,
      runtime_status: { state: 'connected', tool_count: 3 },
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    const rawDirectPlugin: PluginRecord = {
      name: 'mcp-linear-direct',
      display_name: 'Linear Direct',
      description: 'Direct MCP server (streamable_http)',
      version: '1.0.0',
      source_type: 'direct_mcp',
      manifest_sha256: 'e'.repeat(64),
      enabled: true,
      status: 'ready',
      built_in: false,
      components: [],
      installed_at: NOW_ISO,
      updated_at: NOW_ISO,
    };

    const view = render(
      <PluginsSection
        locale="zh-CN"
        plugins={[rawDirectPlugin]}
        mcpServers={[standaloneMcp]}
        onNotify={vi.fn()}
      />,
    );

    expect(view.container.textContent).not.toContain('Direct MCP server');
    expect(view.container.textContent).not.toContain('streamable_http');

    fireEvent.click(screen.getByRole('button', { name: /Linear Direct/ }));
    await waitFor(() => {
      expect(screen.getByText('插件详情')).toBeTruthy();
    });
    expect(view.container.textContent).not.toContain('Direct MCP server');

    // Stale emailPersonalMailboxMcpNote no longer points to retired MCP tool servers subsection
    const zhSettings = getSettingsCopy('zh-CN');
    const enSettings = getSettingsCopy('en-US');
    expect(zhSettings.settings.security.emailPersonalMailboxMcpNote).not.toContain('MCP 工具服务');
    expect(enSettings.settings.security.emailPersonalMailboxMcpNote).not.toContain(
      'MCP tool servers',
    );
  });
});
