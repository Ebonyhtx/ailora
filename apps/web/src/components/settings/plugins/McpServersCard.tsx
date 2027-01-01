import type { McpToolOverride, McpTransportKind } from '../../../lib/types.js';

export interface CreateDirectMcpInput {
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly endpoint_or_cmd: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly allowlist?: readonly string[] | undefined;
  readonly credential_handle?: string | undefined;
  readonly auth_mode?: 'none' | 'surrogate_header' | 'oauth2_pkce' | undefined;
  readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
  readonly confirmed?: boolean | undefined;
}

export interface PatchDirectMcpInput {
  readonly enabled?: boolean | undefined;
  readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
  readonly tool_overrides?: Readonly<Record<string, McpToolOverride>> | undefined;
  readonly confirmed?: boolean | undefined;
}
