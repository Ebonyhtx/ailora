import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  RunnerPermissionCapabilitySchema,
  isCanonicalRunnerWorkspacePath,
  isCanonicalWorkspaceRelativePath,
  type RunnerPermissionCapability,
  type RunnerPermissionContext,
  type RunnerPermissionDecisionMessage,
  type RunnerPermissionRequest,
} from '@ailora/protocol';

export type PermissionDecision = 'approved' | 'rejected' | 'changes_requested';

export interface PermissionClassification {
  readonly riskTier: 'low' | 'medium' | 'high';
  readonly redLine: boolean;
  readonly redLineReasons: string[];
  readonly capability: RunnerPermissionCapability;
}

type RawInputRecord = Record<string, unknown>;

function asRecord(value: unknown): RawInputRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RawInputRecord)
    : null;
}

function summarizeInput(rawInput: unknown): string | undefined {
  if (rawInput === undefined || rawInput === null) return undefined;
  if (typeof rawInput === 'string') return rawInput.slice(0, 2000);
  try {
    return JSON.stringify(rawInput).slice(0, 2000);
  } catch {
    return undefined;
  }
}

function safeString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

const CAPABILITY_RANK: Readonly<Record<RunnerPermissionCapability, number>> = {
  file_read: 1,
  file_write: 2,
  command: 3,
  network: 4,
  remote: 4,
  credential: 4,
  payment: 5,
  hard_delete: 5,
  external_send: 5,
  unknown: 6,
};

function strongerCapability(
  a: RunnerPermissionCapability,
  b: RunnerPermissionCapability,
): RunnerPermissionCapability {
  return CAPABILITY_RANK[b] >= CAPABILITY_RANK[a] ? b : a;
}

const TOOL_KIND_CAPABILITY: Readonly<Record<string, RunnerPermissionCapability>> = {
  read: 'file_read',
  search: 'file_read',
  list: 'file_read',
  inspect: 'file_read',
  edit: 'file_write',
  move: 'file_write',
  execute: 'command',
  fetch: 'network',
};

interface StructuredFields {
  readonly capability?: RunnerPermissionCapability | undefined;
  readonly malformed: boolean;
  readonly hardDelete: boolean;
  readonly deleteDeclared: boolean;
  readonly payment?: NonNullable<RunnerPermissionContext['payment']> | undefined;
  readonly externalSend?: NonNullable<RunnerPermissionContext['external_send']> | undefined;
  readonly credential?: NonNullable<RunnerPermissionContext['credential']> | undefined;
  readonly remote?: NonNullable<RunnerPermissionContext['remote']> | undefined;
  readonly network?: NonNullable<RunnerPermissionContext['network']> | undefined;
  readonly targetSummary?: string | undefined;
  readonly rawPaths: string[];
}

function readStructuredFields(rawInput: unknown): StructuredFields {
  const rec = asRecord(rawInput);
  let malformed = false;
  const rawPaths: string[] = [];
  if (!rec) {
    return { malformed: false, hardDelete: false, deleteDeclared: false, rawPaths };
  }
  const capabilityValue = rec['capability'];
  let capability: RunnerPermissionCapability | undefined;
  if (capabilityValue !== undefined) {
    const parsed = RunnerPermissionCapabilitySchema.safeParse(capabilityValue);
    if (parsed.success) capability = parsed.data;
    else {
      capability = 'unknown';
      malformed = true;
    }
  }
  const targetSummary = safeString(rec['target_summary'], 400);
  const singlePath = rec['path'];
  if (typeof singlePath === 'string' && singlePath.trim()) rawPaths.push(singlePath);
  else if (singlePath !== undefined) malformed = true;
  const pathsValue = rec['paths'];
  if (Array.isArray(pathsValue)) {
    for (const entry of pathsValue) {
      if (typeof entry === 'string' && entry.trim()) rawPaths.push(entry);
      else malformed = true;
    }
  } else if (pathsValue !== undefined) {
    malformed = true;
  }

  let hardDelete = false;
  let deleteDeclared = false;
  const deleteValue = rec['delete'];
  if (deleteValue !== undefined) {
    const parsed = asRecord(deleteValue);
    if (parsed && typeof parsed['hard'] === 'boolean') {
      hardDelete = parsed['hard'];
      deleteDeclared = true;
    } else {
      malformed = true;
    }
  }

  let payment: StructuredFields['payment'];
  if (rec['payment'] !== undefined) {
    const parsed = asRecord(rec['payment']);
    const operation = parsed?.['operation'];
    if (parsed && (operation === 'purchase' || operation === 'transfer' || operation === 'other')) {
      payment = {
        operation,
        ...(safeString(parsed['summary'], 300)
          ? { summary: safeString(parsed['summary'], 300)! }
          : {}),
      };
    } else {
      malformed = true;
    }
  }

  let externalSend: StructuredFields['externalSend'];
  if (rec['external_send'] !== undefined) {
    const parsed = asRecord(rec['external_send']);
    const channel = parsed?.['channel'];
    if (
      parsed &&
      (channel === 'email' ||
        channel === 'message' ||
        channel === 'publish' ||
        channel === 'webhook' ||
        channel === 'other')
    ) {
      externalSend = {
        channel,
        ...(safeString(parsed['target'], 300)
          ? { target: safeString(parsed['target'], 300)! }
          : {}),
      };
    } else {
      malformed = true;
    }
  }

  let credential: StructuredFields['credential'];
  if (rec['credential'] !== undefined) {
    const parsed = asRecord(rec['credential']);
    const operation = parsed?.['operation'];
    if (
      parsed &&
      (operation === 'read' ||
        operation === 'write' ||
        operation === 'export' ||
        operation === 'inject')
    ) {
      credential = {
        operation,
        ...(safeString(parsed['provider'], 120)
          ? { provider: safeString(parsed['provider'], 120)! }
          : {}),
      };
    } else {
      malformed = true;
    }
  }

  let remote: StructuredFields['remote'];
  if (rec['remote'] !== undefined) {
    const parsed = asRecord(rec['remote']);
    const provider = parsed?.['provider'];
    const operation = parsed?.['operation'];
    if (
      parsed &&
      (provider === 'git' || provider === 'github' || provider === 'other') &&
      (operation === 'read' ||
        operation === 'write' ||
        operation === 'commit' ||
        operation === 'push' ||
        operation === 'publish' ||
        operation === 'delete') &&
      (parsed['protected_branch'] === undefined || typeof parsed['protected_branch'] === 'boolean')
    ) {
      remote = {
        provider,
        operation,
        protected_branch: parsed['protected_branch'] === true,
        ...(safeString(parsed['branch'], 200)
          ? { branch: safeString(parsed['branch'], 200)! }
          : {}),
        ...(safeString(parsed['destination'], 300)
          ? { destination: safeString(parsed['destination'], 300)! }
          : {}),
      };
    } else {
      malformed = true;
    }
  }

  let network: StructuredFields['network'];
  if (rec['network'] !== undefined) {
    const parsed = asRecord(rec['network']);
    const hosts = parsed?.['hosts'];
    if (
      parsed &&
      Array.isArray(hosts) &&
      hosts.length > 0 &&
      hosts.length <= 16 &&
      hosts.every((host) => typeof host === 'string' && host.trim().length > 0)
    ) {
      network = {
        hosts: hosts.map((host) => (host as string).trim().slice(0, 253)),
      };
    } else {
      malformed = true;
    }
  }

  return {
    ...(capability ? { capability } : {}),
    malformed,
    hardDelete,
    deleteDeclared,
    ...(payment ? { payment } : {}),
    ...(externalSend ? { externalSend } : {}),
    ...(credential ? { credential } : {}),
    ...(remote ? { remote } : {}),
    ...(network ? { network } : {}),
    ...(targetSummary ? { targetSummary } : {}),
    rawPaths,
  };
}

/**
 * Classifies an ACP permission request from structured tool-call metadata only (ADR-0084).
 * Titles and command strings are display-only and never influence capability or red-line
 * status; missing or malformed structure fails closed to `unknown`.
 */
export function classifyAcpPermissionRequest(params: {
  readonly toolKind?: string | undefined;
  readonly toolName?: string | undefined;
  readonly title?: string | undefined;
  readonly rawInput?: unknown;
}): PermissionClassification {
  void params.toolName;
  void params.title;
  const fields = readStructuredFields(params.rawInput);
  const kind = (params.toolKind ?? '').trim().toLowerCase();
  let capability: RunnerPermissionCapability | undefined = TOOL_KIND_CAPABILITY[kind];
  const deleteUnderspecified = kind === 'delete' && !fields.hardDelete && !fields.deleteDeclared;
  if (kind === 'delete') {
    // A delete without explicit `delete.hard` metadata fails closed instead of assuming a
    // reversible file write that could match a project grant.
    capability = fields.hardDelete
      ? 'hard_delete'
      : fields.deleteDeclared
        ? 'file_write'
        : 'unknown';
  }
  const mergeCapability = (next: RunnerPermissionCapability): void => {
    capability = capability ? strongerCapability(capability, next) : next;
  };
  if (fields.capability) mergeCapability(fields.capability);
  if (fields.payment) mergeCapability('payment');
  if (fields.hardDelete) mergeCapability('hard_delete');
  if (fields.externalSend) mergeCapability('external_send');
  if (fields.credential) mergeCapability('credential');
  if (fields.remote) mergeCapability('remote');
  if (fields.network) mergeCapability('network');
  if (fields.malformed) mergeCapability('unknown');
  capability = capability ?? 'unknown';

  const reasons: string[] = [];
  if (fields.payment || capability === 'payment') reasons.push('payment');
  if (fields.hardDelete || capability === 'hard_delete') reasons.push('hard_delete');
  if (fields.externalSend || capability === 'external_send') reasons.push('external_send');
  if (fields.credential || capability === 'credential') reasons.push('credential');
  if (fields.remote) {
    if (
      fields.remote.protected_branch ||
      fields.remote.operation === 'write' ||
      fields.remote.operation === 'commit' ||
      fields.remote.operation === 'push' ||
      fields.remote.operation === 'publish' ||
      fields.remote.operation === 'delete'
    ) {
      reasons.push('remote_write');
    }
    if (fields.remote.protected_branch) reasons.push('protected_branch');
  } else if (capability === 'remote') {
    reasons.push('remote_write');
  }
  if (capability === 'unknown' && (fields.malformed || deleteUnderspecified))
    reasons.push('unknown');
  const redLineReasons = [...new Set(reasons)];
  return {
    capability,
    riskTier: redLineReasons.length > 0 ? 'high' : capability === 'file_read' ? 'low' : 'medium',
    redLine: redLineReasons.length > 0,
    redLineReasons,
  };
}

interface NormalizedPathResult {
  readonly paths: string[];
  readonly outsideWorkspace: boolean;
  readonly malformed: boolean;
}

function canonicalizePaths(
  workspacePath: string,
  rawPaths: readonly string[],
  locations: unknown,
): NormalizedPathResult {
  const workspace = resolve(workspacePath);
  let locationEntries: readonly unknown[] = [];
  let malformedLocationList = false;
  if (locations !== undefined) {
    if (Array.isArray(locations)) locationEntries = locations;
    else malformedLocationList = true;
  }
  const candidates: Array<string | null> = [
    ...rawPaths.map((path) => (typeof path === 'string' ? path : null)),
    ...locationEntries.map((location) => {
      const record = asRecord(location);
      return record && typeof record['path'] === 'string' ? record['path'] : null;
    }),
  ];
  const paths: string[] = [];
  let outsideWorkspace = false;
  let malformed = malformedLocationList;
  const escapesWorkspace = (rawRel: string): boolean =>
    rawRel === '..' || rawRel.startsWith(`..${sep}`) || isAbsolute(rawRel);
  const pushPath = (rel: string): void => {
    if (paths.includes(rel)) return;
    if (paths.length >= 32) {
      // Never silently truncate: dropping a path could auto-approve it under a subpath grant.
      malformed = true;
      return;
    }
    paths.push(rel);
  };
  for (const raw of candidates) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) {
      outsideWorkspace = true;
      malformed = true;
      continue;
    }
    // Never trim raw candidates: whitespace is a real filename character on POSIX and a
    // Windows alias otherwise; both must fail closed instead of being normalized.
    if (raw !== raw.trim()) {
      malformed = true;
      continue;
    }
    if (raw.length > 1000) {
      malformed = true;
      continue;
    }
    if (isAbsolute(raw)) {
      let absolute: string;
      try {
        absolute = resolve(raw);
      } catch {
        outsideWorkspace = true;
        malformed = true;
        continue;
      }
      const rawRel = relative(workspace, absolute);
      if (!rawRel || rawRel === '.') {
        // A workspace-root target is not a concrete file path; never drop it silently.
        malformed = true;
        continue;
      }
      if (escapesWorkspace(rawRel)) {
        outsideWorkspace = true;
        continue;
      }
      const rel = sep === '\\' ? rawRel.replace(/\\/g, '/') : rawRel;
      if (!isCanonicalWorkspaceRelativePath(rel, 400)) {
        malformed = true;
        continue;
      }
      pushPath(rel);
      continue;
    }
    // Relative candidates must already be canonical BEFORE any lexical resolution, so
    // `./src/a.ts`, `src//a.ts`, `src/a.ts/`, `docs/../src/a.ts`, aliases and whitespace
    // variants cannot be collapsed into a different approved target.
    if (isCanonicalWorkspaceRelativePath(raw, 400)) {
      pushPath(raw);
      continue;
    }
    let absolute: string;
    try {
      absolute = resolve(workspace, raw);
    } catch {
      outsideWorkspace = true;
      malformed = true;
      continue;
    }
    const rawRel = relative(workspace, absolute);
    if (escapesWorkspace(rawRel)) {
      outsideWorkspace = true;
    } else {
      malformed = true;
    }
  }
  return {
    paths: malformed ? [] : paths,
    outsideWorkspace: outsideWorkspace || malformed,
    malformed,
  };
}

function contextHasProtectedMetadata(context: RunnerPermissionContext | undefined): boolean {
  return Boolean(
    context &&
    (context.payment ||
      context.external_send ||
      context.credential ||
      context.remote ||
      context.network),
  );
}

function requestIndicatesProtected(request: {
  readonly red_line: boolean;
  readonly risk_tier?: string | undefined;
  readonly red_line_reasons?: readonly string[] | undefined;
}): boolean {
  return (
    request.red_line || request.risk_tier === 'high' || (request.red_line_reasons?.length ?? 0) > 0
  );
}

/**
 * Local pre-authorization policy (fail-closed by default). Only explicitly configured
 * read-only tool kinds may auto-approve; structured non-read capabilities, outside-workspace
 * targets and red-line requests (payment, hard delete, external send, credentials, remote
 * write/push) are NEVER auto-approved locally and always round-trip to the server.
 */
export function evaluateLocalPermission(
  config: { readonly auto_approve_read_only_kinds?: readonly string[] | undefined },
  request: {
    readonly tool_kind: string;
    readonly red_line: boolean;
    readonly risk_tier?: string | undefined;
    readonly red_line_reasons?: readonly string[] | undefined;
    readonly context?: RunnerPermissionContext | undefined;
  },
): 'auto_approved' | 'ask_server' {
  if (requestIndicatesProtected(request)) return 'ask_server';
  if (request.context) {
    if (request.context.outside_workspace) return 'ask_server';
    if (contextHasProtectedMetadata(request.context)) return 'ask_server';
    if (request.context.capability !== 'file_read') return 'ask_server';
    // Pathless or non-canonical file reads cannot prove a concrete in-workspace target.
    if (
      request.context.paths.length === 0 ||
      !request.context.paths.every((path) => isCanonicalWorkspaceRelativePath(path, 400))
    ) {
      return 'ask_server';
    }
  }
  const allowed = config.auto_approve_read_only_kinds ?? [];
  const readOnly = new Set(['read', 'search', 'list', 'inspect']);
  const kind = request.tool_kind.toLowerCase();
  if (readOnly.has(kind) && allowed.map((k) => k.toLowerCase()).includes(kind)) {
    return 'auto_approved';
  }
  return 'ask_server';
}

/**
 * A server verdict sourced from a durable grant can only approve structured in-workspace
 * project capabilities. Red-line or non-project capabilities are rejected by the runner's
 * own local boundary even if a server/frame claims grant authorization; explicit user
 * decisions keep their existing checkpoint authority.
 */
export function runnerAcceptsGrantApproval(request: RunnerPermissionRequest): boolean {
  const context = request.context;
  if (!context) return false;
  if (requestIndicatesProtected(request) || context.outside_workspace) return false;
  if (contextHasProtectedMetadata(context)) return false;
  if (!context.paths.every((path) => isCanonicalWorkspaceRelativePath(path, 400))) return false;
  if (context.capability === 'file_read' || context.capability === 'file_write') {
    return context.paths.length > 0;
  }
  return context.capability === 'command';
}

export function buildRunnerPermissionRequest(input: {
  readonly dispatchId: string;
  readonly workspacePath?: string | undefined;
  readonly toolKind?: string | undefined;
  readonly toolName?: string | undefined;
  readonly title?: string | undefined;
  readonly rawInput?: unknown;
  readonly locations?: unknown;
  readonly options?: readonly {
    readonly optionId?: string;
    readonly option_id?: string;
    readonly name?: string;
    readonly kind?: string;
  }[];
}): RunnerPermissionRequest {
  const classification = classifyAcpPermissionRequest({
    toolKind: input.toolKind,
    toolName: input.toolName,
    title: input.title,
    rawInput: input.rawInput,
  });
  const fields = readStructuredFields(input.rawInput);
  const preview = summarizeInput(input.rawInput);
  const safeToolKindRaw = input.toolKind?.trim();
  const safeToolKind = safeToolKindRaw ? safeToolKindRaw.slice(0, 80) : 'other';
  const safeToolName = input.toolName?.trim().slice(0, 200);
  const options = (input.options ?? [])
    .map((option) => {
      const optionId = String(option.optionId ?? option.option_id ?? '')
        .trim()
        .slice(0, 120);
      const rawName = String(option.name ?? option.optionId ?? '').trim();
      return {
        option_id: optionId,
        name: (rawName || optionId).slice(0, 160),
        kind: (String(option.kind ?? '').trim() || 'other').slice(0, 80),
      };
    })
    .filter((option) => option.option_id.length > 0)
    .slice(0, 16);
  const title = (input.title?.trim() || safeToolName || '外部代理请求执行操作').slice(0, 200);
  const prompt =
    `外部代理请求执行 ${safeToolKind}${safeToolName ? ` (${safeToolName})` : ''}`.slice(0, 2000);

  let context: RunnerPermissionContext | undefined;
  let capability = classification.capability;
  let riskTier = classification.riskTier;
  let redLine = classification.redLine;
  const redLineReasons = [...classification.redLineReasons];
  const workspacePath = input.workspacePath?.trim();
  if (workspacePath && isCanonicalRunnerWorkspacePath(workspacePath)) {
    const { paths, outsideWorkspace, malformed } = canonicalizePaths(
      workspacePath,
      fields.rawPaths,
      input.locations,
    );
    if (malformed) {
      // Fail closed instead of silently dropping malformed/overflow paths from a valid request.
      capability = 'unknown';
      riskTier = 'high';
      redLine = true;
      if (!redLineReasons.includes('unknown')) redLineReasons.push('unknown');
    }
    const outsideSummary = outsideWorkspace ? ' (outside workspace)' : '';
    const generatedSummary = malformed
      ? 'malformed permission context'
      : `${capability}${paths.length > 0 ? `: ${paths.slice(0, 3).join(', ')}` : ''}${outsideSummary}`;
    context = {
      workspace_path: workspacePath,
      capability,
      target_summary: (fields.targetSummary || generatedSummary).slice(0, 400),
      paths,
      outside_workspace: outsideWorkspace,
      ...(fields.network ? { network: fields.network } : {}),
      ...(fields.remote ? { remote: fields.remote } : {}),
      ...(fields.credential ? { credential: fields.credential } : {}),
      ...(fields.payment ? { payment: fields.payment } : {}),
      ...(fields.externalSend ? { external_send: fields.externalSend } : {}),
    };
  }

  return {
    request_id: `perm_${randomUUID()}`,
    dispatch_id: input.dispatchId,
    title,
    prompt,
    tool_kind: safeToolKind,
    ...(safeToolName ? { tool_name: safeToolName } : {}),
    risk_tier: riskTier,
    red_line: redLine,
    red_line_reasons: redLineReasons,
    ...(preview ? { command_preview: preview } : {}),
    ...(context ? { context } : {}),
    options,
  };
}

interface PendingPermission {
  readonly resolve: (decision: PermissionDecision) => void;
  readonly timer: NodeJS.Timeout;
  readonly request: RunnerPermissionRequest;
}

export class PermissionCoordinator {
  private readonly pending = new Map<string, PendingPermission>();

  constructor(
    private readonly options: {
      readonly send: (request: RunnerPermissionRequest) => boolean;
      readonly timeoutMs: number;
      readonly autoApproveReadOnlyKinds?: readonly string[] | undefined;
    },
  ) {}

  async request(
    request: RunnerPermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionDecision> {
    const local = evaluateLocalPermission(
      this.options.autoApproveReadOnlyKinds
        ? { auto_approve_read_only_kinds: this.options.autoApproveReadOnlyKinds }
        : {},
      {
        tool_kind: request.tool_kind,
        red_line: request.red_line,
        risk_tier: request.risk_tier,
        red_line_reasons: request.red_line_reasons,
        ...(request.context ? { context: request.context } : {}),
      },
    );
    if (local === 'auto_approved') return 'approved';
    if (signal.aborted) return 'rejected';
    return await new Promise<PermissionDecision>((resolve) => {
      const onAbort = (): void => {
        this.finish(request.request_id, 'rejected');
      };
      const timer = setTimeout(() => {
        this.finish(request.request_id, 'rejected');
      }, this.options.timeoutMs);
      timer.unref?.();
      const wrappedResolve = (decision: PermissionDecision): void => {
        signal.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        resolve(decision);
      };
      this.pending.set(request.request_id, {
        resolve: wrappedResolve,
        timer,
        request,
      });
      signal.addEventListener('abort', onAbort, { once: true });
      // A disconnected socket leaves the request pending briefly so reconnect can resend the
      // same request_id; abort/timeout/revocation still fail closed.
      try {
        this.options.send(request);
      } catch {
        this.finish(request.request_id, 'rejected');
      }
    });
  }

  private finish(requestId: string, decision: PermissionDecision): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    pending.resolve(decision);
  }

  handleDecision(message: RunnerPermissionDecisionMessage): void {
    if (!message.request_id) return;
    const pending = this.pending.get(message.request_id);
    if (!pending) return;
    if (
      message.decision === 'approved' &&
      message.decision_source === 'grant' &&
      !runnerAcceptsGrantApproval(pending.request)
    ) {
      this.finish(message.request_id, 'rejected');
      return;
    }
    this.finish(message.request_id, message.decision);
  }

  /** Re-sends pending requests after reconnect; server dedupes by request_id. */
  resendPending(send: (request: RunnerPermissionRequest) => boolean): void {
    for (const pending of [...this.pending.values()]) {
      try {
        send(pending.request);
      } catch {
        this.finish(pending.request.request_id, 'rejected');
      }
    }
  }

  /** Rejects pending permissions for one finished/cancelled dispatch. */
  rejectForDispatch(dispatchId: string): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      if (pending.request.dispatch_id === dispatchId) this.finish(id, 'rejected');
    }
  }

  /** Revocation/disconnect fail-closed: waiting permission requests are rejected immediately. */
  rejectAll(): void {
    for (const id of [...this.pending.keys()]) {
      this.finish(id, 'rejected');
    }
  }

  getPendingRequests(): RunnerPermissionRequest[] {
    return [...this.pending.values()].map((pending) => pending.request);
  }
}
