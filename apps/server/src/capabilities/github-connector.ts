import { AiloraError } from '@ailora/protocol';
import { ActionAuthorizer, type ApprovalGate, type PreapprovalStore } from '../approval/index.js';
import type {
  HostHttpApprovalGrant,
  HostHttpConnector,
  HostHttpResponse,
} from './http-connector.js';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_DESTINATION = 'api.github.com';
const OWNER_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_PUSH_FILES = 100;
const MAX_PUSH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PUSH_TOTAL_BYTES = 5 * 1024 * 1024;

export interface GitHubConnectorOptions {
  readonly httpConnector: HostHttpConnector;
  readonly approvalGate: ApprovalGate;
  readonly preapprovalStore?: PreapprovalStore | undefined;
}

export interface GitHubOperationContext {
  readonly runId: string;
  readonly owner: string;
  readonly repo: string;
  /** Vault surrogate handle such as `cred://github`; real token is injected only at host egress. */
  readonly credentialHandle: string;
  readonly approvalId?: string | undefined;
  readonly routineId?: string | undefined;
  readonly permissionMode?: 'auto' | 'ask' | undefined;
}

export interface GitHubCreateBranchInput extends GitHubOperationContext {
  readonly branch: string;
  readonly fromBranch?: string | undefined;
  readonly fromSha?: string | undefined;
}

export interface GitHubCreatePullRequestInput extends GitHubOperationContext {
  readonly title: string;
  readonly head: string;
  readonly base: string;
  readonly body?: string | undefined;
  readonly draft?: boolean | undefined;
}

export interface GitHubPushFile {
  readonly path: string;
  readonly content: string;
  readonly encoding?: 'utf8' | 'base64' | undefined;
}

export interface GitHubPushFilesInput extends GitHubOperationContext {
  readonly branch: string;
  readonly baseBranch?: string | undefined;
  readonly createBranchIfMissing?: boolean | undefined;
  readonly message: string;
  readonly files: readonly GitHubPushFile[];
  readonly deletePaths?: readonly string[] | undefined;
}

export interface GitHubCreateBranchResult {
  readonly ok: true;
  readonly branch: string;
  readonly sha: string;
  readonly ref: string;
}

export interface GitHubCreatePullRequestResult {
  readonly ok: true;
  readonly number: number;
  readonly url: string;
  readonly html_url: string;
  readonly head: string;
  readonly base: string;
}

export interface GitHubPushFilesResult {
  readonly ok: true;
  readonly branch: string;
  readonly commit_sha: string;
  readonly tree_sha: string;
  readonly files_pushed: number;
  readonly files_deleted: number;
}

function validationError(message: string): AiloraError {
  return new AiloraError('ERR_VALIDATION', message);
}

function assertOwnerRepo(value: string, label: 'owner' | 'repo'): string {
  if (typeof value !== 'string' || !OWNER_REPO_RE.test(value.trim())) {
    throw validationError(`Invalid GitHub ${label} "${String(value)}"`);
  }
  return value.trim();
}

function assertBranchName(value: string, label = 'branch'): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (
    !trimmed ||
    !BRANCH_RE.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed
      .split('/')
      .some((segment) => !segment || segment.startsWith('.') || segment.endsWith('.lock'))
  ) {
    throw validationError(`Invalid GitHub ${label} "${String(value)}"`);
  }
  return trimmed;
}

function encodeRefPath(ref: string): string {
  return ref
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function assertRepoFilePath(rawPath: string, label = 'path'): string {
  const value = typeof rawPath === 'string' ? rawPath.trim().replace(/\\/g, '/') : '';
  if (
    !value ||
    value.length > 500 ||
    value.includes('\0') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    value.startsWith('-') ||
    value.split('/').includes('..') ||
    value === '.git' ||
    value.startsWith('.git/') ||
    value.includes('/.git/')
  ) {
    throw validationError(`Invalid repository ${label} "${String(rawPath)}"`);
  }
  return value;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Typed GitHub host connector (ADR-0034). Every operation is gated by a single high-risk
 * `github` approval grant enforced through `ActionAuthorizer`; all REST calls go through
 * `HostHttpConnector` with Vault surrogate injection, SSRF protection and untrusted wrapping.
 * Supports branch creation, pull requests and pushing file commits through the Git Data API.
 */
export class GitHubConnector {
  constructor(private readonly options: GitHubConnectorOptions) {}

  private authorize(
    input: GitHubOperationContext,
    useCase: string,
    impactSummary: string,
  ): HostHttpApprovalGrant {
    const owner = assertOwnerRepo(input.owner, 'owner');
    const repo = assertOwnerRepo(input.repo, 'repo');
    if (
      typeof input.credentialHandle !== 'string' ||
      !input.credentialHandle.startsWith('cred://')
    ) {
      throw validationError('GitHub connector requires a cred:// credential handle');
    }
    this.options.httpConnector.assertCredentialAllowed(input.credentialHandle);
    const credAlias = input.credentialHandle.slice('cred://'.length);
    const authorizer = new ActionAuthorizer({
      approvalGate: this.options.approvalGate,
      preapprovalStore: this.options.preapprovalStore,
    });
    const source = authorizer.authorize({
      connector: 'github',
      destination: GITHUB_API_DESTINATION,
      use_case: useCase,
      run_id: input.runId,
      ...(input.approvalId ? { approval_id: input.approvalId } : {}),
      ...(input.routineId ? { routine_id: input.routineId } : {}),
      ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
      risk_tier: 'high',
      impact_summary: `${impactSummary} (${owner}/${repo}, credential: ${credAlias})`,
      actor: 'capabilities:github-connector',
    });
    if (source.mode !== 'approval') {
      throw new AiloraError(
        'ERR_APPROVAL_REQUIRED',
        'GitHub write operations require an explicit out-of-band approval grant',
      );
    }
    return {
      approvalId: source.approval.id,
      connector: 'github',
      destination: GITHUB_API_DESTINATION,
      useCase,
      runId: input.runId,
    };
  }

  private async request(
    input: GitHubOperationContext,
    grant: HostHttpApprovalGrant,
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<HostHttpResponse> {
    return this.options.httpConnector.executeWithGrant(
      {
        url: `${GITHUB_API_BASE}${path}`,
        method,
        runId: input.runId,
        useCase: grant.useCase,
        connector: grant.connector,
        credentialHandle: input.credentialHandle,
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'Ailora/0.2',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      grant,
    );
  }

  private expectOk(
    res: HostHttpResponse,
    method: string,
    path: string,
    expectedStatuses: readonly number[] = [],
  ): Record<string, unknown> {
    const ok =
      expectedStatuses.length > 0
        ? expectedStatuses.includes(res.status)
        : res.status >= 200 && res.status < 300;
    if (!ok) {
      throw new AiloraError(
        'ERR_INTERNAL',
        `GitHub API ${method} ${path} failed with HTTP ${res.status}: ${res.bodyText.slice(0, 240)}`,
        {
          details: { status: res.status, path, method },
        },
      );
    }
    return parseJsonObjectSafe(res.bodyText);
  }

  async createBranch(input: GitHubCreateBranchInput): Promise<GitHubCreateBranchResult> {
    const owner = assertOwnerRepo(input.owner, 'owner');
    const repo = assertOwnerRepo(input.repo, 'repo');
    const branch = assertBranchName(input.branch);
    const fromBranch = assertBranchName(input.fromBranch ?? 'main', 'fromBranch');
    const grant = this.authorize(
      input,
      'github_create_branch',
      `Create GitHub branch ${branch} from ${fromBranch}`,
    );
    let fromSha: string;
    if (input.fromSha !== undefined) {
      if (!SHA_RE.test(input.fromSha.trim())) {
        throw validationError('fromSha must be a 7-40 character hex commit SHA');
      }
      fromSha = input.fromSha.trim();
    } else {
      const refPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeRefPath(fromBranch)}`;
      const refRes = await this.request(input, grant, 'GET', refPath);
      const refJson = this.expectOk(refRes, 'GET', refPath, [200]);
      const objectJson =
        refJson['object'] && typeof refJson['object'] === 'object'
          ? (refJson['object'] as Record<string, unknown>)
          : {};
      const sha = stringField(objectJson, 'sha') ?? stringField(refJson, 'sha');
      if (!sha) throw new AiloraError('ERR_INTERNAL', 'GitHub branch ref response missing SHA');
      fromSha = sha;
    }
    const createPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`;
    const createRes = await this.request(input, grant, 'POST', createPath, {
      ref: `refs/heads/${branch}`,
      sha: fromSha,
    });
    const created = this.expectOk(createRes, 'POST', createPath, [201]);
    const createdObject =
      created['object'] && typeof created['object'] === 'object'
        ? (created['object'] as Record<string, unknown>)
        : {};
    return {
      ok: true,
      branch,
      sha: stringField(createdObject, 'sha') ?? fromSha,
      ref: stringField(created, 'ref') ?? `refs/heads/${branch}`,
    };
  }

  async createPullRequest(
    input: GitHubCreatePullRequestInput,
  ): Promise<GitHubCreatePullRequestResult> {
    const owner = assertOwnerRepo(input.owner, 'owner');
    const repo = assertOwnerRepo(input.repo, 'repo');
    const head = assertBranchName(input.head, 'head');
    const base = assertBranchName(input.base, 'base');
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > 256) {
      throw validationError('Pull request title must be 1-256 characters');
    }
    if (input.body !== undefined && input.body.length > 65_536) {
      throw validationError('Pull request body must not exceed 65536 characters');
    }
    const grant = this.authorize(
      input,
      'github_create_pull_request',
      `Open GitHub pull request from ${head} into ${base}: ${title.slice(0, 120)}`,
    );
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
    const res = await this.request(input, grant, 'POST', path, {
      title,
      head,
      base,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.draft === true ? { draft: true } : {}),
    });
    const json = this.expectOk(res, 'POST', path, [201]);
    const number = typeof json['number'] === 'number' ? json['number'] : undefined;
    if (number === undefined) {
      throw new AiloraError('ERR_INTERNAL', 'GitHub pull request response missing number');
    }
    const htmlUrl = stringField(json, 'html_url') ?? stringField(json, 'url') ?? '';
    return {
      ok: true,
      number,
      url: stringField(json, 'url') ?? htmlUrl,
      html_url: htmlUrl,
      head,
      base,
    };
  }

  async pushFiles(input: GitHubPushFilesInput): Promise<GitHubPushFilesResult> {
    const owner = assertOwnerRepo(input.owner, 'owner');
    const repo = assertOwnerRepo(input.repo, 'repo');
    const branch = assertBranchName(input.branch);
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!message || message.length > 2000 || message.includes('\0')) {
      throw validationError('Commit message must be 1-2000 characters without null bytes');
    }
    const files = input.files ?? [];
    const deletePaths = input.deletePaths ?? [];
    if (files.length === 0 && deletePaths.length === 0) {
      throw validationError('push_files requires at least one file change or deletion');
    }
    if (files.length + deletePaths.length > MAX_PUSH_FILES) {
      throw validationError(`push_files supports at most ${MAX_PUSH_FILES} changes per commit`);
    }
    let totalBytes = 0;
    const seenPaths = new Set<string>();
    const normalizedFiles = files.map((file) => {
      const path = assertRepoFilePath(file.path, 'path');
      if (seenPaths.has(path)) throw validationError(`Duplicate repository path "${path}"`);
      seenPaths.add(path);
      const encoding = file.encoding ?? 'utf8';
      if (typeof file.content !== 'string') {
        throw validationError(`File "${path}" content must be a string`);
      }
      if (encoding === 'base64' && !BASE64_RE.test(file.content)) {
        throw validationError(`File "${path}" base64 content is malformed`);
      }
      const size =
        encoding === 'base64'
          ? Math.floor((file.content.length * 3) / 4)
          : Buffer.byteLength(file.content, 'utf8');
      if (size > MAX_PUSH_FILE_BYTES) {
        throw validationError(`File "${path}" exceeds the 2 MiB per-file limit`);
      }
      totalBytes += size;
      if (totalBytes > MAX_PUSH_TOTAL_BYTES) {
        throw validationError('push_files exceeds the 5 MiB total change limit');
      }
      return { path, content: file.content, encoding };
    });
    const normalizedDeletes = deletePaths.map((rawPath) => {
      const path = assertRepoFilePath(rawPath, 'delete path');
      if (seenPaths.has(path)) {
        throw validationError(`Path "${path}" cannot be both changed and deleted`);
      }
      seenPaths.add(path);
      return path;
    });

    const grant = this.authorize(
      input,
      'github_push_files',
      `Push ${normalizedFiles.length + normalizedDeletes.length} file change(s) to ${branch}: ${message.slice(0, 100)}`,
    );
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    let branchSha: string;
    const refPath = `${repoPath}/git/ref/heads/${encodeRefPath(branch)}`;
    const refRes = await this.request(input, grant, 'GET', refPath);
    if (refRes.status === 200) {
      const refJson = parseJsonObjectSafe(refRes.bodyText);
      const objectJson =
        refJson['object'] && typeof refJson['object'] === 'object'
          ? (refJson['object'] as Record<string, unknown>)
          : {};
      const sha = stringField(objectJson, 'sha') ?? stringField(refJson, 'sha');
      if (!sha) throw new AiloraError('ERR_INTERNAL', 'GitHub branch ref response missing SHA');
      branchSha = sha;
    } else if (refRes.status === 404 && input.createBranchIfMissing === true) {
      const baseBranch = assertBranchName(input.baseBranch ?? 'main', 'baseBranch');
      const baseRefPath = `${repoPath}/git/ref/heads/${encodeRefPath(baseBranch)}`;
      const baseRefRes = await this.request(input, grant, 'GET', baseRefPath);
      const baseRefJson = this.expectOk(baseRefRes, 'GET', baseRefPath, [200]);
      const baseObject =
        baseRefJson['object'] && typeof baseRefJson['object'] === 'object'
          ? (baseRefJson['object'] as Record<string, unknown>)
          : {};
      const baseSha = stringField(baseObject, 'sha') ?? stringField(baseRefJson, 'sha');
      if (!baseSha) throw new AiloraError('ERR_INTERNAL', 'GitHub base ref response missing SHA');
      const createRefPath = `${repoPath}/git/refs`;
      const createRes = await this.request(input, grant, 'POST', createRefPath, {
        ref: `refs/heads/${branch}`,
        sha: baseSha,
      });
      const created = this.expectOk(createRes, 'POST', createRefPath, [201]);
      const createdObject =
        created['object'] && typeof created['object'] === 'object'
          ? (created['object'] as Record<string, unknown>)
          : {};
      branchSha = stringField(createdObject, 'sha') ?? baseSha;
    } else {
      throw new AiloraError(
        'ERR_NOT_FOUND',
        `GitHub branch "${branch}" not found and createBranchIfMissing is false`,
      );
    }

    const commitPath = `${repoPath}/git/commits/${encodeURIComponent(branchSha)}`;
    const commitRes = await this.request(input, grant, 'GET', commitPath);
    const commitJson = this.expectOk(commitRes, 'GET', commitPath, [200]);
    const treeJson =
      commitJson['tree'] && typeof commitJson['tree'] === 'object'
        ? (commitJson['tree'] as Record<string, unknown>)
        : {};
    const baseTreeSha = stringField(treeJson, 'sha');
    if (!baseTreeSha)
      throw new AiloraError('ERR_INTERNAL', 'GitHub commit response missing tree SHA');

    const treeItems: Array<Record<string, unknown>> = [];
    for (const file of normalizedFiles) {
      if (file.encoding === 'base64') {
        const blobPath = `${repoPath}/git/blobs`;
        const blobRes = await this.request(input, grant, 'POST', blobPath, {
          content: file.content,
          encoding: 'base64',
        });
        const blobJson = this.expectOk(blobRes, 'POST', blobPath, [201]);
        const blobSha = stringField(blobJson, 'sha');
        if (!blobSha) throw new AiloraError('ERR_INTERNAL', 'GitHub blob response missing SHA');
        treeItems.push({ path: file.path, mode: '100644', type: 'blob', sha: blobSha });
      } else {
        treeItems.push({
          path: file.path,
          mode: '100644',
          type: 'blob',
          content: file.content,
        });
      }
    }
    for (const path of normalizedDeletes) {
      treeItems.push({ path, mode: '100644', type: 'blob', sha: null });
    }

    const createTreePath = `${repoPath}/git/trees`;
    const treeRes = await this.request(input, grant, 'POST', createTreePath, {
      base_tree: baseTreeSha,
      tree: treeItems,
    });
    const treeCreated = this.expectOk(treeRes, 'POST', createTreePath, [201]);
    const newTreeSha = stringField(treeCreated, 'sha');
    if (!newTreeSha) throw new AiloraError('ERR_INTERNAL', 'GitHub tree response missing SHA');

    const createCommitPath = `${repoPath}/git/commits`;
    const commitCreateRes = await this.request(input, grant, 'POST', createCommitPath, {
      message,
      tree: newTreeSha,
      parents: [branchSha],
    });
    const newCommit = this.expectOk(commitCreateRes, 'POST', createCommitPath, [201]);
    const newCommitSha = stringField(newCommit, 'sha');
    if (!newCommitSha) {
      throw new AiloraError('ERR_INTERNAL', 'GitHub commit response missing SHA');
    }

    const updateRefPath = `${repoPath}/git/refs/heads/${encodeRefPath(branch)}`;
    const updateRes = await this.request(input, grant, 'PATCH', updateRefPath, {
      sha: newCommitSha,
      force: false,
    });
    this.expectOk(updateRes, 'PATCH', updateRefPath, [200]);

    return {
      ok: true,
      branch,
      commit_sha: newCommitSha,
      tree_sha: newTreeSha,
      files_pushed: normalizedFiles.length,
      files_deleted: normalizedDeletes.length,
    };
  }
}
