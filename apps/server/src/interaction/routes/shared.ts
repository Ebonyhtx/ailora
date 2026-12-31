import type { DatabaseSync } from 'node:sqlite';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { z } from 'zod';
import { AiloraError, safeJsonParse, type RunLiveActivity } from '@ailora/protocol';
import type { ConnectorPolicyStore, PreapprovalStore } from '../../approval/index.js';
import type { AuthenticatedSession } from '../auth.js';
import type { CreateInteractionAppDeps } from '../app.js';
import type { ThreadCascadeStopHook, ThreadInboxCoordinator } from '../thread-inbox-coordinator.js';
import type { FetchRemoteSkillSourceFn } from '../workspace-tools.js';

export const SESSION_COOKIE_NAME = 'ailora_session';
export const HOST_SESSION_COOKIE_NAME = '__Host-ailora_session';

export type HonoEnv = {
  Variables: {
    session: AuthenticatedSession;
    traceId: string;
    runnerDeviceId: string;
  };
};

/**
 * Secure (HTTPS) deployments use the `__Host-` cookie prefix so a sibling bundle subdomain
 * cannot toss a `Domain=<parent>` session cookie into the main origin. Insecure local/dev
 * browsers (which reject `__Host-` without Secure) keep the legacy name explicitly.
 */
export function sessionCookieName(secureCookies: boolean | undefined): string {
  return secureCookies === true ? HOST_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME;
}

export function readSessionCookieToken(
  c: Context<HonoEnv>,
  secureCookies: boolean | undefined,
): string | undefined {
  return getCookie(c, sessionCookieName(secureCookies));
}

export type InteractionRouteDeps = CreateInteractionAppDeps & {
  readonly workspaceDataDir: string;
  readonly connectorPolicy: ConnectorPolicyStore;
  readonly preapprovalStore: PreapprovalStore;
  readonly getRunLiveActivity?: ((runId: string) => RunLiveActivity | null) | undefined;
  readonly skillFetchSource?: FetchRemoteSkillSourceFn | undefined;
  /** Optional ADR-0123 Lane 1 async inbox coordinator (wired by Integrator in `app.ts`). */
  readonly inboxCoordinator?: ThreadInboxCoordinator | undefined;
  /** Optional ADR-0123 thread cascade-stop cleanup hook (invoked on explicit stop or thread delete). */
  readonly onCascadeStopThread?: ThreadCascadeStopHook | undefined;
};

export function friendlyConnectorLabel(connector: string): string {
  const key = connector.trim().toLowerCase();
  if (key === 'mcp' || key.startsWith('mcp:')) return '外部工具';
  const labels: Record<string, string> = {
    http: '网页',
    email: '邮件',
    browser: '浏览器',
    fs: '本地文件',
    file: '本地文件',
    sandbox: '命令',
    search: '搜索',
    github: 'GitHub',
    mcp: '外部工具',
  };
  return labels[key] ?? connector;
}

export async function parseJsonRequest<S extends z.ZodTypeAny>(
  c: { req: { text(): Promise<string> } },
  schema: S,
): Promise<z.output<S>> {
  const raw = await c.req.text();
  const parsed = safeJsonParse<unknown>(raw || '{}');
  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid request payload', {
      details: { issues: validated.error.issues },
    });
  }
  return validated.data;
}

export function getBearerToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim();
}

export function countActiveDevices(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM devices WHERE revoked_at IS NULL').get() as {
    cnt: number;
  };
  return row.cnt;
}

export function startOfLocalDayIso(nowMs: number, timeZone: string): string {
  try {
    const dateParts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(nowMs));
    const [yearStr, monthStr, dayStr] = dateParts.split('-');
    const year = Number.parseInt(yearStr ?? '', 10);
    const month = Number.parseInt(monthStr ?? '', 10);
    const day = Number.parseInt(dayStr ?? '', 10);
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
      return `${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`;
    }
    const offsetFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const offsetAt = (utcMs: number): number => {
      const parts = offsetFormatter.formatToParts(new Date(utcMs));
      const pick = (type: string) =>
        Number.parseInt(parts.find((part) => part.type === type)?.value ?? '0', 10);
      const asUtc = Date.UTC(
        pick('year'),
        pick('month') - 1,
        pick('day'),
        pick('hour'),
        pick('minute'),
        pick('second'),
      );
      return asUtc - Math.floor(utcMs / 1000) * 1000;
    };
    let guess = Date.UTC(year, month - 1, day, 0, 0, 0);
    guess -= offsetAt(guess);
    guess -= offsetAt(guess);
    return new Date(guess).toISOString();
  } catch {
    return `${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`;
  }
}
