import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  AiloraError,
  EmailSendInputSchema,
  MAX_BOARD_HTML_BYTES,
  normalizeEmailRecipientList,
  normalizeOrigin,
  sanitizeBoardHtml,
  wrapUntrustedExternalContent,
  type ApprovalActionDetail,
  type BrowserActionName,
} from '@ailora/protocol';
import {
  InboundEmailStore,
  isWebFetchAllowed,
  normalizeReadDestination,
  type ActionAuthorizer,
} from '../../approval/index.js';
import { recordHostHtmlSmokeReceipt } from '../../config/html-smoke-receipt.js';
import { appendAuditLog, appendEventLog } from '../../db/index.js';
import type { WorkerApprovalRequest } from '../adapter.js';
import { isPrivateOrLocalHostname, resolveWorkerFile } from '../builtin-tool-utils.js';
import { verifyInteractiveAppHtml } from '../skills/interactive-app.js';
import type { WorkerToolsContext } from './context.js';

const LOCAL_BROWSER_SSRF_RECOVERY_HINT =
  'Browser navigation to local/private/file URLs (localhost, 127.0.0.1, file://) is blocked by SSRF policy. To test a local HTML deliverable, call browser({ action: "smoke_test_html", html_path: "apps/<key>/index.html" }) for single-file HTML, or call publish({ kind: "app", bundle_dir: "<dir>", title: "..." }) to verify and publish a multi-file app bundle.';

function isLocalOrPrivateBrowserUrl(urlStr: string): boolean {
  if (isPrivateOrLocalHostname(urlStr)) return true;
  try {
    const u = new URL(urlStr);
    const h = u.hostname.toLowerCase();
    return h === '[::1]' || h === '0.0.0.0' || h.startsWith('127.');
  } catch {
    return true;
  }
}

export function createExternalTools(toolsCtx: WorkerToolsContext): ToolSet {
  const {
    spec,
    ctx,
    authorizer,
    checkActiveSkill,
    authorizeOrSetApproval,
    localPathPolicyDenial,
    policyDenialFromError,
    policyDenialFromCaught,
    suspendForApproval,
    suspendForBrowserTakeover,
    handleSpendOrCheckpointError,
    startStep,
    endStep,
  } = toolsCtx;
  const effectiveOriginChannel =
    ctx.originChannel === 'inbound_email' || spec.metadata?.['origin_channel'] === 'inbound_email'
      ? 'inbound_email'
      : (ctx.originChannel ??
        (typeof spec.metadata?.['origin_channel'] === 'string'
          ? spec.metadata['origin_channel']
          : undefined));

  return {
    web_fetch: tool({
      description:
        'Fetch a public web page safely with SSRF guard and untrusted data wrapping (read-only text preview capped at 50,000 characters; not a workspace file or package downloader).',
      inputSchema: z.object({
        url: z.string().url(),
        max_chars: z.number().int().min(500).max(50_000).default(12_000),
      }),
      execute: async ({ url, max_chars }) => {
        const targetHost =
          normalizeReadDestination('http', url) ?? new URL(url).hostname.toLowerCase();
        const skillDenied = checkActiveSkill('web_fetch', targetHost);
        if (skillDenied) return { ok: false, skill_scope_denied: true, error: skillDenied };
        {
          const host = targetHost;
          const suspended = authorizeOrSetApproval({
            connector: 'http',
            destination: host,
            use_case: 'worker_web_fetch',
            impact_summary: `读取网页 ${host}`,
            risk_tier: 'low',
            detail: {
              destinations: [host],
              allow_default_read: isWebFetchAllowed(ctx.db),
            },
          });
          if (suspended) return suspended;
        }
        if (!ctx.httpConnector) {
          return { ok: false, error: 'HTTP egress connector unavailable.' };
        }
        const sid = startStep(`正在读取网页 ${url}`, 'worker.web_fetch', `正在读取：${url}`);
        try {
          const res = await ctx.httpConnector.execute({
            url,
            method: 'GET',
            runId: spec.runId,
            useCase: 'worker_web_fetch',
            onRedirect: (nextUrl) => {
              const hopHost =
                normalizeReadDestination('http', nextUrl.toString()) ??
                nextUrl.hostname.toLowerCase();
              const hopDenied = checkActiveSkill('web_fetch', hopHost);
              if (hopDenied) {
                throw new AiloraError('ERR_SSRF_BLOCKED', hopDenied);
              }
            },
          });
          const plain = wrapUntrustedExternalContent(res.finalUrl, res.bodyText, {
            maxContentChars: max_chars,
          });
          endStep(
            sid,
            `读取网页 ${url}`,
            'worker.web_fetch',
            res.status < 400,
            `地址：${res.finalUrl}（HTTP ${res.status}）`,
            { url, status: res.status },
            { url },
          );
          return {
            ok: res.status < 400,
            status: res.status,
            final_url: res.finalUrl,
            content: plain,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Web fetch failed';
          const policyDenial = policyDenialFromCaught('web_fetch', err, { url });
          endStep(
            sid,
            `读取网页 ${url}`,
            'worker.web_fetch',
            false,
            policyDenial
              ? String(policyDenial['agent_feedback'] ?? policyDenial['error'] ?? '')
              : `读取失败：${msg}`,
            { url },
            { url },
          );
          if (policyDenial) return policyDenial;
          return { ok: false, error: msg };
        }
      },
    }),

    web_search: tool({
      description: 'Search public web results via guarded HTTP connector.',
      inputSchema: z.object({
        query: z.string().min(1).max(240),
        limit: z.number().int().min(1).max(10).default(5),
      }),
      execute: async ({ query, limit }) => {
        const skillDenied = checkActiveSkill('web_search', 'html.duckduckgo.com');
        if (skillDenied) return { ok: false, skill_scope_denied: true, error: skillDenied };
        {
          const suspended = authorizeOrSetApproval({
            connector: 'http',
            destination: 'html.duckduckgo.com',
            use_case: 'worker_web_search',
            impact_summary: '搜索公开网页',
            risk_tier: 'low',
            detail: {
              destinations: ['html.duckduckgo.com'],
              allow_default_read: isWebFetchAllowed(ctx.db),
            },
          });
          if (suspended) return suspended;
        }
        if (!ctx.httpConnector) {
          return { ok: false, error: 'Web search connector unavailable.' };
        }
        const sid = startStep(`正在搜索：${query}`, 'worker.web_search', `检索主题：${query}`);
        try {
          const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
          const res = await ctx.httpConnector.execute({
            url: searchUrl,
            method: 'GET',
            runId: spec.runId,
            useCase: 'worker_web_search',
          });
          const matches = [
            ...res.bodyText.matchAll(
              /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
            ),
          ]
            .slice(0, limit)
            .map((m) => {
              const rawUrl = m[1] ?? '';
              const rawTitle = (m[2] ?? '').replace(/<[^>]+>/g, '').trim();
              return {
                url: wrapUntrustedExternalContent(`web_search:${query}#url`, rawUrl, {
                  maxContentChars: 2000,
                }),
                title: wrapUntrustedExternalContent(`web_search:${query}#title`, rawTitle, {
                  maxContentChars: 500,
                }),
              };
            });
          endStep(
            sid,
            `找到 ${matches.length} 条网页结果：${query}`,
            'worker.web_search',
            true,
            `搜索了「${query}」，获得 ${matches.length} 条网页结果。`,
            { query, count: matches.length },
            { query },
          );
          return {
            ok: true,
            results: matches.map((m) => ({ url: m.url, title: m.title })),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Web search failed';
          const policyDenial = policyDenialFromCaught('web_search', err, { query });
          endStep(
            sid,
            `搜索网络 ${query}`,
            'worker.web_search',
            false,
            policyDenial
              ? String(policyDenial['agent_feedback'] ?? policyDenial['error'] ?? '')
              : `检索失败：${msg}`,
            { query },
            { query },
          );
          if (policyDenial) return policyDenial;
          return { ok: false, error: msg };
        }
      },
    }),

    send_email: tool({
      description:
        'Send a plain-text email from a configured sender account to exact recipients (to, optional cc/bcc, subject, body_text). Attachments and HTML are not supported. Recipients must stay within the handed-over scope or the user will be asked; never put credentials, tokens, or cred:// handles in the subject or body.',
      inputSchema: EmailSendInputSchema,
      execute: async (rawInput) => {
        const parsed = EmailSendInputSchema.safeParse(rawInput);
        if (!parsed.success) {
          return {
            ok: false,
            code: 'ERR_EMAIL_VALIDATION',
            error:
              'Invalid email payload: attachments and HTML fields are not supported; provide account_id (optional), to[], optional cc[]/bcc[], subject, and body_text.',
            agent_feedback:
              'Email accepts plain text only: remove unsupported fields (for example attachments or html), keep a valid recipient list, and retry.',
          };
        }
        const input = parsed.data;
        if (!ctx.emailConnector) {
          return {
            ok: false,
            code: 'ERR_EMAIL_NOT_CONFIGURED',
            error: 'No sender email account is available on this desk.',
            agent_feedback:
              'No sender email account is configured. Report this to the main Agent; do not claim the email was sent.',
            user_summary: '还没有配置发件邮箱，这封邮件没有发出去。',
          };
        }
        let account;
        try {
          account = ctx.emailConnector.getAccount(input.account_id);
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_EMAIL_NOT_CONFIGURED') {
            return {
              ok: false,
              code: 'ERR_EMAIL_NOT_CONFIGURED',
              error: err.message,
              agent_feedback:
                'No matching sender email account is configured. Report this to the main Agent; do not claim the email was sent.',
              user_summary: '还没有可用的发件邮箱，这封邮件没有发出去。',
            };
          }
          throw err;
        }
        // Fail closed before creating any approval detail/card/impact summary so credentials,
        // `cred://` handles, or vault secrets cannot leak into persisted approval context.
        try {
          ctx.emailConnector.assertOutboundContentSafe({
            ...(input.account_id ? { account_id: input.account_id } : {}),
            subject: input.subject,
            body_text: input.body_text,
          });
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_EMAIL_SECRET_BLOCKED') {
            appendAuditLog(ctx.db, {
              actor: 'worker:builtin',
              plane: 'capabilities',
              action: 'email.secret_blocked',
              targetRef: spec.runId,
              metadata: {
                run_id: spec.runId,
                account_id: account.id,
                code: err.code,
              },
            });
            return {
              ok: false,
              code: 'ERR_EMAIL_SECRET_BLOCKED',
              error: err.message,
              agent_feedback:
                'The subject or body appears to contain a credential. Remove it and try again only with clean text.',
              user_summary: '邮件里看起来有密码或令牌，已经拦下没有发送。',
            };
          }
          if (err instanceof AiloraError && err.code === 'ERR_EMAIL_NOT_CONFIGURED') {
            return {
              ok: false,
              code: 'ERR_EMAIL_NOT_CONFIGURED',
              error: err.message,
              agent_feedback:
                'The sender account or its credential is unavailable. Ask the user to unlock or re-save the sender account; do not claim the email was sent.',
              user_summary: '还没有可用的发件邮箱，这封邮件没有发出去。',
            };
          }
          throw err;
        }
        const to = normalizeEmailRecipientList([input.to]);
        const cc = normalizeEmailRecipientList([input.cc]);
        const bcc = normalizeEmailRecipientList([input.bcc]);
        const recipients = normalizeEmailRecipientList([to, cc, bcc]);
        if (to.length === 0 || recipients.length === 0) {
          return {
            ok: false,
            code: 'ERR_EMAIL_VALIDATION',
            error: 'At least one valid recipient is required.',
            agent_feedback: 'Provide at least one valid recipient email address.',
          };
        }
        const isInboundEmailOrigin = effectiveOriginChannel === 'inbound_email';
        const metadataExpectedRecipients = Array.isArray(spec.metadata?.['expected_recipients'])
          ? normalizeEmailRecipientList([
              (spec.metadata['expected_recipients'] as unknown[]).filter(
                (entry): entry is string => typeof entry === 'string',
              ),
            ])
          : [];
        const expectedRecipients = isInboundEmailOrigin
          ? new Set<string>()
          : new Set(
              ctx.expectedRecipients && ctx.expectedRecipients.length > 0
                ? ctx.expectedRecipients
                : metadataExpectedRecipients,
            );
        const externalRecipients = recipients.filter(
          (recipient) => !expectedRecipients.has(recipient),
        );
        const bodyBytes = Buffer.byteLength(input.body_text, 'utf8');
        const bodySource = ctx.routineId ? 'routine_report' : 'task_text';
        const impactSummary = `想把《${input.subject.trim().slice(0, 60)}》发给 ${recipients.join('、')}`;
        const detail: ApprovalActionDetail = {
          account_id: account.id,
          recipients,
          to,
          cc,
          bcc,
          subject: input.subject,
          body_bytes: bodyBytes,
          body_source: bodySource,
          attachments: false,
          external_recipients: externalRecipients,
        };
        const authorizeRequest = {
          connector: 'email',
          destination: recipients.join(', '),
          use_case: 'email_send',
          run_id: spec.runId,
          ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
          ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
          ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
          risk_tier: 'medium' as const,
          impact_summary: impactSummary,
          detail,
          actor: 'worker:builtin',
          defer_consumption: true,
        };
        let source: ReturnType<ActionAuthorizer['authorize']>;
        try {
          source = authorizer.authorize(authorizeRequest);
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
            const approvalRequest = err.details?.['approval_request'];
            if (approvalRequest && typeof approvalRequest === 'object') {
              return suspendForApproval({
                ...(approvalRequest as WorkerApprovalRequest),
                detail,
              });
            }
          }
          if (err instanceof AiloraError && err.code === 'ERR_POLICY_DENIED') {
            return policyDenialFromError('send_email', err, {
              account_id: account.id,
              destination: recipients.join(', '),
            });
          }
          if (err instanceof AiloraError) {
            return {
              ok: false,
              code: err.code,
              error: err.message,
              agent_feedback:
                'The email authorization did not match this exact action. Do not retry blindly; report the state to the user.',
            };
          }
          throw err;
        }
        const sid = startStep(
          `正在发送邮件给 ${recipients.join('、')}`,
          'worker.send_email',
          '正在通过已配置的发件邮箱发送纯文本邮件。',
        );
        let sent;
        try {
          let replyChain: {
            readonly inReplyTo: string;
            readonly references: readonly string[];
          } | null = null;
          if (spec.threadId && spec.threadId !== 'thread_main') {
            try {
              const visibleRecipients = normalizeEmailRecipientList([to, cc]);
              replyChain = new InboundEmailStore(ctx.db).findReplyChainForThread(
                spec.threadId,
                account.id,
                account.address,
                visibleRecipients,
              );
            } catch {
              replyChain = null;
            }
          }
          sent = await ctx.emailConnector.send(input, {
            threadId: spec.threadId,
            runId: spec.runId,
            ...(replyChain
              ? { inReplyTo: replyChain.inReplyTo, references: replyChain.references }
              : {}),
          });
        } catch (err) {
          const code = err instanceof AiloraError ? err.code : 'ERR_EMAIL_DELIVERY_FAILED';
          const message =
            err instanceof AiloraError
              ? err.message
              : 'Sending the message failed; it was not delivered';
          appendAuditLog(ctx.db, {
            actor: 'worker:builtin',
            plane: 'capabilities',
            action: 'email.send_failed',
            targetRef: spec.runId,
            metadata: {
              run_id: spec.runId,
              account_id: account.id,
              destination: recipients.join(', '),
              code,
            },
          });
          endStep(
            sid,
            `发送邮件给 ${recipients.join('、')}`,
            'worker.send_email',
            false,
            `邮件没有发出去：${message}`,
            { account_id: account.id, code, recipient_count: recipients.length },
            { account_id: account.id, destination: recipients.join(', ') },
          );
          return {
            ok: false,
            code,
            error: message,
            agent_feedback:
              code === 'ERR_EMAIL_SECRET_BLOCKED'
                ? 'The subject or body appears to contain a credential. Remove it and try again only with clean text.'
                : code === 'ERR_EMAIL_NOT_CONFIGURED'
                  ? 'The sender account or its credential is unavailable. Ask the user to unlock or re-save the sender account; do not claim the email was sent.'
                  : 'The message was not delivered. Report the failure honestly; you may retry once only if the cause is transient.',
            user_summary:
              code === 'ERR_EMAIL_SECRET_BLOCKED'
                ? '邮件里看起来有密码或令牌，已经拦下没有发送。'
                : '这封邮件没有发出去。',
          };
        }
        const finalized = authorizer.finalizeDeferred(source, authorizeRequest, 'worker:builtin');
        if (!finalized.consumed) {
          appendAuditLog(ctx.db, {
            actor: 'worker:builtin',
            plane: 'approval',
            action: 'email.consumption_missed',
            targetRef: spec.runId,
            metadata: {
              run_id: spec.runId,
              account_id: account.id,
              destination: recipients.join(', '),
              reason: finalized.error?.message ?? 'scope_unavailable_after_send',
            },
          });
        }
        appendAuditLog(ctx.db, {
          actor: 'worker:builtin',
          plane: 'capabilities',
          action: 'email.sent',
          targetRef: spec.runId,
          metadata: {
            run_id: spec.runId,
            account_id: account.id,
            destination: sent.recipients.join(', '),
            subject: sent.subject,
            recipients: sent.recipients,
            to: sent.to,
            cc: sent.cc,
            bcc: sent.bcc,
            body_bytes: sent.body_bytes,
            external_recipients: externalRecipients,
            ...(finalized.grant_id ? { grant_id: finalized.grant_id } : {}),
            ...(finalized.approval_id ? { approval_id: finalized.approval_id } : {}),
            message_id: sent.message_id,
          },
        });
        appendEventLog(ctx.db, {
          eventType: 'run.updated',
          entityType: 'run',
          entityId: spec.runId,
          payload: {
            run_id: spec.runId,
            event: 'email.sent',
            account_id: account.id,
            destination: sent.recipients.join(', '),
            recipient_count: sent.recipients.length,
            body_bytes: sent.body_bytes,
          },
          createdAt: new Date().toISOString(),
        });
        endStep(
          sid,
          `发送邮件给 ${recipients.join('、')}`,
          'worker.send_email',
          true,
          '纯文本邮件已发送。',
          {
            account_id: account.id,
            recipient_count: sent.recipients.length,
            ...(finalized.grant_id ? { grant_id: finalized.grant_id } : {}),
            ...(finalized.approval_id ? { approval_id: finalized.approval_id } : {}),
          },
          { account_id: account.id, destination: sent.recipients.join(', ') },
        );
        return {
          ok: true,
          account_id: sent.account_id,
          from: sent.from,
          recipients: sent.recipients,
          subject: sent.subject,
          message_id: sent.message_id,
          scope_recorded: finalized.consumed,
        };
      },
    }),

    browser: tool({
      description:
        'Browse public web pages via the managed native Chrome BrowserSessionManager (navigate/snapshot/click/type/press_key/select_option/hover/scroll/back/wait/tabs/screenshot/takeover/close), inspect granted local Chrome extension tabs (list_extension_tabs, or open with provider="extension-tab" and tab_id), list/fill saved personal credentials on exact-origin managed pages (list_credentials/fill_credential — never pass secrets), or verify a local HTML deliverable (smoke_test_html). Prefer targeting interactive elements by `ref` from `aria_snapshot` (e.g. `e12`, `f1e3`) rather than guessing CSS selectors; if a ref becomes stale, call `snapshot` to refresh.',
      inputSchema: z.object({
        action: z.enum([
          'inspect_url',
          'smoke_test_html',
          'navigate',
          'snapshot',
          'click',
          'type',
          'press_key',
          'select_option',
          'hover',
          'list_credentials',
          'fill_credential',
          'list_extension_tabs',
          'scroll',
          'back',
          'wait',
          'tabs',
          'screenshot',
          'takeover',
          'close',
        ]),
        url: z.string().url().optional(),
        html_path: z.string().optional(),
        session_id: z.string().optional(),
        provider: z.enum(['server-headless', 'extension-tab']).optional(),
        tab_id: z.string().max(128).optional(),
        credential_item_id: z.string().max(128).optional(),
        origin: z.string().max(256).optional(),
        ref: z.string().max(64).optional(),
        selector: z.string().max(500).optional(),
        text: z.string().max(4000).optional(),
        key: z.string().max(64).optional(),
        value: z.string().max(500).optional(),
        submit: z.boolean().optional(),
        wait_ms: z.number().int().min(100).max(10_000).optional(),
        tab_action: z.enum(['list', 'switch', 'close', 'new']).optional(),
        tab_index: z.number().int().min(0).max(64).optional(),
        direction: z.enum(['up', 'down', 'top', 'bottom']).optional(),
        approval_id: z.string().optional(),
        preapproval_id: z.string().optional(),
      }),
      execute: async ({
        action,
        url,
        html_path,
        session_id,
        provider,
        tab_id,
        credential_item_id,
        origin,
        ref,
        selector,
        text,
        key,
        value,
        submit,
        wait_ms,
        tab_action,
        tab_index,
        direction,
        approval_id,
        preapproval_id,
      }) => {
        if (action === 'smoke_test_html' && html_path) {
          const sid = startStep(
            `正在测试网页 ${html_path}`,
            'worker.browser',
            `校验 \`${html_path}\`…`,
          );
          let resolved: ReturnType<typeof resolveWorkerFile>;
          try {
            resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, html_path);
          } catch (err) {
            if (err instanceof AiloraError && err.code === 'ERR_AUTH_FORBIDDEN') {
              const denial = localPathPolicyDenial('browser', err, html_path);
              endStep(
                sid,
                `浏览器烟测 ${html_path}`,
                'worker.browser',
                false,
                String(denial['error']),
                { html_path, policy_denied: true, reason_code: denial['reason_code'] },
                { html_path },
              );
              return denial;
            }
            throw err;
          }
          if (!existsSync(resolved.absPath)) {
            endStep(
              sid,
              `浏览器烟测 ${html_path}`,
              'worker.browser',
              false,
              `未找到 \`${resolved.relPosix}\`。`,
              { html_path },
              { html_path },
            );
            return { ok: false, error: `HTML file "${resolved.relPosix}" not found.` };
          }
          const htmlStat = lstatSync(resolved.absPath);
          if (!htmlStat.isFile() || htmlStat.size > MAX_BOARD_HTML_BYTES) {
            endStep(
              sid,
              `浏览器烟测 ${html_path}`,
              'worker.browser',
              false,
              `文件超过单文件交互应用体积上限（${MAX_BOARD_HTML_BYTES} 字节）。`,
              { html_path },
              { html_path },
            );
            return {
              ok: false,
              error: `HTML file "${resolved.relPosix}" exceeds MAX_BOARD_HTML_BYTES (${MAX_BOARD_HTML_BYTES} bytes).`,
            };
          }
          const html = readFileSync(resolved.absPath, 'utf8');
          const verified = await verifyInteractiveAppHtml(html, {
            runBrowserSmoke: true,
            browserPort: ctx.browserSessionManager,
            runId: spec.runId,
          });
          if (verified.ok && verified.smokeTestedInBrowser) {
            recordHostHtmlSmokeReceipt(ctx.db, spec.runId, {
              rawHtml: html,
              sanitizedHtml: sanitizeBoardHtml(html),
            });
          }
          const browserUnavailable = verified.ok && !verified.smokeTestedInBrowser;
          endStep(
            sid,
            `浏览器烟测 ${html_path}`,
            'worker.browser',
            verified.ok,
            verified.ok
              ? verified.smokeTestedInBrowser
                ? '无头浏览器自检通过。'
                : '离线静态校验通过（受管浏览器暂不可用，不阻塞交付）。'
              : `异常：${verified.errors.join('; ')}`,
            { html_path, ...(browserUnavailable ? { verification_mode: 'static_fallback' } : {}) },
            { html_path },
          );
          return {
            ...verified,
            smoke_tested_in_browser: verified.smokeTestedInBrowser,
            ...(browserUnavailable
              ? { browser_unavailable: true, verification_mode: 'static_fallback' }
              : {}),
            next_action: verified.ok
              ? browserUnavailable
                ? 'Offline static verification passed (browser unavailable). Publish via publish({ kind: "app", html_path, title }) and report back via send_message(to="main", kind="done", ...); do not retry smoke_test_html or re-read the HTML.'
                : 'Smoke test passed. Publish via publish({ kind: "app", html_path, title }) now; do not re-read or re-run this check unless the file changed.'
              : 'Fix the reported errors, then re-run smoke_test_html.',
          };
        }
        if (!ctx.browserSessionManager) {
          return { ok: false, error: 'Browser runtime is not attached in this worker.' };
        }
        if (action === 'list_extension_tabs') {
          if (effectiveOriginChannel === 'inbound_email') {
            return policyDenialFromError(
              'browser',
              new AiloraError(
                'ERR_POLICY_DENIED',
                'Inbound email runs cannot list or access granted local Chrome extension tabs',
                {
                  details: {
                    reason_code: 'inbound_email_extension_tab_disabled',
                    agent_feedback:
                      'Local Chrome extension tabs are disabled on inbound-email runs. Do not list or open local Chrome tabs; use a clean isolated managed browser session instead or stop honestly.',
                    user_summary: '来自邮件的任务不能查看或操作本地已授权的 Chrome 标签页。',
                  },
                },
              ),
              { action: 'list_extension_tabs' },
            );
          }
          const tabs = ctx.browserSessionManager.listExtensionTabs?.() ?? [];
          const safeItems = tabs.map((tab) => ({
            ...tab,
            title: wrapUntrustedExternalContent(`${tab.origin}#tab_title`, tab.title, {
              maxContentChars: 240,
            }),
          }));
          return {
            ok: true,
            items: safeItems,
            note:
              safeItems.length > 0
                ? 'Pass provider="extension-tab" and tab_id="<tab_id>" to operate an explicitly granted local Chrome tab.'
                : 'No local Chrome tabs are currently granted. Ask the user to pair and grant a tab from the Browser workspace if residential IP or local login is required.',
          };
        }
        if (action === 'list_credentials') {
          // ADR-0112 (B2): enforce inbound_email taint isolation, browser connector deny policy,
          // and active skill allowed_tools gate before revealing personal_vault_items metadata.
          if (effectiveOriginChannel === 'inbound_email') {
            return policyDenialFromError(
              'browser',
              new AiloraError(
                'ERR_POLICY_DENIED',
                'Inbound email runs cannot list saved personal vault credentials',
                {
                  details: {
                    reason_code: 'inbound_email_credentials_disabled',
                    agent_feedback:
                      'Listing saved personal credentials is disabled on inbound-email runs. Do not attempt credential discovery or login from an email-triggered task.',
                    user_summary: '来自邮件的任务不能查看已保存的个人网站凭据。',
                  },
                },
              ),
              { action: 'list_credentials' },
            );
          }
          if (ctx.browserSessionManager.getRuntimeStatus?.().policy_mode === 'deny') {
            return policyDenialFromError(
              'browser',
              new AiloraError('ERR_APPROVAL_DENIED', 'Browser connector is denied by policy'),
              { action: 'list_credentials' },
            );
          }
          const skillDenied = checkActiveSkill('browser');
          if (skillDenied) return { ok: false, skill_scope_denied: true, error: skillDenied };
          const rows = ctx.db
            .prepare(
              `SELECT id, name, site_url, origin FROM personal_vault_items
               ORDER BY updated_at DESC, created_at DESC`,
            )
            .all() as Array<{
            id: string;
            name: string;
            site_url: string;
            origin: string | null;
          }>;
          const items = rows.flatMap((row) => {
            const origin = row.origin
              ? normalizeOrigin(row.origin)
              : normalizeOrigin(row.site_url, { assumeHttps: true });
            return origin ? [{ id: row.id, name: row.name, origin }] : [];
          });
          return {
            ok: true,
            items,
            note: 'Metadata only. Use fill_credential with an exact origin; never pass secrets.',
          };
        }
        if (url) {
          let host = '';
          try {
            host = new URL(url).hostname.toLowerCase();
          } catch {
            host = '';
          }
          const skillDenied = checkActiveSkill('browser', host || undefined);
          if (skillDenied) return { ok: false, skill_scope_denied: true, error: skillDenied };
        }
        const isFillCredential = action === 'fill_credential';
        if (isFillCredential) {
          if (!session_id || !credential_item_id || !origin) {
            return {
              ok: false,
              error: 'fill_credential requires session_id, credential_item_id and origin.',
            };
          }
          let originHost = '';
          try {
            originHost = new URL(origin).hostname.toLowerCase();
          } catch {
            originHost = '';
          }
          const skillDenied = checkActiveSkill('browser', originHost || undefined);
          if (skillDenied) return { ok: false, skill_scope_denied: true, error: skillDenied };
        }
        const isInspect = action === 'inspect_url';
        const brokerActionRaw = isInspect ? 'snapshot' : action;
        const brokerActions: readonly BrowserActionName[] = [
          'navigate',
          'snapshot',
          'click',
          'type',
          'press_key',
          'select_option',
          'hover',
          'scroll',
          'back',
          'wait',
          'tabs',
          'screenshot',
          'takeover',
          'close',
        ];
        if (!isFillCredential && !brokerActions.includes(brokerActionRaw as BrowserActionName)) {
          return { ok: false, error: `Unsupported browser action "${action}".` };
        }
        const brokerAction = brokerActionRaw as BrowserActionName;
        if (effectiveOriginChannel === 'inbound_email' && provider === 'extension-tab') {
          return policyDenialFromError(
            'browser',
            new AiloraError(
              'ERR_POLICY_DENIED',
              'Inbound email runs cannot operate granted local Chrome extension tabs',
              {
                details: {
                  reason_code: 'inbound_email_extension_tab_disabled',
                  agent_feedback:
                    'Local Chrome extension tabs are disabled on inbound-email runs. Use a clean isolated managed browser session instead, or stop honestly if local login is required.',
                  user_summary: '来自邮件的任务不能操作本地已授权的 Chrome 标签页。',
                },
              },
            ),
            { action, provider },
          );
        }
        const isExtensionOpen = provider === 'extension-tab' && Boolean(tab_id);
        if (isExtensionOpen && !session_id) {
          const matchedGrant = (ctx.browserSessionManager.listExtensionTabs?.() ?? []).find(
            (g) => g.tab_id === tab_id,
          );
          let grantHost = '';
          if (matchedGrant?.origin) {
            try {
              grantHost = new URL(matchedGrant.origin).hostname.toLowerCase();
            } catch {
              grantHost = '';
            }
          }
          const skillDenied = checkActiveSkill('browser', grantHost || undefined);
          if (skillDenied) return { ok: false, skill_scope_denied: true, error: skillDenied };
        }
        let targetSessionId = session_id;
        if (!targetSessionId && !isExtensionOpen) {
          // ADR-0109: reuse an existing open session owned by this run when the caller omitted
          // `session_id` (e.g. `scroll`, `tabs`, `click`, `takeover`, `close`) BEFORE rejecting
          // missing `url`/`tab_id`.
          const shouldReuseExisting = !url || brokerAction === 'tabs';
          if (shouldReuseExisting) {
            const reusable = ctx.browserSessionManager
              .getRuntimeStatus?.()
              .active_sessions.find(
                (s) =>
                  s.run_id === spec.runId &&
                  s.state !== 'closed' &&
                  !(effectiveOriginChannel === 'inbound_email' && s.provider === 'extension-tab') &&
                  (!provider || s.provider === provider),
              );
            if (reusable) {
              targetSessionId = reusable.id;
            }
          }
        }
        if (!targetSessionId && (brokerAction === 'close' || brokerAction === 'takeover')) {
          return {
            ok: false,
            error: `Browser action "${action}" requires an active session_id.`,
          };
        }
        if (!targetSessionId && !url && !isExtensionOpen) {
          return {
            ok: false,
            error: 'A browser session_id, url, or (provider="extension-tab" + tab_id) is required.',
          };
        }
        if (url && isLocalOrPrivateBrowserUrl(url)) {
          return {
            ok: false,
            error_code: 'ERR_SSRF_BLOCKED',
            error: LOCAL_BROWSER_SSRF_RECOVERY_HINT,
            next_action:
              'Use browser(action="smoke_test_html", html_path=...) for single-file HTML or publish(kind="app", bundle_dir=...) for multi-file app bundles instead of navigating to localhost/127.0.0.1/file://.',
          };
        }
        const wrapTabsForModel = (
          tabs:
            readonly { index: number; url: string; title: string; active: boolean }[] | undefined,
        ) =>
          tabs?.map((tab) => ({
            index: tab.index,
            active: tab.active,
            url: wrapUntrustedExternalContent(`tab:${tab.index}#url`, tab.url, {
              maxContentChars: 500,
            }),
            title: wrapUntrustedExternalContent(`tab:${tab.index}#title`, tab.title, {
              maxContentChars: 240,
            }),
          }));
        const sid = startStep(
          `正在浏览网页 ${url ?? targetSessionId ?? ''}`,
          'worker.browser',
          url ? `打开：${url}` : `动作：${action}`,
        );
        try {
          if (isFillCredential) {
            if (typeof ctx.browserSessionManager.fillCredential !== 'function') {
              const message =
                'Credential autofill is not supported by the attached browser runtime.';
              endStep(
                sid,
                `填充个人凭据：${session_id!}`,
                'worker.browser',
                false,
                message,
                {
                  session_id: session_id!,
                  credential_item_id,
                  origin,
                },
                { session_id: session_id!, action },
              );
              return { ok: false, error: message };
            }
            const res = await ctx.browserSessionManager.fillCredential({
              session_id: session_id!,
              credential_item_id: credential_item_id!,
              origin: origin!,
              caller_run_id: spec.runId,
              ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
              ...(approval_id ? { approval_id } : {}),
              ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
              ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
            });
            const ok = res.ok;
            endStep(
              sid,
              `填充个人凭据：${res.session.site || session_id}`,
              'worker.browser',
              ok,
              res.ok
                ? res.needs_takeover
                  ? `个人凭据已填入同源页面，当前页面等待你接管完成登录（${res.reason ?? res.session.state}）。`
                  : `个人凭据已填入当前同源页面（状态 \`${res.session.state}\`）。`
                : `凭据填充未完成：${res.error ?? res.reason ?? res.session.state}`,
              {
                session_id: session_id!,
                ...(res.session.site ? { site: res.session.site } : {}),
                state: res.session.state,
                credential_item_id,
                origin,
              },
              { session_id: session_id!, action },
            );
            if (res.needs_takeover) {
              suspendForBrowserTakeover({
                session_id: session_id!,
                reason: res.reason ?? 'takeover_required',
                ...(res.session.site ? { site: res.session.site } : {}),
                ...(res.url ? { url: res.url } : {}),
              });
            }
            return {
              ok: res.ok,
              session_id: session_id!,
              state: res.session.state,
              url: res.url,
              ...(res.needs_takeover ? { needs_takeover: true, reason: res.reason } : {}),
              ...(res.error ? { error: res.error } : {}),
            };
          }
          if (!targetSessionId) {
            const shouldNavigateOnOpen =
              Boolean(url) && !(isExtensionOpen && brokerAction === 'tabs');
            const opened = await ctx.browserSessionManager.openSession({
              runId: spec.runId,
              threadId: spec.threadId,
              ...(provider ? { provider } : {}),
              ...(tab_id ? { tabId: tab_id } : {}),
              ...(shouldNavigateOnOpen && url ? { url } : {}),
              ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
              ...(ctx.routineId ? { routineId: ctx.routineId } : {}),
              ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
            });
            targetSessionId = opened.id;
            // Only return immediately for snapshot/inspect_url or navigate-with-url (already navigated
            // in openSession). For scroll/click/type/press_key/screenshot/etc., fall through so the
            // requested action actually executes on the opened/reused session!
            if (brokerAction === 'snapshot' || (brokerAction === 'navigate' && Boolean(url))) {
              const snap = await ctx.browserSessionManager.performAction({
                session_id: targetSessionId,
                action: 'snapshot',
                caller_run_id: spec.runId,
                ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
                ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
                ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
              });
              const ok = snap.ok && !snap.needs_takeover;
              const snapTitle = snap.title
                ? wrapUntrustedExternalContent(
                    `${snap.url ?? url ?? targetSessionId}#title`,
                    snap.title,
                    { maxContentChars: 300 },
                  )
                : undefined;
              const safeSnapTabs = wrapTabsForModel(snap.tabs);
              endStep(
                sid,
                `浏览网页：${snap.session.site || targetSessionId}`,
                'worker.browser',
                ok,
                snap.ok
                  ? `已打开页面（会话 \`${targetSessionId}\`，状态 \`${snap.session.state}\`）。`
                  : `浏览器操作需要处理：${snap.error ?? snap.reason ?? snap.session.state}`,
                {
                  ...(snap.session.site ? { site: snap.session.site } : {}),
                  state: snap.session.state,
                  session_id: targetSessionId,
                },
                { url, action },
              );
              if (snap.needs_takeover) {
                suspendForBrowserTakeover({
                  session_id: targetSessionId,
                  reason: snap.reason ?? 'takeover_required',
                  ...(snap.session.site ? { site: snap.session.site } : {}),
                  ...(snap.url ? { url: snap.url } : {}),
                });
              }
              return {
                ok: snap.ok,
                session_id: targetSessionId,
                state: snap.session.state,
                url: snap.url,
                ...(snapTitle !== undefined ? { title: snapTitle } : {}),
                ...(snap.aria_snapshot ? { aria_snapshot: snap.aria_snapshot } : {}),
                ...(safeSnapTabs ? { tabs: safeSnapTabs } : {}),
                text: snap.text,
                ...(snap.needs_takeover
                  ? {
                      needs_takeover: true,
                      reason: snap.reason,
                      next_action:
                        'This page requires human takeover (login/CAPTCHA). Stop calling browser actions and report blocked_needs_user so the user can take over in the live view and hand it back to resume automatically.',
                    }
                  : {}),
                ...(snap.error ? { error: snap.error } : {}),
              };
            }
          }
          const res = await ctx.browserSessionManager.performAction({
            session_id: targetSessionId,
            action: brokerAction,
            caller_run_id: spec.runId,
            ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
            ...(url ? { url } : {}),
            ...(ref ? { ref } : {}),
            ...(selector ? { selector } : {}),
            ...(text !== undefined ? { text } : {}),
            ...(key ? { key } : {}),
            ...(value !== undefined ? { value } : {}),
            ...(submit !== undefined ? { submit } : {}),
            ...(wait_ms !== undefined ? { wait_ms } : {}),
            ...(tab_action ? { tab_action } : {}),
            ...(tab_index !== undefined ? { tab_index } : {}),
            ...(direction ? { direction } : {}),
            ...(approval_id ? { approval_id } : {}),
            ...(preapproval_id ? { preapproval_id } : {}),
            ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
            ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
          });
          const ok = res.ok && !res.needs_takeover && !res.hard_stop;
          const resTitle = res.title
            ? wrapUntrustedExternalContent(`${res.url ?? res.session.url}#title`, res.title, {
                maxContentChars: 300,
              })
            : undefined;
          const safeResTabs = wrapTabsForModel(res.tabs);
          endStep(
            sid,
            `浏览网页：${res.session.site || targetSessionId}`,
            'worker.browser',
            ok,
            res.ok
              ? `浏览器动作 **${action}** 完成（状态 \`${res.session.state}\`）。`
              : `浏览器动作 ${action} 未完成：${res.error ?? res.reason ?? res.session.state}`,
            {
              session_id: targetSessionId,
              ...(res.session.site ? { site: res.session.site } : {}),
              state: res.session.state,
              hard_stop: res.hard_stop === true,
            },
            { session_id: targetSessionId, action },
          );
          if (res.needs_takeover) {
            suspendForBrowserTakeover({
              session_id: targetSessionId,
              reason: res.reason ?? 'takeover_required',
              ...(res.session.site ? { site: res.session.site } : {}),
              ...(res.url ? { url: res.url } : {}),
            });
          }
          return {
            ok: res.ok,
            session_id: targetSessionId,
            state: res.session.state,
            url: res.url,
            ...(resTitle !== undefined ? { title: resTitle } : {}),
            ...(res.aria_snapshot ? { aria_snapshot: res.aria_snapshot } : {}),
            ...(safeResTabs ? { tabs: safeResTabs } : {}),
            text: res.text,
            ...(res.screenshot_path ? { screenshot_path: res.screenshot_path } : {}),
            ...(res.needs_takeover
              ? {
                  needs_takeover: true,
                  reason: res.reason,
                  next_action:
                    'This page requires human takeover (login/CAPTCHA). Stop calling browser actions and report blocked_needs_user so the user can take over in the live view and hand it back to resume automatically.',
                }
              : {}),
            ...(res.hard_stop ? { hard_stop: true, reason: 'rate_limited' } : {}),
            ...(res.error ? { error: res.error } : {}),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Browser action failed.';
          const code = err instanceof AiloraError ? err.code : undefined;
          const spendSuspended = handleSpendOrCheckpointError(err);
          const approvalRequest =
            err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED'
              ? err.details?.['approval_request']
              : undefined;
          const policyDenial = policyDenialFromCaught('browser', err, {
            action,
            ...(url ? { url: url.slice(0, 400) } : {}),
          });
          endStep(
            sid,
            `浏览网页 ${url ?? targetSessionId ?? ''}`,
            'worker.browser',
            false,
            spendSuspended || approvalRequest
              ? '等待你确认后继续浏览器操作'
              : policyDenial
                ? String(policyDenial['agent_feedback'] ?? policyDenial['error'] ?? '')
                : '浏览器操作失败，请查看任务记录。',
            { session_id: targetSessionId, action, code },
            { url, action },
          );
          if (spendSuspended) return spendSuspended;
          if (approvalRequest && typeof approvalRequest === 'object') {
            return suspendForApproval(approvalRequest as WorkerApprovalRequest);
          }
          if (policyDenial) return policyDenial;
          if (code === 'ERR_BROWSER_TAKEOVER_REQUIRED' && targetSessionId) {
            return suspendForBrowserTakeover({
              session_id: targetSessionId,
              reason: 'takeover_required',
              ...(url ? { url } : {}),
            });
          }
          return {
            ok: false,
            error: code === 'ERR_SSRF_BLOCKED' ? `${msg} ${LOCAL_BROWSER_SSRF_RECOVERY_HINT}` : msg,
            session_id: targetSessionId ?? session_id,
            ...(code === 'ERR_SSRF_BLOCKED'
              ? {
                  error_code: 'ERR_SSRF_BLOCKED',
                  next_action:
                    'Use browser(action="smoke_test_html", html_path=...) for single-file HTML or publish(kind="app", bundle_dir=...) for multi-file app bundles.',
                }
              : {}),
            ...(code === 'ERR_APPROVAL_REQUIRED' ? { needs_approval: true } : {}),
            ...(code === 'ERR_BROWSER_TAKEOVER_REQUIRED' ? { needs_takeover: true } : {}),
            ...(code === 'ERR_CONNECTOR_RATE_LIMITED' ? { hard_stop: true } : {}),
          };
        }
      },
    }),
  };
}
