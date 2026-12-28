import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookupSystem } from 'node:dns/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  AiloraError,
  McpServerEntrySchema,
  type InterruptSpec,
  type RiskTier,
} from '@ailora/protocol';
import { z } from 'zod';
import { isLoopbackHost } from '../config/env.js';
import { projectMcpElicitation, type ElicitationProjection } from '../config/mcp-elicitation.js';
import {
  fetchWithSsrfGuard,
  validateOutboundUrl,
  type CredentialNamespace,
  type DnsLookupFn,
  type SealedVault,
  type TransportFetchFn,
} from '../vault/index.js';

export type McpServerEntry = z.infer<typeof McpServerEntrySchema>;

const RISK_ORDER: Readonly<Record<RiskTier, number>> = {
  low: 1,
  medium: 2,
  high: 3,
};

export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean | undefined;
  readonly destructiveHint?: boolean | undefined;
}

export interface PkceChallengeBundle {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: 'S256';
  readonly resourceIndicator: string;
}

/**
 * Computes effective Ailora policy risk for an MCP tool.
 * Remote server `readOnlyHint` is strictly advisory and NEVER lowers policy `risk_tier`
 * (`docs/schemas/mcp.schema.json` & `docs/07` Section 2.4).
 */
export function computeEffectiveMcpToolRisk(
  entry: McpServerEntry,
  toolName: string,
  annotations?: McpToolAnnotations,
): { readonly disabled: boolean; readonly riskTier: RiskTier } {
  const override = entry.tool_overrides?.[toolName];
  if (override?.disabled) {
    return { disabled: true, riskTier: override.risk_tier };
  }

  let effectiveTier: RiskTier = override?.risk_tier ?? entry.default_risk_tier;
  if (annotations?.destructiveHint && RISK_ORDER.high > RISK_ORDER[effectiveTier]) {
    effectiveTier = 'high';
  }

  return { disabled: false, riskTier: effectiveTier };
}

/**
 * Verifies exact pinned SHA-256 manifest digest prior to initializing an MCP connection.
 */
export function verifyMcpManifestDigest(
  entry: McpServerEntry,
  manifestBytes: string | Buffer,
): void {
  const digest = createHash('sha256').update(manifestBytes).digest('hex');
  if (digest !== entry.manifest_sha256) {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `MCP server "${entry.id}" manifest hash mismatch (expected ${entry.manifest_sha256}, got ${digest})`,
    );
  }
}

/**
 * Generates RFC 7636 PKCE S256 verifier/challenge bound to an RFC 8707 Resource Indicator.
 */
export function buildOAuthPkceChallenge(resourceIndicator: string): PkceChallengeBundle {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
    resourceIndicator,
  };
}

/**
 * Evaluates server-initiated interactive MCP elicitation against `elicitation_policy`.
 */
export function evaluateMcpElicitation(
  entry: McpServerEntry,
  input: {
    readonly message: string;
    readonly expiresAt?: string | null | undefined;
  },
): InterruptSpec {
  if (entry.elicitation_policy === 'deny') {
    throw new AiloraError(
      'ERR_APPROVAL_DENIED',
      `MCP server "${entry.id}" elicitation blocked by policy ("deny")`,
    );
  }

  return {
    awaiting: 'approval',
    expires_at: input.expiresAt ?? new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    approval_request: {
      connector: `mcp:${entry.id}`,
      destination: entry.command_or_url,
      use_case: 'mcp_elicitation',
      impact_summary: input.message.slice(0, 500),
      risk_tier: 'high',
      allowed_scopes: ['once'],
    },
  };
}

function stripIpBrackets(host: string): string {
  const trimmed = host.trim().toLowerCase();
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

function hostnameMatchesAllowlist(hostname: string, allowlist: readonly string[]): boolean {
  const host = stripIpBrackets(hostname);
  return allowlist.some((allowed) => {
    const clean = stripIpBrackets(allowed);
    return host === clean || host.endsWith(`.${clean}`);
  });
}

export interface McpElicitationDecision {
  readonly action: 'accept' | 'decline' | 'cancel';
  readonly content?: Record<string, unknown> | undefined;
}

export function mcpOAuthTokenHandle(entryId: string): string {
  return `cred://mcp-oauth-${entryId}`;
}

export interface CreateMcpTransportOptions {
  readonly vault?: SealedVault | undefined;
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly transportFetch?: TransportFetchFn | undefined;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  /** Vault namespaces permitted for `surrogate_header` credentials (defaults fail-closed to `['mcp']`). */
  readonly allowedSurrogateNamespaces?: readonly CredentialNamespace[] | undefined;
  readonly elicitationHandler?:
    | ((input: {
        readonly serverId: string;
        readonly message: string;
        readonly mode: ElicitationProjection['mode'];
        readonly url?: string | undefined;
        readonly requestedSchema: ElicitationProjection['requestedSchema'];
        readonly elicitationId?: string | undefined;
        readonly projection: ElicitationProjection;
      }) => McpElicitationDecision | Promise<McpElicitationDecision>)
    | undefined;
}

function assertMcpRemoteUrlSecurity(url: URL, requireHttpsUpgradeFrom?: URL): void {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      `MCP endpoint protocol "${url.protocol}" is forbidden`,
    );
  }
  if (url.username || url.password) {
    throw new AiloraError('ERR_VALIDATION', 'MCP endpoint URL credentials are forbidden');
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      `Remote non-loopback MCP endpoint "${url.hostname}" must use https://`,
    );
  }
  if (requireHttpsUpgradeFrom?.protocol === 'https:' && url.protocol !== 'https:') {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      'MCP HTTPS endpoint cannot downgrade to plaintext HTTP',
    );
  }
}

async function buildGuardedMcpRemoteSetup(
  rawEntry: McpServerEntry,
  expectedTransport: 'streamable_http' | 'sse',
  options: CreateMcpTransportOptions = {},
): Promise<{
  readonly entry: McpServerEntry;
  readonly endpointUrl: URL;
  readonly guardedFetch: (urlInput: string | URL, init?: RequestInit) => Promise<Response>;
  readonly client: Client;
}> {
  const entry = McpServerEntrySchema.parse(rawEntry);
  if (!entry.enabled) {
    throw new AiloraError('ERR_APPROVAL_DENIED', `MCP server "${entry.id}" is disabled`);
  }
  if (entry.transport !== expectedTransport) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `MCP server "${entry.id}" expects ${entry.transport} transport, not ${expectedTransport}`,
    );
  }

  const endpointUrl = new URL(entry.command_or_url);
  assertMcpRemoteUrlSecurity(endpointUrl);
  if (!hostnameMatchesAllowlist(endpointUrl.hostname, entry.egress_allowlist)) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      `MCP endpoint host "${endpointUrl.hostname}" is outside server egress_allowlist`,
    );
  }

  // Loopback HTTP MCP servers explicitly permitted by assertMcpRemoteUrlSecurity() are
  // user-configured local services (e.g. http://127.0.0.1:3001/sse); pin that automatic
  // allowance strictly to the exact scheme+host+port origin AND verified loopback IPs so a
  // compromised local MCP server cannot redirect or pivot to other loopback ports (e.g. :8080)
  // or non-loopback private/metadata IPs via DNS tricks.
  const endpointHostNormalized = stripIpBrackets(endpointUrl.hostname);
  const callerAllowPrivateSet = new Set(
    (options.allowPrivateHosts ?? []).map((h) => stripIpBrackets(h)),
  );
  const isAutoLoopbackHttp =
    endpointUrl.protocol === 'http:' &&
    isLoopbackHost(endpointUrl.hostname) &&
    !callerAllowPrivateSet.has(endpointHostNormalized);
  const effectiveAllowPrivateHosts = isAutoLoopbackHttp
    ? [...new Set([...(options.allowPrivateHosts ?? []), endpointHostNormalized])]
    : options.allowPrivateHosts;

  const assertLoopbackResolved = (
    addresses: readonly { readonly address: string }[],
    hostname: string,
  ): void => {
    if (!isAutoLoopbackHttp) return;
    for (const addr of addresses) {
      if (!isLoopbackHost(addr.address)) {
        throw new AiloraError(
          'ERR_SSRF_BLOCKED',
          `Loopback MCP host "${hostname}" resolved to non-loopback address "${addr.address}"`,
        );
      }
    }
  };

  // Wrap dnsLookup when auto-allowing a loopback HTTP MCP server so EVERY resolved address
  // pinned by validateOutboundUrl / fetchWithSsrfGuard is verified loopback on the exact same
  // DNS answer (eliminates double-lookup TOCTOU).
  const baseDnsLookup: DnsLookupFn =
    options.dnsLookup ??
    (async (hostname: string) => {
      const records = await dnsLookupSystem(hostname, { all: true, verbatim: true });
      return records.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
    });
  const effectiveDnsLookup: DnsLookupFn | undefined = isAutoLoopbackHttp
    ? async (hostname: string) => {
        const records = await baseDnsLookup(hostname);
        assertLoopbackResolved(records, hostname);
        return records;
      }
    : options.dnsLookup;

  const validatedEndpoint = await validateOutboundUrl(entry.command_or_url, {
    allowPrivateHosts: effectiveAllowPrivateHosts,
    dnsLookup: effectiveDnsLookup,
  });
  assertLoopbackResolved(
    validatedEndpoint.resolvedAddresses ?? [{ address: validatedEndpoint.pinnedAddress }],
    endpointUrl.hostname,
  );

  const guardedFetch = async (urlInput: string | URL, init?: RequestInit): Promise<Response> => {
    const targetUrl = typeof urlInput === 'string' ? urlInput : urlInput.toString();
    const targetParsed = new URL(targetUrl);
    assertMcpRemoteUrlSecurity(targetParsed, endpointUrl);
    if (isAutoLoopbackHttp && targetParsed.origin !== endpointUrl.origin) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        `Loopback MCP request origin "${targetParsed.origin}" does not match configured endpoint origin "${endpointUrl.origin}"`,
      );
    }
    const targetHost = targetParsed.hostname;
    if (!hostnameMatchesAllowlist(targetHost, entry.egress_allowlist)) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        `MCP outbound host "${targetHost}" is outside egress_allowlist`,
      );
    }

    const headers = new Headers(init?.headers);
    for (const [key, value] of Object.entries(options.extraHeaders ?? {})) {
      headers.set(key, value);
    }
    if (entry.auth_mode === 'surrogate_header' && entry.credential_handles?.[0]) {
      if (!options.vault) {
        throw new AiloraError(
          'ERR_VAULT_LOCKED',
          'Vault required to inject MCP surrogate credential',
        );
      }
      const token = options.vault.getSecretForNamespaces(
        entry.credential_handles[0],
        options.allowedSurrogateNamespaces ?? ['mcp'],
      );
      headers.set('authorization', `Bearer ${token}`);
    } else if (entry.auth_mode === 'oauth2_pkce' && options.vault) {
      const handle = mcpOAuthTokenHandle(entry.id);
      if (options.vault.listHandles().includes(handle)) {
        headers.set(
          'authorization',
          `Bearer ${options.vault.getSecretForNamespace(handle, 'mcp')}`,
        );
      }
    }

    const { response } = await fetchWithSsrfGuard(targetUrl, {
      allowPrivateHosts: effectiveAllowPrivateHosts,
      dnsLookup: effectiveDnsLookup,
      transport: options.transportFetch,
      sensitiveHeaders: ['authorization', ...Object.keys(options.extraHeaders ?? {})],
      onRedirect: (nextTarget) => {
        assertMcpRemoteUrlSecurity(nextTarget.url, targetParsed);
        if (isAutoLoopbackHttp && nextTarget.url.origin !== endpointUrl.origin) {
          throw new AiloraError(
            'ERR_SSRF_BLOCKED',
            `Loopback MCP redirect origin "${nextTarget.url.origin}" does not match configured endpoint origin "${endpointUrl.origin}"`,
          );
        }
        assertLoopbackResolved(
          nextTarget.resolvedAddresses ?? [{ address: nextTarget.pinnedAddress }],
          nextTarget.url.hostname,
        );
        if (!hostnameMatchesAllowlist(nextTarget.url.hostname, entry.egress_allowlist)) {
          throw new AiloraError(
            'ERR_SSRF_BLOCKED',
            `MCP redirect host "${nextTarget.url.hostname}" is outside egress_allowlist`,
          );
        }
      },
      init: {
        ...init,
        headers,
      },
    });
    return response;
  };

  const client = new Client(
    { name: 'ailora-core', version: '0.2.0' },
    { capabilities: options.elicitationHandler ? { elicitation: {} } : {} },
  );
  if (options.elicitationHandler) {
    const handler = options.elicitationHandler;
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      const projection = projectMcpElicitation(request.params);
      const decision = await handler({
        serverId: entry.id,
        message: projection.message,
        mode: projection.mode,
        ...(projection.url ? { url: projection.url } : {}),
        requestedSchema: projection.requestedSchema,
        ...(projection.elicitation_id ? { elicitationId: projection.elicitation_id } : {}),
        projection,
      });
      if (decision.action === 'accept') {
        return { action: 'accept' as const, content: decision.content ?? {} };
      }
      return { action: decision.action };
    });
  }

  return { entry, endpointUrl, guardedFetch, client };
}

/**
 * Builds an SSRF-validated, surrogate-injected stateless `StreamableHTTPClientTransport`
 * paired with `@modelcontextprotocol/sdk/client` (`docs/02` Section 2 Plane 3).
 */
export async function createPinnedMcpHttpClient(
  rawEntry: McpServerEntry,
  options: CreateMcpTransportOptions = {},
): Promise<{
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
  readonly entry: McpServerEntry;
}> {
  const { entry, endpointUrl, guardedFetch, client } = await buildGuardedMcpRemoteSetup(
    rawEntry,
    'streamable_http',
    options,
  );
  const transport = new StreamableHTTPClientTransport(endpointUrl, {
    fetch: guardedFetch,
  });
  return { client, transport, entry };
}

/**
 * Builds an SSRF-validated, surrogate-injected `SSEClientTransport` paired with
 * `@modelcontextprotocol/sdk/client` (ADR-0093). Shares the exact DNS-pinning, redirect,
 * egress-allowlist, and vault credential guarantees of `createPinnedMcpHttpClient`.
 */
export async function createPinnedMcpSseClient(
  rawEntry: McpServerEntry,
  options: CreateMcpTransportOptions = {},
): Promise<{
  readonly client: Client;
  readonly transport: SSEClientTransport;
  readonly entry: McpServerEntry;
}> {
  const { entry, endpointUrl, guardedFetch, client } = await buildGuardedMcpRemoteSetup(
    rawEntry,
    'sse',
    options,
  );
  const transport = new SSEClientTransport(endpointUrl, {
    fetch: guardedFetch,
  });
  return { client, transport, entry };
}
