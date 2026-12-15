import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore } from '../approval/index.js';
import { GitHubConnector, HostHttpConnector } from '../capabilities/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { createBuiltinWorkerTools, type WorkerApprovalRequest } from '../worker/index.js';

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
  readonly body: Record<string, unknown> | null;
}

function createHarness(responder?: (req: RecordedRequest) => { status: number; body: unknown }) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-github-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('github-test-master-key');
  const token = 'ghp_github_connector_secret_1234567890';
  vault.setSecret('cred://github', token);
  const redactor = new SecretRedactor();
  redactor.registerSecret(token);
  const approvalGate = new ApprovalGate(db);
  const policyStore = new ConnectorPolicyStore(db);
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
       VALUES ('dev-gh', 'GitHub Test Desk', 'web', 'pk-gh', 'hash-gh', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
    ).run();
  });
  const requests: RecordedRequest[] = [];
  const transport = async (input: string | URL | Request, init?: RequestInit) => {
    const candidate = input as unknown as { url?: unknown };
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : candidate && typeof candidate === 'object' && candidate.url !== undefined
            ? String(candidate.url)
            : String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const authorization = new Headers(init?.headers).get('authorization');
    const body =
      typeof init?.body === 'string' && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    const req: RecordedRequest = { method, url, authorization, body };
    requests.push(req);
    const responded = responder?.(req) ?? { status: 200, body: {} };
    return new Response(JSON.stringify(responded.body), {
      status: responded.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  const httpConnector = new HostHttpConnector({
    vault,
    redactor,
    approvalGate,
    connectorPolicy: policyStore,
    dnsLookup: async () => [{ address: '140.82.121.6', family: 4 }],
    transport: transport as never,
  });
  const githubConnector = new GitHubConnector({ httpConnector, approvalGate });
  const runStore = new RunStore(db);
  let seq = 0;
  const spawnRun = () => {
    seq += 1;
    return runStore.spawnRun({
      schema_version: '1.0',
      idempotency_key: `github_test_${seq}`,
      trace_id: `tr_gh_${seq}`,
      thread_id: 'thread_main',
      session_key: 'ailora:web:thread_main',
      title: 'GitHub Task',
      intent: 'Publish branch and pull request',
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 4, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
      input_refs: [],
    }).run.id;
  };
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'gpt-4o',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'done' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        }),
      }),
  });
  const cleanup = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir,
    db,
    approvalGate,
    policyStore,
    requests,
    githubConnector,
    spawnRun,
    gateway,
    token,
    cleanup,
  };
}

function extractApprovalRequest(err: unknown): WorkerApprovalRequest {
  if (!(err instanceof AiloraError) || err.code !== 'ERR_APPROVAL_REQUIRED') {
    throw err;
  }
  const raw = err.details?.['approval_request'];
  if (!raw || typeof raw !== 'object') throw new Error('Missing approval_request details');
  return raw as WorkerApprovalRequest;
}

function approve(
  h: ReturnType<typeof createHarness>,
  request: WorkerApprovalRequest,
  runId: string,
) {
  const pending = h.approvalGate.createPendingApproval({
    runId,
    cardMessageId: `msg_${Math.random().toString(36).slice(2, 10)}`,
    connector: request.connector,
    destination: request.destination,
    useCase: request.use_case,
    impactSummary: request.impact_summary,
    scope: 'once',
    riskTier: request.risk_tier,
  });
  h.approvalGate.decideApproval(pending.id, {
    decision: 'approve',
    decided_by_device_id: 'dev-gh',
  });
  return pending;
}

describe('ADR-0034 GitHub host connector & worker tool', () => {
  it('requires explicit high-risk github approval before any REST call and injects vault tokens only at host egress', async () => {
    const h = createHarness((req) => {
      if (req.method === 'POST' && req.url.endsWith('/repos/acme/demo/pulls')) {
        return {
          status: 201,
          body: {
            number: 7,
            url: 'https://api.github.com/repos/acme/demo/pulls/7',
            html_url: 'https://github.com/acme/demo/pull/7',
          },
        };
      }
      return { status: 200, body: {} };
    });
    try {
      const runId = h.spawnRun();
      const input = {
        runId,
        owner: 'acme',
        repo: 'demo',
        credentialHandle: 'cred://github',
        title: 'Add feature',
        head: 'feature-x',
        base: 'main',
        body: 'Changes from Ailora',
      };
      let pending: WorkerApprovalRequest | null = null;
      try {
        await h.githubConnector.createPullRequest(input);
        throw new Error('expected approval required');
      } catch (err) {
        pending = extractApprovalRequest(err);
      }
      expect(pending.connector).toBe('github');
      expect(pending.destination).toBe('api.github.com');
      expect(pending.use_case).toBe('github_create_pull_request');
      expect(pending.risk_tier).toBe('high');
      expect(pending.allowed_scopes).toEqual(['once']);
      expect(h.requests).toHaveLength(0);

      approve(h, pending, runId);
      const result = await h.githubConnector.createPullRequest(input);
      expect(result).toMatchObject({
        ok: true,
        number: 7,
        html_url: 'https://github.com/acme/demo/pull/7',
      });
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]!.method).toBe('POST');
      expect(h.requests[0]!.url).toBe('https://api.github.com/repos/acme/demo/pulls');
      expect(h.requests[0]!.authorization).toBe(`Bearer ${h.token}`);
      expect(h.requests[0]!.body).toMatchObject({
        title: 'Add feature',
        head: 'feature-x',
        base: 'main',
        body: 'Changes from Ailora',
      });

      // Once grant was consumed: replay requires fresh approval and sends no request.
      await expect(h.githubConnector.createPullRequest(input)).rejects.toMatchObject({
        code: 'ERR_APPROVAL_REQUIRED',
      });
      expect(h.requests).toHaveLength(1);

      // Invalid branch names fail validation before approval/network.
      await expect(
        h.githubConnector.createBranch({
          runId,
          owner: 'acme',
          repo: 'demo',
          credentialHandle: 'cred://github',
          branch: '../evil',
        }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
    } finally {
      h.cleanup();
    }
  });

  it('executes multi-call branch and push operations under one approved grant with Git Data API commits', async () => {
    const h = createHarness((req) => {
      if (req.method === 'GET' && req.url.endsWith('/git/ref/heads/main')) {
        return { status: 200, body: { ref: 'refs/heads/main', object: { sha: 'base111' } } };
      }
      if (req.method === 'GET' && req.url.endsWith('/git/ref/heads/feature-y')) {
        return { status: 200, body: { ref: 'refs/heads/feature-y', object: { sha: 'base222' } } };
      }
      if (req.method === 'POST' && req.url.endsWith('/git/refs')) {
        return {
          status: 201,
          body: {
            ref: String(req.body?.['ref'] ?? ''),
            object: { sha: String(req.body?.['sha'] ?? '') },
          },
        };
      }
      if (req.method === 'GET' && req.url.endsWith('/git/commits/base222')) {
        return { status: 200, body: { sha: 'base222', tree: { sha: 'tree000' } } };
      }
      if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
        return { status: 201, body: { sha: 'blob999' } };
      }
      if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
        return { status: 201, body: { sha: 'tree111' } };
      }
      if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
        return { status: 201, body: { sha: 'commit333' } };
      }
      if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/feature-y')) {
        return { status: 200, body: { ref: 'refs/heads/feature-y', object: { sha: 'commit333' } } };
      }
      return { status: 404, body: { message: 'not found' } };
    });
    try {
      const runId = h.spawnRun();
      let pending: WorkerApprovalRequest | null = null;
      try {
        await h.githubConnector.createBranch({
          runId,
          owner: 'acme',
          repo: 'demo',
          credentialHandle: 'cred://github',
          branch: 'feature-x',
          fromBranch: 'main',
        });
        throw new Error('expected approval');
      } catch (err) {
        pending = extractApprovalRequest(err);
      }
      approve(h, pending, runId);
      const branch = await h.githubConnector.createBranch({
        runId,
        owner: 'acme',
        repo: 'demo',
        credentialHandle: 'cred://github',
        branch: 'feature-x',
        fromBranch: 'main',
      });
      expect(branch).toEqual({
        ok: true,
        branch: 'feature-x',
        sha: 'base111',
        ref: 'refs/heads/feature-x',
      });
      expect(h.requests.length).toBeGreaterThanOrEqual(2);
      expect(h.requests.every((req) => req.authorization === `Bearer ${h.token}`)).toBe(true);

      const run2 = h.spawnRun();
      let pushPending: WorkerApprovalRequest | null = null;
      const pushInput = {
        runId: run2,
        owner: 'acme',
        repo: 'demo',
        credentialHandle: 'cred://github',
        branch: 'feature-y',
        message: 'Add release notes',
        files: [
          { path: 'docs/notes.md', content: '# Notes\n' },
          {
            path: 'assets/logo.bin',
            content: Buffer.from([1, 2, 3]).toString('base64'),
            encoding: 'base64' as const,
          },
        ],
        deletePaths: ['docs/old.md'],
      };
      try {
        await h.githubConnector.pushFiles(pushInput);
        throw new Error('expected approval');
      } catch (err) {
        pushPending = extractApprovalRequest(err);
      }
      approve(h, pushPending, run2);
      const pushed = await h.githubConnector.pushFiles(pushInput);
      expect(pushed).toEqual({
        ok: true,
        branch: 'feature-y',
        commit_sha: 'commit333',
        tree_sha: 'tree111',
        files_pushed: 2,
        files_deleted: 1,
      });
      const pushRequests = h.requests.slice(2);
      const treeReq = pushRequests.find((r) => r.url.endsWith('/git/trees'));
      expect(treeReq?.body?.['base_tree']).toBe('tree000');
      const treeItems = treeReq?.body?.['tree'] as Array<Record<string, unknown>>;
      expect(
        treeItems.some(
          (item) => item['path'] === 'docs/notes.md' && item['content'] === '# Notes\n',
        ),
      ).toBe(true);
      expect(
        treeItems.some((item) => item['path'] === 'assets/logo.bin' && item['sha'] === 'blob999'),
      ).toBe(true);
      expect(treeItems.some((item) => item['path'] === 'docs/old.md' && item['sha'] === null)).toBe(
        true,
      );
      const commitReq = pushRequests.find(
        (r) => r.method === 'POST' && r.url.endsWith('/git/commits'),
      );
      expect(commitReq?.body).toMatchObject({
        message: 'Add release notes',
        tree: 'tree111',
        parents: ['base222'],
      });
      const refPatch = pushRequests.find((r) => r.method === 'PATCH');
      expect(refPatch?.body).toMatchObject({ sha: 'commit333', force: false });
    } finally {
      h.cleanup();
    }
  });

  it('exposes the approval-gated github worker tool with suspension and retry-after-approval', async () => {
    const h = createHarness((req) => {
      if (req.method === 'POST' && req.url.endsWith('/repos/acme/demo/pulls')) {
        return {
          status: 201,
          body: {
            number: 12,
            url: 'https://api.github.com/repos/acme/demo/pulls/12',
            html_url: 'https://github.com/acme/demo/pull/12',
          },
        };
      }
      return { status: 200, body: {} };
    });
    const runId = h.spawnRun();
    const baseCtx = {
      db: h.db,
      dataDir: h.dir,
      gateway: h.gateway,
      approvalGate: h.approvalGate,
      githubConnector: h.githubConnector,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    };
    const spec = {
      runId,
      threadId: 'thread_main',
      traceId: 'tr_gh_tool',
      title: 'GitHub PR Task',
      intent: 'Open a pull request',
      mode: 'react' as const,
      adapter: 'builtin' as const,
      acceptanceCriteria: [],
      workspaceSubdir: `tasks/${runId}`,
      maxRounds: 4,
      maxCostUsd: 1,
      timeoutMs: 60_000,
      inputRefs: [],
    };
    const exec = (tools: Record<string, unknown>, input: unknown) =>
      (tools['github'] as { execute: (i: unknown) => Promise<Record<string, unknown>> }).execute(
        input,
      );
    try {
      const first = createBuiltinWorkerTools(spec, baseCtx);
      const suspended = await exec(first.tools, {
        action: 'create_pull_request',
        owner: 'acme',
        repo: 'demo',
        credential_handle: 'cred://github',
        title: 'PR from worker',
        head: 'feature-z',
        base: 'main',
      });
      expect(suspended['ok']).toBe(false);
      expect(suspended['needs_approval']).toBe(true);
      expect(h.requests).toHaveLength(0);
      const pending = first.state.pendingApproval;
      expect(pending?.connector).toBe('github');
      expect(pending?.use_case).toBe('github_create_pull_request');
      approve(h, pending!, runId);

      // Bogus approval_id never bypasses authorization.
      const bogusSession = createBuiltinWorkerTools(spec, baseCtx);
      const bogus = await exec(bogusSession.tools, {
        action: 'create_pull_request',
        owner: 'acme',
        repo: 'demo',
        credential_handle: 'cred://github',
        title: 'PR from worker',
        head: 'feature-z',
        base: 'main',
        approval_id: 'apr_missing',
      });
      expect(bogus['ok']).toBe(false);
      expect(h.requests).toHaveLength(0);

      const second = createBuiltinWorkerTools(spec, baseCtx);
      const ok = await exec(second.tools, {
        action: 'create_pull_request',
        owner: 'acme',
        repo: 'demo',
        credential_handle: 'cred://github',
        title: 'PR from worker',
        head: 'feature-z',
        base: 'main',
      });
      expect(ok['ok']).toBe(true);
      expect(ok['number']).toBe(12);
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]!.authorization).toBe(`Bearer ${h.token}`);
    } finally {
      h.cleanup();
    }
  });
});
