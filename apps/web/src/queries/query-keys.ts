import type { UsageRange } from '../lib/types.js';

/**
 * Deterministic hierarchical TanStack Query keys for all server-backed Ailora Web state (ADR-0118).
 * Separating `.list()` from `.detail(id)` guarantees collection invalidation never spuriously
 * refetches closed or unrelated detail dialogs, and entity-keyed invalidation targets one entity.
 */
export const queryKeys = {
  all: ['ailora'] as const,
  bootstrap: (threadId?: string) => ['ailora', 'bootstrap', threadId ?? 'default'] as const,
  settings: () => ['ailora', 'settings'] as const,
  character: () => ['ailora', 'character'] as const,
  modelConfig: () => ['ailora', 'model-config'] as const,
  threads: {
    all: ['ailora', 'threads'] as const,
    list: (includeArchived = true) => ['ailora', 'threads', 'list', includeArchived] as const,
    messages: (threadId: string) => ['ailora', 'threads', 'messages', threadId] as const,
  },
  runs: {
    all: ['ailora', 'runs'] as const,
    list: () => ['ailora', 'runs', 'list'] as const,
    details: () => ['ailora', 'runs', 'detail'] as const,
    detail: (runId: string) => ['ailora', 'runs', 'detail', runId] as const,
  },
  routines: {
    all: ['ailora', 'routines'] as const,
    list: () => ['ailora', 'routines', 'list'] as const,
    details: () => ['ailora', 'routines', 'detail'] as const,
    detail: (routineId: string) => ['ailora', 'routines', 'detail', routineId] as const,
  },
  requests: {
    all: ['ailora', 'requests'] as const,
    list: () => ['ailora', 'requests', 'list'] as const,
    details: () => ['ailora', 'requests', 'detail'] as const,
    detail: (requestId: string) => ['ailora', 'requests', 'detail', requestId] as const,
  },
  attention: {
    all: ['ailora', 'attention'] as const,
    capsule: () => ['ailora', 'attention', 'capsule'] as const,
  },
  goals: {
    all: ['ailora', 'goals'] as const,
    list: () => ['ailora', 'goals', 'list'] as const,
  },
  boards: {
    all: ['ailora', 'boards'] as const,
    list: () => ['ailora', 'boards', 'list'] as const,
  },
  library: {
    all: ['ailora', 'library'] as const,
    list: () => ['ailora', 'library', 'list'] as const,
    trash: () => ['ailora', 'library', 'trash'] as const,
  },
  identity: {
    all: ['ailora', 'identity'] as const,
    docs: () => ['ailora', 'identity', 'docs'] as const,
  },
  mailbox: {
    all: ['ailora', 'mailbox'] as const,
    summary: (limit = 40) => ['ailora', 'mailbox', 'summary', limit] as const,
  },
  browser: {
    all: ['ailora', 'browser'] as const,
    sessions: () => ['ailora', 'browser', 'sessions'] as const,
    sessionDetails: () => ['ailora', 'browser', 'session'] as const,
    session: (sessionId: string) => ['ailora', 'browser', 'session', sessionId] as const,
    siteStates: () => ['ailora', 'browser', 'site-states'] as const,
    bridgeStatus: () => ['ailora', 'browser', 'bridge-status'] as const,
  },
  devices: {
    all: ['ailora', 'devices'] as const,
    list: () => ['ailora', 'devices', 'list'] as const,
    runners: () => ['ailora', 'devices', 'runners'] as const,
  },
  plugins: {
    all: ['ailora', 'plugins'] as const,
    list: () => ['ailora', 'plugins', 'list'] as const,
    mcpServers: () => ['ailora', 'plugins', 'mcp-servers'] as const,
  },
  security: {
    all: ['ailora', 'security'] as const,
    vaultCredentials: () => ['ailora', 'security', 'vault-credentials'] as const,
    approvalPolicy: () => ['ailora', 'security', 'approval-policy'] as const,
    authorizations: () => ['ailora', 'security', 'authorizations'] as const,
    personalVault: () => ['ailora', 'security', 'personal-vault'] as const,
    emailAccounts: () => ['ailora', 'security', 'email-accounts'] as const,
  },
  usage: (range: UsageRange) => ['ailora', 'usage', range] as const,
  catalog: () => ['ailora', 'catalog'] as const,
  backupPreview: () => ['ailora', 'backup-preview'] as const,
  search: (q: string) => ['ailora', 'search', q] as const,
} as const;
