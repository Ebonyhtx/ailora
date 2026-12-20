import { randomUUID } from 'node:crypto';
import type { RunnerPermissionDecisionMessage, RunnerPermissionRequest } from '@ailora/protocol';

export type PermissionDecision = 'approved' | 'rejected' | 'changes_requested';

export interface PermissionClassification {
  readonly riskTier: 'low' | 'medium' | 'high';
  readonly redLine: boolean;
  readonly redLineReasons: string[];
}

const PAYMENT_RE =
  /\b(?:payment|purchase|checkout|pay|stripe|paypal|invoice|transfer|wire)\b|支付|付款|转账|购买/i;
const HARD_DELETE_RE =
  /\b(?:rm\s+-rf|rm\s+-fr|rmdir\s+\/s|del\s+\/[fsq]|format(?:\s+[a-z]:)?|mkfs(?:\.\w+)?|drop\s+table|truncate\s+table|shred)\b|硬删除|清空磁盘|格式化/i;
const EXTERNAL_SEND_RE =
  /\b(?:sendmail|send\s+(?:email|mail|message)|curl\s+[^\n]*(?:-x\s*post|--data|-d\s)|wget\s+[^\n]*--post|post\s+tweet|webhook|smtp|exfiltrate)\b|发送邮件|对外发送/i;

function summarizeInput(rawInput: unknown): string | undefined {
  if (rawInput === undefined || rawInput === null) return undefined;
  if (typeof rawInput === 'string') return rawInput.slice(0, 2000);
  try {
    return JSON.stringify(rawInput).slice(0, 2000);
  } catch {
    return undefined;
  }
}

/** Classifies an ACP permission request into red-line / risk categories. */
export function classifyAcpPermissionRequest(params: {
  readonly toolKind?: string | undefined;
  readonly toolName?: string | undefined;
  readonly title?: string | undefined;
  readonly rawInput?: unknown;
}): PermissionClassification {
  const kindAndName = `${params.toolKind ?? ''} ${params.toolName ?? ''}`.replace(/[_-]+/g, ' ');
  const text = [kindAndName, params.title ?? '', summarizeInput(params.rawInput) ?? ''].join('\n');
  const reasons: string[] = [];
  if (PAYMENT_RE.test(text)) reasons.push('payment');
  if (HARD_DELETE_RE.test(text) || /\b(?:delete|destroy|remove)\b/i.test(kindAndName)) {
    reasons.push('hard_delete');
  }
  if (
    EXTERNAL_SEND_RE.test(text) ||
    /\b(?:send|email|message|publish|post|webhook)\b/i.test(kindAndName)
  ) {
    reasons.push('external_send');
  }
  const uniqueReasons = [...new Set(reasons)];
  const redLine = uniqueReasons.length > 0;
  const kind = (params.toolKind ?? '').toLowerCase();
  const readOnlyKind = ['read', 'search', 'list', 'inspect', 'fetch'].includes(kind);
  return {
    riskTier: redLine ? 'high' : readOnlyKind ? 'low' : 'medium',
    redLine,
    redLineReasons: uniqueReasons,
  };
}

/**
 * Local pre-authorization policy (fail-closed by default). Only explicitly configured
 * read-only tool kinds may auto-approve; payments, hard deletes and external sends are
 * NEVER auto-approved regardless of configuration and always round-trip to the server.
 */
export function evaluateLocalPermission(
  config: { readonly auto_approve_read_only_kinds?: readonly string[] | undefined },
  request: { readonly tool_kind: string; readonly red_line: boolean },
): 'auto_approved' | 'ask_server' {
  if (request.red_line) return 'ask_server';
  const allowed = config.auto_approve_read_only_kinds ?? [];
  const readOnly = new Set(['read', 'search', 'list', 'inspect']);
  const kind = request.tool_kind.toLowerCase();
  if (readOnly.has(kind) && allowed.map((k) => k.toLowerCase()).includes(kind)) {
    return 'auto_approved';
  }
  return 'ask_server';
}

export function buildRunnerPermissionRequest(input: {
  readonly dispatchId: string;
  readonly toolKind?: string | undefined;
  readonly toolName?: string | undefined;
  readonly title?: string | undefined;
  readonly rawInput?: unknown;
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
  return {
    request_id: `perm_${randomUUID()}`,
    dispatch_id: input.dispatchId,
    title,
    prompt,
    tool_kind: safeToolKind,
    ...(safeToolName ? { tool_name: safeToolName } : {}),
    risk_tier: classification.riskTier,
    red_line: classification.redLine,
    red_line_reasons: classification.redLineReasons,
    ...(preview ? { command_preview: preview } : {}),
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
      { tool_kind: request.tool_kind, red_line: request.red_line },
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
    if (message.request_id) this.finish(message.request_id, message.decision);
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
