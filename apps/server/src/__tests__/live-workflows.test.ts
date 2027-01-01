import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createZipArchive } from '../config/zip.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError, type ToolSet } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import {
  MAX_BOARD_HTML_BYTES,
  type BrowserSessionPort,
  type DiskHealth,
  type LitestreamHealth,
  type SandboxRuntimeStatus,
} from '@ailora/protocol';
import { describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createAiloraLogger,
  createInteractionApp,
  createWorkspaceTools,
} from '../interaction/index.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import { ModelGateway } from '../llm/index.js';
import {
  RunWorker,
  RunStore,
  containsCspBlockedEval,
  extractCleanBoardHtml,
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
} from '../orchestrator/index.js';
import { verifyInteractiveAppHtml } from '../worker/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  applyCustomAvatarPack,
  runNightlyHousekeeping,
  sanitizeAvatarSvg,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const LIVE_MOCK_USAGE = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 12, text: 12, reasoning: 0 },
};

type LiveMockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

function liveTextResponse(text: string): LiveMockResponse {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: LIVE_MOCK_USAGE,
    warnings: [],
  };
}

function liveToolCallResponse(toolName: string, input: unknown, id: string): LiveMockResponse {
  return {
    content: [
      {
        type: 'tool-call',
        toolCallId: id,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: LIVE_MOCK_USAGE,
    warnings: [],
  };
}

interface LivePromptToolResult {
  readonly toolName: string;
  readonly ok: boolean;
  readonly raw: string;
}

function liveToolResultOk(output: unknown): boolean {
  if (output && typeof output === 'object') {
    const wrapper = output as { readonly type?: unknown; readonly value?: unknown };
    if (
      (wrapper.type === 'json' || wrapper.type === 'text') &&
      wrapper.value &&
      typeof wrapper.value === 'object'
    ) {
      const ok = (wrapper.value as { readonly ok?: unknown }).ok;
      if (typeof ok === 'boolean') return ok;
    }
    if (wrapper.type === 'text' && typeof wrapper.value === 'string') {
      try {
        const parsed = JSON.parse(wrapper.value) as { readonly ok?: unknown };
        if (typeof parsed.ok === 'boolean') return parsed.ok;
      } catch {
        // Fall through to raw matching.
      }
    }
  }
  return !/"ok"\s*:\s*false\b/.test(JSON.stringify(output ?? null));
}

function inspectLivePrompt(prompt: unknown): {
  readonly text: string;
  readonly toolResults: readonly LivePromptToolResult[];
} {
  const textParts: string[] = [];
  const toolResults: LivePromptToolResult[] = [];
  if (!Array.isArray(prompt)) return { text: '', toolResults };
  for (const message of prompt) {
    if (!message || typeof message !== 'object') continue;
    const content = (message as { readonly content?: unknown }).content;
    if (typeof content === 'string') {
      textParts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const entry = part as {
        readonly type?: unknown;
        readonly text?: unknown;
        readonly toolName?: unknown;
        readonly output?: unknown;
      };
      if (entry.type === 'text' && typeof entry.text === 'string') {
        textParts.push(entry.text);
      } else if (entry.type === 'tool-result' && typeof entry.toolName === 'string') {
        toolResults.push({
          toolName: entry.toolName,
          ok: liveToolResultOk(entry.output),
          raw: JSON.stringify(entry.output ?? null),
        });
      }
    }
  }
  return { text: textParts.join('\n'), toolResults };
}

const LIVE_INTERACTIVE_APP_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; background: #f5f1e8; color: #2a2620; }
main { max-width: 360px; margin: 0 auto; display: grid; gap: 16px; }
#display { padding: 16px; font-size: 28px; text-align: right; background: #fffdf8; border: 1px solid #d9d2c3; border-radius: 12px; }
#keys { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
button { min-height: 44px; font-size: 18px; border-radius: 10px; border: 1px solid #cbbf9f; background: #fffdf8; color: #2a2620; cursor: pointer; }
</style>
</head>
<body>
<main>
<h1>计算器</h1>
<div id="display">0</div>
<div id="keys">
<button type="button" data-key="7">7</button>
<button type="button" data-key="8">8</button>
<button type="button" data-key="+">+</button>
<button type="button" data-key="=">=</button>
</div>
</main>
<script>
(function () {
  var display = document.getElementById('display');
  var keys = document.getElementById('keys');
  var expression = '';
  function computeSum(text) {
    var parts = text.split('+');
    var total = 0;
    for (var i = 0; i < parts.length; i += 1) {
      var value = Number(parts[i]);
      if (Number.isNaN(value)) return '0';
      total += value;
    }
    return String(total);
  }
  keys.addEventListener('click', function (event) {
    var target = event.target;
    if (!target || !target.getAttribute) return;
    var key = target.getAttribute('data-key');
    if (!key) return;
    if (key === '=') {
      display.textContent = computeSum(expression || '0');
      expression = '';
      return;
    }
    expression += key;
    display.textContent = expression;
  });
})();
</script>
</body>
</html>`;

function setupLiveHarness(
  options: {
    unlockVaultInitially?: boolean;
    sandboxStatus?: (() => SandboxRuntimeStatus) | undefined;
    routerSandboxStatus?:
      | (() =>
          | SandboxRuntimeStatus
          | null
          | undefined
          | Promise<SandboxRuntimeStatus | null | undefined>)
      | undefined;
    diskHealth?: (() => DiskHealth) | undefined;
    litestreamStatus?: (() => LitestreamHealth) | undefined;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-live-'));
  const vaultPath = join(dir, 'vault.enc');
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);

  const capturedPrompts: string[] = [];
  const redactor = new SecretRedactor();
  const vault = new SealedVault(vaultPath, redactor);
  if (options.unlockVaultInitially ?? true) {
    vault.create('live-workflows-master-key');
  }

  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'gpt-4o',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 2.5,
          outputCostPer1M: 10,
        },
      ],
      fast_cheap: [
        {
          provider: 'openai',
          modelId: 'gpt-4o-mini',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.15,
          outputCostPer1M: 0.6,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async (options) => {
          const promptInfo = inspectLivePrompt(options.prompt);
          capturedPrompts.push(promptInfo.text);
          const isInteractiveApp =
            promptInfo.text.includes('INTERACTIVE APP SKILL') ||
            promptInfo.text.includes('<interactive_app_skill') ||
            /(?:Goal \/ Intent:|Task Title:|<goal>).*(?:创建一个应用|计算器|阅读追踪)/s.test(
              promptInfo.text,
            );
          const isDigestRoutine =
            !isInteractiveApp &&
            (promptInfo.text.includes('每日案头晨报') ||
              promptInfo.text.includes('sop.digest.daily') ||
              promptInfo.text.includes('晨报'));
          if (isDigestRoutine) {
            if (promptInfo.toolResults.some((result) => result.toolName === 'send_message')) {
              return liveTextResponse('每日案头晨报已经归档。');
            }
            const writeResults = promptInfo.toolResults.filter(
              (result) => result.toolName === 'write',
            );
            if (!writeResults.at(-1)?.ok) {
              return liveToolCallResponse(
                'write',
                { path: 'daily-digest.md', content: '# 每日案头晨报\n\n一切井然有序。' },
                'tc_digest_write',
              );
            }
            const publishResults = promptInfo.toolResults.filter(
              (result) => result.toolName === 'publish',
            );
            if (!publishResults.at(-1)?.ok) {
              return liveToolCallResponse(
                'publish',
                {
                  kind: 'file',
                  path: 'daily-digest.md',
                  title: '每日案头晨报',
                  summary: '今日案头简报',
                },
                'tc_digest_publish',
              );
            }
            return liveToolCallResponse(
              'send_message',
              { to: 'main', kind: 'done', content: '今日每日案头晨报已归档至收藏。' },
              'tc_digest_done',
            );
          }
          if (!isInteractiveApp) {
            return liveTextResponse('## 晨间小记\n一切井然有序。');
          }
          if (promptInfo.toolResults.some((result) => result.toolName === 'send_message')) {
            return liveTextResponse('应用已经做好，放到书签栏了。');
          }
          const writeResults = promptInfo.toolResults.filter(
            (result) => result.toolName === 'write',
          );
          const lastWrite = writeResults.at(-1);
          if (!lastWrite || !lastWrite.ok) {
            return liveToolCallResponse(
              'write',
              { path: 'apps/app/index.html', content: LIVE_INTERACTIVE_APP_HTML },
              'tc_app_write',
            );
          }
          const publishResults = promptInfo.toolResults.filter(
            (result) => result.toolName === 'publish',
          );
          if (!publishResults.at(-1)?.ok) {
            const goal =
              /(?:Goal \/ Intent:|<goal>)\s*([^\n<]+)/.exec(promptInfo.text)?.[1]?.trim() ?? '';
            const appTitle =
              /关于\s*([^\s，,。]+)/.exec(goal)?.[1]?.trim() ||
              /Task Title:\s*(.+)/.exec(promptInfo.text)?.[1]?.trim().slice(0, 60) ||
              '我的应用';
            return liveToolCallResponse(
              'publish',
              {
                kind: 'app',
                deliverable_key: 'app',
                html_path: 'apps/app/index.html',
                title: appTitle.slice(0, 60),
                summary: '可交互应用，点击卡片即可打开使用。',
                app_mode: 'interactive',
              },
              'tc_app_publish',
            );
          }
          return liveToolCallResponse(
            'send_message',
            { to: 'main', kind: 'done', content: '可交互应用已经做好，放到书签栏了。' },
            'tc_app_done',
          );
        },
        doStream: async (options) => {
          capturedPrompts.push(inspectLivePrompt(options.prompt).text);
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 't1' },
                {
                  type: 'text-delta',
                  id: 't1',
                  delta: JSON.stringify({ action_claims: [], reply_text: '早安，案头已经备好。' }),
                },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 12, text: 12, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        },
      }),
  });

  const auth = new AuthAndPairingService(db);
  const invite = auth.createPairingInvite();
  const redeemed = auth.redeemPairingInvite({
    inviteId: invite.invite_id,
    oneTimeSecret: invite.one_time_secret,
    deviceName: 'Test Desk',
    platform: 'web',
    clientIp: '127.0.0.1',
  });

  const wsHub = new RealtimeWsHub(db);
  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const fakeBrowserSessionPort = {
    openSession: async () => {
      throw new Error('Browser sessions are not used in live workflow tests.');
    },
    performAction: async () => {
      throw new Error('Browser actions are not used in live workflow tests.');
    },
    closeSession: async () => {
      throw new Error('Browser sessions are not used in live workflow tests.');
    },
    verifyHtml: async () => ({
      ok: true,
      verifiable: true,
      errors: [] as string[],
      warnings: [] as string[],
      smoke_tested_in_browser: true,
      interactive_count: 1,
    }),
  } as unknown as BrowserSessionPort;
  const worker = new RunWorker(db, runStore, gateway, () => wsHub.flushPendingEvents(), {
    dataDir: dir,
    browserSessionManager: fakeBrowserSessionPort,
  });
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
    ...(options.routerSandboxStatus ? { sandboxStatus: options.routerSandboxStatus } : {}),
  });

  const { app } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate: new ApprovalGate(db),
    steward,
    projector: new IdentityAndMarkdownProjector(db, steward),
    attentionGate: new AttentionGate(db),
    dataDir: dir,
    gateway,
    ...(options.sandboxStatus ? { sandboxStatus: options.sandboxStatus } : {}),
    ...(options.diskHealth ? { diskHealth: options.diskHealth } : {}),
    ...(options.litestreamStatus ? { litestreamStatus: options.litestreamStatus } : {}),
  });

  const headers = {
    authorization: `Bearer ${redeemed.deviceToken}`,
    'content-type': 'application/json',
  };

  return {
    app,
    db,
    dir,
    vault,
    vaultPath,
    gateway,
    worker,
    capturedPrompts,
    headers,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Live Workflows: Vault Credentials, Model Catalog, SOPs, Persona, Boards & Backup', () => {
  it('awaits async router sandboxStatus for runtime_capabilities and omits it when the probe rejects', async () => {
    const readyStatus: SandboxRuntimeStatus = {
      configured: true,
      sandbox_ready: true,
      broker_status: 'ready',
      docker_ready: true,
      sandbox_image_present: true,
      degraded_reasons: [],
      package_profile: {
        enabled: true,
        registry_configured: true,
        cache_dir: '/tmp/cache/packages',
      },
      build_profile: {
        enabled: true,
        mode: 'public',
        cache_dir: '/tmp/cache/packages',
      },
      last_checked_at: '2026-12-25T00:00:00.000Z',
    };
    let calls = 0;
    const ctx = setupLiveHarness({
      routerSandboxStatus: () => {
        calls += 1;
        return new Promise((resolveStatus) => setTimeout(() => resolveStatus(readyStatus), 5));
      },
    });
    try {
      const res = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ text: '你好' }),
      });
      expect(res.status).toBe(201);
      expect(calls).toBeGreaterThanOrEqual(1);
      const prompt = ctx.capturedPrompts.at(-1) ?? '';
      expect(prompt).toContain('runtime_capabilities: sandbox=ready, build_network=enabled');
    } finally {
      ctx.cleanup();
    }

    const rejected = setupLiveHarness({
      routerSandboxStatus: async () => {
        throw new Error('sandbox probe failed');
      },
    });
    try {
      const res = await rejected.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: rejected.headers,
        body: JSON.stringify({ text: '你好' }),
      });
      expect(res.status).toBe(201);
      const prompt = rejected.capturedPrompts.at(-1) ?? '';
      expect(prompt).not.toContain('runtime_capabilities:');
    } finally {
      rejected.cleanup();
    }
  });

  it('stores LLM credentials solely inside sealed vault.enc and hot-updates catalog with SSRF defense', async () => {
    const ctx = setupLiveHarness({ unlockVaultInitially: false });
    try {
      const unlockRes = await ctx.app.request('/api/models/vault/unlock', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ master_key: 'super-secure-vault-passphrase' }),
      });
      expect(unlockRes.status).toBe(200);

      const secretRes = await ctx.app.request('/api/models/credentials', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          handle: 'cred://openai',
          secret: 'sk-live-secret-should-stay-sealed',
        }),
      });
      expect(secretRes.status).toBe(200);

      // Config response never echoes raw plaintext secret
      const cfgRes = await ctx.app.request('/api/models/config', { headers: ctx.headers });
      const cfgText = await cfgRes.text();
      expect(cfgRes.status).toBe(200);
      expect(cfgText).not.toContain('sk-live-secret-should-stay-sealed');
      expect(cfgText).toContain('cred://openai');

      // Database tables also contain zero plaintext secret
      const auditRows = JSON.stringify(ctx.db.prepare('SELECT * FROM audit_logs').all());
      expect(auditRows).not.toContain('sk-live-secret-should-stay-sealed');
      const vaultCiphertext = readFileSync(ctx.vaultPath, 'utf8');
      expect(vaultCiphertext).not.toContain('sk-live-secret-should-stay-sealed');

      const providerConfig = (overrides: {
        readonly modelId: string;
        readonly baseUrl: string;
        readonly allowPrivateHost?: boolean;
        readonly inputCostPer1M?: number;
        readonly outputCostPer1M?: number;
      }) => ({
        providers_v2: {
          version: 2,
          providers: [
            {
              id: 'prv_test',
              name: 'Local test provider',
              providerKind: 'openai_compatible',
              apiProtocol: 'openai_chat',
              baseUrl: overrides.baseUrl,
              ...(overrides.allowPrivateHost ? { allowPrivateHost: true } : {}),
              credentialHandle: 'cred://openai',
              enabled: true,
              models: [
                {
                  id: 'mdl_test',
                  modelId: overrides.modelId,
                  kind: 'chat',
                  inputCostPer1M: overrides.inputCostPer1M ?? 0,
                  outputCostPer1M: overrides.outputCostPer1M ?? 0,
                  enabled: true,
                },
              ],
            },
          ],
          assignments: {
            primaryModelRef: 'prv_test:mdl_test',
            dialogue: 'prv_test:mdl_test',
            worker: 'prv_test:mdl_test',
            attention: 'prv_test:mdl_test',
            quick: 'prv_test:mdl_test',
            watch: 'prv_test:mdl_test',
          },
        },
      });

      // SSRF defense rejects link-local metadata IP in custom provider route
      const ssrfCatalogRes = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify(
          providerConfig({
            modelId: 'bad-ssrf',
            baseUrl: 'http://169.254.169.254/latest/meta-data',
          }),
        ),
      });
      expect(ssrfCatalogRes.status).toBe(403);

      // Valid local Ollama-compatible route with allowPrivateHost hot-swaps catalog cleanly (zero DNS dependency in CI)
      const validCatalogRes = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify(
          providerConfig({
            modelId: 'qwen-max-compatible',
            baseUrl: 'http://127.0.0.1:11434/v1',
            allowPrivateHost: true,
            inputCostPer1M: 0.4,
            outputCostPer1M: 1.2,
          }),
        ),
      });
      expect(validCatalogRes.status).toBe(200);
      expect(ctx.gateway.getCatalog().balanced?.[0]?.modelId).toBe('qwen-max-compatible');
    } finally {
      ctx.cleanup();
    }
  });

  it('supports Avatar Skill custom SVG packs, app builder <think> stripping, causal ordering, studio profiles, and chat attachments', async () => {
    const ctx = setupLiveHarness();
    try {
      // 1. Companion Avatar Skill pack & XSS sanitization + restore default
      const dirtySvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 480" onload="alert(1)"><script>alert(2)</script><circle cx="240" cy="240" r="80"/></svg>';
      const safeSvg = sanitizeAvatarSvg(dirtySvg);
      expect(safeSvg).not.toContain('<script');
      expect(safeSvg).not.toContain('onload=');

      const applied = applyCustomAvatarPack(ctx.db, ctx.dir, {
        packId: 'sk_test1',
        styleNote: '青瓷月下小像',
        svgStates: { idle: safeSvg, working: safeSvg },
      });
      expect(applied.character.avatar.kind).toBe('custom_file');
      expect(applied.character.avatar.states?.idle?.poster_image).toBe(
        'library/avatars/sk_test1/idle.svg',
      );

      const svgRes = await ctx.app.request('/api/character/avatar/sk_test1/idle.svg', {
        headers: ctx.headers,
      });
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get('content-security-policy')).toContain("default-src 'none'");

      const restoreRes = await ctx.app.request('/api/character', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({ restore_default_avatar: true }),
      });
      expect(restoreRes.status).toBe(200);
      const restoredData = (await restoreRes.json()) as {
        character: { avatar: { kind: string; preset_id?: string } };
      };
      expect(restoredData.character.avatar.kind).toBe('preset');
      expect(restoredData.character.avatar.preset_id).toBe('companion');

      // 2. Clean HTML extraction strips <think> blocks and preserves <style> + <body>
      const extracted = extractCleanBoardHtml(
        '<think>internal reasoning draft</think>\n```html\n<!doctype html><html><head><style>.k{color:red}</style></head><body><div class="k">Calculator Ready Check OK</div></body></html>\n```',
      );
      expect(extracted).toContain('.k{color:red}');
      expect(extracted).toContain('Calculator Ready Check OK');
      expect(extracted).not.toContain('internal reasoning draft');

      // 3. Direct Turn causal ordering + subagent Run via spawn_subagent -> pinned board
      const boardTurnRes = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ text: '我要创建一个应用关于 计算器' }),
      });
      expect(boardTurnRes.status).toBe(201);
      const turnJson = (await boardTurnRes.json()) as {
        kind: string;
        userMessage: { created_at: string };
        replyMessage?: { created_at: string };
      };
      expect(turnJson.kind).toBe('direct_reply');
      expect(Date.parse(turnJson.userMessage.created_at)).toBeGreaterThan(0);
      expect(Date.parse(turnJson.replyMessage!.created_at)).toBeGreaterThanOrEqual(
        Date.parse(turnJson.userMessage.created_at),
      );

      const spawnTools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_calc_app',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      const spawnedCalc = (await (
        spawnTools.spawn_subagent as unknown as {
          execute: (input: Record<string, unknown>) => Promise<{ ok: boolean; run_id?: string }>;
        }
      ).execute({
        goal: '我要创建一个应用关于 计算器',
        template: 'worker',
        context_mode: 'fresh',
        isolation: 'shared',
      })) as { ok: boolean; run_id?: string };
      expect(spawnedCalc.ok).toBe(true);

      const drained = await ctx.worker.drainQueuedRuns(5);
      expect(drained).toBeGreaterThanOrEqual(1);

      const boardsRes = await ctx.app.request('/api/boards', { headers: ctx.headers });
      const boardsData = (await boardsRes.json()) as {
        items: Array<{ title: string; config_json: string }>;
      };
      expect(boardsData.items.length).toBe(1);
      expect(boardsData.items[0]?.title).toContain('计算器');

      // Sanitizer strips external script src & nested iframes
      const cleaned = sanitizeBoardHtml(
        '<script src="https://evil.example/pwn.js"></script><iframe src="https://x.com"></iframe><div>Safe</div>',
      );
      expect(cleaned).toBe('<div>Safe</div>');

      // 4. Multi-profile Studio save + Settings ui_prefs + Auto-titled branch + Chat attachment
      const studioRes = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          studio: {
            profiles: [
              {
                id: 'prof_main',
                name: 'DeepSeek 主力',
                provider: 'openai_compatible',
                modelId: 'deepseek-chat',
                credentialHandle: 'cred://prof_main',
                baseUrl: 'https://api.deepseek.com/v1',
                reasoningEffort: 'medium',
                reasoningLevels: ['off', 'low', 'medium', 'high'],
                inputCostPer1M: 0.5,
                outputCostPer1M: 1.5,
              },
            ],
            defaultProfileId: 'prof_main',
            assignments: { dialogue: 'prof_main', creation: 'prof_main' },
            mediaGeneration: null,
          },
          inline_secrets: { 'cred://prof_main': 'sk-studio-secret-token-value' },
        }),
      });
      expect(studioRes.status).toBe(200);
      const studioBodyText = await studioRes.text();
      expect(studioBodyText).not.toContain('sk-studio-secret-token-value');
      // Single persisted model-config source (ADR-0054): derived legacy keys are removed.
      const modelMetaKeys = (
        ctx.db
          .prepare("SELECT key FROM system_meta WHERE key LIKE 'llm_%' ORDER BY key")
          .all() as Array<{
          key: string;
        }>
      ).map((row) => row.key);
      expect(modelMetaKeys).toEqual(['llm_providers_v2']);

      const prefPatch = await ctx.app.request('/api/settings', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({
          timezone: 'Asia/Shanghai',
          font_scale: 'large',
          motion_intensity: 'soft',
          quiet_hours_start: '22:30',
          max_proactive_per_day: 6,
          heartbeat_enabled: false,
          heartbeat_checks_per_day: 2,
          show_receipt_entry: true,
        }),
      });
      expect(prefPatch.status).toBe(200);
      const prefGet = await ctx.app.request('/api/settings', { headers: ctx.headers });
      expect(prefGet.status).toBe(200);
      const prefState = (await prefGet.json()) as {
        ui_prefs: {
          font_scale: string;
          motion_intensity: string;
          quiet_hours_start: string;
          max_proactive_per_day: number;
          heartbeat_enabled: boolean;
          heartbeat_checks_per_day: number;
          show_receipt_entry: boolean;
        };
        runtime: { sandbox_ready: boolean };
      };
      expect(prefState.ui_prefs.font_scale).toBe('large');
      expect(prefState.ui_prefs.motion_intensity).toBe('soft');
      expect(prefState.ui_prefs.quiet_hours_start).toBe('22:30');
      expect(prefState.ui_prefs.max_proactive_per_day).toBe(6);
      // ADR-0124 WS3: legacy heartbeat_enabled=false is accepted for schema compat and normalized always-on.
      expect(prefState.ui_prefs.heartbeat_enabled).toBe(true);
      expect(prefState.ui_prefs.heartbeat_checks_per_day).toBe(2);
      expect(
        (prefState.ui_prefs as Record<string, unknown>)['auto_approve_local_checkpoints'],
      ).toBeUndefined();
      expect(prefState.ui_prefs.show_receipt_entry).toBe(true);
      expect(prefState.runtime.sandbox_ready).toBe(false);

      const invalidMotionPatch = await ctx.app.request('/api/settings', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({ motion_intensity: 'turbo' }),
      });
      expect(invalidMotionPatch.status).toBe(400);

      const legacyPolicyPatch = await ctx.app.request('/api/approval-policy', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({ workspace_write: 'ask', sandbox_exec: 'allow' }),
      });
      expect(legacyPolicyPatch.status).toBe(400);

      const brAutoRes = await ctx.app.request('/api/threads', {
        method: 'POST',
        headers: ctx.headers,
        body: '{}',
      });
      expect(brAutoRes.status).toBe(201);
      const autoBranch = (await brAutoRes.json()) as { id: string; title: string };
      expect(autoBranch.title).toBe('新支线');

      const uploadChatRes = await ctx.app.request('/api/library/upload', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          title: 'draft-notes.txt',
          mime_type: 'text/plain',
          source: 'chat',
          content_text: 'Remember tea tasting tomorrow.',
        }),
      });
      expect(uploadChatRes.status).toBe(201);
      const uploadedAtt = (await uploadChatRes.json()) as { id: string; tags_json: string };
      expect(uploadedAtt.tags_json).toContain('chat_attachment');

      const msgWithAtt = await ctx.app.request(`/api/threads/${autoBranch.id}/messages`, {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          text: '帮我看下这份茶记备忘',
          attachments: [{ library_item_id: uploadedAtt.id }],
        }),
      });
      expect(msgWithAtt.status).toBe(201);
      const msgAttJson = (await msgWithAtt.json()) as {
        userMessage: { content_json: string };
      };
      expect(msgAttJson.userMessage.content_json).toContain(uploadedAtt.id);
    } finally {
      ctx.cleanup();
    }
  });

  it('triggers built-in SOP digest, saves library deliverable, and exports/restores workspace backup cleanly', async () => {
    const ctx = setupLiveHarness();
    try {
      const triggerRes = await ctx.app.request('/api/routines/trigger', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ sop_id: 'sop.digest.daily' }),
      });
      expect(triggerRes.status).toBe(201);
      const { run } = (await triggerRes.json()) as { run: { id: string } };

      await ctx.worker.drainQueuedRuns(3);

      const runDetailRes = await ctx.app.request(`/api/runs/${run.id}`, { headers: ctx.headers });
      const runDetail = (await runDetailRes.json()) as {
        run: { status: string };
        steps: Array<{ status: string }>;
      };
      expect(runDetail.run.status).toBe('completed');
      expect(runDetail.steps.length).toBeGreaterThanOrEqual(2);
      expect(runDetail.steps.every((s) => s.status === 'succeeded')).toBe(true);

      const libRes = await ctx.app.request('/api/library', { headers: ctx.headers });
      const libData = (await libRes.json()) as { items: Array<{ title: string }> };
      expect(libData.items.some((i) => i.title.includes('每日案头晨报'))).toBe(true);

      // Export & restore verification (Vault secrets must never appear in backup)
      ctx.vault.setSecret('cred://openai', 'sk-never-exported-123456');
      const exportRes = await ctx.app.request('/api/backup/export', { headers: ctx.headers });
      expect(exportRes.status).toBe(200);
      const exported = (await exportRes.json()) as Record<string, unknown>;
      expect(exported['schema_version']).toBe('1.0');
      expect(JSON.stringify(exported)).not.toContain('sk-never-exported-123456');

      const restoreRes = await ctx.app.request('/api/backup/restore', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify(exported),
      });
      expect(restoreRes.status).toBe(200);
    } finally {
      ctx.cleanup();
    }
  });

  it('supports watch goals CRUD, branch archive/restore, collection upload/edit/raw, strict fs tree security, reorder, quick model setup & requests', async () => {
    const ctx = setupLiveHarness();
    try {
      // 1. Quick model setup + test
      const quickRes = await ctx.app.request('/api/models/quick-setup', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          provider: 'openai_compatible',
          api_key: 'sk-quick-setup-sealed-secret',
          model_id: 'deepseek-v4.1-flash-1214',
          base_url: 'https://api.deepseek.com/v1',
        }),
      });
      expect(quickRes.status).toBe(200);
      const quickText = await quickRes.text();
      expect(quickText).not.toContain('sk-quick-setup-sealed-secret');
      const quickJson = JSON.parse(quickText) as {
        providers_v2: {
          version: 2;
          providers: Array<{
            id: string;
            providerKind: string;
            apiProtocol: string;
            baseUrl?: string;
            credentialHandle: string;
            models: Array<{
              id: string;
              modelId: string;
              inputCostPer1M: number;
              outputCostPer1M: number;
              contextWindow?: number;
              maxOutputTokens?: number;
            }>;
          }>;
          assignments: { primaryModelRef: string | null };
        };
      };
      const quickProvider = quickJson.providers_v2.providers[0];
      const quickModel = quickProvider?.models[0];
      // Quick-setup must not freeze catalog prices into custom overrides; leave 0 so the live
      // catalog (effective dates and peak-time windows) remains the pricing authority.
      expect(quickModel?.inputCostPer1M).toBe(0);
      expect(quickModel?.outputCostPer1M).toBe(0);

      // Onboarding quick-setup must persist the canonical provider/model config so readiness and
      // worker runs use the selected model/credential instead of stale Day-0 defaults.
      expect(quickProvider?.providerKind).toBe('openai_compatible');
      expect(quickProvider?.apiProtocol).toBe('openai_chat');
      expect(quickProvider?.baseUrl).toBe('https://api.deepseek.com/v1');
      expect(quickProvider?.credentialHandle).toBe('cred://custom');
      expect(quickModel?.modelId).toBe('deepseek-v4.1-flash-1214');
      expect(quickModel?.contextWindow).toBe(1_000_000);
      expect(quickModel?.maxOutputTokens).toBe(384_000);
      expect(quickJson.providers_v2.assignments.primaryModelRef).toBe(
        `${quickProvider?.id}:${quickModel?.id}`,
      );
      const configRes = await ctx.app.request('/api/models/config', { headers: ctx.headers });
      const configJson = (await configRes.json()) as {
        providers_v2?: { assignments?: { primaryModelRef?: string | null } };
      };
      expect(configJson.providers_v2?.assignments?.primaryModelRef).toBe(
        `${quickProvider?.id}:${quickModel?.id}`,
      );

      const testRes = await ctx.app.request('/api/models/test', {
        method: 'POST',
        headers: ctx.headers,
        body: '{}',
      });
      expect(testRes.status).toBe(200);
      expect(((await testRes.json()) as { ok: boolean }).ok).toBe(true);

      // 2. Branch archive / restore (while main thread archive fails cleanly)
      const mainArchRes = await ctx.app.request('/api/threads/thread_main', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({ archived: true }),
      });
      expect(mainArchRes.status).toBe(409);

      const brCreateRes = await ctx.app.request('/api/threads', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ title: '调研草稿' }),
      });
      expect(brCreateRes.status).toBe(201);
      const branch = (await brCreateRes.json()) as { id: string };

      const brArchRes = await ctx.app.request(`/api/threads/${branch.id}`, {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({ archived: true }),
      });
      expect(brArchRes.status).toBe(200);

      const activeThreads = (await (
        await ctx.app.request('/api/threads', { headers: ctx.headers })
      ).json()) as { items: Array<{ id: string }> };
      expect(activeThreads.items.some((t) => t.id === branch.id)).toBe(false);

      const allThreads = (await (
        await ctx.app.request('/api/threads?include_archived=1', { headers: ctx.headers })
      ).json()) as { items: Array<{ id: string }> };
      expect(allThreads.items.some((t) => t.id === branch.id)).toBe(true);

      // 3. Watch goals + subgoals CRUD + detail
      const gRes = await ctx.app.request('/api/goals', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ title: '秋季书展筹备', subtitle: '整理展签与预算' }),
      });
      expect(gRes.status).toBe(201);
      const goal = (await gRes.json()) as { id: string };

      const subRes = await ctx.app.request('/api/goals', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ parent_id: goal.id, title: '联系印刷社' }),
      });
      expect(subRes.status).toBe(201);

      const detailRes = await ctx.app.request(`/api/goals/${goal.id}/detail`, {
        headers: ctx.headers,
      });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as { subgoals: Array<{ title: string }> };
      expect(detail.subgoals.map((s) => s.title)).toContain('联系印刷社');

      // 4. Collection upload + edit + ranged raw + device fs tree Vault isolation
      const upRes = await ctx.app.request('/api/library/upload', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          title: '读书记.md',
          mime_type: 'text/markdown',
          content_text: '# 第一节\n初稿内容',
        }),
      });
      expect(upRes.status).toBe(201);
      const uploaded = (await upRes.json()) as { id: string };

      const putRes = await ctx.app.request(`/api/library/${uploaded.id}`, {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({ content_text: '# 第一节\n修订后内容' }),
      });
      expect(putRes.status).toBe(200);

      const rawRes = await ctx.app.request(`/api/library/${uploaded.id}/raw`, {
        headers: ctx.headers,
      });
      expect(rawRes.status).toBe(200);
      expect(await rawRes.text()).toContain('修订后内容');

      // FS tree hides vault/ and rejects direct traversal
      const fsRoot = (await (
        await ctx.app.request('/api/fs/tree?path=/', { headers: ctx.headers })
      ).json()) as { entries: Array<{ name: string }> };
      expect(fsRoot.entries.some((e) => e.name === 'library')).toBe(true);
      expect(fsRoot.entries.some((e) => e.name === 'vault')).toBe(false);
      expect(fsRoot.entries.some((e) => e.name.endsWith('.db'))).toBe(false);

      const dbRead = await ctx.app.request('/api/fs/read?path=/ailora.db', {
        headers: ctx.headers,
      });
      expect(dbRead.status).toBe(403);

      const vaultRead = await ctx.app.request('/api/fs/read?path=/vault/vault.enc', {
        headers: ctx.headers,
      });
      expect(vaultRead.status).toBe(403);

      const traversalRead = await ctx.app.request('/api/fs/tree?path=../../etc', {
        headers: ctx.headers,
      });
      expect(traversalRead.status).toBe(403);

      // 5. Reorder apps & persona / app intents & unified requests & CJK substring search
      const b1 = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ text: '我要创建一个应用关于 每日阅读追踪' }),
      });
      expect(b1.status).toBe(201);
      const reorderSpawnTools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_reading_app',
        dataDir: ctx.dir,
        flushEvents: () => undefined,
      });
      await (
        reorderSpawnTools.spawn_subagent as unknown as {
          execute: (input: Record<string, unknown>) => Promise<unknown>;
        }
      ).execute({
        goal: '我要创建一个应用关于 每日阅读追踪',
        template: 'worker',
        context_mode: 'fresh',
        isolation: 'shared',
      });
      await ctx.worker.drainQueuedRuns(3);

      const searchRes = (await (
        await ctx.app.request('/api/search?q=' + encodeURIComponent('阅读'), {
          headers: ctx.headers,
        })
      ).json()) as { messages: Array<{ id: string }> };
      expect(searchRes.messages.length).toBeGreaterThanOrEqual(1);

      const p1 = await ctx.app.request('/api/threads/thread_main/messages', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ text: '请把虚拟形象改成一只安静看书的小猫' }),
      });
      expect(p1.status).toBe(201);

      const boards = (
        (await (await ctx.app.request('/api/boards', { headers: ctx.headers })).json()) as {
          items: Array<{ id: string }>;
        }
      ).items;
      expect(boards.length).toBeGreaterThanOrEqual(1);
      const reorderRes = await ctx.app.request('/api/boards/reorder', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ ordered_ids: boards.map((b) => b.id).reverse() }),
      });
      expect(reorderRes.status).toBe(200);

      const reqsRes = await ctx.app.request('/api/requests', { headers: ctx.headers });
      expect(reqsRes.status).toBe(200);
    } finally {
      ctx.cleanup();
    }
  });

  it('persists rotating logs, cleans stale housekeeping artifacts, resolves cards, and blocks deleted thread orphans', async () => {
    const ctx = setupLiveHarness();
    try {
      // 1. Daily rotating file logger + redaction + housekeeping pruning
      const logDir = join(ctx.dir, 'logs');
      const logger = createAiloraLogger({ level: 'info', logDir });
      logger.info({ apiKey: 'sk-secret-value-123', event: 'boot' }, 'test.log.entry');
      const todayLog = join(logDir, `ailora-${new Date().toISOString().slice(0, 10)}.jsonl`);
      expect(existsSync(todayLog)).toBe(true);
      const logText = readFileSync(todayLog, 'utf8');
      expect(logText).toContain('test.log.entry');
      expect(logText).toContain('[REDACTED]');
      expect(logText).not.toContain('sk-secret-value-123');

      const oldLog = join(logDir, 'ailora-2020-01-01.jsonl');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(oldLog, '{"msg":"old"}\n', 'utf8');
      const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      utimesSync(oldLog, oldDate, oldDate);

      // Seed stuck active_stream (>30m), expired pairing_invite (>24h), and excess core claims
      const staleIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      ctx.db
        .prepare(
          `INSERT INTO active_streams (stream_id, thread_id, run_id, status, last_seq, created_at, updated_at)
           VALUES ('str_stuck', 'thread_main', NULL, 'streaming', 2, ?, ?)`,
        )
        .run(staleIso, staleIso);
      const oldInviteIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
      ctx.db
        .prepare(
          `INSERT INTO pairing_invites (id, secret_hash, server_x25519_pub, status, expires_at, created_at)
           VALUES ('inv_old', 'hash', 'pub', 'expired', ?, ?)`,
        )
        .run(oldInviteIso, oldInviteIso);

      const hkSteward = new MemorySteward(ctx.db, ctx.gateway);
      for (let i = 0; i < 14; i++) {
        hkSteward.upsertClaim({
          topic: 'fact',
          tier: 'core',
          text: `Persistent fact #${i}`,
          sourceQuote: `Persistent fact #${i}`,
          actor: 'steward',
        });
      }

      const report = runNightlyHousekeeping({
        db: ctx.db,
        dataDir: ctx.dir,
        maxCoreClaims: 10,
      });
      expect(report.deletedLogFiles).toBe(1);
      expect(report.cleanedStreams).toBe(1);
      expect(report.cleanedInvites).toBeGreaterThanOrEqual(1);
      expect(report.demotedCoreClaims).toBe(4);
      expect(existsSync(oldLog)).toBe(false);

      // 2. Card resolve persistence + deleted thread 404 + orphan filtering in /api/requests
      const branchRes = await ctx.app.request('/api/threads', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ title: '临时支线' }),
      });
      expect(branchRes.status).toBe(201);
      const branch = (await branchRes.json()) as { id: string };

      const cardId = 'msg_card_branch_1';
      ctx.db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
           VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
        )
        .run(
          cardId,
          branch.id,
          JSON.stringify({
            id: 'slip_b1',
            kind: 'choice',
            title: '分支选择',
            status: 'pending',
            options: [{ id: 'a', label: '好的' }],
          }),
          new Date().toISOString(),
        );

      const resolveRes = await ctx.app.request(`/api/cards/${cardId}/resolve`, {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ selected_value: 'a', selected_label: '好的', status: 'approved' }),
      });
      expect(resolveRes.status).toBe(200);

      const reqsBeforeDelete = (await (
        await ctx.app.request('/api/requests', { headers: ctx.headers })
      ).json()) as { items: Array<{ id: string; status: string }> };
      expect(reqsBeforeDelete.items.find((r) => r.id === cardId)?.status).toBe('approved');

      const delRes = await ctx.app.request(`/api/threads/${branch.id}`, {
        method: 'DELETE',
        headers: ctx.headers,
      });
      expect(delRes.status).toBe(200);

      const deletedMsgsRes = await ctx.app.request(`/api/threads/${branch.id}/messages`, {
        headers: ctx.headers,
      });
      expect(deletedMsgsRes.status).toBe(404);

      const reqsAfterDelete = (await (
        await ctx.app.request('/api/requests', { headers: ctx.headers })
      ).json()) as { items: Array<{ id: string }> };
      expect(reqsAfterDelete.items.some((r) => r.id === cardId)).toBe(false);
    } finally {
      ctx.cleanup();
    }
  });

  it('hardens HTML extraction, saves Markdown documents without ribbon pollution, records tool footprints, filters steward noise, and retries 400 providerOptions', async () => {
    // 1. HTML extractor edge cases (leading prose + unclosed fence + JS template literals + trailing prose)
    const messyHtml =
      'Here is a calm board micro-app:\n```html\n<!DOCTYPE html><html><head><style>.box{color:red}</style></head><body><div class="box">Hi</div><script>const s = `a ${1}`;</script></body></html>\nLet me know if you want changes!';
    const cleaned = extractCleanBoardHtml(messyHtml);
    expect(cleaned).toBeTruthy();
    expect(cleaned).toContain('<style>.box{color:red}</style>');
    expect(cleaned).toContain('<div class="box">Hi</div>');
    expect(cleaned).not.toContain('Here is a calm board');
    expect(cleaned).not.toContain('```html');
    expect(cleaned).not.toContain('Let me know');

    const unclosedPartial =
      'Preamble text\n```html\n<article><h1>Notes</h1><p>Content here stays cleanly intact.</p></article>';
    const cleanedPartial = extractCleanBoardHtml(unclosedPartial);
    expect(cleanedPartial).toBe(
      '<article><h1>Notes</h1><p>Content here stays cleanly intact.</p></article>',
    );

    // 2. Direct Turn save_collection_document -> library_items markdown (no boards row) + footprint run
    const dir = mkdtempSync(join(tmpdir(), 'ailora-doc-tool-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
    vault.create('doc-tool-master-key');
    vault.setSecret('cred://openai', 'sk-test-doc-tool');

    let streamStep = 0;
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: {
        balanced: [
          {
            provider: 'openai',
            modelId: 'gpt-4o',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 2.5,
            outputCostPer1M: 10,
          },
        ],
        fast_cheap: [
          {
            provider: 'openai_compatible',
            modelId: 'reasoning-proxy',
            credentialHandle: 'cred://openai',
            baseUrl: 'https://api.example.com/v1',
            reasoningEffort: 'low',
            reasoningLevels: ['off', 'low', 'high'],
            inputCostPer1M: 0,
            outputCostPer1M: 0,
          },
        ],
      },
      resolveLanguageModel: (route) =>
        new MockLanguageModelV4({
          doGenerate: async (opts) => {
            const oaiOpts = (opts.providerOptions?.['openai'] ??
              opts.providerOptions?.['openaiCompatible']) as Record<string, unknown> | undefined;
            if (route.modelId === 'reasoning-proxy' && oaiOpts?.['promptCacheKey'] !== undefined) {
              throw new APICallError({
                message: 'Unsupported prompt_cache_key parameter',
                url: 'https://api.example.com/v1/chat/completions',
                requestBodyValues: {},
                statusCode: 400,
                responseHeaders: {},
                isRetryable: false,
              });
            }
            return {
              content: [{ type: 'text', text: '[]' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 4, text: 4, reasoning: 0 },
              },
              warnings: [],
            };
          },
          doStream: async () => {
            const step = streamStep;
            streamStep += 1;
            if (step === 0) {
              return {
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_doc_1',
                      toolName: 'spawn_subagent',
                      input: JSON.stringify({
                        goal: '写一篇深夜随笔并收进收藏。',
                        template: 'worker',
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                      usage: {
                        inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 10, text: 10, reasoning: 0 },
                      },
                    },
                  ],
                }),
              };
            }
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'text-start', id: 't1' },
                  {
                    type: 'text-delta',
                    id: 't1',
                    delta: JSON.stringify({
                      action_claims: [],
                      reply_text: '已经安排到台下了，写好后会存入收藏。',
                    }),
                  },
                  { type: 'text-end', id: 't1' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 30, noCache: 20, cacheRead: 10, cacheWrite: 0 },
                      outputTokens: { total: 12, text: 12, reasoning: 0 },
                    },
                  },
                ],
              }),
            };
          },
        }),
    });

    try {
      const runStore = new RunStore(db);
      const steward = new MemorySteward(db, gateway);
      const projector = new IdentityAndMarkdownProjector(db, steward);
      const router = new MainTurnRouter(db, runStore, steward, gateway, undefined, undefined, {
        dataDir: dir,
        projector,
      });

      const outcome = await router.handleUserTurn({
        threadId: 'thread_main',
        text: '把刚才那篇深夜随笔收进收藏',
      });
      expect(outcome.kind).toBe('direct_reply');

      const runs = db.prepare('SELECT id, title, status, worker_adapter FROM runs').all() as Array<{
        id: string;
        title: string;
        status: string;
        worker_adapter: string;
      }>;
      expect(runs.length).toBeGreaterThanOrEqual(1);
      expect(runs[0]?.title).toContain('深夜随笔');
      expect(['queued', 'running', 'completed']).toContain(runs[0]?.status);
      expect(runs[0]?.worker_adapter).toBe('builtin');

      // 3. Steward pre-filter skips trivial confirmation without hitting gateway
      let llmCalledForTrivial = false;
      const countingGateway = new ModelGateway({
        db,
        vault,
        catalog: gateway.getCatalog(),
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => {
              llmCalledForTrivial = true;
              return {
                content: [{ type: 'text', text: '[]' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });
      const trivialSteward = new MemorySteward(db, countingGateway);
      const trivialRes = await trivialSteward.processTurnAsync({
        traceId: 'tr_trivial',
        threadId: 'thread_main',
        messageId: 'm_triv',
        userText: '好的',
      });
      expect(trivialRes.extractedClaims).toHaveLength(0);
      expect(llmCalledForTrivial).toBe(false);

      // 4. Non-reasoning unfit fields (e.g. prompt_cache_key) retry once cleanly, while
      // user-configured / model-default reasoning_effort NEVER silently downgrades on HTTP 400 (ADR-0123).
      await steward.flushPendingExtractions('thread_main');
      await new Promise((r) => setTimeout(r, 25));
      let freshReasoningAttempts = 0;
      let freshCacheKeyAttempts = 0;
      const freshGateway = new ModelGateway({
        db,
        vault,
        catalog: {
          fast_cheap: [
            {
              provider: 'openai_compatible',
              modelId: 'reasoning-proxy-fresh',
              credentialHandle: 'cred://openai',
              baseUrl: 'https://api.example.com/v1',
              reasoningEffort: 'low',
              reasoningLevels: ['low', 'high'],
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
          balanced: [
            {
              provider: 'openai',
              apiProtocol: 'openai_responses',
              modelId: 'gpt-4o',
              credentialHandle: 'cred://openai',
              capabilities: { promptCaching: true },
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: (route) =>
          new MockLanguageModelV4({
            doGenerate: async (opts) => {
              if (route.modelId === 'reasoning-proxy-fresh') {
                freshReasoningAttempts += 1;
                throw new APICallError({
                  message: 'Unsupported reasoning_effort parameter',
                  url: 'https://api.example.com/v1/chat/completions',
                  requestBodyValues: {},
                  statusCode: 400,
                  responseHeaders: {},
                  isRetryable: false,
                });
              }
              const oaiOpts = (opts.providerOptions?.['openai'] ??
                opts.providerOptions?.['openaiCompatible']) as Record<string, unknown> | undefined;
              if (oaiOpts?.['promptCacheKey'] !== undefined) {
                freshCacheKeyAttempts += 1;
                throw new APICallError({
                  message: 'Unsupported prompt_cache_key parameter',
                  url: 'https://api.example.com/v1/chat/completions',
                  requestBodyValues: {},
                  statusCode: 400,
                  responseHeaders: {},
                  isRetryable: false,
                });
              }
              return {
                content: [{ type: 'text', text: '[]' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 4, text: 4, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });
      await expect(
        freshGateway.generateText({
          tier: 'fast_cheap',
          scenario: 'steward',
          plane: 'steward',
          traceId: 'tr_400_reasoning',
          prompt: 'Test 400 reasoning fidelity fail-closed',
        }),
      ).rejects.toMatchObject({
        code: 'ERR_LLM_INVALID',
        details: { reason: 'reasoning_effort_unsupported' },
      });
      expect(freshReasoningAttempts).toBe(1);

      const fallbackRes1 = await freshGateway.generateText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
        traceId: 'tr_400_cache_1',
        cacheKey: 'cache-key-1',
        prompt: 'Test 400 non-reasoning unfit-field fallback first call',
      });
      expect(freshCacheKeyAttempts).toBe(1);
      expect(fallbackRes1.text).toBe('[]');

      const fallbackRes2 = await freshGateway.generateText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
        traceId: 'tr_400_cache_2',
        cacheKey: 'cache-key-2',
        prompt: 'Test cached unfit-field persistence second call',
      });
      expect(freshCacheKeyAttempts).toBe(1);
      expect(fallbackRes2.text).toBe('[]');

      // 5. MEMORY.md projects core claims in chronological ascending order for KV prefix stability
      steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '较早沉淀的事实',
        sourceQuote: '较早沉淀的事实',
        actor: 'steward',
        nowIso: '2026-12-01T08:00:00.000Z',
      });
      steward.upsertClaim({
        topic: 'fact',
        tier: 'core',
        text: '后来新增的事实',
        sourceQuote: '后来新增的事实',
        actor: 'steward',
        nowIso: '2026-12-10T08:00:00.000Z',
      });
      const synced = projector.syncIdentityDocs();
      const memoryDoc = synced.find((d) => d.doc_key === 'MEMORY.md')?.content_md ?? '';
      expect(memoryDoc.indexOf('较早沉淀的事实')).toBeLessThan(memoryDoc.indexOf('后来新增的事实'));
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces hash/safety guards on workspace tools and elastic app_kv state on PATCH /api/boards/:id', async () => {
    const h = setupLiveHarness();
    const runTool = async (
      toolObj: ToolSet[string] | undefined,
      input: Record<string, unknown>,
    ): Promise<unknown> => {
      if (!toolObj?.execute) throw new Error('Tool execute handler missing');
      return await toolObj.execute(input as never, {
        toolCallId: 'tc_1',
        messages: [],
        context: {},
      });
    };

    try {
      const executedNames: string[] = [];
      const tools = createWorkspaceTools({
        db: h.db,
        dataDir: h.dir,
        traceId: 'tr_ws_tools',
        capabilityBridge: {
          runSandboxCommand: async ({ command }) => ({
            ok: true,
            exitCode: 0,
            stdout: `sandbox:${command}`,
            stderr: '',
          }),
        },
        onToolExecuted: (info) => executedNames.push(info.name),
      });

      // Blocks vault / database paths
      const deniedVaultWrite = (await runTool(tools.workspace_write_file!, {
        path: 'vault/vault.enc',
        content: 'corrupt',
      })) as { ok: boolean };
      expect(deniedVaultWrite.ok).toBe(false);

      const deniedDbWrite = (await runTool(tools.workspace_write_file!, {
        path: 'ailora.db',
        content: 'corrupt',
      })) as { ok: boolean };
      expect(deniedDbWrite.ok).toBe(false);

      // Write, read, list, search
      const created = (await runTool(tools.workspace_write_file!, {
        path: 'notes/plan.md',
        content: 'alpha\nrepeated\nbeta\nrepeated\n',
      })) as { ok: boolean; new_hash: string };
      expect(created.ok).toBe(true);

      const overwriteWithoutFlag = (await runTool(tools.workspace_write_file!, {
        path: 'notes/plan.md',
        content: 'different',
      })) as { ok: boolean };
      expect(overwriteWithoutFlag.ok).toBe(false);

      const listed = (await runTool(tools.workspace_list_files!, { path: '/' })) as {
        ok: boolean;
        entries: Array<{ path: string }>;
      };
      expect(listed.ok).toBe(true);
      expect(listed.entries.some((e) => e.path === '/notes/plan.md')).toBe(true);
      expect(listed.entries.some((e) => e.path.includes('vault'))).toBe(false);

      const searched = (await runTool(tools.workspace_search_text!, {
        query: 'repeated',
        ext: '.md',
      })) as { ok: boolean; count: number; matches: Array<{ line: number }> };
      expect(searched.ok).toBe(true);
      expect(searched.count).toBe(2);

      // Fresh toolset refuses edit without reading first or mismatched hash
      const freshTools = createWorkspaceTools({
        db: h.db,
        dataDir: h.dir,
        traceId: 'tr_ws_tools_2',
      });
      const unreadEdit = (await runTool(freshTools.workspace_edit_file!, {
        path: 'notes/plan.md',
        hunks: [{ target: 'alpha', replacement: 'ALPHA' }],
      })) as { ok: boolean; error: string };
      expect(unreadEdit.ok).toBe(false);
      expect(unreadEdit.error).toContain('workspace_read_file');

      const readRes = (await runTool(freshTools.workspace_read_file!, {
        path: 'notes/plan.md',
      })) as { ok: boolean; content_hash: string; content: string };
      expect(readRes.ok).toBe(true);
      expect(readRes.content).toContain('<untrusted_workspace_file');

      const staleEdit = (await runTool(freshTools.workspace_edit_file!, {
        path: 'notes/plan.md',
        expected_hash: '0000deadbeef',
        hunks: [{ target: 'alpha', replacement: 'ALPHA' }],
      })) as { ok: boolean };
      expect(staleEdit.ok).toBe(false);

      const ambiguousEdit = (await runTool(freshTools.workspace_edit_file!, {
        path: 'notes/plan.md',
        hunks: [{ target: 'repeated', replacement: 'once' }],
      })) as { ok: boolean; error: string };
      expect(ambiguousEdit.ok).toBe(false);
      expect(ambiguousEdit.error).toContain('lines 2, 4');

      const validEdit = (await runTool(freshTools.workspace_edit_file!, {
        path: 'notes/plan.md',
        expected_hash: readRes.content_hash,
        hunks: [
          { target: 'alpha', replacement: 'ALPHA' },
          { target: 'beta', replacement: 'BETA' },
        ],
      })) as { ok: boolean; hunks_applied: number };
      expect(validEdit.ok).toBe(true);
      expect(validEdit.hunks_applied).toBe(2);
      expect(readFileSync(join(h.dir, 'notes/plan.md'), 'utf8')).toContain('ALPHA');

      // Capability bridge & unconfigured fallback
      const cmdRes = (await runTool(tools.run_workspace_command!, {
        command: 'echo hi',
      })) as { ok: boolean; stdout: string };
      expect(cmdRes.ok).toBe(true);
      expect(cmdRes.stdout).toBe('sandbox:echo hi');
      expect(executedNames).toContain('run_workspace_command');

      const unconfiguredCmd = (await runTool(freshTools.run_workspace_command!, {
        command: 'echo hi',
      })) as { ok: boolean; error: string };
      expect(unconfiguredCmd.ok).toBe(false);
      expect(unconfiguredCmd.error).toContain('AILORA_SANDBOX_BROKER_URL');

      // Board KV persistence API: merge, delete_keys, state_replace, >128KB spill
      const createBoard = await h.app.request('/api/boards', {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({
          schema_version: '1.0',
          id: 'board_kv_test',
          slug: 'board-kv-test',
          title: 'KV Checklist',
          icon: 'check',
          kind: 'html_app',
          pinned_to_rail: true,
          entry_path: 'library/kv-checklist.html',
        }),
      });
      expect(createBoard.status).toBe(201);

      const patchSeed = await h.app.request('/api/boards/board_kv_test', {
        method: 'PATCH',
        headers: h.headers,
        body: JSON.stringify({ state: { a: 1, b: 2 } }),
      });
      expect(patchSeed.status).toBe(200);

      const patchMerge = await h.app.request('/api/boards/board_kv_test', {
        method: 'PATCH',
        headers: h.headers,
        body: JSON.stringify({ state: { c: 3 }, delete_keys: ['b'] }),
      });
      expect(patchMerge.status).toBe(200);
      const mergedBoard = (await patchMerge.json()) as { config_json: string };
      expect(JSON.parse(mergedBoard.config_json).state).toEqual({ a: 1, c: 3 });

      const patchReplace = await h.app.request('/api/boards/board_kv_test', {
        method: 'PATCH',
        headers: h.headers,
        body: JSON.stringify({ state_replace: true, state: { fresh: true } }),
      });
      expect(patchReplace.status).toBe(200);
      const replacedBoard = (await patchReplace.json()) as { config_json: string };
      expect(JSON.parse(replacedBoard.config_json).state).toEqual({ fresh: true });

      const hugeValue = 'x'.repeat(530 * 1024);
      const largePatch = await h.app.request('/api/boards/board_kv_test', {
        method: 'PATCH',
        headers: h.headers,
        body: JSON.stringify({ state: { huge: hugeValue } }),
      });
      expect(largePatch.status).toBe(200);
      const kvGet = await h.app.request('/api/boards/board_kv_test/kv/huge', {
        headers: h.headers,
      });
      expect(kvGet.status).toBe(200);
      const kvRow = (
        (await kvGet.json()) as {
          item: { value: string; spilled: boolean; data_class: string };
        }
      ).item;
      expect(kvRow.value).toBe(hugeValue);
      expect(kvRow.spilled).toBe(true);
      expect(kvRow.data_class).toBe('user_data');
      const storedKv = h.db
        .prepare(
          "SELECT value_json, data_class FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'board_kv_test' AND key = 'huge'",
        )
        .get() as { value_json: string; data_class: string };
      expect(storedKv.data_class).toBe('user_data');
      expect(JSON.parse(storedKv.value_json)).toMatchObject({ __ailora_app_kv_spill__: 1 });
    } finally {
      h.cleanup();
    }
  });

  it('exposes the one-Agent-Core conversation tool profile, validates CSP/eval-free interactive apps, and verifies Milestone 3 APIs (vault/policy/revoke/usage/reset)', async () => {
    const ctx = setupLiveHarness();
    try {
      expect(containsCspBlockedEval('<script>eval("1+1")</script>')).toBe(true);
      expect(containsCspBlockedEval('<script>new Function("return 2")()</script>')).toBe(true);
      expect(containsCspBlockedEval('<script>function evalExpr(s){return 3}</script>')).toBe(false);
      expect(
        extractCleanBoardHtml('<!DOCTYPE html><html><head><style>.k{display:grid;'),
      ).toBeNull();
      expect(extractCleanBoardHtml('<style>.k{color:#111;}</style>')).toBeNull();

      const emittedGalleryBlocks: unknown[] = [];
      const tools = createInteractionAgentTools({
        db: ctx.db,
        runStore: new RunStore(ctx.db),
        threadId: 'thread_main',
        traceId: 'tr_m3_tools',
        flushEvents: () => undefined,
        emittedDeclarativeBlockIds: new Set<string>(),
        onBlocksEmitted: (blocks) => {
          emittedGalleryBlocks.push(...blocks);
        },
      });
      const presentDescription =
        (tools.present as { description?: string } | undefined)?.description ?? '';
      expect(presentDescription).toContain('kind=media');
      expect(presentDescription).toContain('kind=question');
      expect(presentDescription).toContain('kind=setup');
      expect(Object.keys(tools)).toEqual([
        'recall',
        'memory',
        'present',
        'manage_goals',
        'manage_schedules',
        'manage_plugins',
        'web_fetch',
        'spawn_subagent',
        'send_message',
        'manage_subagents',
      ]);

      type ExecFn = (input: unknown) => Promise<unknown>;
      const runTool = async (t: { execute?: unknown }, input: unknown) =>
        await (t.execute as ExecFn)(input);

      // 1. generic present_media renders all seven real avatar states from the self-manifest
      const galleryRes = (await runTool(tools.present!, {
        kind: 'media',
        asset_ids: ['avatar:all'],
      })) as { ok: boolean; rendered_count: number; block_types: string[] };
      expect(galleryRes.ok).toBe(true);
      expect(galleryRes.rendered_count).toBe(1);
      expect(galleryRes.block_types).toEqual(['gallery']);
      expect(emittedGalleryBlocks).toHaveLength(1);
      const galleryBlock = emittedGalleryBlocks[0] as {
        type: string;
        images: Array<{ url: string; video_url?: string; label?: string }>;
      };
      expect(galleryBlock.type).toBe('gallery');
      expect(galleryBlock.images).toHaveLength(7);
      expect(galleryBlock.images.every((s) => s.url.startsWith('/assets/companion/'))).toBe(true);
      const workingImage = galleryBlock.images.find((img) => img.label === '忙碌');
      expect(workingImage?.video_url).toContain('ailora-working-loop.mp4');
      // Unknown asset ids fail with actionable manifest guidance instead of inventing URLs.
      const missingAssetRes = (await runTool(tools.present!, {
        kind: 'media',
        asset_ids: ['avatar:does-not-exist'],
      })) as { ok: boolean; available_asset_ids?: string[]; error?: string };
      expect(missingAssetRes.ok).toBe(false);
      expect(missingAssetRes.available_asset_ids).toContain('avatar:all');
      // A dedicated clip asset id renders a video block.
      const clipRes = (await runTool(tools.present!, {
        kind: 'media',
        asset_ids: ['avatar:working-exit'],
      })) as { ok: boolean; block_types: string[] };
      expect(clipRes.ok).toBe(true);
      expect(clipRes.block_types).toEqual(['video']);
      // Fabricated delivery groups / boards / library ids must never render or emit blocks.
      const emittedBeforeRejectedBlocks = emittedGalleryBlocks.length;
      const fakeDeliveryRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'delivery_group',
            group_id: 'group_fake',
            run_id: 'run_fake',
            items: [
              {
                library_item_id: 'lib_liu-yi-zhan-deng',
                title: '《留一盏灯》',
                kind: 'file',
              },
            ],
          },
        ],
      })) as { ok: boolean; error_code?: string; issues?: string[]; rendered_count?: number };
      expect(fakeDeliveryRes.ok).toBe(false);
      expect(
        fakeDeliveryRes.error_code === 'ERR_VALIDATION' ||
          fakeDeliveryRes.issues?.includes('delivery_group_not_allowed_in_present_media'),
      ).toBe(true);
      const fakeBoardRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_missing',
            slug: 'board-missing',
            title: '不存在的应用',
          },
        ],
      })) as { ok: boolean; issues?: string[] };
      expect(fakeBoardRes.ok).toBe(false);
      expect(fakeBoardRes.issues).toContain('board_not_found:brd_missing');
      const fakeLibraryBlockRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'file',
            title: '不存在的收藏',
            mime_type: 'text/plain',
            library_item_id: 'lib_missing_block',
          },
        ],
      })) as { ok: boolean; issues?: string[] };
      expect(fakeLibraryBlockRes.ok).toBe(false);
      expect(fakeLibraryBlockRes.issues).toContain('library_item_not_found:lib_missing_block');
      const fakeLibraryUrlRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [{ type: 'image', url: '/api/library/lib_missing_url/raw' }],
      })) as { ok: boolean; issues?: string[] };
      expect(fakeLibraryUrlRes.ok).toBe(false);
      expect(fakeLibraryUrlRes.issues).toContain('library_item_not_found:lib_missing_url');
      const fakeInternalApiUrlRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [{ type: 'video', url: '/api/boards/brd_missing/preview' }],
      })) as { ok: boolean; issues?: string[] };
      expect(fakeInternalApiUrlRes.ok).toBe(false);
      expect(
        fakeInternalApiUrlRes.issues?.some((issue) =>
          issue.startsWith('unsupported_internal_media_url:'),
        ),
      ).toBe(true);
      const unsafeUrlRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [{ type: 'image', url: 'javascript:alert(1)' }],
      })) as { ok: boolean; issues?: string[] };
      expect(unsafeUrlRes.ok).toBe(false);
      expect(unsafeUrlRes.issues?.some((issue) => issue.startsWith('unsafe_media_url:'))).toBe(
        true,
      );
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeRejectedBlocks);
      const tableRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [{ type: 'table', headers: ['项'], rows: [['值']] }],
      })) as { ok: boolean; block_types?: string[]; rendered_count?: number };
      expect(tableRes.ok).toBe(true);
      expect(tableRes.block_types).toEqual(['table']);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeRejectedBlocks + 1);
      const declarativeRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'comparison_table',
            schema_version: '1.1',
            id: 'compare_one',
            title: '方案对比',
            columns: [
              { id: 'a', label: '甲' },
              { id: 'b', label: '乙' },
            ],
            rows: [{ id: 'price', label: '价格', cells: ['10', '20'] }],
          },
          {
            type: 'slider',
            schema_version: '1.1',
            id: 'budget_one',
            title: '预算',
            min: 0,
            max: 100,
            step: 5,
          },
          {
            type: 'rating',
            schema_version: '1.1',
            id: 'mood_one',
            title: '感受',
            max: 5,
          },
        ],
      })) as { ok: boolean; block_types?: string[]; rendered_count?: number };
      expect(declarativeRes.ok).toBe(true);
      expect(declarativeRes.block_types).toEqual(['comparison_table', 'slider', 'rating']);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeRejectedBlocks + 4);
      const invalidDeclarativeRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'rating',
            schema_version: '1.0',
            id: 'bad_one',
            title: '旧版本',
            max: 5,
          },
        ],
      })) as { ok: boolean; issues?: string[] };
      expect(invalidDeclarativeRes.ok).toBe(false);
      expect(
        invalidDeclarativeRes.issues?.some((issue) =>
          issue.startsWith('invalid_declarative_block:'),
        ),
      ).toBe(true);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeRejectedBlocks + 4);
      const duplicateDeclarativeRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'rating',
            schema_version: '1.1',
            id: 'same_id',
            title: '第一次',
            max: 5,
          },
          {
            type: 'rating',
            schema_version: '1.1',
            id: 'same_id',
            title: '第二次',
            max: 5,
          },
        ],
      })) as { ok: boolean; issues?: string[]; rendered_count?: number };
      expect(duplicateDeclarativeRes.ok).toBe(false);
      expect(duplicateDeclarativeRes.rendered_count).toBe(0);
      expect(
        duplicateDeclarativeRes.issues?.some((issue) =>
          issue.startsWith('duplicate_declarative_block_id:'),
        ),
      ).toBe(true);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeRejectedBlocks + 4);
      // A rejected call did not emit or reserve the duplicate id, so one clean call reserves it.
      const reserveIdRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'rating',
            schema_version: '1.1',
            id: 'same_id',
            title: '首次合法',
            max: 5,
          },
        ],
      })) as { ok: boolean; block_types?: string[] };
      expect(reserveIdRes.ok).toBe(true);
      expect(reserveIdRes.block_types).toEqual(['rating']);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeRejectedBlocks + 5);
      const crossCallDuplicateRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'rating',
            schema_version: '1.1',
            id: 'same_id',
            title: '跨调用重复',
            max: 5,
          },
        ],
      })) as { ok: boolean; issues?: string[] };
      expect(crossCallDuplicateRes.ok).toBe(false);
      expect(
        crossCallDuplicateRes.issues?.some((issue) =>
          issue.startsWith('duplicate_declarative_block_id:'),
        ),
      ).toBe(true);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeRejectedBlocks + 5);
      // Valid model-authored board previews are canonicalized and cannot forge verification.
      ctx.db
        .prepare(
          `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at, presentation_surface)
           VALUES ('lib_media_valid', '媒体校验', 'html_preview', 'text/html', 'library/media-valid.html', 'hash-valid', 10, ?, 'micro_card')`,
        )
        .run('2026-12-23T00:00:00.000Z');
      ctx.db
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at
           ) VALUES ('brd_media_valid', 'media-valid', '媒体校验', 'check', 'html_app', 0, 0, 'lib_media_valid', '{}', ?, ?)`,
        )
        .run('2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
      const realBoardPreviewRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_media_valid',
            slug: 'forged-slug',
            title: '媒体校验',
            acceptance_status: 'verified_pass',
          },
        ],
      })) as { ok: boolean; block_types?: string[] };
      expect(realBoardPreviewRes.ok).toBe(true);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeRejectedBlocks + 6);
      const emittedBoardPreview = emittedGalleryBlocks.at(-1) as Record<string, unknown>;
      expect(emittedBoardPreview.slug).toBe('media-valid');
      expect(emittedBoardPreview.acceptance_status).toBeUndefined();

      // Forged surface kind/library identity on an existing board must be derived from trusted
      // DB rows; a micro_card board must never trigger an app_bundle preview request (404s).
      ctx.db
        .prepare(
          `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at, presentation_surface)
           VALUES ('lib_media_micro', '微卡应用', 'html_preview', 'text/html', 'library/micro.html', 'hash-micro', 10, ?, 'micro_card')`,
        )
        .run('2026-12-23T00:00:00.000Z');
      ctx.db
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at
           ) VALUES ('brd_media_micro', 'media-micro', '微卡应用', 'check', 'html_app', 0, 0, 'lib_media_micro', '{"app_mode":"interactive"}', ?, ?)`,
        )
        .run('2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
      const forgedMicroRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_media_micro',
            slug: 'media-micro',
            title: '微卡应用',
            presentation_surface: 'app_bundle',
          },
        ],
      })) as { ok: boolean; issues?: string[] };
      expect(forgedMicroRes.ok).toBe(true);
      expect(forgedMicroRes.issues).toContain('board_presentation_surface_normalized');
      const emittedMicro = emittedGalleryBlocks.at(-1) as Record<string, unknown>;
      expect(emittedMicro.library_item_id).toBe('lib_media_micro');
      expect(emittedMicro.presentation_surface).toBeUndefined();

      // A real app_bundle board derives app_bundle and canonical library id even when omitted.
      ctx.db
        .prepare(
          `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at, presentation_surface)
           VALUES ('lib_media_bundle', '真实应用包', 'html_preview', 'text/html', 'bundles/media-bundle/index.html', 'hash-bundle', 10, ?, 'app_bundle')`,
        )
        .run('2026-12-23T00:00:00.000Z');
      ctx.db
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at
           ) VALUES ('brd_media_bundle', 'media-bundle', '真实应用包', 'check', 'html_app', 0, 0, 'lib_media_bundle', '{"app_mode":"interactive","presentation_surface":"app_bundle"}', ?, ?)`,
        )
        .run('2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
      const derivedBundleRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_media_bundle',
            slug: 'media-bundle',
            title: '真实应用包',
          },
        ],
      })) as { ok: boolean };
      expect(derivedBundleRes.ok).toBe(true);
      const emittedBundle = emittedGalleryBlocks.at(-1) as Record<string, unknown>;
      expect(emittedBundle.library_item_id).toBe('lib_media_bundle');
      expect(emittedBundle.presentation_surface).toBe('app_bundle');

      // Supplying another/forged library id for a board is normalized to its entry item.
      const mismatchedLibraryRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_media_micro',
            slug: 'media-micro',
            title: '微卡应用',
            library_item_id: 'lib_fabricated_by_model',
          },
        ],
      })) as { ok: boolean; issues?: string[] };
      expect(mismatchedLibraryRes.ok).toBe(true);
      expect(mismatchedLibraryRes.issues).toContain('board_library_item_normalized');
      const emittedNormalized = emittedGalleryBlocks.at(-1) as Record<string, unknown>;
      expect(emittedNormalized.library_item_id).toBe('lib_media_micro');
      expect(emittedNormalized.presentation_surface).toBeUndefined();

      // An active board whose entry library is missing/deleted cannot emit a 404 preview.
      ctx.db
        .prepare(
          `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at, deleted_at, presentation_surface)
           VALUES ('lib_media_deleted', '已删入口', 'html_preview', 'text/html', 'library/deleted.html', 'hash-deleted', 10, ?, ?, 'micro_card')`,
        )
        .run('2026-12-23T00:00:00.000Z', '2026-12-23T00:00:01.000Z');
      ctx.db
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at
           ) VALUES ('brd_media_orphan', 'media-orphan', '缺失入口', 'check', 'html_app', 0, 0, 'lib_media_deleted', '{}', ?, ?)`,
        )
        .run('2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
      const orphanBoardRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_media_orphan',
            slug: 'media-orphan',
            title: '缺失入口',
          },
        ],
      })) as { ok: boolean; issues?: string[] };
      expect(orphanBoardRes.ok).toBe(false);
      expect(orphanBoardRes.issues).toContain('board_entry_library_missing:brd_media_orphan');

      // HTML app items in library_item_ids are ambiguous: the contract never guesses
      // board_preview vs file. The whole call fails atomically with concrete retry blocks.
      const emittedBeforeAmbiguous = emittedGalleryBlocks.length;
      const ambiguousHtmlRes = (await runTool(tools.present!, {
        kind: 'media',
        library_item_ids: ['lib_media_micro'],
      })) as {
        ok: boolean;
        rendered_count?: number;
        issues?: string[];
        error?: string;
        html_app_items?: Array<{
          library_item_id: string;
          title: string;
          board_id: string;
          blocks: {
            send_file: { type: string; library_item_id?: string; title?: string };
            show_app: { type: string; board_id?: string };
          };
        }>;
      };
      expect(ambiguousHtmlRes.ok).toBe(false);
      expect(ambiguousHtmlRes.rendered_count).toBe(0);
      expect(ambiguousHtmlRes.issues).toContain(
        'html_app_item_requires_explicit_block:lib_media_micro',
      );
      expect(ambiguousHtmlRes.error).toContain('file');
      expect(ambiguousHtmlRes.error).toContain('board_preview');
      expect(ambiguousHtmlRes.html_app_items).toEqual([
        expect.objectContaining({
          library_item_id: 'lib_media_micro',
          title: '微卡应用',
          board_id: 'brd_media_micro',
          blocks: expect.objectContaining({
            send_file: expect.objectContaining({
              type: 'file',
              library_item_id: 'lib_media_micro',
            }),
            show_app: expect.objectContaining({
              type: 'board_preview',
              board_id: 'brd_media_micro',
            }),
          }),
        }),
      ]);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeAmbiguous);

      // One explicit file block call delivers the HTML file exactly once (file, not board).
      const explicitFileRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'file',
            title: '微卡应用.html',
            mime_type: 'text/html',
            bytes: 10,
            library_item_id: 'lib_media_micro',
          },
        ],
      })) as { ok: boolean; rendered_count?: number; block_types?: string[] };
      expect(explicitFileRes.ok).toBe(true);
      expect(explicitFileRes.rendered_count).toBe(1);
      expect(explicitFileRes.block_types).toEqual(['file']);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeAmbiguous + 1);
      expect(emittedGalleryBlocks.at(-1)).toEqual(
        expect.objectContaining({
          type: 'file',
          library_item_id: 'lib_media_micro',
          title: '微卡应用.html',
          mime_type: 'text/html',
        }),
      );

      // Conflicting explicit presentations of the same item in one call are rejected atomically
      // (no display-layer merge/deduplication).
      const conflictingRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'file',
            title: '微卡应用.html',
            mime_type: 'text/html',
            bytes: 10,
            library_item_id: 'lib_media_micro',
          },
          {
            type: 'board_preview',
            board_id: 'brd_media_micro',
            slug: 'media-micro',
            title: '微卡应用',
          },
        ],
      })) as { ok: boolean; rendered_count?: number; issues?: string[] };
      expect(conflictingRes.ok).toBe(false);
      expect(conflictingRes.rendered_count).toBe(0);
      expect(conflictingRes.issues).toContain('conflicting_library_presentation:lib_media_micro');
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeAmbiguous + 1);
      const duplicateBlocksRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'file',
            title: '微卡应用.html',
            mime_type: 'text/html',
            bytes: 10,
            library_item_id: 'lib_media_micro',
          },
          {
            type: 'file',
            title: '微卡应用.html',
            mime_type: 'text/html',
            bytes: 10,
            library_item_id: 'lib_media_micro',
          },
        ],
      })) as { ok: boolean; rendered_count?: number; issues?: string[] };
      expect(duplicateBlocksRes.ok).toBe(false);
      expect(duplicateBlocksRes.rendered_count).toBe(0);
      expect(duplicateBlocksRes.issues).toContain('duplicate_library_presentation:lib_media_micro');
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeAmbiguous + 1);

      // Duplicate library_item_ids and mixed explicit-block + library_item_ids presentations
      // report the exact issue kind: same block type is duplicate, different type is conflict.
      ctx.db
        .prepare(
          `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at, presentation_surface)
           VALUES ('lib_media_image', '河岸照片', 'media', 'image/png', 'library/river.png', 'hash-river', 10, ?, 'micro_card')`,
        )
        .run('2026-12-23T00:00:00.000Z');
      const duplicateIdListRes = (await runTool(tools.present!, {
        kind: 'media',
        library_item_ids: ['lib_media_image', 'lib_media_image'],
      })) as { ok: boolean; rendered_count?: number; issues?: string[] };
      expect(duplicateIdListRes.ok).toBe(false);
      expect(duplicateIdListRes.rendered_count).toBe(0);
      expect(duplicateIdListRes.issues).toContain('duplicate_library_presentation:lib_media_image');
      const duplicateExplicitFileRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'file',
            title: '微卡应用.html',
            mime_type: 'text/html',
            bytes: 10,
            library_item_id: 'lib_media_micro',
          },
        ],
        library_item_ids: ['lib_media_micro'],
      })) as { ok: boolean; rendered_count?: number; issues?: string[] };
      expect(duplicateExplicitFileRes.ok).toBe(false);
      expect(duplicateExplicitFileRes.rendered_count).toBe(0);
      expect(duplicateExplicitFileRes.issues).toContain(
        'duplicate_library_presentation:lib_media_micro',
      );
      const conflictingExplicitBoardRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_media_micro',
            slug: 'media-micro',
            title: '微卡应用',
          },
        ],
        library_item_ids: ['lib_media_micro'],
      })) as { ok: boolean; rendered_count?: number; issues?: string[] };
      expect(conflictingExplicitBoardRes.ok).toBe(false);
      expect(conflictingExplicitBoardRes.rendered_count).toBe(0);
      expect(conflictingExplicitBoardRes.issues).toContain(
        'conflicting_library_presentation:lib_media_micro',
      );
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeAmbiguous + 1);

      // Multi-file / backend-dependent app bundles cannot be exported as a single runnable HTML
      // file: library_item_ids returns only show_app, and an explicit file block is rejected.
      const emittedBeforeBundleChecks = emittedGalleryBlocks.length;
      const bundleAmbiguousRes = (await runTool(tools.present!, {
        kind: 'media',
        library_item_ids: ['lib_media_bundle'],
      })) as {
        ok: boolean;
        rendered_count?: number;
        issues?: string[];
        error?: string;
        hint?: string;
        html_app_items?: Array<{
          library_item_id: string;
          board_id: string | null;
          presentation_surface: string;
          exportable_as_single_html: boolean;
          note?: string;
          blocks: Record<string, { type: string; board_id?: string } | undefined>;
        }>;
      };
      expect(bundleAmbiguousRes.ok).toBe(false);
      expect(bundleAmbiguousRes.rendered_count).toBe(0);
      expect(bundleAmbiguousRes.issues).toContain('app_bundle_requires_show_app:lib_media_bundle');
      expect(bundleAmbiguousRes.error).toContain('single runnable HTML');
      expect(bundleAmbiguousRes.hint).toContain('show_app');
      expect(bundleAmbiguousRes.html_app_items).toEqual([
        expect.objectContaining({
          library_item_id: 'lib_media_bundle',
          board_id: 'brd_media_bundle',
          presentation_surface: 'app_bundle',
          exportable_as_single_html: false,
          note: expect.stringContaining('single runnable HTML'),
          blocks: {
            show_app: expect.objectContaining({
              type: 'board_preview',
              board_id: 'brd_media_bundle',
            }),
          },
        }),
      ]);
      expect(bundleAmbiguousRes.html_app_items?.[0]?.blocks.send_file).toBeUndefined();
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeBundleChecks);

      const bundleFileRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'file',
            title: '真实应用包.html',
            mime_type: 'text/html',
            library_item_id: 'lib_media_bundle',
          },
        ],
      })) as {
        ok: boolean;
        rendered_count?: number;
        issues?: string[];
        error?: string;
        hint?: string;
      };
      expect(bundleFileRes.ok).toBe(false);
      expect(bundleFileRes.rendered_count).toBe(0);
      expect(bundleFileRes.issues).toContain('app_bundle_cannot_be_sent_as_file:lib_media_bundle');
      expect(bundleFileRes.error).toContain('single runnable HTML');
      expect(bundleFileRes.hint).toContain('board_preview');
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeBundleChecks);

      // HTML rows with MIME parameters or legacy storage paths still count as HTML app items.
      ctx.db
        .prepare(
          `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at, presentation_surface)
           VALUES ('lib_media_legacy_html', '遗留网页', 'file', 'text/html; charset=utf-8', 'library/legacy.html', 'hash-legacy', 11, ?, 'micro_card')`,
        )
        .run('2026-12-23T00:00:00.000Z');
      ctx.db
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at
           ) VALUES ('brd_media_legacy', 'media-legacy', '遗留网页', 'check', 'html_app', 0, 0, 'lib_media_legacy_html', '{}', ?, ?)`,
        )
        .run('2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
      const legacyHtmlRes = (await runTool(tools.present!, {
        kind: 'media',
        library_item_ids: ['lib_media_legacy_html'],
      })) as { ok: boolean; issues?: string[] };
      expect(legacyHtmlRes.ok).toBe(false);
      expect(legacyHtmlRes.issues).toContain(
        'html_app_item_requires_explicit_block:lib_media_legacy_html',
      );

      // Failure-only calls still return the unified atomic rejection shape.
      const blockingOnlyRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_missing_blocking_only',
            slug: 'missing',
            title: '不存在',
          },
        ],
      })) as { ok: boolean; rendered_count?: number; error?: string; issues?: string[] };
      expect(blockingOnlyRes.ok).toBe(false);
      expect(blockingOnlyRes.rendered_count).toBe(0);
      expect(blockingOnlyRes.error).toContain('rejected the whole call');
      expect(blockingOnlyRes.issues).toContain('board_not_found:brd_missing_blocking_only');
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeBundleChecks);

      // Atomicity: a mixed call with one valid block plus an ambiguous HTML app or an
      // invalid block emits nothing and registers no declarative ids.
      const emittedBeforeMixedAmbiguous = emittedGalleryBlocks.length;
      const mixedAmbiguousRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [{ type: 'table', headers: ['项'], rows: [['值']] }],
        library_item_ids: ['lib_media_micro'],
      })) as { ok: boolean; rendered_count?: number; issues?: string[] };
      expect(mixedAmbiguousRes.ok).toBe(false);
      expect(mixedAmbiguousRes.rendered_count).toBe(0);
      expect(
        mixedAmbiguousRes.issues?.some((issue) =>
          issue.startsWith('html_app_item_requires_explicit_block:'),
        ),
      ).toBe(true);
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeMixedAmbiguous);
      const mixedInvalidRes = (await runTool(tools.present!, {
        kind: 'media',
        blocks: [
          { type: 'table', headers: ['项'], rows: [['值']] },
          {
            type: 'file',
            title: '不存在的收藏',
            mime_type: 'text/plain',
            library_item_id: 'lib_missing_mixed',
          },
        ],
      })) as { ok: boolean; rendered_count?: number; issues?: string[] };
      expect(mixedInvalidRes.ok).toBe(false);
      expect(mixedInvalidRes.rendered_count).toBe(0);
      expect(mixedInvalidRes.issues).toContain('library_item_not_found:lib_missing_mixed');
      expect(emittedGalleryBlocks).toHaveLength(emittedBeforeMixedAmbiguous);

      // 2. Interactive app generation fails closed without synthesizing a fallback template
      const offlineCtx = setupLiveHarness();
      try {
        const fallbackGw = new ModelGateway({
          db: offlineCtx.db,
          vault: offlineCtx.vault,
          catalog: {
            deep: [
              {
                provider: 'openai',
                modelId: 'plain-text-mock',
                credentialHandle: 'cred://openai',
                inputCostPer1M: 0.5,
                outputCostPer1M: 1.0,
              },
            ],
          },
          resolveLanguageModel: () =>
            new MockLanguageModelV4({
              doGenerate: async () => ({
                content: [{ type: 'text', text: 'plain text without html' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
                warnings: [],
              }),
            }),
        });
        const generated = await generateBoardHtmlDetailed({
          gateway: fallbackGw,
          title: '桌面计算器',
          purpose: '可交互四则计算器',
          traceId: 'tr_calc_fb',
        });
        expect(generated.ok).toBe(false);
        expect(generated.usedFallback).toBe(false);
        expect(generated.html).toBe('');
        expect(generated.error).toContain('did not produce valid CSP-safe HTML');
        const verified = await verifyInteractiveAppHtml(LIVE_INTERACTIVE_APP_HTML, {
          runBrowserSmoke: false,
        });
        expect(containsCspBlockedEval(LIVE_INTERACTIVE_APP_HTML)).toBe(false);
        expect(verified.ok).toBe(true);
        expect(verified.errors).toEqual([]);
      } finally {
        offlineCtx.cleanup();
      }

      // 4. Safe Vault credentials listing + custom secret save/delete
      await ctx.app.request('/api/models/credentials', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({ handle: 'cred://my_token', secret: 'secret-value-xyz' }),
      });
      const vaultListRes = await ctx.app.request('/api/vault/credentials', {
        headers: ctx.headers,
      });
      expect(vaultListRes.status).toBe(200);
      const vaultBody = (await vaultListRes.json()) as {
        vault_unlocked: boolean;
        items: Array<{ handle: string; kind: string }>;
      };
      expect(vaultBody.vault_unlocked).toBe(true);
      expect(
        vaultBody.items.some((x) => x.handle === 'cred://my_token' && x.kind === 'custom'),
      ).toBe(true);

      // 5. Approval policy boundaries & red-line locks
      const policyPatchRes = await ctx.app.request('/api/approval-policy', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({ web_fetch: 'ask' }),
      });
      expect(policyPatchRes.status).toBe(200);
      const patchedPolicy = (await policyPatchRes.json()) as Record<string, string>;
      // ADR-0124 WS3: public read-only web_fetch normalizes to always 'auto'.
      expect(patchedPolicy.web_fetch).toBe('auto');
      expect(patchedPolicy.external_message).toBe('always_ask');
      expect(patchedPolicy.payment_and_delete).toBe('always_once');

      // 6. Usage breakdown with range + Housekeeping endpoint
      const usageRes = await ctx.app.request('/api/usage/summary?range=30d', {
        headers: ctx.headers,
      });
      expect(usageRes.status).toBe(200);
      const usageJson = (await usageRes.json()) as {
        range: string;
        totals: { calls: number; cache_hit_rate: number };
        by_plane: unknown[];
      };
      expect(usageJson.range).toBe('30d');
      expect(Array.isArray(usageJson.by_plane)).toBe(true);

      const hkRes = await ctx.app.request('/api/steward/housekeeping', {
        method: 'POST',
        headers: ctx.headers,
      });
      expect(hkRes.status).toBe(200);

      // 7. System reset (keep_models=true then false)
      const resetKeepRes = await ctx.app.request('/api/system/reset', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ confirm: 'RESET', keep_models: true }),
      });
      expect(resetKeepRes.status).toBe(200);
      const threadsAfterReset = (await (
        await ctx.app.request('/api/threads', { headers: ctx.headers })
      ).json()) as { items: Array<{ id: string }> };
      expect(threadsAfterReset.items.map((t) => t.id)).toEqual(['thread_main']);
    } finally {
      ctx.cleanup();
    }
  });

  it('promotes HTML library items to pinned boards and cascade-deletes linked records in both directions', async () => {
    const ctx = setupLiveHarness();
    try {
      // 1. Upload standalone HTML item -> promote to pinned board
      const htmlRes = await ctx.app.request('/api/library/upload', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          title: '手机对比页面',
          mime_type: 'text/html',
          content_text: '<style>body{color:#26221d}</style><main><h1>Phone Spec</h1></main>',
        }),
      });
      expect(htmlRes.status).toBe(201);
      const htmlLib = (await htmlRes.json()) as { id: string; storage_path: string };

      const rawFileRes = await ctx.app.request(`/api/library/${htmlLib.id}/raw`, {
        headers: ctx.headers,
      });
      expect(rawFileRes.status).toBe(200);
      expect(rawFileRes.headers.get('content-security-policy')).toContain('sandbox');
      expect(rawFileRes.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(rawFileRes.headers.get('content-disposition')).toContain('attachment');
      expect(rawFileRes.headers.get('x-content-type-options')).toBe('nosniff');

      const promoteRes = await ctx.app.request(`/api/library/${htmlLib.id}/promote-board`, {
        method: 'POST',
        headers: ctx.headers,
        body: '{}',
      });
      expect(promoteRes.status).toBe(201);
      const promotedBoard = (await promoteRes.json()) as {
        id: string;
        entry_library_item_id: string | null;
        pinned_to_rail: number;
      };
      expect(promotedBoard.entry_library_item_id).toBe(htmlLib.id);
      expect(promotedBoard.pinned_to_rail).toBe(1);

      // Removing the stored file falls back to the linked board config, which must still
      // carry the strict sandboxed raw-download CSP, attachment disposition, and nosniff headers.
      rmSync(join(ctx.dir, htmlLib.storage_path), { force: true });
      const rawBoardRes = await ctx.app.request(`/api/library/${htmlLib.id}/raw`, {
        headers: ctx.headers,
      });
      expect(rawBoardRes.status).toBe(200);
      expect(rawBoardRes.headers.get('content-security-policy')).toContain('sandbox');
      expect(rawBoardRes.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(rawBoardRes.headers.get('content-disposition')).toContain('attachment');
      expect(rawBoardRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await rawBoardRes.text()).toContain('Phone Spec');

      // Unpin board then delete it -> linked library_item MUST also be soft-deleted
      const unpinRes = await ctx.app.request(`/api/boards/${promotedBoard.id}`, {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({
          pinned_to_rail: false,
          archived_to_home_at: new Date().toISOString(),
        }),
      });
      expect(unpinRes.status).toBe(200);

      const delBoardRes = await ctx.app.request(`/api/boards/${promotedBoard.id}`, {
        method: 'DELETE',
        headers: ctx.headers,
      });
      expect(delBoardRes.status).toBe(200);
      const delBoardJson = (await delBoardRes.json()) as {
        ok: boolean;
        deleted_library_item_id: string | null;
      };
      expect(delBoardJson.ok).toBe(true);
      expect(delBoardJson.deleted_library_item_id).toBe(htmlLib.id);

      const libAfterBoardDel = (await (
        await ctx.app.request('/api/library', { headers: ctx.headers })
      ).json()) as { items: Array<{ id: string }> };
      expect(libAfterBoardDel.items.some((x) => x.id === htmlLib.id)).toBe(false);

      // 2. Upload second HTML item -> promote -> delete from library -> board also removed
      const htmlRes2 = await ctx.app.request('/api/library/upload', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          title: '茶记面板',
          mime_type: 'text/html',
          content_text: '<div>Tea Board</div>',
        }),
      });
      const htmlLib2 = (await htmlRes2.json()) as { id: string };
      const promoteRes2 = await ctx.app.request(`/api/library/${htmlLib2.id}/promote-board`, {
        method: 'POST',
        headers: ctx.headers,
        body: '{}',
      });
      const board2 = (await promoteRes2.json()) as { id: string };

      const delLibRes = await ctx.app.request(`/api/library/${htmlLib2.id}`, {
        method: 'DELETE',
        headers: ctx.headers,
      });
      expect(delLibRes.status).toBe(200);
      const boardsAfterLibDel = (await (
        await ctx.app.request('/api/boards', { headers: ctx.headers })
      ).json()) as { items: Array<{ id: string }> };
      expect(boardsAfterLibDel.items.some((b) => b.id === board2.id)).toBe(false);

      // Invalid HTML content is rejected instead of silently sanitized into a pinned board.
      const uploadHtml = async (title: string, content: string): Promise<string> => {
        const res = await ctx.app.request('/api/library/upload', {
          method: 'POST',
          headers: ctx.headers,
          body: JSON.stringify({ title, mime_type: 'text/html', content_text: content }),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { id: string }).id;
      };
      const boardsBeforeInvalid = (
        (await (await ctx.app.request('/api/boards', { headers: ctx.headers })).json()) as {
          items: Array<{ id: string }>;
        }
      ).items.length;

      for (const [title, content] of [
        ['eval-app', '<button type="button">Go</button><script>eval("1 + 1")</script>'],
        [
          'external-script-app',
          '<script src="https://cdn.example.com/x.js"></script><button type="button">Go</button>',
        ],
        [
          'bad-module-app',
          '<button type="button">Go</button><script type="module">export const = 1;</script>',
        ],
        [
          'unquoted-external-app',
          '<button type="button">Go</button><img src=https://evil.example/x.png>',
        ],
        [
          'css-import-app',
          '<button type="button">Go</button><style>@import url(https://evil.example/x.css);</style>',
        ],
        [
          'meta-refresh-app',
          '<button type="button">Go</button><meta http-equiv=refresh content="0;url=https://evil.example">',
        ],
        ['oversized-app', `<div>${'x'.repeat(MAX_BOARD_HTML_BYTES + 16)}</div>`],
      ] as const) {
        const id = await uploadHtml(title, content);
        const res = await ctx.app.request(`/api/library/${id}/promote-board`, {
          method: 'POST',
          headers: ctx.headers,
          body: '{}',
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error?: { code?: string } };
        expect(body.error?.code).toBe('ERR_VALIDATION');
      }
      const boardsAfterInvalid = (
        (await (await ctx.app.request('/api/boards', { headers: ctx.headers })).json()) as {
          items: Array<{ id: string }>;
        }
      ).items.length;
      expect(boardsAfterInvalid).toBe(boardsBeforeInvalid);

      // A valid ESM module script is accepted (classic vm.Script previously rejected it).
      const moduleId = await uploadHtml(
        'module-app',
        '<button type="button">Go</button><script type="module">const value = await Promise.resolve(1); export default value;</script>',
      );
      const modulePromote = await ctx.app.request(`/api/library/${moduleId}/promote-board`, {
        method: 'POST',
        headers: ctx.headers,
        body: '{}',
      });
      expect(modulePromote.status).toBe(201);
    } finally {
      ctx.cleanup();
    }
  });

  it('scrubs removed provider vault credentials on update and preserves personal vault on keep_vault reset', async () => {
    const ctx = setupLiveHarness();
    try {
      const saveV2Res = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          providers_v2: {
            version: 2,
            providers: [
              {
                id: 'prv_custom_1',
                name: '自定义提供商',
                providerKind: 'openai_compatible',
                apiProtocol: 'openai_chat',
                baseUrl: 'https://example.com/v1',
                credentialHandle: 'cred://prv_custom_1',
                enabled: true,
                models: [
                  {
                    id: 'mdl_ds_1',
                    modelId: 'deepseek-v4.1-flash-1017',
                    kind: 'chat',
                    smartConfig: false,
                    contextWindow: 500_000,
                    maxOutputTokens: 328_000,
                    capabilities: {
                      vision: true,
                      midConversationSystem: true,
                    },
                    inputCostPer1M: 0,
                    outputCostPer1M: 0,
                    enabled: true,
                  },
                ],
              },
            ],
            assignments: {
              primaryModelRef: 'prv_custom_1:mdl_ds_1',
              worker: 'prv_custom_1:deepseek-v4.1-flash-1017',
            },
            scenarioReasoning: {
              dialogue: 'low',
              creation: 'max',
            },
          },
          inline_secrets: {
            'cred://prv_custom_1': 'sk-ephemeral-provider-secret-999',
          },
        }),
      });
      expect(saveV2Res.status).toBe(200);
      const savedBody = (await saveV2Res.json()) as {
        configured_handles: string[];
        providers_v2: {
          assignments: { primaryModelRef?: string | null; worker?: string | null };
          scenarioReasoning?: Record<string, string>;
        };
      };
      expect(savedBody.configured_handles).toContain('cred://prv_custom_1');
      expect(savedBody.providers_v2.assignments.primaryModelRef).toBe('prv_custom_1:mdl_ds_1');
      expect(savedBody.providers_v2.assignments.worker).toBe(
        'prv_custom_1:deepseek-v4.1-flash-1017',
      );
      expect(savedBody.providers_v2.scenarioReasoning?.creation).toBe('max');

      // Add a personal vault secret alongside the model secret
      const pvaultRes = await ctx.app.request('/api/personal-vault', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          name: 'My Git',
          secret: 'pvault-token-keep-me',
        }),
      });
      expect(pvaultRes.status).toBe(201);

      // Removing provider from providers_v2 immediately purges its vault key!
      const deletePrvRes = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          providers_v2: {
            version: 2,
            providers: [],
            assignments: { primaryModelRef: null },
          },
        }),
      });
      expect(deletePrvRes.status).toBe(200);
      const afterDeleteBody = (await deletePrvRes.json()) as { configured_handles: string[] };
      expect(afterDeleteBody.configured_handles).not.toContain('cred://prv_custom_1');
      expect(afterDeleteBody.configured_handles.some((h) => h.startsWith('cred://pvault_'))).toBe(
        true,
      );

      // Save another key with media config and test system reset keep_models=false clears
      // stale media projections atomically while keeping personal vault intact.
      await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          providers_v2: {
            version: 2,
            providers: [
              {
                id: 'prv_tmp',
                name: 'Tmp',
                providerKind: 'openai',
                apiProtocol: 'openai_responses',
                credentialHandle: 'cred://prv_tmp',
                enabled: true,
                models: [
                  {
                    id: 'mdl_tmp_img',
                    modelId: 'gpt-image-1',
                    kind: 'image',
                    inputCostPer1M: 0,
                    outputCostPer1M: 0,
                    enabled: true,
                  },
                ],
              },
            ],
            assignments: { primaryModelRef: null, media: 'prv_tmp:mdl_tmp_img' },
            mediaGeneration: {
              enabled: true,
              provider: 'openai',
              modelId: 'gpt-image-1',
              credentialHandle: 'cred://prv_tmp',
            },
          },
          inline_secrets: { 'cred://prv_tmp': 'sk-tmp-reset-check' },
        }),
      });
      expect(ctx.gateway.getStudioConfig().mediaGeneration).not.toBeNull();
      const resetRes = await ctx.app.request('/api/system/reset', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ confirm: 'RESET', keep_models: false, keep_vault: true }),
      });
      expect(resetRes.status).toBe(200);
      const vaultCheck = (await (
        await ctx.app.request('/api/models/config', { headers: ctx.headers })
      ).json()) as {
        configured_handles: string[];
        providers_v2: {
          providers: unknown[];
          mediaGeneration?: unknown;
        };
      };
      expect(vaultCheck.configured_handles).not.toContain('cred://prv_tmp');
      expect(vaultCheck.configured_handles.some((h) => h.startsWith('cred://pvault_'))).toBe(true);
      expect(vaultCheck.providers_v2.providers).toEqual([]);
      expect(vaultCheck.providers_v2.mediaGeneration).toBeNull();
      expect(ctx.gateway.getStudioConfig().mediaGeneration).toBeNull();
      expect(ctx.gateway.getCatalog().balanced).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  it('converts legacy studio compatibility input losslessly and rejects unsafe media baseUrl before vault writes', async () => {
    const ctx = setupLiveHarness();
    try {
      const studioPayload = {
        profiles: [
          {
            id: 'prof_compat_media',
            name: 'Compat Media',
            provider: 'openai_compatible',
            modelId: 'compat-chat',
            credentialHandle: 'cred://compat_media',
            baseUrl: 'https://example.com/v1',
            reasoningEffort: 'medium',
            reasoningLevels: ['off', 'low', 'medium', 'high'],
            inputCostPer1M: 1,
            outputCostPer1M: 2,
          },
        ],
        defaultProfileId: 'prof_compat_media',
        assignments: { dialogue: 'prof_compat_media' },
        mediaGeneration: {
          enabled: true,
          provider: 'openai_compatible',
          modelId: 'compat-image',
          credentialHandle: 'cred://compat_media',
          baseUrl: 'https://example.com/v2',
          allowPrivateHost: true,
        },
      };
      const res = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          studio: studioPayload,
          inline_secrets: { 'cred://compat_media': 'sk-compat-media-secret' },
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        providers_v2: {
          mediaGeneration?: typeof studioPayload.mediaGeneration;
          providers: Array<{ models: Array<{ kind: string; modelId: string }> }>;
        };
      };
      expect(body.providers_v2.mediaGeneration).toEqual(studioPayload.mediaGeneration);
      expect(
        body.providers_v2.providers
          .flatMap((p) => p.models)
          .some((m) => m.kind === 'image' && m.modelId === 'compat-image'),
      ).toBe(true);
      expect(ctx.gateway.getStudioConfig().mediaGeneration).toEqual(studioPayload.mediaGeneration);

      const ssrfRes = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          studio: {
            ...studioPayload,
            profiles: [
              {
                ...studioPayload.profiles[0],
                id: 'prof_ssrf_media',
                credentialHandle: 'cred://prof_ssrf_media',
              },
            ],
            defaultProfileId: 'prof_ssrf_media',
            assignments: { dialogue: 'prof_ssrf_media' },
            mediaGeneration: {
              enabled: true,
              provider: 'openai_compatible',
              modelId: 'ssrf-image',
              credentialHandle: 'cred://prof_ssrf_media',
              baseUrl: 'http://169.254.169.254/v1',
            },
          },
          inline_secrets: { 'cred://prof_ssrf_media': 'sk-must-not-persist' },
        }),
      });
      expect(ssrfRes.status).toBe(403);
      expect(ctx.gateway.getVaultStatus().configured_handles).not.toContain(
        'cred://prof_ssrf_media',
      );
      expect(ctx.gateway.getProvidersV2Config().mediaGeneration).toEqual(
        studioPayload.mediaGeneration,
      );

      const bothRes = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          providers_v2: {
            version: 2,
            providers: [],
            assignments: { primaryModelRef: null },
          },
          studio: studioPayload,
        }),
      });
      expect(bothRes.status).toBe(400);
      const neitherRes = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({}),
      });
      expect(neitherRes.status).toBe(400);
    } finally {
      ctx.cleanup();
    }
  });
  it('persists motion intensity through settings backup export and restore and strips the removed local auto preference from legacy backups', async () => {
    const ctx = setupLiveHarness();
    try {
      const setRes = await ctx.app.request('/api/settings', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({ motion_intensity: 'off' }),
      });
      expect(setRes.status).toBe(200);
      const removedPrefPatch = await ctx.app.request('/api/settings', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({ motion_intensity: 'soft', auto_approve_local_checkpoints: true }),
      });
      expect(removedPrefPatch.status).toBe(400);
      const exportRes = await ctx.app.request('/api/backup/export', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ scopes: ['settings'], format: 'json' }),
      });
      expect(exportRes.status).toBe(200);
      const exported = (await exportRes.json()) as { zip_b64: string };

      await ctx.app.request('/api/settings', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({ motion_intensity: 'full' }),
      });
      const restoreRes = await ctx.app.request('/api/backup/restore', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          format: 'zip',
          zip_b64: exported.zip_b64,
          scopes: ['settings'],
        }),
      });
      expect(restoreRes.status).toBe(200);
      const restoredSettings = (await (
        await ctx.app.request('/api/settings', { headers: ctx.headers })
      ).json()) as {
        ui_prefs: Record<string, unknown>;
      };
      expect(restoredSettings.ui_prefs['motion_intensity']).toBe('off');
      expect(restoredSettings.ui_prefs['auto_approve_local_checkpoints']).toBeUndefined();

      const legacyRestore = await ctx.app.request('/api/backup/restore', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          format: 'json',
          data: {
            theme_id: 'cotton-paper',
            ui_prefs: { font_scale: 'large', auto_approve_local_checkpoints: true },
          },
          scopes: ['settings'],
        }),
      });
      expect(legacyRestore.status).toBe(200);
      const legacySettings = (await (
        await ctx.app.request('/api/settings', { headers: ctx.headers })
      ).json()) as {
        ui_prefs: Record<string, unknown>;
      };
      expect(legacySettings.ui_prefs['font_scale']).toBe('large');
      expect(legacySettings.ui_prefs['motion_intensity']).toBe('full');
      expect(legacySettings.ui_prefs['auto_approve_local_checkpoints']).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  it('restores canonical model config from settings backup and reloads gateway projections', async () => {
    const ctx = setupLiveHarness();
    try {
      const payloadFor = (modelId: string) => ({
        providers_v2: {
          version: 2,
          providers: [
            {
              id: 'prv_backup',
              name: 'Backup Provider',
              providerKind: 'openai_compatible',
              apiProtocol: 'openai_chat',
              baseUrl: 'https://example.com/v1',
              credentialHandle: 'cred://backup',
              enabled: true,
              models: [
                {
                  id: 'mdl_backup',
                  modelId,
                  kind: 'chat',
                  inputCostPer1M: 1,
                  outputCostPer1M: 2,
                  enabled: true,
                },
              ],
            },
          ],
          assignments: {
            primaryModelRef: 'prv_backup:mdl_backup',
            dialogue: 'prv_backup:mdl_backup',
            worker: 'prv_backup:mdl_backup',
          },
        },
        inline_secrets: { 'cred://backup': 'sk-backup-secret-never-export' },
      });

      const saveA = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify(payloadFor('backup-model-a')),
      });
      expect(saveA.status).toBe(200);

      const exportRes = await ctx.app.request('/api/backup/export', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ scopes: ['settings'], format: 'json' }),
      });
      expect(exportRes.status).toBe(200);
      const exportText = await exportRes.text();
      expect(exportText).not.toContain('sk-backup-secret-never-export');
      const exported = JSON.parse(exportText) as { zip_b64: string };

      const saveB = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify(payloadFor('backup-model-b')),
      });
      expect(saveB.status).toBe(200);
      expect(ctx.gateway.getCatalog().balanced?.[0]?.modelId).toBe('backup-model-b');

      // Plant legacy shadow keys after the config save to verify restore really deletes them
      // while archiving their raw payloads for rollback.
      ctx.db
        .prepare(
          `INSERT INTO system_meta (key, value, updated_at) VALUES
             ('llm_profiles_v1', ?, '2026-12-18T00:00:00.000Z'),
             ('llm_catalog_v1', ?, '2026-12-18T00:00:00.000Z')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(
          JSON.stringify({ profiles: [], defaultProfileId: null, assignments: {} }),
          JSON.stringify({ balanced: [] }),
        );

      const restoreRes = await ctx.app.request('/api/backup/restore', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          format: 'zip',
          zip_b64: exported.zip_b64,
          scopes: ['settings'],
        }),
      });
      expect(restoreRes.status).toBe(200);

      const restoredRes = await ctx.app.request('/api/models/config', {
        headers: ctx.headers,
      });
      const restored = (await restoredRes.json()) as {
        providers_v2: {
          providers: Array<{ models: Array<{ modelId: string }> }>;
        };
      };
      expect(restored.providers_v2.providers[0]?.models[0]?.modelId).toBe('backup-model-a');
      expect(ctx.gateway.getCatalog().balanced?.[0]?.modelId).toBe('backup-model-a');
      const modelMetaKeys = (
        ctx.db
          .prepare("SELECT key FROM system_meta WHERE key LIKE 'llm_%' ORDER BY key")
          .all() as Array<{ key: string }>
      ).map((row) => row.key);
      expect(modelMetaKeys).toEqual(['llm_providers_v2']);
      const archiveCount = (
        ctx.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM config_snapshots WHERE reason IN ('backup_restore', 'legacy_model_config_archive')",
          )
          .get() as { cnt: number }
      ).cnt;
      expect(archiveCount).toBe(2);

      // Old backup without a model_config key restores settings but leaves current models untouched.
      await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify(payloadFor('backup-model-b')),
      });
      expect(ctx.gateway.getCatalog().balanced?.[0]?.modelId).toBe('backup-model-b');
      const oldBackupRestore = await ctx.app.request('/api/backup/restore', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          format: 'json',
          data: { theme_id: 'cotton-paper' },
          scopes: ['settings'],
        }),
      });
      expect(oldBackupRestore.status).toBe(200);
      const afterOldBackup = (await (
        await ctx.app.request('/api/models/config', { headers: ctx.headers })
      ).json()) as {
        providers_v2: { providers: Array<{ models: Array<{ modelId: string }> }> };
      };
      expect(afterOldBackup.providers_v2.providers[0]?.models[0]?.modelId).toBe('backup-model-b');
      expect(ctx.gateway.getCatalog().balanced?.[0]?.modelId).toBe('backup-model-b');
    } finally {
      ctx.cleanup();
    }
  });

  it('rejects backups with invalid or private-target model_config before mutating state', async () => {
    const ctx = setupLiveHarness();
    try {
      const baseModelConfig = {
        version: 2,
        providers: [
          {
            id: 'prv_keep',
            name: 'Keep',
            providerKind: 'openai_compatible',
            apiProtocol: 'openai_chat',
            baseUrl: 'https://example.com/v1',
            credentialHandle: 'cred://backup_keep',
            enabled: true,
            models: [
              {
                id: 'mdl_keep',
                modelId: 'keep-model',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: {
          primaryModelRef: 'prv_keep:mdl_keep',
          dialogue: 'prv_keep:mdl_keep',
        },
      };
      const saveKeep = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({ providers_v2: baseModelConfig }),
      });
      expect(saveKeep.status).toBe(200);

      const zipWithModelConfig = (modelConfig: unknown) => {
        const snapshot = {
          settings: {
            theme_id: 'cotton-paper',
            ui_prefs: null,
            character: {},
            approval_policy: null,
            model_config: modelConfig,
          },
        };
        return createZipArchive([
          { path: 'snapshot.json', data: JSON.stringify(snapshot) },
        ]).toString('base64');
      };

      const invalidRes = await ctx.app.request('/api/backup/restore', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          format: 'zip',
          zip_b64: zipWithModelConfig({ version: 2, providers: 'nope' }),
          scopes: ['settings'],
        }),
      });
      expect(invalidRes.status).toBe(400);
      const invalidBody = (await invalidRes.json()) as { error?: { message?: string } };
      expect(invalidBody.error?.message).toContain('invalid model_config');

      const ssrfConfig = {
        ...baseModelConfig,
        providers: [
          {
            ...baseModelConfig.providers[0]!,
            id: 'prv_ssrf_restore',
            baseUrl: 'http://169.254.169.254/latest/meta-data',
          },
        ],
      };
      const ssrfRes = await ctx.app.request('/api/backup/restore', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          format: 'zip',
          zip_b64: zipWithModelConfig(ssrfConfig),
          scopes: ['settings'],
        }),
      });
      expect(ssrfRes.status).toBe(403);
      expect(ctx.gateway.getCatalog().balanced?.[0]?.modelId).toBe('keep-model');
      expect(ctx.gateway.getProvidersV2Config().providers[0]?.id).toBe('prv_keep');
    } finally {
      ctx.cleanup();
    }
  });

  it('exposes live sandbox readiness diagnostics in /api/settings and /healthz', async () => {
    let status: SandboxRuntimeStatus = {
      configured: true,
      sandbox_ready: true,
      broker_status: 'ready',
      docker_ready: true,
      sandbox_image_present: true,
      degraded_reasons: [],
      package_profile: { enabled: false, registry_configured: false, cache_dir: null },
      last_checked_at: '2026-12-19T05:00:00.000Z',
    };
    const ctx = setupLiveHarness({ sandboxStatus: () => status });
    try {
      const settingsRes = await ctx.app.request('/api/settings', { headers: ctx.headers });
      expect(settingsRes.status).toBe(200);
      const settings = (await settingsRes.json()) as { runtime: SandboxRuntimeStatus };
      expect(settings.runtime).toEqual(status);
      const health = (await (await ctx.app.request('/healthz')).json()) as {
        sandbox_ready: boolean;
      };
      expect(health.sandbox_ready).toBe(true);

      status = {
        ...status,
        sandbox_ready: false,
        broker_status: 'degraded',
        sandbox_image_present: false,
        degraded_reasons: ['sandbox_image_missing'],
        last_checked_at: '2026-12-19T05:01:00.000Z',
      };
      const degradedSettings = (await (
        await ctx.app.request('/api/settings', { headers: ctx.headers })
      ).json()) as { runtime: SandboxRuntimeStatus };
      expect(degradedSettings.runtime.sandbox_ready).toBe(false);
      expect(degradedSettings.runtime.broker_status).toBe('degraded');
      expect(degradedSettings.runtime.degraded_reasons).toEqual(['sandbox_image_missing']);
      expect(
        ((await (await ctx.app.request('/healthz')).json()) as { sandbox_ready: boolean })
          .sandbox_ready,
      ).toBe(false);
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps public /healthz lightweight and exposes detailed ops metrics only on authenticated /api/system/health', async () => {
    const disk: DiskHealth = {
      usage_pct: 91.25,
      warn_pct: 80,
      crit_pct: 90,
      state: 'crit',
    };
    const litestream: LitestreamHealth = { configured: true, lag_sec: 4.5 };
    const ctx = setupLiveHarness({
      diskHealth: () => disk,
      litestreamStatus: () => litestream,
      sandboxStatus: () => ({
        configured: true,
        sandbox_ready: true,
        broker_status: 'ready',
        docker_ready: true,
        sandbox_image_present: true,
        degraded_reasons: [],
        package_profile: { enabled: false, registry_configured: false, cache_dir: null },
        last_checked_at: '2026-12-19T06:00:00.000Z',
      }),
    });
    try {
      const healthRes = await ctx.app.request('/healthz');
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as Record<string, unknown>;
      expect(health).toMatchObject({
        ok: true,
        brain: 'ok',
        sandbox_ready: true,
        disk_state: 'crit',
        litestream_configured: true,
      });
      expect(health).not.toHaveProperty('disk_usage_pct');
      expect(health).not.toHaveProperty('litestream_lag_sec');
      expect(health).not.toHaveProperty('disk');

      const unauth = await ctx.app.request('/api/system/health');
      expect(unauth.status).toBe(401);

      const opsRes = await ctx.app.request('/api/system/health', { headers: ctx.headers });
      expect(opsRes.status).toBe(200);
      const ops = (await opsRes.json()) as Record<string, unknown>;
      expect(ops).toMatchObject({
        ok: true,
        brain: 'ok',
        journal_mode: 'memory',
        active_runs: 0,
        disk,
        litestream,
        sandbox_ready: true,
        model_config: { ok: true, error_code: null },
      });
      expect(ops.sqlite).toMatchObject({
        database_bytes: expect.any(Number),
        wal_bytes: expect.any(Number),
      });
      expect(JSON.stringify(ops)).not.toContain('cred://');
    } finally {
      ctx.cleanup();
    }
  });

  it('surfaces corrupt llm_providers_v2 explicitly on model config and authenticated health without legacy fallback', async () => {
    const ctx = setupLiveHarness();
    try {
      ctx.db
        .prepare(
          `INSERT OR REPLACE INTO system_meta (key, value, updated_at)
           VALUES ('llm_providers_v2', '{corrupt-model-config-secret', ?)`,
        )
        .run(new Date().toISOString());
      ctx.gateway.reloadModelConfig();
      expect(ctx.gateway.getModelConfigError()?.code).toBe('ERR_MODEL_CONFIG_CORRUPT');

      const cfgRes = await ctx.app.request('/api/models/config', { headers: ctx.headers });
      expect(cfgRes.status).toBe(500);
      const cfgBody = (await cfgRes.json()) as { error?: { code?: string; message?: string } };
      expect(cfgBody.error?.code).toBe('ERR_MODEL_CONFIG_CORRUPT');
      expect(cfgBody.error?.message ?? '').toMatch(/restore/i);
      expect(JSON.stringify(cfgBody)).not.toContain('corrupt-model-config-secret');

      const healthRes = await ctx.app.request('/api/system/health', { headers: ctx.headers });
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      expect(healthBody['model_config']).toEqual({
        ok: false,
        error_code: 'ERR_MODEL_CONFIG_CORRUPT',
      });
      const healthText = JSON.stringify(healthBody);
      expect(healthText).not.toContain('corrupt-model-config-secret');
    } finally {
      ctx.cleanup();
    }
  });
});
