import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { TOOL_REGISTRY, wrapUntrustedExternalContent } from '@ailora/protocol';
import {
  ApprovalGate,
  PermissionEngine,
  isWebFetchAllowed,
  normalizeReadDestination,
} from '../../approval/index.js';
import type { InteractionToolsContext } from './shared.js';

/**
 * ADR-0123 Stage 0.2: Converged public web reader (`web_fetch`, replacing `read_webpage`).
 * `present_setup_card` is now consolidated under `present(kind='setup')` and
 * `manage_collection_trash` is removed from the default LLM toolset (HTTP Trash UI remains).
 */
export function createCollectionEmailTools(ctx: InteractionToolsContext): {
  readonly web_fetch: ToolSet[string];
} {
  return {
    web_fetch: tool({
      description: TOOL_REGISTRY['web_fetch']!.description,
      inputSchema: z.object({
        url: z.string().url(),
        max_chars: z.number().int().default(12_000),
      }),
      execute: async ({ url, max_chars }) => {
        const clampedMaxChars = Math.max(500, Math.min(50_000, Math.floor(max_chars || 12_000)));
        if (!ctx.capabilityBridge?.fetchWebPage) {
          return {
            ok: false,
            error:
              'Direct webpage reader unavailable; use spawn_subagent with template="research" instead.',
          };
        }
        const host = normalizeReadDestination('http', url);
        if (host === null) {
          return {
            ok: false,
            error: 'Only public http(s) webpage URLs without credentials can be read.',
          };
        }
        const decision = new PermissionEngine({ approvalGate: new ApprovalGate(ctx.db) }).evaluate({
          connector: 'http',
          destination: host,
          use_case: 'interaction_web_read',
          risk_tier: 'low',
          run_id: ctx.threadId,
          thread_id: ctx.threadId,
          ...(ctx.originChannel ? { origin_channel: ctx.originChannel } : {}),
          detail: {
            destinations: [host],
            allow_default_read: isWebFetchAllowed(ctx.db),
          },
          actor: 'interaction:web_fetch',
        });
        if (decision.outcome !== 'allow') {
          if (decision.outcome === 'deny') {
            return {
              ok: false,
              error:
                decision.agent_feedback ?? 'Webpage reading is not allowed by the current scope.',
            };
          }
          return {
            ok: false,
            requires_confirmation: true,
            error:
              ctx.originChannel === 'inbound_email'
                ? 'Inbound email turns cannot auto-fetch external URLs without explicit in-app confirmation.'
                : 'Automatic web reading is turned off in Settings. Continue with what the user provided, or ask the user to turn on web reading in Settings.',
          };
        }

        const fetched = await ctx.capabilityBridge.fetchWebPage({
          url,
          traceId: ctx.traceId,
          maxChars: clampedMaxChars,
        });
        ctx.onToolExecuted?.({
          name: 'web_fetch',
          summary: fetched.ok ? `已翻阅网页：${fetched.title || url}` : `网页访问受阻：${url}`,
          ok: fetched.ok,
        });
        if (!fetched.ok) {
          return {
            ok: false,
            status: fetched.status,
            error: fetched.error ?? `HTTP ${fetched.status ?? 'error'}`,
          };
        }
        const finalUrl = fetched.finalUrl ?? url;
        const rawContent = fetched.content ?? '';
        return {
          ok: true,
          status: fetched.status,
          final_url: finalUrl,
          title: fetched.title
            ? wrapUntrustedExternalContent(`${finalUrl}#title`, fetched.title, {
                maxContentChars: 300,
              })
            : wrapUntrustedExternalContent(`${finalUrl}#title`, url, { maxContentChars: 300 }),
          truncated: Boolean(fetched.truncated),
          content: wrapUntrustedExternalContent(finalUrl, rawContent, {
            maxContentChars: clampedMaxChars,
          }),
        };
      },
    }),
  };
}
