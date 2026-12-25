import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  AiloraError,
  BrokerBrowserAcquireRequestSchema,
  BrokerExecRequestSchema,
  BrokerJobControlRequestSchema,
  BrokerJobStartRequestSchema,
  buildBrokerExecApprovalPayload,
  buildBrokerJobControlApprovalPayload,
  buildBrokerJobStartApprovalPayload,
  safeJsonParse,
} from '@ailora/protocol';
import { verifyApprovalEnvelope, verifyBrokerToken } from './policy.js';
import type { SandboxBrokerRuntime } from './runtime.js';

const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new AiloraError('ERR_VALIDATION', 'Broker request body exceeded 1 MiB limit', {
        httpStatus: 413,
      });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return safeJsonParse<T>(raw);
}

function parseOrThrow<T>(
  parsed: { success: true; data: T } | { success: false; error: { issues: unknown } },
  message: string,
  traceId: string,
): T {
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', message, {
      traceId,
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

export interface CreateBrokerServerOptions {
  readonly runtime: SandboxBrokerRuntime;
  readonly brokerSecret: string;
  readonly now?: (() => number) | undefined;
  /** Optional authenticated graceful-shutdown hook (enabled for isolated test/local harnesses). */
  readonly onShutdown?: (() => Promise<void>) | undefined;
}

/**
 * Creates the internal authenticated HTTP RPC server for `sandbox-broker` (`docs/03` Section 4,
 * ADR-0034). Every job route requires both the shared broker token and a broker-signed approval
 * token bound to the immutable request payload.
 */
export function createBrokerHttpServer(options: CreateBrokerServerOptions): Server {
  const now = options.now ?? Date.now;
  return createServer(async (req, res) => {
    const traceId = `brk_${randomUUID()}`;
    try {
      if (!verifyBrokerToken(req.headers['x-ailora-broker-token'], options.brokerSecret)) {
        const authErr = new AiloraError(
          'ERR_AUTH_UNAUTHENTICATED',
          'Missing or invalid X-Ailora-Broker-Token',
          { traceId },
        );
        sendJson(res, authErr.httpStatus, authErr.toEnvelope(traceId));
        return;
      }

      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;

      if (method === 'GET' && path === '/v1/health') {
        sendJson(res, 200, await options.runtime.health());
        return;
      }

      if (method === 'POST' && path === '/v1/shutdown' && options.onShutdown) {
        await options.onShutdown();
        sendJson(res, 200, { ok: true }, { connection: 'close' });
        return;
      }

      if (method === 'POST' && path === '/v1/jobs/exec') {
        const body = await readJsonBody(req);
        const execReq = parseOrThrow(
          BrokerExecRequestSchema.safeParse(body),
          'Invalid exec payload',
          traceId,
        );
        verifyApprovalEnvelope(
          options.brokerSecret,
          buildBrokerExecApprovalPayload(execReq),
          {
            token: execReq.approval_token,
            expiresAtMs: execReq.approval_expires_at_ms,
          },
          now(),
        );
        const abortController = new AbortController();
        const onClientAbort = (): void => {
          if (!res.writableEnded) abortController.abort();
        };
        req.once('aborted', onClientAbort);
        res.once('close', onClientAbort);
        try {
          const result = await options.runtime.execJob(execReq, abortController.signal);
          sendJson(res, 200, result);
        } finally {
          req.off('aborted', onClientAbort);
          res.off('close', onClientAbort);
        }
        return;
      }

      if (method === 'POST' && path === '/v1/jobs/start') {
        const abortController = new AbortController();
        const onClientAbort = (): void => {
          if (!res.writableEnded) abortController.abort();
        };
        req.once('aborted', onClientAbort);
        res.once('close', onClientAbort);
        try {
          const body = await readJsonBody(req);
          if (abortController.signal.aborted) {
            throw new AiloraError('ERR_CONFLICT', 'Sandbox job start was cancelled by the caller', {
              traceId,
            });
          }
          const startReq = parseOrThrow(
            BrokerJobStartRequestSchema.safeParse(body),
            'Invalid job start payload',
            traceId,
          );
          verifyApprovalEnvelope(
            options.brokerSecret,
            buildBrokerJobStartApprovalPayload(startReq),
            {
              token: startReq.approval_token,
              expiresAtMs: startReq.approval_expires_at_ms,
            },
            now(),
          );
          const result = await options.runtime.startJob(startReq, abortController.signal);
          sendJson(res, 200, result);
        } finally {
          req.off('aborted', onClientAbort);
          res.off('close', onClientAbort);
        }
        return;
      }

      if (method === 'POST' && path === '/v1/jobs/list') {
        const body = await readJsonBody(req);
        const listReq = parseOrThrow(
          BrokerJobControlRequestSchema.safeParse(body),
          'Invalid job list payload',
          traceId,
        );
        verifyApprovalEnvelope(
          options.brokerSecret,
          buildBrokerJobControlApprovalPayload('job_list', listReq),
          {
            token: listReq.approval_token,
            expiresAtMs: listReq.approval_expires_at_ms,
          },
          now(),
        );
        const result = await options.runtime.listPersistentJobs(listReq);
        sendJson(res, 200, result);
        return;
      }

      const controlMatch = /^\/v1\/jobs\/([a-zA-Z0-9_-]{3,64})\/(poll|write|terminate)$/.exec(path);
      if (method === 'POST' && controlMatch?.[1] && controlMatch[2]) {
        const pathJobId = controlMatch[1];
        const action = controlMatch[2];
        const body = await readJsonBody(req);
        const controlReq = parseOrThrow(
          BrokerJobControlRequestSchema.safeParse(body),
          `Invalid job ${action} payload`,
          traceId,
        );
        if (controlReq.job_id !== pathJobId) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'Body job_id must match the job id in the request path',
            { traceId },
          );
        }
        if (action === 'write' && controlReq.input_text === undefined) {
          throw new AiloraError('ERR_VALIDATION', 'Sandbox job write requires input_text', {
            traceId,
          });
        }
        const operation =
          action === 'poll' ? 'job_poll' : action === 'write' ? 'job_write' : 'job_kill';
        verifyApprovalEnvelope(
          options.brokerSecret,
          buildBrokerJobControlApprovalPayload(operation, controlReq),
          {
            token: controlReq.approval_token,
            expiresAtMs: controlReq.approval_expires_at_ms,
          },
          now(),
        );
        if (action === 'poll') {
          sendJson(res, 200, await options.runtime.pollJob(controlReq));
        } else if (action === 'write') {
          sendJson(res, 200, await options.runtime.writeJob(controlReq));
        } else {
          sendJson(res, 200, await options.runtime.killPersistentJob(controlReq));
        }
        return;
      }

      if (method === 'POST' && path === '/v1/browser/acquire') {
        const body = await readJsonBody(req);
        const parsed = BrokerBrowserAcquireRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw new AiloraError('ERR_VALIDATION', 'Invalid browser acquire payload', {
            traceId,
            details: { issues: parsed.error.issues },
          });
        }
        const state = await options.runtime.acquireBrowser(parsed.data.lease_owner);
        sendJson(res, 200, state);
        return;
      }

      if (method === 'POST' && path === '/v1/browser/release') {
        const body = await readJsonBody(req);
        const parsed = BrokerBrowserAcquireRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw new AiloraError('ERR_VALIDATION', 'Invalid browser release payload', {
            traceId,
            details: { issues: parsed.error.issues },
          });
        }
        const state = await options.runtime.releaseBrowser(parsed.data.lease_owner);
        sendJson(res, 200, state);
        return;
      }

      const notFound = new AiloraError('ERR_NOT_FOUND', `Unknown broker route ${method} ${path}`, {
        traceId,
      });
      sendJson(res, notFound.httpStatus, notFound.toEnvelope(traceId));
    } catch (error) {
      if (error instanceof AiloraError) {
        sendJson(res, error.httpStatus, error.toEnvelope(traceId));
        return;
      }
      const internal = new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        error instanceof Error ? error.message : 'Unexpected broker failure',
        { traceId },
      );
      sendJson(res, 500, internal.toEnvelope(traceId));
    }
  });
}
