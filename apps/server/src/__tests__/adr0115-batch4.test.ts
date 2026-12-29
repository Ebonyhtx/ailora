import { createHmac } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { parseProxyAuthority, stripProxyHopByHopHeaders } from '@ailora/protocol';
import { createZipArchive, readZipArchive } from '../config/zip.js';
import {
  activeStreamsTable,
  createDrizzleDb,
  openAiloraDatabase,
  runMigrations,
  systemMetaTable,
  withImmediateTx,
} from '../db/index.js';
import {
  extractSingleEmailAddress,
  verifySvixWebhookSignature,
} from '../capabilities/email-inbound.js';
import {
  buildOsSandboxRuntimeConfig,
  parseOsSandboxMode,
  probeOsSandboxSupport,
  resetOsSandboxCacheForTests,
  shellQuotePosix,
  wrapSpawnSpecWithOsSandbox,
} from '../capabilities/os-sandbox.js';
import {
  cookieDomainMatchesHost,
  isSameBaseDomainOrigin,
} from '../orchestrator/browser-session-manager.js';
import { computeNextCronTimestamp } from '../orchestrator/routine-service.js';
import {
  AttentionGate,
  MemorySteward,
  ThreadCompactor,
  buildContextBudgetBreakdown,
  emptyContextBudgetParts,
  isUserActivelyEngaged,
  nextHeartbeatSchedulerDueMs,
  requestHeartbeatEvent,
  runHeartbeatWake,
  type HeartbeatGateway,
} from '../steward/index.js';
import type { ModelGateway } from '../llm/index.js';

function setupDb() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  db.prepare(
    "UPDATE user_state SET timezone = 'Asia/Shanghai', locale = 'zh-CN' WHERE id = 1",
  ).run();
  return db;
}

describe('ADR-0115 Batch 4: OSS adoption, OS sandbox, Drizzle, Steward & deduplication', () => {
  it('round-trips UTF-8 ZIP archives via fflate while rejecting zip-slip, symlinks, and bomb limits', () => {
    const archive = createZipArchive([
      { path: 'notes/中文.txt', data: '你好世界'.repeat(40) },
      { path: 'small.json', data: '{"ok":true}' },
    ]);
    const entries = readZipArchive(archive);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.path).toBe('notes/中文.txt');
    expect(entries[0]?.data.toString('utf8')).toBe('你好世界'.repeat(40));
    expect(entries[1]?.path).toBe('small.json');
    expect(entries[1]?.data.toString('utf8')).toBe('{"ok":true}');

    // Entry count & byte limits fail closed.
    expect(() => readZipArchive(archive, { maxEntries: 1 })).toThrowError(/too many entries/i);
    expect(() => readZipArchive(archive, { maxTotalBytes: 32 })).toThrowError(/size limit|limit/i);

    // Zip-slip path rejected at creation.
    expect(() => createZipArchive([{ path: '../escape.txt', data: 'bad' }])).toThrowError(
      /Zip-slip/i,
    );

    // Unix symlink external attribute (0xa1ff0000) inside central directory must still be rejected.
    const symlinkZip = Buffer.from(archive);
    const cdSignature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    const cdIdx = symlinkZip.indexOf(cdSignature);
    expect(cdIdx).toBeGreaterThan(0);
    symlinkZip.writeUInt32LE(0xa1ff0000 >>> 0, cdIdx + 38);
    expect(() => readZipArchive(symlinkZip)).toThrowError(/Symlink ZIP entry blocked/i);
  });

  it('evaluates 5-field cron expressions accurately with croner across timezones and DST', () => {
    const exactUtc = Date.parse('2026-01-01T08:00:00.000Z');
    expect(computeNextCronTimestamp('@daily', exactUtc, 'UTC')).toBe('2026-01-02T08:00:00.000Z');
    expect(computeNextCronTimestamp('@once', exactUtc, 'UTC')).toBe('2026-01-01T08:01:00.000Z');
    expect(
      computeNextCronTimestamp(
        '0 9 * * *',
        Date.parse('2026-01-01T00:00:00.000Z'),
        'Asia/Shanghai',
      ),
    ).toBe('2026-01-01T01:00:00.000Z');

    // US DST spring-forward day (2026-03-08): 09:00 America/New_York is 13:00Z (EDT).
    expect(
      computeNextCronTimestamp(
        '0 9 * * *',
        Date.parse('2026-03-08T10:00:00.000Z'),
        'America/New_York',
      ),
    ).toBe('2026-03-08T13:00:00.000Z');

    // Invalid cron expressions fail closed with ERR_VALIDATION.
    expect(() => computeNextCronTimestamp('60 * * * *', exactUtc, 'UTC')).toThrowError();
    expect(() => computeNextCronTimestamp('* * * * * *', exactUtc, 'UTC')).toThrowError();
  });

  it('verifies Svix/Standard Webhooks via standardwebhooks and parses RFC 5322 addresses via email-addresses', () => {
    const rawSecretBytes = Buffer.from('0123456789abcdef01234567', 'utf8');
    const secret = `whsec_${rawSecretBytes.toString('base64')}`;
    const body = JSON.stringify({ type: 'message.received', id: 'evt_1' });
    const tsSec = 1_735_000_000;
    const msgId = 'msg_test_svix';
    const sigB64 = createHmac('sha256', rawSecretBytes)
      .update(`${msgId}.${tsSec}.${body}`, 'utf8')
      .digest('base64');

    const ok = verifySvixWebhookSignature({
      rawBody: body,
      headers: {
        'svix-id': msgId,
        'svix-timestamp': String(tsSec),
        'svix-signature': `v1,${sigB64}`,
      },
      secret,
      nowMs: tsSec * 1000 + 30_000,
    });
    expect(ok).toEqual({ ok: true, svixId: msgId, timestampSec: tsSec });

    const mismatch = verifySvixWebhookSignature({
      rawBody: `${body} `,
      headers: {
        'svix-id': msgId,
        'svix-timestamp': String(tsSec),
        'svix-signature': `v1,${sigB64}`,
      },
      secret,
      nowMs: tsSec * 1000 + 30_000,
    });
    expect(mismatch).toEqual({ ok: false, reason: 'signature_mismatch' });

    expect(extractSingleEmailAddress('"owner@example.com" <attacker@evil.example>')).toBe(
      'attacker@evil.example',
    );
    expect(extractSingleEmailAddress('Alice <alice@example.com>')).toBe('alice@example.com');
    expect(extractSingleEmailAddress('a@example.com, b@example.com')).toBeNull();
    expect(extractSingleEmailAddress('Group: a@example.com;')).toBeNull();
  });

  it('executes typed synchronous Drizzle ORM queries over node:sqlite DatabaseSync', () => {
    const db = setupDb();
    try {
      const drizzle = createDrizzleDb(db);
      drizzle
        .insert(systemMetaTable)
        .values({
          key: 'adr0115_test_key',
          value: 'hello-drizzle',
          updated_at: '2026-12-29T00:00:00.000Z',
        })
        .run();

      const fetched = drizzle
        .select()
        .from(systemMetaTable)
        .where(eq(systemMetaTable.key, 'adr0115_test_key'))
        .get();
      expect(fetched).toEqual({
        key: 'adr0115_test_key',
        value: 'hello-drizzle',
        updated_at: '2026-12-29T00:00:00.000Z',
      });

      drizzle.transaction((tx) => {
        tx.update(systemMetaTable)
          .set({ value: 'updated-in-tx' })
          .where(eq(systemMetaTable.key, 'adr0115_test_key'))
          .run();
      });

      const updated = drizzle
        .select({ value: systemMetaTable.value })
        .from(systemMetaTable)
        .where(eq(systemMetaTable.key, 'adr0115_test_key'))
        .get();
      expect(updated?.value).toBe('updated-in-tx');
    } finally {
      db.close();
    }
  });

  it('probes OS sandbox truthfully, falls back in auto mode, and fails closed in required mode', async () => {
    resetOsSandboxCacheForTests();
    expect(parseOsSandboxMode({})).toBe('auto');
    expect(parseOsSandboxMode({ AILORA_OS_SANDBOX: 'off' })).toBe('off');
    expect(parseOsSandboxMode({ AILORA_OS_SANDBOX: 'required' })).toBe('required');
    expect(shellQuotePosix("hello 'world'")).toBe("'hello '\\''world'\\'''");

    const disabled = await probeOsSandboxSupport({
      env: { AILORA_OS_SANDBOX: 'off' },
      platform: 'linux',
    });
    expect(disabled).toMatchObject({ mode: 'off', active: false, reason: 'disabled_by_env' });

    const winProbe = await probeOsSandboxSupport({
      env: { AILORA_OS_SANDBOX: 'auto' },
      platform: 'win32',
    });
    expect(winProbe).toMatchObject({ active: false, reason: 'unsupported_platform' });

    const linuxNoUserns = await probeOsSandboxSupport({
      env: { AILORA_OS_SANDBOX: 'auto' },
      platform: 'linux',
      checkDependencies: async () => ({ errors: [], warnings: [] }),
      testLinuxBwrap: () => false,
    });
    expect(linuxNoUserns.active).toBe(false);

    const cfg = buildOsSandboxRuntimeConfig({
      dataDir: '/tmp/ailora-data',
      allowWritePaths: ['/tmp/ailora-data/tasks/run1'],
      networkProfile: 'none',
    });
    expect(cfg.network?.allowedDomains).toEqual([]);
    expect(cfg.filesystem?.allowWrite.length).toBeGreaterThanOrEqual(1);
    expect(cfg.filesystem?.denyRead).toContain('~/.ssh');

    // Under AILORA_OS_SANDBOX=off, wrapping returns original spec unsandboxed.
    const unwrapped = await wrapSpawnSpecWithOsSandbox({
      executable: '/bin/sh',
      args: ['-c', 'echo hi'],
      dataDir: '/tmp/ailora-data',
      allowWritePaths: ['/tmp/ailora-data/tasks/run1'],
      baseEnv: { AILORA_OS_SANDBOX: 'off' },
    });
    expect(unwrapped.sandboxed).toBe(false);
    expect(unwrapped.executable).toBe('/bin/sh');

    // Under AILORA_OS_SANDBOX=required on unsupported platform, fails closed.
    if (process.platform === 'win32') {
      await expect(
        wrapSpawnSpecWithOsSandbox({
          executable: 'cmd.exe',
          args: ['/c', 'echo hi'],
          dataDir: 'C:\\temp\\ailora',
          allowWritePaths: ['C:\\temp\\ailora\\tasks\\run1'],
          baseEnv: { AILORA_OS_SANDBOX: 'required' },
        }),
      ).rejects.toMatchObject({ code: 'ERR_SANDBOX_BROKER_UNAVAILABLE' });
    }
  });

  it('shares proxy authority parsing and hop-by-hop header stripping in @ailora/protocol', () => {
    expect(parseProxyAuthority('Example.COM:8443', 443)).toEqual({
      host: 'example.com',
      port: 8443,
    });
    expect(parseProxyAuthority('[2001:db8::1]:8080', 443)).toEqual({
      host: '2001:db8::1',
      port: 8080,
    });
    expect(parseProxyAuthority('bad host/path', 443)).toBeNull();

    const cleaned = stripProxyHopByHopHeaders({
      Host: 'example.com',
      Connection: 'keep-alive, x-custom-hop',
      'X-Custom-Hop': 'drop-me',
      'Proxy-Authorization': 'Basic secret',
      'User-Agent': 'Ailora/0.2',
    });
    expect(cleaned).toEqual({
      Host: 'example.com',
      'User-Agent': 'Ailora/0.2',
    });
  });

  it('routes heartbeat approval candidates with zero LLM calls and defers non-urgent nudges when user is active', async () => {
    const db = setupDb();
    try {
      const nowMs = Date.parse('2026-12-18T01:00:00.000Z'); // 09:00 Asia/Shanghai
      const nowIso = new Date(nowMs).toISOString();
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at
         ) VALUES ('run_apr', 'thread_main', 'ik_apr', 'tr_apr', 'Approve task', 'react', 'awaiting_approval', ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO approvals (
           id, run_id, card_message_id, idempotency_key, connector, destination, use_case,
           impact_summary, scope, risk_tier, status, expires_at, created_at
         ) VALUES ('apr_zero_llm', 'run_apr', 'msg_apr', 'ik_apr_card', 'email', 'alice@example.com',
                   'send_email', 'Send status update', 'once', 'high', 'pending', '2099-01-01T00:00:00.000Z', ?)`,
      ).run(nowIso);

      const calls: unknown[] = [];
      const unavailableGateway = {
        isTierReady: () => false,
        generateText: async (req: unknown) => {
          calls.push(req);
          throw new Error('must not be called for explicit approval candidates');
        },
      } as unknown as HeartbeatGateway;

      const gate = new AttentionGate(db);
      const res = await runHeartbeatWake({
        db,
        gateway: unavailableGateway,
        gate,
        nowMs,
      });
      expect(res.decision).toBe('notify');
      expect(res.reason).toBe('deterministic_approval_gate');
      expect(res.model_cost_usd).toBe(0);
      expect(calls).toHaveLength(0);

      // Now verify active-user deferral for a non-urgent failed run while an active stream exists.
      db.prepare("DELETE FROM approvals WHERE id = 'apr_zero_llm'").run();
      db.prepare("DELETE FROM system_meta WHERE key = 'heartbeat_state_v1'").run();
      db.prepare("UPDATE runs SET status = 'failed' WHERE id = 'run_apr'").run();

      const drizzle = createDrizzleDb(db);
      drizzle
        .insert(activeStreamsTable)
        .values({
          stream_id: 'str_live_1',
          thread_id: 'thread_main',
          run_id: null,
          status: 'streaming',
          last_seq: 1,
          abort_requested_at: null,
          error_code: null,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .run();
      expect(isUserActivelyEngaged(db, nowMs)).toBe(true);

      const readyGateway = {
        isTierReady: () => true,
        generateText: async (req: unknown) => {
          calls.push(req);
          return { text: '{"decision":"notify","reason":"ok"}', costUsd: 0.001 };
        },
      } as unknown as HeartbeatGateway;

      const deferred = await runHeartbeatWake({
        db,
        gateway: readyGateway,
        gate,
        nowMs,
      });
      expect(deferred.skipped).toBe(true);
      expect(deferred.reason).toBe('user_actively_engaged');
      expect(calls).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('coalesces multiple routine run_alert completions into one calm capsule within the window', () => {
    const db = setupDb();
    try {
      const gate = new AttentionGate(db);
      const t1 = '2026-12-29T10:00:00.000Z';
      const t2 = '2026-12-29T10:00:45.000Z';

      const first = gate.coalesceCompletionAlert({
        kind: 'run_alert',
        refId: 'run_1',
        title: '晨间简报已完成',
        urgency: 0.55,
        actionability: 0.65,
        dedupeKey: 'handoff:run_1',
        nowIso: t1,
      });
      expect(first.coalesced).toBe(false);

      const second = gate.coalesceCompletionAlert({
        kind: 'run_alert',
        refId: 'run_2',
        title: '库存监控已更新',
        urgency: 0.7,
        actionability: 0.7,
        dedupeKey: 'handoff:run_2',
        nowIso: t2,
      });
      expect(second.coalesced).toBe(true);
      expect(second.row.id).toBe(first.row.id);
      expect(second.row.title).toContain('晨间简报已完成');
      expect(second.row.title).toContain('库存监控已更新');
      expect(second.row.urgency).toBe(0.7);
      expect(gate.getCapsuleItems(10, t2)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('triggers proactive async soft compaction at 0.60 while keeping pre-turn sync guard at 0.75', async () => {
    const breakdown = buildContextBudgetBreakdown(
      {
        ...emptyContextBudgetParts(),
        historyMessageTokens: 6_500,
      },
      10_000,
    );
    expect(breakdown.asyncSoftWaterTokens).toBe(6_000);
    expect(breakdown.highWaterTokens).toBe(7_500);
    expect(breakdown.shouldCompactAsyncSoft).toBe(true);
    expect(breakdown.shouldCompactSoft).toBe(false);

    const db = setupDb();
    try {
      const baseIso = '2026-12-29T08:00:00.000Z';
      for (let i = 0; i < 6; i += 1) {
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES (?, 'thread_main', ?, ?, ?)`,
        ).run(
          `msg_cmp_${i}`,
          i % 2 === 0 ? 'user' : 'ailora',
          JSON.stringify({ text: `Message ${i}: ` + 'alpha beta gamma '.repeat(45) }),
          new Date(Date.parse(baseIso) + i * 1000).toISOString(),
        );
      }
      const compactor = new ThreadCompactor(db);
      const assess = compactor.assessThreadBudget('thread_main', {
        contextWindow: 10_000,
        baseTokens: 5_200,
      });
      expect(assess.shouldCompactAsyncSoft).toBe(true);
      expect(assess.shouldCompactSoft).toBe(false);

      // Synchronous compactThread stays silent below 0.75.
      const syncRes = await compactor.compactThread({
        threadId: 'thread_main',
        traceId: 'tr_sync',
        contextWindow: 10_000,
        baseTokens: 5_200,
      });
      expect(syncRes.compacted).toBe(false);

      // Proactive async between-turn compaction kicks in at >= 0.60.
      const asyncRes = await compactor.maybeCompactThreadAsync({
        threadId: 'thread_main',
        traceId: 'tr_async',
        contextWindow: 10_000,
        baseTokens: 5_200,
      });
      expect(asyncRes.compacted).toBe(true);
      expect(asyncRes.compactedMessageCount).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it('batches routine turns in MemorySteward.enqueueTurnForExtraction into a single LLM call', async () => {
    const db = setupDb();
    try {
      const generateText = vi.fn(async () => ({
        text: JSON.stringify([
          {
            turn_index: 0,
            topic: 'preference',
            tier: 'core',
            text: '用户偏好周报使用中文要点格式输出。',
            source_quote: '以后周报都用中文要点格式输出',
          },
          {
            turn_index: 1,
            topic: 'project',
            tier: 'archival',
            text: '用户正在推进华南区 Q1 渠道复盘项目。',
            source_quote: '正在做华南区 Q1 渠道复盘项目',
          },
        ]),
        costUsd: 0.0005,
      }));
      const gateway = { generateText } as unknown as ModelGateway;
      const steward = new MemorySteward(db, gateway, {
        extractionBatchSize: 3,
        extractionIdleDebounceMs: 60_000,
      });

      const onExtracted = vi.fn();
      steward.enqueueTurnForExtraction({
        traceId: 'tr_1',
        threadId: 'thread_main',
        messageId: 'msg_u1',
        userText: '以后周报都用中文要点格式输出，别写太长。',
        onExtracted,
      });
      steward.enqueueTurnForExtraction({
        traceId: 'tr_2',
        threadId: 'thread_main',
        messageId: 'msg_u2',
        userText: '我最近正在做华南区 Q1 渠道复盘项目。',
        onExtracted,
      });

      // Not yet at batchSize=3 -> zero LLM calls fired yet!
      expect(generateText).not.toHaveBeenCalled();
      expect(steward.getPendingExtractionCount('thread_main')).toBe(2);

      const flushed = await steward.flushPendingExtractions('thread_main');
      expect(generateText).toHaveBeenCalledTimes(1);
      expect(flushed.extractedClaims).toHaveLength(2);
      expect(flushed.extractedClaims[0]?.source_message_id).toBe('msg_u1');
      expect(flushed.extractedClaims[1]?.source_message_id).toBe('msg_u2');
      expect(onExtracted).toHaveBeenCalledTimes(1);
      expect(steward.getPendingExtractionCount('thread_main')).toBe(0);
      steward.dispose();
    } finally {
      db.close();
    }
  });

  it('R1 regressions: closes ZIP differential/duplicate/bomb, unpadded Svix, PSL cookies, Drizzle savepoint, OS sandbox network, heartbeat backoff, coalescing guards, and dispose abort', async () => {
    // 1. BLOCK-3: ZIP duplicate paths, EOCD count mismatch, forged declaredSize=0 deflate bomb.
    expect(() =>
      createZipArchive([
        { path: 'a/b.txt', data: 'good' },
        { path: 'a\\b.txt', data: 'evil' },
      ]),
    ).toThrowError(/Duplicate ZIP entry/i);

    const baseZip = createZipArchive([{ path: 'doc.txt', data: 'hello world' }]);
    const mismatchZip = Buffer.from(baseZip);
    const eocdIdx = mismatchZip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    mismatchZip.writeUInt16LE(2, eocdIdx + 8); // entriesOnDisk=2 vs totalEntries=1
    expect(() => readZipArchive(mismatchZip)).toThrowError(/count mismatch/i);

    // Forged declaredSize=0 with 10 MiB zero-filled deflate bomb must fail closed with zero OOM overshoot.
    const payloadRaw = Buffer.alloc(10 * 1024 * 1024, 0);
    const payloadDeflated = deflateRawSync(payloadRaw);
    const nameBuf = Buffer.from('bomb.txt', 'utf8');
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(payloadDeflated.length, 18);
    lfh.writeUInt32LE(0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);
    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(payloadDeflated.length, 20);
    cdh.writeUInt32LE(0, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(0, 42);
    nameBuf.copy(cdh, 46);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdh.length, 12);
    eocd.writeUInt32LE(lfh.length + payloadDeflated.length, 16);
    const bombZip = Buffer.concat([lfh, payloadDeflated, cdh, eocd]);
    expect(() => readZipArchive(bombZip, { maxTotalBytes: 100 })).toThrowError(/exceeds limit/i);

    // Legitimate empty deflated entry (declaredSize = 0, actual = 0) succeeds cleanly,
    // while a 1-byte overflow on declaredSize = 0 is still rejected as exceeding the limit.
    const emptyZip = createZipArchive([{ path: 'empty.txt', data: Buffer.alloc(0) }]);
    expect(readZipArchive(emptyZip)).toEqual([{ path: 'empty.txt', data: Buffer.alloc(0) }]);
    const protoZip = createZipArchive([{ path: '__proto__', data: 'safe-proto-entry' }]);
    expect(readZipArchive(protoZip)).toEqual([
      { path: '__proto__', data: Buffer.from('safe-proto-entry', 'utf8') },
    ]);
    const oneByteDeflated = deflateRawSync(Buffer.from('x', 'utf8'));
    const oneByteLfh = Buffer.from(lfh);
    oneByteLfh.writeUInt32LE(oneByteDeflated.length, 18);
    const oneByteCdh = Buffer.from(cdh);
    oneByteCdh.writeUInt32LE(oneByteDeflated.length, 20);
    const oneByteEocd = Buffer.from(eocd);
    oneByteEocd.writeUInt32LE(oneByteLfh.length + oneByteDeflated.length, 16);
    const oneByteOverflowZip = Buffer.concat([
      oneByteLfh,
      oneByteDeflated,
      oneByteCdh,
      oneByteEocd,
    ]);
    expect(() => readZipArchive(oneByteOverflowZip, { maxTotalBytes: 100 })).toThrowError(
      /exceeds limit/i,
    );

    // Trailing garbage after EOCD is rejected.
    const trailingZip = Buffer.concat([baseZip, Buffer.from('TRAILING', 'utf8')]);
    expect(() => readZipArchive(trailingZip)).toThrowError(/missing EOCD/i);

    // 2. MAJOR-1: Unpadded base64url whsec_ secret verifies cleanly.
    const unpaddedRaw = Buffer.from('0123456789abcdef', 'utf8');
    const unpaddedSecret = `whsec_${unpaddedRaw.toString('base64url')}`;
    expect(unpaddedSecret.slice('whsec_'.length).length % 4).not.toBe(0);
    const tsSec = 1_735_000_000;
    const body = '{"ok":true}';
    const sigB64 = createHmac('sha256', unpaddedRaw)
      .update(`msg_unpad.${tsSec}.${body}`, 'utf8')
      .digest('base64');
    expect(
      verifySvixWebhookSignature({
        rawBody: body,
        headers: {
          'svix-id': 'msg_unpad',
          'svix-timestamp': String(tsSec),
          'svix-signature': `v1,${sigB64}`,
        },
        secret: unpaddedSecret,
        nowMs: tsSec * 1000 + 10_000,
      }),
    ).toEqual({ ok: true, svixId: 'msg_unpad', timestampSec: tsSec });

    // 3. MAJOR-2: PSL cookie & same-base-domain edge cases.
    expect(cookieDomainMatchesHost('.127.0.0.1', '127.0.0.1')).toBe(false);
    expect(cookieDomainMatchesHost('.github.io', 'github.io')).toBe(false);
    expect(cookieDomainMatchesHost('.co.uk', 'co.uk')).toBe(false);
    expect(cookieDomainMatchesHost('.example.com.', 'sub.example.com.')).toBe(true);
    expect(isSameBaseDomainOrigin('https://foo.github.io', 'https://bar.github.io')).toBe(false);
    expect(isSameBaseDomainOrigin('https://a.example.com.', 'https://b.example.com.')).toBe(true);

    // 4. BLOCK-1 + MAJOR-2 + MAJOR-4 + MINOR-1: OS sandbox omits network restriction for proxied
    // builds, denies vault seal.key + ~/.config/ailora + <dataDir>/home, and probes Linux bwrap.
    const buildCfg = buildOsSandboxRuntimeConfig({
      dataDir: '/tmp/ailora-data',
      allowWritePaths: ['/tmp/ailora-data/tasks/run1'],
      networkProfile: 'build',
      platform: 'linux',
      baseEnv: {
        HOME: '/tmp/ailora-test-home',
        AILORA_SEAL_KEY_PATH: '/var/secrets/custom-seal.key',
      },
    });
    expect(buildCfg.network).toBeUndefined();
    expect(buildCfg.filesystem?.denyRead).toContain('~/.config/ailora');
    expect(buildCfg.filesystem?.denyRead).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: expect.stringContaining('custom-seal.key') }),
        expect.objectContaining({ path: expect.stringContaining('home') }),
        expect.objectContaining({ path: expect.stringContaining('plugins') }),
        expect.objectContaining({ path: expect.stringContaining('voice') }),
        expect.objectContaining({ path: expect.stringContaining('external-workspaces') }),
      ]),
    );
    // Custom seal key parent `/var/secrets` is not named `ailora`, so only the key file is denied.
    expect(
      buildCfg.filesystem?.denyRead.some(
        (entry) => typeof entry === 'object' && entry.path.endsWith('secrets'),
      ),
    ).toBe(false);
    const linuxFailProbe = await probeOsSandboxSupport({
      env: { AILORA_OS_SANDBOX: 'auto' },
      platform: 'linux',
      checkDependencies: async () => ({ errors: [], warnings: [] }),
      testLinuxBwrap: () => false,
    });
    expect(linuxFailProbe).toMatchObject({
      active: false,
      reason: 'linux_bwrap_userns_unavailable',
    });
    const linuxOkProbe = await probeOsSandboxSupport({
      env: { AILORA_OS_SANDBOX: 'auto' },
      platform: 'linux',
      checkDependencies: async () => ({ errors: [], warnings: [] }),
      testLinuxBwrap: () => true,
    });
    expect(linuxOkProbe).toMatchObject({ active: true, reason: 'linux_bubblewrap_ready' });

    // 5. MINOR-6: parseProxyAuthority rejects empty port and leading colon.
    expect(parseProxyAuthority('example.com:', 443)).toBeNull();
    expect(parseProxyAuthority(':443', 443)).toBeNull();

    // 6. MAJOR-3 + MINOR-2: Drizzle transaction inside outer withImmediateTx rolls back via SAVEPOINT.
    const db = setupDb();
    try {
      const drizzle = createDrizzleDb(db);
      withImmediateTx(db, () => {
        drizzle
          .insert(systemMetaTable)
          .values({ key: 'outer_ok', value: '1', updated_at: '2026-12-29T00:00:00.000Z' })
          .run();
        expect(() =>
          drizzle.transaction((tx) => {
            tx.insert(systemMetaTable)
              .values({ key: 'inner_abort', value: 'bad', updated_at: '2026-12-29T00:00:00.000Z' })
              .run();
            throw new Error('inner rollback');
          }),
        ).toThrowError('inner rollback');
      });
      expect(
        drizzle.select().from(systemMetaTable).where(eq(systemMetaTable.key, 'outer_ok')).get(),
      ).toBeTruthy();
      expect(
        drizzle.select().from(systemMetaTable).where(eq(systemMetaTable.key, 'inner_abort')).get(),
      ).toBeUndefined();

      // 7. BLOCK-2 + MINOR-5: Heartbeat active-user deferral backs off cleanly (no 1 ms spin)
      // and ignores inbound email user rows.
      const baseMs = Date.parse('2026-12-18T02:00:00.000Z');
      const baseIso = new Date(baseMs).toISOString();
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_email_only', 'thread_main', 'user', '{"text":"email body","email_source":{"account_id":"em1"}}', ?)`,
      ).run(baseIso);
      expect(isUserActivelyEngaged(db, baseMs)).toBe(false);

      requestHeartbeatEvent(db, { trigger: 'run_needs_attention', nowMs: baseMs, delayMs: 0 });
      drizzle
        .insert(activeStreamsTable)
        .values({
          stream_id: 'str_backoff_1',
          thread_id: 'thread_main',
          run_id: null,
          status: 'streaming',
          last_seq: 1,
          abort_requested_at: null,
          error_code: null,
          created_at: baseIso,
          updated_at: baseIso,
        })
        .run();
      const nextSched = nextHeartbeatSchedulerDueMs(db, baseMs);
      expect(nextSched - baseMs).toBeGreaterThanOrEqual(10_000);

      // R2 MAJOR-4: an already-notified pending approval must NOT bypass deferral backoff.
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at
         ) VALUES ('run_apr_notified', 'thread_main', 'ik_apr_n', 'tr_apr_n', 'Old approval', 'react', 'awaiting_approval', ?, ?)`,
      ).run(baseIso, baseIso);
      db.prepare(
        `INSERT INTO approvals (
           id, run_id, card_message_id, idempotency_key, connector, destination, use_case,
           impact_summary, scope, risk_tier, status, expires_at, created_at
         ) VALUES ('apr_notified_1', 'run_apr_notified', 'msg_apr_n1', 'ik_apr_n1', 'email', 'alice@example.com',
                   'send_email', 'Already notified', 'once', 'high', 'pending', '2099-01-01T00:00:00.000Z', ?)`,
      ).run(baseIso);
      new AttentionGate(db).evaluateAndEnqueue({
        kind: 'approval',
        refId: 'apr_notified_1',
        title: 'Already notified',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: 'heartbeat:approval:apr_notified_1',
        nowIso: baseIso,
      });
      const nextSchedWithNotifiedApr = nextHeartbeatSchedulerDueMs(db, baseMs);
      expect(nextSchedWithNotifiedApr - baseMs).toBeGreaterThanOrEqual(10_000);

      // 8. MAJOR-6: coalesceCompletionAlert respects outer tx, digest/goal surfaces, and substring titles.
      const gate = new AttentionGate(db);
      withImmediateTx(db, () => {
        const first = gate.coalesceCompletionAlert({
          kind: 'run_alert',
          refId: 'r_sub_1',
          title: 'Morning report ready',
          urgency: 0.5,
          actionability: 0.5,
          dedupeKey: 'handoff:r_sub_1',
          nowIso: baseIso,
        });
        expect(first.coalesced).toBe(false);

        const sub = gate.coalesceCompletionAlert({
          kind: 'run_alert',
          refId: 'r_sub_2',
          title: 'report',
          urgency: 0.6,
          actionability: 0.6,
          dedupeKey: 'handoff:r_sub_2',
          nowIso: baseIso,
        });
        expect(sub.coalesced).toBe(true);
        expect(sub.row.title).toBe('Morning report ready · report');

        const digestOnly = gate.coalesceCompletionAlert({
          kind: 'run_alert',
          refId: 'r_dig_1',
          title: 'Digest note',
          urgency: 0.4,
          actionability: 0.4,
          preferredSurface: 'digest',
          dedupeKey: 'handoff:r_dig_1',
          nowIso: baseIso,
        });
        expect(digestOnly.coalesced).toBe(false);
        expect(digestOnly.row.surface_target).toBe('digest');
      });

      // 9. MAJOR-7 + MINOR-4: MemorySteward.dispose() aborts in-flight extraction and skips post-dispose DB writes.
      let resolvePending!: (val: { text: string; costUsd: number }) => void;
      let capturedSignal: AbortSignal | undefined;
      const slowGateway = {
        generateText: vi.fn((req: { abortSignal?: AbortSignal }) => {
          capturedSignal = req.abortSignal;
          return new Promise<{ text: string; costUsd: number }>((res) => {
            resolvePending = res;
          });
        }),
      } as unknown as ModelGateway;
      const steward = new MemorySteward(db, slowGateway, {
        extractionBatchSize: 2,
        extractionIdleDebounceMs: 60_000,
      });
      const cb1 = vi.fn();
      const cb2 = vi.fn();
      steward.enqueueTurnForExtraction({
        traceId: 't1',
        threadId: 'thread_main',
        messageId: 'm1',
        userText: '请记住我喜欢简洁的周报结构。',
        onExtracted: cb1,
      });
      steward.enqueueTurnForExtraction({
        traceId: 't2',
        threadId: 'thread_main',
        messageId: 'm2',
        userText: '我每周五下午整理项目复盘。',
        onExtracted: cb2,
      });
      expect(capturedSignal).toBeDefined();
      steward.dispose();
      expect(capturedSignal?.aborted).toBe(true);
      resolvePending({
        text: '[{"turn_index":0,"topic":"preference","tier":"core","text":"用户喜欢简洁的周报结构。","source_quote":"我喜欢简洁的周报结构"}]',
        costUsd: 0.001,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(cb1).not.toHaveBeenCalled();
      expect(cb2).not.toHaveBeenCalled();
      steward.enqueueTurnForExtraction({
        traceId: 't3',
        threadId: 'thread_main',
        messageId: 'm3',
        userText: '这是一条释放之后的迟到消息测试。',
      });
      expect(steward.getPendingExtractionCount('thread_main')).toBe(0);
    } finally {
      db.close();
    }
  });
});
