import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  isExactOriginMatch,
  normalizeOrigin,
  originFromUrl,
  type BrowserSnapshot,
} from '@ailora/protocol';
import {
  ApprovalGate,
  AutonomyGrantStore,
  ConnectorPolicyStore,
  PreapprovalStore,
} from '../approval/index.js';
import { PlaywrightCdpBrowserEngine } from '../capabilities/index.js';
import type { ManagedBrowserEngine } from '../capabilities/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { BrowserSessionManager } from '../orchestrator/index.js';

const T0 = Date.parse('2026-12-18T10:00:00.000Z');
const SECRET = 'p@ss word!%42/é';

function snapshotForUrl(url: string, overrides: Partial<BrowserSnapshot> = {}): BrowserSnapshot {
  return {
    url,
    title: overrides.title ?? 'Example Page',
    text: overrides.text ?? `Page content for ${url}`,
    is_login_page: overrides.is_login_page ?? false,
    has_captcha: overrides.has_captcha ?? false,
    looks_like_payment: overrides.looks_like_payment ?? false,
  };
}

class FillBrowserEngine implements ManagedBrowserEngine {
  readonly state = new Map<string, BrowserSnapshot>();
  readonly fillCalls: Array<{
    readonly sessionId: string;
    readonly origin: string;
    readonly username: string;
    readonly secret: string;
  }> = [];
  nextFillUrl: string | null = null;
  fillError: Error | null = null;
  preflightError: Error | null = null;
  preflightCalls = 0;
  echoSecretInMetadata = false;

  async open(input: Parameters<ManagedBrowserEngine['open']>[0]): Promise<void> {
    this.state.set(input.sessionId, snapshotForUrl('about:blank'));
  }

  async navigate(
    sessionId: string,
    url: string,
  ): Promise<{
    readonly url: string;
    readonly title: string;
    readonly status: number;
    readonly snapshot: BrowserSnapshot;
  }> {
    const snapshot = snapshotForUrl(url, { is_login_page: url.includes('/login') });
    this.state.set(sessionId, snapshot);
    return { url, title: snapshot.title, status: 200, snapshot };
  }

  async snapshot(sessionId: string): Promise<BrowserSnapshot> {
    return this.state.get(sessionId) ?? snapshotForUrl('about:blank');
  }

  async click(sessionId: string): Promise<BrowserSnapshot> {
    return this.snapshot(sessionId);
  }

  async type(sessionId: string): Promise<BrowserSnapshot> {
    return this.snapshot(sessionId);
  }

  async preflightFillCredential(): Promise<void> {
    this.preflightCalls += 1;
    if (this.preflightError) throw this.preflightError;
  }

  async fillCredential(
    sessionId: string,
    input: { readonly origin: string; readonly username: string; readonly secret: string },
  ): Promise<BrowserSnapshot> {
    this.fillCalls.push({ sessionId, ...input });
    if (this.fillError) throw this.fillError;
    const current = await this.snapshot(sessionId);
    const baseUrl = this.nextFillUrl ?? current.url;
    const next = snapshotForUrl(
      this.echoSecretInMetadata
        ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}${new URLSearchParams({ token: input.secret }).toString()}`
        : baseUrl,
      {
        title: this.echoSecretInMetadata ? `Welcome ${input.secret}` : current.title,
        text: this.echoSecretInMetadata ? `${current.text} ${input.secret}` : current.text,
        is_login_page: true,
      },
    );
    this.state.set(sessionId, next);
    return next;
  }

  async scroll(sessionId: string): Promise<BrowserSnapshot> {
    return this.snapshot(sessionId);
  }

  async screenshot(): Promise<{ readonly data: Buffer; readonly mimeType: string }> {
    return {
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      mimeType: 'image/png',
    };
  }

  async handback(sessionId: string): Promise<BrowserSnapshot> {
    return this.snapshot(sessionId);
  }

  async close(sessionId: string): Promise<void> {
    this.state.delete(sessionId);
  }
}

function setup(options?: {
  readonly withoutResolver?: boolean;
  readonly resolverError?: AiloraError;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-autofill-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const approvalGate = new ApprovalGate(db);
  const preapprovalStore = new PreapprovalStore(db);
  const connectorPolicy = new ConnectorPolicyStore(db);
  const engine = new FillBrowserEngine();
  const registeredSecrets: string[] = [];
  const clock = { now: T0 };
  const nowIso = new Date(T0).toISOString();
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
  ).run(nowIso, nowIso);
  for (const runId of ['run_auto_1', 'run_sg_1']) {
    db.prepare(
      `INSERT INTO runs (
         id, thread_id, mode, title, status, durability,
         max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at
       ) VALUES (?, 'thread_main', 'react', 'Autofill test run', 'running', 'async',
                 12, 2.0, 60000, ?, ?, ?, ?)`,
    ).run(runId, `idem-${runId}`, `tr-${runId}`, nowIso, nowIso);
  }
  db.prepare(
    `INSERT INTO personal_vault_items (
       id, name, site_url, origin, username, credential_handle, notes, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'pvi_test',
    'GitHub Account',
    'https://github.com',
    'https://github.com',
    'reader@example.com',
    'cred://pvault_test',
    null,
    nowIso,
    nowIso,
  );
  // ADR-0083 Phase 2: agent browser reads require an explicit site scope; these
  // autofill tests exercise credential preflight/redaction on already-scoped pages.
  const grantStore = new AutonomyGrantStore(db);
  for (const origin of [
    'https://example.com',
    'https://github.com',
    'https://login.github.com',
    'https://sub.example.com',
  ]) {
    grantStore.createGrant({
      spec: { kind: 'site', scope: { connector: 'browser', origin }, constraints: {} },
      sourceKind: 'approval_remember',
      actorDeviceId: 'dev_test',
      nowMs: T0,
    });
  }
  const manager = new BrowserSessionManager({
    db,
    dataDir: dir,
    approvalGate,
    preapprovalStore,
    connectorPolicy,
    managedEngine: engine,
    validateRequestUrl: async () => undefined,
    now: () => clock.now,
    ...(options?.withoutResolver
      ? {}
      : options?.resolverError
        ? {
            resolveCredentialSecret: () => {
              throw options.resolverError;
            },
            registerSecret: (secret: string) => registeredSecrets.push(secret),
          }
        : {
            resolveCredentialSecret: (handle: string) => {
              if (handle !== 'cred://pvault_test') {
                throw new AiloraError('ERR_VAULT_HANDLE_MISSING', 'missing test handle');
              }
              return SECRET;
            },
            registerSecret: (secret: string) => registeredSecrets.push(secret),
          }),
  });
  return {
    dir,
    db,
    approvalGate,
    preapprovalStore,
    connectorPolicy,
    engine,
    manager,
    registeredSecrets,
    clock,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function approveFill(
  gate: ApprovalGate,
  nowMs: number,
  overrides: {
    readonly connector?: string;
    readonly destination?: string;
    readonly useCase?: string;
    readonly decision?: 'approve' | 'deny';
  } = {},
): string {
  const pending = gate.createPendingApproval({
    runId: 'run_auto_1',
    cardMessageId: `msg_fill_${nowMs}`,
    connector: overrides.connector ?? 'browser',
    destination: overrides.destination ?? 'https://github.com',
    useCase: overrides.useCase ?? 'browser_fill_credential',
    impactSummary: '在 GitHub Account 填充个人凭据',
    scope: 'once',
    riskTier: 'high',
    nowMs,
  });
  gate.decideApproval(
    pending.id,
    {
      decision: overrides.decision ?? 'approve',
      decided_by_device_id: 'dev_test',
    },
    { nowMs },
  );
  return pending.id;
}

describe('ADR-0064 personal vault origin model and managed-CDP credential fill', () => {
  it('normalizes exact origins and handles blank allowlists fail-closed', async () => {
    expect(normalizeOrigin('HTTPS://Example.COM:443/login?x=1')).toBe('https://example.com');
    expect(normalizeOrigin('example.com', { assumeHttps: true })).toBe('https://example.com');
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeOrigin('https://*.example.com')).toBeNull();
    expect(normalizeOrigin('https://user:pass@example.com/path')).toBeNull();
    expect(normalizeOrigin('https://Exa mple.com/login?x=1')).toBeNull();
    expect(normalizeOrigin('https://exa%20mple.com/login')).toBeNull();
    expect(normalizeOrigin('https://internal_host.example.com')).toBe(
      'https://internal_host.example.com',
    );
    expect(normalizeOrigin('https://-bad.example.com')).toBeNull();
    expect(normalizeOrigin('https://bad..example.com')).toBeNull();
    expect(normalizeOrigin('https://[::1]:8080/login')).toBe('https://[::1]:8080');
    expect(normalizeOrigin('https://xn--exmple-cua.com/path')).toBe('https://xn--exmple-cua.com');
    expect(originFromUrl('https://Example.com/path')).toBe('https://example.com');
    expect(isExactOriginMatch('https://sub.example.com', 'https://example.com')).toBe(false);

    const h = setup();
    try {
      const blank = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
      });
      await expect(
        h.manager.performAction({
          session_id: blank.id,
          action: 'navigate',
          url: 'https://example.com/',
        }),
      ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });

      const exact = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://example.com'],
      });
      expect(exact.site).toBe('');
      await expect(
        h.manager.performAction({
          session_id: exact.id,
          action: 'navigate',
          url: 'https://sub.example.com/',
        }),
      ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
      await expect(
        h.manager.performAction({
          session_id: exact.id,
          action: 'navigate',
          url: 'http://example.com/',
        }),
      ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
      const ok = await h.manager.performAction({
        session_id: exact.id,
        action: 'navigate',
        url: 'https://example.com/account',
      });
      expect(ok.ok).toBe(true);
      expect(ok.session.site).toBe('https://example.com');
    } finally {
      h.cleanup();
    }
  });

  it('requires a fresh high-risk once approval, fills on the exact origin and leaks no secret', async () => {
    const h = setup();
    try {
      const session = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://github.com'],
        url: 'https://github.com/login',
      });
      const request = {
        session_id: session.id,
        credential_item_id: 'pvi_test',
        origin: 'https://github.com',
      };
      let pendingError: unknown;
      try {
        await h.manager.fillCredential(request);
      } catch (err) {
        pendingError = err;
      }
      expect(pendingError).toBeInstanceOf(AiloraError);
      const approvalError = pendingError as AiloraError;
      expect(approvalError.code).toBe('ERR_APPROVAL_REQUIRED');
      expect(JSON.stringify(approvalError.details)).toContain('browser_fill_credential');
      expect(JSON.stringify(approvalError.details)).not.toContain(SECRET);
      expect(h.engine.fillCalls).toHaveLength(0);

      const approvalId = approveFill(h.approvalGate, T0);
      const result = await h.manager.fillCredential({
        ...request,
        approval_id: approvalId,
      });
      expect(result.ok).toBe(true);
      expect(result.needs_takeover).toBe(true);
      expect(result.reason).toBe('login');
      expect(result.session.state).toBe('paused');
      expect(result.session.pause_reason).toBe('login');
      expect(result.session.url).toBe('https://github.com/login');
      expect(h.engine.fillCalls).toEqual([
        {
          sessionId: session.id,
          origin: 'https://github.com',
          username: 'reader@example.com',
          secret: SECRET,
        },
      ]);
      expect(h.registeredSecrets.length).toBeGreaterThan(0);
      expect(h.registeredSecrets.every((secret) => secret === SECRET)).toBe(true);
      expect(JSON.stringify(result)).not.toContain(SECRET);
      const eventRows = h.db
        .prepare('SELECT action, detail_json FROM browser_session_events WHERE session_id = ?')
        .all(session.id) as Array<{ action: string; detail_json: string }>;
      const fillEvent = eventRows.find((row) => row.action === 'fill_credential');
      expect(fillEvent).toBeDefined();
      expect(fillEvent?.detail_json).not.toContain(SECRET);
      expect(fillEvent?.detail_json).toContain('pvi_test');
      const audit = h.db
        .prepare("SELECT metadata_json FROM audit_logs WHERE action = 'personal_vault.used'")
        .get() as { metadata_json: string };
      expect(audit.metadata_json).toContain('https://github.com');
      expect(audit.metadata_json).not.toContain(SECRET);
    } finally {
      h.cleanup();
    }
  });

  it('keeps the single-use approval unconsumed when preflight or vault resolution fails', async () => {
    const h = setup();
    try {
      const session = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://github.com'],
        url: 'https://github.com/login',
      });
      const approvalId = approveFill(h.approvalGate, T0);
      h.engine.preflightError = new AiloraError(
        'ERR_VALIDATION',
        'No password field was found on the current page for credential autofill',
      );
      await expect(
        h.manager.fillCredential({
          session_id: session.id,
          credential_item_id: 'pvi_test',
          origin: 'https://github.com',
          approval_id: approvalId,
        }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
      expect(h.engine.preflightCalls).toBe(1);
      expect(h.engine.fillCalls).toHaveLength(0);
      expect(h.approvalGate.getById(approvalId)?.consumed_at).toBeNull();

      h.engine.preflightError = null;
      const filled = await h.manager.fillCredential({
        session_id: session.id,
        credential_item_id: 'pvi_test',
        origin: 'https://github.com',
        approval_id: approvalId,
      });
      expect(filled.ok).toBe(true);
      expect(h.approvalGate.getById(approvalId)?.consumed_at).toBeTruthy();
    } finally {
      h.cleanup();
    }

    const locked = setup({ resolverError: new AiloraError('ERR_VAULT_LOCKED', 'locked') });
    try {
      const session = await locked.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://github.com'],
        url: 'https://github.com/login',
      });
      const approvalId = approveFill(locked.approvalGate, T0);
      await expect(
        locked.manager.fillCredential({
          session_id: session.id,
          credential_item_id: 'pvi_test',
          origin: 'https://github.com',
          approval_id: approvalId,
        }),
      ).rejects.toMatchObject({ code: 'ERR_VAULT_LOCKED' });
      expect(locked.engine.fillCalls).toHaveLength(0);
      expect(locked.approvalGate.getById(approvalId)?.consumed_at).toBeNull();
    } finally {
      locked.cleanup();
    }
  });

  it('marks navigation_blocked on preflight origin refusal and requires preflight support without consuming approval', async () => {
    const h = setup();
    try {
      const session = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://github.com'],
        url: 'https://github.com/login',
      });
      const request = {
        session_id: session.id,
        credential_item_id: 'pvi_test',
        origin: 'https://github.com',
      };

      const missingPreflightApproval = approveFill(h.approvalGate, T0);
      const originalPreflight = h.engine.preflightFillCredential.bind(h.engine);
      Object.defineProperty(h.engine, 'preflightFillCredential', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      await expect(
        h.manager.fillCredential({ ...request, approval_id: missingPreflightApproval }),
      ).rejects.toMatchObject({ code: 'ERR_SANDBOX_BROKER_UNAVAILABLE' });
      expect(h.engine.fillCalls).toHaveLength(0);
      expect(h.approvalGate.getById(missingPreflightApproval)?.consumed_at).toBeNull();
      Object.defineProperty(h.engine, 'preflightFillCredential', {
        value: originalPreflight,
        configurable: true,
        writable: true,
      });

      h.engine.preflightError = new AiloraError(
        'ERR_SSRF_BLOCKED',
        'Credential autofill refused: the page origin changed',
      );
      const blockedApproval = approveFill(h.approvalGate, T0 + 1);
      const blocked = await h.manager.fillCredential({
        ...request,
        approval_id: blockedApproval,
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.reason).toBe('navigation_blocked');
      expect(blocked.session.state).toBe('paused');
      expect(blocked.session.pause_reason).toBe('navigation_blocked');
      expect(h.engine.preflightCalls).toBe(1);
      expect(h.engine.fillCalls).toHaveLength(0);
      expect(h.approvalGate.getById(blockedApproval)?.consumed_at).toBeNull();
      expect(
        (
          h.db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'personal_vault.used'")
            .get() as { cnt: number }
        ).cnt,
      ).toBe(0);
      expect(JSON.stringify(blocked)).not.toContain(SECRET);
    } finally {
      h.cleanup();
    }
  });

  it('redacts the reflected secret from title, URL, text, stored snapshot and events', async () => {
    const h = setup();
    try {
      const session = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://github.com'],
        url: 'https://github.com/login',
      });
      h.engine.echoSecretInMetadata = true;
      const approvalId = approveFill(h.approvalGate, T0);
      const result = await h.manager.fillCredential({
        session_id: session.id,
        credential_item_id: 'pvi_test',
        origin: 'https://github.com',
        approval_id: approvalId,
      });
      expect(result.ok).toBe(true);
      const serialized = JSON.stringify(result);
      const formEncoded = new URLSearchParams({ token: SECRET }).toString().slice(6);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain(encodeURIComponent(SECRET));
      expect(serialized).not.toContain(formEncoded);
      expect(serialized).not.toContain(
        encodeURIComponent(SECRET).replace(/%[0-9A-F]{2}/g, (match) => match.toLowerCase()),
      );
      expect(serialized).toContain('[redacted]');
      const stored = h.db
        .prepare('SELECT last_snapshot_json FROM browser_sessions WHERE id = ?')
        .get(session.id) as { last_snapshot_json: string };
      expect(stored.last_snapshot_json).not.toContain(SECRET);
      expect(stored.last_snapshot_json).toContain('[redacted]');
      const events = h.db
        .prepare('SELECT url, detail_json FROM browser_session_events WHERE session_id = ?')
        .all(session.id);
      expect(JSON.stringify(events)).not.toContain(SECRET);
      expect(JSON.stringify(events)).toContain('[redacted]');
    } finally {
      h.cleanup();
    }
  });

  it('redacts later snapshots, handback, events and event logs after a reflected secret fill', async () => {
    const h = setup();
    try {
      const session = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://github.com'],
        url: 'https://github.com/login',
      });
      h.engine.echoSecretInMetadata = true;
      const approvalId = approveFill(h.approvalGate, T0);
      const fill = await h.manager.fillCredential({
        session_id: session.id,
        credential_item_id: 'pvi_test',
        origin: 'https://github.com',
        approval_id: approvalId,
      });
      expect(fill.ok).toBe(true);

      // Let takeover/handback complete while the page still reflects the filled secret.
      const reflectedState = h.engine.state.get(session.id);
      expect(reflectedState).toBeDefined();
      h.engine.state.set(session.id, { ...reflectedState!, is_login_page: false });
      const takeover = await h.manager.performAction({
        session_id: session.id,
        action: 'takeover',
      });
      expect(takeover.ok).toBe(true);
      const handback = await h.manager.performAction({
        session_id: session.id,
        action: 'handback',
        actor: 'user',
      });
      expect(handback.ok).toBe(true);
      const snapshot = await h.manager.performAction({
        session_id: session.id,
        action: 'snapshot',
      });
      expect(snapshot.ok).toBe(true);

      const formEncoded = new URLSearchParams({ token: SECRET }).toString().slice(6);
      const mixedPercent = encodeURIComponent(SECRET).replace(
        /%[0-9A-F]{2}/g,
        (match, offset: number) => (offset % 2 === 0 ? match : match.toLowerCase()),
      );
      for (const payload of [fill, handback, snapshot]) {
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain(SECRET);
        expect(serialized).not.toContain(encodeURIComponent(SECRET));
        expect(serialized).not.toContain(formEncoded);
        expect(serialized).not.toContain(mixedPercent);
        expect(serialized).toContain('[redacted]');
      }

      const stored = h.db
        .prepare('SELECT url, title, last_snapshot_json FROM browser_sessions WHERE id = ?')
        .get(session.id);
      const events = h.db
        .prepare('SELECT url, detail_json FROM browser_session_events WHERE session_id = ?')
        .all(session.id);
      const logs = h.db
        .prepare('SELECT payload_json FROM event_log WHERE payload_json LIKE ?')
        .all(`%${session.id}%`);
      const persisted = JSON.stringify({ stored, events, logs });
      expect(persisted).not.toContain(SECRET);
      expect(persisted).not.toContain(encodeURIComponent(SECRET));
      expect(persisted).not.toContain(formEncoded);
      expect(persisted).not.toContain(mixedPercent);
      expect(persisted).toContain('[redacted]');
    } finally {
      h.cleanup();
    }
  });

  it('marks the session navigation_blocked when the managed engine detects an origin change', async () => {
    const h = setup();
    try {
      const session = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://github.com'],
        url: 'https://github.com/login',
      });
      const approvalId = approveFill(h.approvalGate, T0);
      h.engine.fillError = new AiloraError(
        'ERR_SSRF_BLOCKED',
        'Credential autofill refused: the page origin changed or does not match',
      );
      const result = await h.manager.fillCredential({
        session_id: session.id,
        credential_item_id: 'pvi_test',
        origin: 'https://github.com',
        approval_id: approvalId,
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('navigation_blocked');
      expect(result.session.state).toBe('paused');
      expect(result.session.pause_reason).toBe('navigation_blocked');
      await expect(
        h.manager.performAction({ session_id: session.id, action: 'snapshot' }),
      ).rejects.toMatchObject({ code: 'ERR_BROWSER_TAKEOVER_REQUIRED' });
      expect(
        (
          h.db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'personal_vault.used'")
            .get() as { cnt: number }
        ).cnt,
      ).toBe(0);
      const blockedEvent = h.db
        .prepare(
          "SELECT detail_json FROM browser_session_events WHERE session_id = ? AND action = 'fill_credential' ORDER BY created_at DESC LIMIT 1",
        )
        .get(session.id) as { detail_json: string };
      expect(blockedEvent.detail_json).toContain('origin_mismatch');
      expect(blockedEvent.detail_json).not.toContain(SECRET);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed on denied approval, origin mismatch, extension tabs, missing resolver and redirects', async () => {
    const h = setup();
    try {
      const session = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://github.com'],
        url: 'https://github.com/login',
      });
      const request = {
        session_id: session.id,
        credential_item_id: 'pvi_test',
        origin: 'https://github.com',
      };

      // Wrong requested origin and vault item id never even reach approval or the engine.
      await expect(
        h.manager.fillCredential({ ...request, origin: 'https://evil.example.com' }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
      await expect(
        h.manager.fillCredential({ ...request, credential_item_id: 'pvi_missing' }),
      ).rejects.toMatchObject({ code: 'ERR_NOT_FOUND' });
      expect(h.engine.fillCalls).toHaveLength(0);

      const deniedId = approveFill(h.approvalGate, T0, { decision: 'deny' });
      await expect(
        h.manager.fillCredential({ ...request, approval_id: deniedId }),
      ).rejects.toBeInstanceOf(AiloraError);
      expect(h.engine.fillCalls).toHaveLength(0);

      const wrongDestinationApproval = approveFill(h.approvalGate, T0 + 2, {
        destination: 'https://evil.example.com',
      });
      await expect(
        h.manager.fillCredential({ ...request, approval_id: wrongDestinationApproval }),
      ).rejects.toBeInstanceOf(AiloraError);
      expect(h.engine.fillCalls).toHaveLength(0);

      h.db
        .prepare(
          "UPDATE browser_sessions SET state = 'paused', pause_reason = 'captcha' WHERE id = ?",
        )
        .run(session.id);
      await expect(h.manager.fillCredential(request)).rejects.toMatchObject({
        code: 'ERR_BROWSER_TAKEOVER_REQUIRED',
      });
      h.db
        .prepare(
          "UPDATE browser_sessions SET state = 'user_takeover', pause_reason = NULL WHERE id = ?",
        )
        .run(session.id);
      await expect(h.manager.fillCredential(request)).rejects.toMatchObject({
        code: 'ERR_BROWSER_TAKEOVER_REQUIRED',
      });
      h.db
        .prepare(
          "UPDATE browser_sessions SET state = 'paused', pause_reason = 'rate_limited' WHERE id = ?",
        )
        .run(session.id);
      await expect(h.manager.fillCredential(request)).rejects.toMatchObject({
        code: 'ERR_CONNECTOR_RATE_LIMITED',
      });
      h.db
        .prepare(
          "UPDATE browser_sessions SET state = 'paused', pause_reason = 'login' WHERE id = ?",
        )
        .run(session.id);

      const subdomainSession = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://login.github.com'],
        url: 'https://login.github.com/signin',
      });
      await expect(
        h.manager.fillCredential({
          session_id: subdomainSession.id,
          credential_item_id: 'pvi_test',
          origin: 'https://github.com',
        }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });

      const extensionIso = new Date(T0).toISOString();
      h.db
        .prepare(
          `INSERT INTO browser_sessions (
             id, run_id, thread_id, provider, state, pause_reason, url, title, site,
             allowed_domains_json, profile_key, control_actor, tab_id, lease_owner, card_id, card_message_id,
             last_screenshot_path, last_snapshot_json, last_action_json,
             created_at, last_activity_at, ended_at, end_reason, updated_at
           ) VALUES ('brs_ext_test', 'run_auto_1', NULL, 'extension-tab', 'agent_control', NULL,
             'https://github.com/login', 'GitHub', 'https://github.com', '["https://github.com"]',
             NULL, 'agent', 'tab_1', NULL, NULL, NULL, NULL, '{}', '{}', ?, ?, NULL, NULL, ?)`,
        )
        .run(extensionIso, extensionIso, extensionIso);
      await expect(
        h.manager.fillCredential({ ...request, session_id: 'brs_ext_test' }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });

      // Cross-origin redirect after fill is rejected and pauses the session without success audit.
      h.engine.nextFillUrl = 'https://evil.example.com/steal';
      const redirectApproval = approveFill(h.approvalGate, T0 + 1);
      const redirected = await h.manager.fillCredential({
        ...request,
        approval_id: redirectApproval,
      });
      expect(redirected.ok).toBe(false);
      expect(redirected.reason).toBe('navigation_blocked');
      expect(redirected.session.state).toBe('paused');
      expect(JSON.stringify(redirected)).not.toContain(SECRET);
      expect(
        (
          h.db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'personal_vault.used'")
            .get() as { cnt: number }
        ).cnt,
      ).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed when the vault resolver is missing and enforces browser session grant TTL/origin', async () => {
    const h = setup({ withoutResolver: true });
    try {
      const session = await h.manager.openSession({
        runId: 'run_auto_1',
        provider: 'server-headless',
        allowedDomains: ['https://github.com'],
        url: 'https://github.com/login',
      });
      const approvalId = approveFill(h.approvalGate, T0);
      await expect(
        h.manager.fillCredential({
          session_id: session.id,
          credential_item_id: 'pvi_test',
          origin: 'https://github.com',
          approval_id: approvalId,
        }),
      ).rejects.toMatchObject({ code: 'ERR_VAULT_LOCKED' });

      const store = new AutonomyGrantStore(h.db);
      const siteSpec = {
        kind: 'site' as const,
        scope: { connector: 'browser' as const, origin: 'https://example.com' },
        constraints: { run_id: 'run_sg_1', legacy_action_class: 'click' as const },
      };
      const grant = store.createGrant({
        spec: siteSpec,
        sourceKind: 'approval_remember',
        sourceRef: 'apr_site',
        actorDeviceId: 'dev_test',
        nowMs: T0,
        expiresAt: new Date(T0 + 24 * 60 * 60 * 1000).toISOString(),
      });
      expect(grant.grant.scope).toEqual({ connector: 'browser', origin: 'https://example.com' });
      expect(grant.grant.expires_at).toBe(new Date(T0 + 24 * 60 * 60 * 1000).toISOString());
      const preserved = store.createGrant({
        spec: siteSpec,
        sourceKind: 'approval_remember',
        sourceRef: 'apr_site_again',
        actorDeviceId: 'dev_test',
        nowMs: T0 + 60 * 60 * 1000,
        expiresAt: new Date(T0 + 48 * 60 * 60 * 1000).toISOString(),
      });
      expect(preserved.merged).toBe(true);
      expect(preserved.grant.id).toBe(grant.grant.id);
      expect(preserved.grant.expires_at).toBe(grant.grant.expires_at);
      expect(store.listActive(T0 + 1000).map((row) => row.id)).toContain(grant.grant.id);
      expect(store.listActive(T0 + 25 * 60 * 60 * 1000).map((row) => row.id)).not.toContain(
        grant.grant.id,
      );
      expect(
        store
          .listActive(T0 + 25 * 60 * 60 * 1000)
          .some((row) => row.kind === 'site' && row.expires_at === grant.grant.expires_at),
      ).toBe(false);

      const renewed = store.createGrant({
        spec: siteSpec,
        sourceKind: 'approval_remember',
        sourceRef: 'apr_site_renewed',
        actorDeviceId: 'dev_test',
        nowMs: T0 + 25 * 60 * 60 * 1000,
        expiresAt: new Date(T0 + 49 * 60 * 60 * 1000).toISOString(),
      });
      expect(renewed.merged).toBe(false);
      expect(renewed.grant.id).not.toBe(grant.grant.id);
      expect(renewed.grant.expires_at).toBe(new Date(T0 + 49 * 60 * 60 * 1000).toISOString());
      expect(store.listActive(T0 + 26 * 60 * 60 * 1000).map((row) => row.id)).toContain(
        renewed.grant.id,
      );

      const boundary = store.createGrant({
        spec: {
          kind: 'site',
          scope: { connector: 'browser', origin: 'https://boundary.example.com' },
          constraints: { run_id: 'run_sg_1', legacy_action_class: 'click' },
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_boundary',
        actorDeviceId: 'dev_test',
        nowMs: T0,
        expiresAt: new Date(T0 + 24 * 60 * 60 * 1000).toISOString(),
      });
      expect(store.listActive(T0 + 24 * 60 * 60 * 1000 - 1).map((row) => row.id)).toContain(
        boundary.grant.id,
      );
      expect(store.listActive(T0 + 24 * 60 * 60 * 1000).map((row) => row.id)).not.toContain(
        boundary.grant.id,
      );

      const runIso = new Date(T0).toISOString();
      const terminalRuns: ReadonlyArray<readonly [string, string]> = [
        ['run_grant_done', 'completed'],
        ['run_grant_failed', 'failed'],
        ['run_grant_escalated', 'escalated'],
        ['run_grant_cancelled', 'cancelled'],
      ];
      for (const [runId, status] of terminalRuns) {
        h.db
          .prepare(
            `INSERT INTO runs (
               id, thread_id, mode, title, status, durability,
               max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at
             ) VALUES (?, 'thread_main', 'react', 'Terminal grant run', ?, 'async',
                       12, 2.0, 60000, ?, ?, ?, ?)`,
          )
          .run(runId, status, `idem-${runId}`, `tr-${runId}`, runIso, runIso);
        const grant = store.createGrant({
          spec: {
            kind: 'site',
            scope: { connector: 'browser', origin: `https://${runId}.example.com` },
            constraints: { run_id: runId, legacy_action_class: 'click' },
          },
          sourceKind: 'approval_remember',
          sourceRef: `apr_${runId}`,
          actorDeviceId: 'dev_test',
          nowMs: T0,
          expiresAt: new Date(T0 + 24 * 60 * 60 * 1000).toISOString(),
        });
        // Terminal runs never consume their run-scoped site grants.
        expect(
          store.consumeMatch(
            {
              capability: 'site',
              connector: 'browser',
              use_case: 'browser_click',
              destination: `https://${runId}.example.com`,
              run_id: runId,
              detail: { origin: `https://${runId}.example.com`, action_class: 'click' },
              nowMs: T0 + 1000,
            },
            'test',
          ),
        ).toBeNull();
        expect(store.listActive(T0 + 1000).map((row) => row.id)).toContain(grant.grant.id);
      }

      // A legacy null-expiry site row must not authorize: migration dropped the legacy table
      // and all typed grants require an explicit canonical scope/expiry semantics.
      const legacyTable = h.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'browser_session_grants'",
        )
        .get();
      expect(legacyTable).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  it('managed CDP engine fills only exact-origin password forms and redacts the secret', async () => {
    const engine = new PlaywrightCdpBrowserEngine();
    const fills: Array<{ selector: string; value: string }> = [];
    let passwordCount = 1;
    let captchaCount = 0;
    let pageUrl = 'https://github.com/login';
    let simulateNavigationInEvaluate = false;
    const page = {
      url: () => pageUrl,
      title: async () => `Sign in ${SECRET}`,
      content: async () => `<body>Sign in ${SECRET}</body>`,
      innerText: async () => `Sign in ${SECRET}`,
      locator: (selector: string) => ({
        count: async () =>
          selector === 'input[type="password"]'
            ? passwordCount
            : selector.includes('captcha')
              ? captchaCount
              : selector.includes('autocomplete="username"')
                ? 1
                : 0,
        first: () => ({
          fill: async (value: string) => {
            fills.push({ selector, value });
          },
        }),
      }),
      evaluate: async (_fn: unknown, arg: unknown) => {
        if (simulateNavigationInEvaluate) {
          pageUrl = 'https://evil.example.com/login';
          return { ok: false, reason: 'origin' };
        }
        const input = arg as { readonly expectedOrigin?: unknown; readonly value?: unknown };
        let currentOrigin = '';
        try {
          currentOrigin = new URL(pageUrl).origin;
        } catch {
          currentOrigin = '';
        }
        if (input.expectedOrigin !== currentOrigin) {
          return { ok: false, reason: 'origin' };
        }
        if (passwordCount < 1) return { ok: false, reason: 'missing' };
        fills.push({ selector: 'input[type="password"]', value: String(input.value ?? '') });
        return { ok: true };
      },
    };
    (engine as unknown as { sessions: Map<string, unknown> }).sessions.set('brs_engine_test', {
      browser: {},
      context: {},
      page,
      runId: 'run_auto_1',
      dataDir: tmpdir(),
    });
    await expect(
      engine.fillCredential('brs_engine_test', {
        origin: 'https://evil.example.com',
        username: 'reader@example.com',
        secret: SECRET,
      }),
    ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
    expect(fills).toHaveLength(0);

    const filled = await engine.fillCredential('brs_engine_test', {
      origin: 'https://github.com',
      username: 'reader@example.com',
      secret: SECRET,
    });
    expect(fills).toEqual([
      { selector: expect.stringContaining('autocomplete="username"'), value: 'reader@example.com' },
      { selector: 'input[type="password"]', value: SECRET },
    ]);
    expect(filled.url).toBe('https://github.com/login');
    expect(filled.text).not.toContain(SECRET);
    expect(filled.text).toContain('[redacted]');
    expect(filled.title).not.toContain(SECRET);
    expect(filled.title).toContain('[redacted]');

    // A navigation between preflight and the password assignment is caught atomically in the
    // main-frame evaluate without ever writing the secret into the password field.
    fills.length = 0;
    simulateNavigationInEvaluate = true;
    await expect(
      engine.fillCredential('brs_engine_test', {
        origin: 'https://github.com',
        username: 'reader@example.com',
        secret: SECRET,
      }),
    ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
    expect(fills.some((entry) => entry.selector === 'input[type="password"]')).toBe(false);
    expect(pageUrl).toBe('https://evil.example.com/login');
    simulateNavigationInEvaluate = false;
    pageUrl = 'https://github.com/login';

    // CAPTCHA appearing after the last snapshot fails closed in preflight before fill/approval.
    fills.length = 0;
    captchaCount = 1;
    await expect(
      engine.preflightFillCredential('brs_engine_test', 'https://github.com'),
    ).rejects.toMatchObject({ code: 'ERR_BROWSER_TAKEOVER_REQUIRED' });
    await expect(
      engine.fillCredential('brs_engine_test', {
        origin: 'https://github.com',
        username: 'reader@example.com',
        secret: SECRET,
      }),
    ).rejects.toMatchObject({ code: 'ERR_BROWSER_TAKEOVER_REQUIRED' });
    expect(fills).toHaveLength(0);
    captchaCount = 0;

    passwordCount = 0;
    await expect(
      engine.fillCredential('brs_engine_test', {
        origin: 'https://github.com',
        username: 'reader@example.com',
        secret: SECRET,
      }),
    ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
  });
});
