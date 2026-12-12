import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  DualModeTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  BuiltInRunWorker,
  RunStore,
  extractCleanBoardHtml,
  sanitizeBoardHtml,
} from '../orchestrator/index.js';
import {
  AttentionTriageEngine,
  IdentityAndMarkdownProjector,
  MemorySteward,
  applyCustomAvatarPack,
  sanitizeAvatarSvg,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function setupLiveHarness(options: { unlockVaultInitially?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-live-'));
  const vaultPath = join(dir, 'vault.enc');
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);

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
        doGenerate: async () => ({
          content: [{ type: 'text', text: '## 晨间小记\n一切井然有序。' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 12, text: 12, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', id: '1', delta: '早安，' },
              { type: 'text-delta', id: '2', delta: '案头已经备好。' },
            ],
          }),
        }),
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
  const worker = new BuiltInRunWorker(db, runStore, gateway, () => wsHub.flushPendingEvents());
  const router = new DualModeTurnRouter(db, runStore, steward, gateway, wsHub);

  const { app } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate: new ApprovalGate(db),
    steward,
    projector: new IdentityAndMarkdownProjector(db, steward),
    triage: new AttentionTriageEngine(db),
    dataDir: dir,
    gateway,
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
    headers,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Live Workflows: Vault Credentials, Model Catalog, SOPs, Persona, Boards & Backup', () => {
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

      // SSRF defense rejects link-local metadata IP in custom catalog route
      const ssrfCatalogRes = await ctx.app.request('/api/models/catalog', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          catalog: {
            balanced: [
              {
                provider: 'openai_compatible',
                modelId: 'bad-ssrf',
                credentialHandle: 'cred://openai',
                baseUrl: 'http://169.254.169.254/latest/meta-data',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
              },
            ],
          },
        }),
      });
      expect(ssrfCatalogRes.status).toBe(403);

      // Valid local Ollama-compatible route with allowPrivateHost hot-swaps catalog cleanly (zero DNS dependency in CI)
      const validCatalogRes = await ctx.app.request('/api/models/catalog', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          catalog: {
            balanced: [
              {
                provider: 'openai_compatible',
                modelId: 'qwen-max-compatible',
                credentialHandle: 'cred://openai',
                baseUrl: 'http://127.0.0.1:11434/v1',
                allowPrivateHost: true,
                inputCostPer1M: 0.4,
                outputCostPer1M: 1.2,
              },
            ],
          },
        }),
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

      // 3. Board creation turn -> background Run -> pinned board & causal reply order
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
      expect(turnJson.kind).toBe('durable_run');
      expect(
        Date.parse(turnJson.replyMessage!.created_at) > Date.parse(turnJson.userMessage.created_at),
      ).toBe(true);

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
      const studioRes = await ctx.app.request('/api/models/studio', {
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

      const prefPatch = await ctx.app.request('/api/settings', {
        method: 'PATCH',
        headers: ctx.headers,
        body: JSON.stringify({
          timezone: 'Asia/Shanghai',
          font_scale: 'large',
          quiet_hours_start: '22:30',
          max_proactive_per_day: 6,
        }),
      });
      expect(prefPatch.status).toBe(200);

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
      expect(runDetail.steps.length).toBe(3);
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
          model_id: 'deepseek-chat',
          base_url: 'https://api.deepseek.com/v1',
        }),
      });
      expect(quickRes.status).toBe(200);
      const quickText = await quickRes.text();
      expect(quickText).not.toContain('sk-quick-setup-sealed-secret');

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
});
