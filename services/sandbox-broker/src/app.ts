import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  AiloraError,
  BrokerBrowserAcquireRequestSchema,
  BrokerExecRequestSchema,
  safeJsonParse,
} from '@ailora/protocol';
import { verifyBrokerToken } from './policy.js';
import type { SandboxBrokerRuntime } from './runtime.js';

const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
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

export interface CreateBrokerServerOptions {
  readonly runtime: SandboxBrokerRuntime;
  readonly brokerSecret: string;
}

/**
 * Creates the internal authenticated HTTP RPC server for `sandbox-broker` (`docs/03` Section 4).
 */
export function createBrokerHttpServer(options: CreateBrokerServerOptions): Server {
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
        sendJson(res, 200, options.runtime.health());
        return;
      }

      if (method === 'POST' && path === '/v1/jobs/exec') {
        const body = await readJsonBody(req);
        const parsed = BrokerExecRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw new AiloraError('ERR_VALIDATION', 'Invalid exec payload', {
            traceId,
            details: { issues: parsed.error.issues },
          });
        }
        const result = await options.runtime.execJob(parsed.data);
        sendJson(res, 200, result);
        return;
      }

      const killMatch = /^\/v1\/jobs\/([a-zA-Z0-9_-]{3,64})\/kill$/.exec(path);
      if (method === 'POST' && killMatch?.[1]) {
        const result = await options.runtime.killJob(killMatch[1]);
        sendJson(res, 200, result);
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
