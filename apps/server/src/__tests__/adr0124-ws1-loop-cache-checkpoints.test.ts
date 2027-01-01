import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import { tool, type ModelMessage, type ToolSet } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  IN_LOOP_INLINE_IMAGE_MAX_COUNT,
  IN_LOOP_INLINE_MEDIA_MAX_BYTES,
  MAIN_FIXED_PREFIX_TOKEN_BUDGET,
  MAX_ACTIVE_CRON_SUBAGENTS,
  MAX_ACTIVE_SUBAGENTS,
  MAX_PAUSED_SUBAGENTS_PER_THREAD,
  PAUSED_SUBAGENT_TTL_MS,
  READ_IMAGE_MAX_LONG_EDGE_PX,
  STAGNATION_CONSECUTIVE_ERROR_STEPS,
  STAGNATION_PERIOD2_MIN_CYCLES,
  SUBAGENT_MAX_RESUME_SEGMENTS,
  SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT,
  WsServerFrameSchema,
  type ModelModalCapabilities,
  type WsServerFrame,
} from '@ailora/protocol';
import {
  TEMPORARY_VISUAL_OBSERVATION_MARKER,
  assertPairedToolMessagesIntegrity,
  compactPairedModelMessages,
  estimateMaskableMessageTokens,
  type MaskableModelMessage,
  type TemporaryVisualObservationInput,
} from '../config/context-masking.js';
import { listAgentMessagesByRun } from '../db/agent-messages-store.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { listThreadInbox } from '../db/thread-inbox-store.js';
import {
  AILORA_SELF_KNOWLEDGE_CONTRACT,
  measureMainFixedPrefixTokens,
} from '../interaction/agent-core.js';
import { createConvergedSubagentTools } from '../interaction/tools/run-tools.js';
import { RealtimeWsHub } from '../interaction/ws-hub.js';
import { ModelGateway } from '../llm/index.js';
import {
  SubagentRuntime,
  type SubagentStatusNotification,
} from '../orchestrator/agent-loop-runtime.js';
import {
  countActiveSubagentsByLane,
  enforcePausedSubagentRetentionCap,
} from '../orchestrator/agent-roles.js';
import { RunStore } from '../orchestrator/checkpointer.js';
import { parseRunRecoveryState } from '../orchestrator/recovery.js';
import { runNightlyHousekeeping } from '../steward/housekeeping.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { runUnifiedAgentLoop } from '../worker/agent-loop.js';
import {
  estimateModelMessageTokens,
  measureInlineMediaFootprint,
} from '../worker/context-compaction.js';
import { decodePngPixels } from '../worker/lib/image.js';
import {
  createUnifiedReadTool,
  detectImageMagicFormat,
  executeUnifiedRead,
  parseImageHeaderDimensions,
  resizeImageForModelIngest,
} from '../worker/multimodal-read.js';
import { loadSubagentConversationV1 } from '../worker/worker-conversation.js';

type MockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

const MOCK_USAGE = {
  inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 15, text: 15, reasoning: 0 },
};

function toolCallResponse(toolName: string, input: unknown, id: string): MockResponse {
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
    usage: MOCK_USAGE,
    warnings: [],
  };
}

function textResponse(text: string): MockResponse {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: MOCK_USAGE,
    warnings: [],
  };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Creates a real, fully decodable 8-bit RGB PNG with deterministic stripe pixels. */
function makeValidPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    const r = (y * 7) & 0xff;
    const g = (y * 13) & 0xff;
    const b = 180;
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const idat = deflateSync(raw, { level: 1 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createScriptedGateway(
  db: DatabaseSync,
  vault: SealedVault,
  doGenerate: (options: unknown) => Promise<MockResponse>,
  options?: {
    readonly apiProtocol?:
      'openai_chat' | 'anthropic_messages' | 'google_genai' | 'openai_responses';
    readonly provider?: 'openai' | 'anthropic' | 'google' | 'openai_compatible';
  },
): ModelGateway {
  const provider = options?.provider ?? 'openai_compatible';
  const route = {
    provider,
    modelId: 'scripted-ws1-model',
    credentialHandle: 'cred://primary',
    baseUrl: provider === 'openai_compatible' ? 'https://127.0.0.1:19999/v1' : undefined,
    apiProtocol: options?.apiProtocol ?? 'openai_chat',
    inputCostPer1M: 0,
    outputCostPer1M: 0,
  };
  return new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [route],
      deep: [route],
      fast_cheap: [route],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: (opts) => doGenerate(opts as unknown),
      }),
  });
}

function createTestEnv(prefix = 'ailora-adr0124-ws1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const workspaceRoot = join(dir, 'workspace');
  const spillDir = join(workspaceRoot, '.scratch', 'tool-outputs');
  const mediaScratchDir = join(workspaceRoot, '.scratch', 'media');
  mkdirSync(spillDir, { recursive: true });
  mkdirSync(mediaScratchDir, { recursive: true });
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('adr0124-ws1-test-master-key');
  vault.setSecret('cred://primary', 'sk-adr0124-ws1-secret');
  const runStore = new RunStore(db);
  return {
    dir,
    workspaceRoot,
    spillDir,
    mediaScratchDir,
    db,
    vault,
    runStore,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// =============================================================================
// 1. Main Async-Return Pure-Contract Fix & Prefix Budget
// =============================================================================
describe('ADR-0124 WS1.1: Main async-return pure-contract fix & prefix budget', () => {
  it('returns async_auto_notify: true + factual note from spawn_subagent in both SubagentRuntime and DB fallback, and stays within MAIN_FIXED_PREFIX_TOKEN_BUDGET', async () => {
    const env = createTestEnv('ailora-ws1-async-');
    try {
      // Contract check in agent-core.ts
      expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('Direct vs Subagents:');
      expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('automatic inbox wakeup');
      expect(AILORA_SELF_KNOWLEDGE_CONTRACT).toContain('do not poll or wait in the same turn');

      // Fixed prefix budget still comfortably passes for both 19-tool and 20-tool surfaces
      const baseMeasure = measureMainFixedPrefixTokens({
        hasEnabledMcpServers: false,
        sandboxAvailable: true,
      });
      const mcpMeasure = measureMainFixedPrefixTokens({
        hasEnabledMcpServers: true,
        sandboxAvailable: true,
      });
      expect(baseMeasure.totalFixedPrefixTokens).toBeLessThanOrEqual(
        MAIN_FIXED_PREFIX_TOKEN_BUDGET,
      );
      expect(mcpMeasure.totalFixedPrefixTokens).toBeLessThanOrEqual(MAIN_FIXED_PREFIX_TOKEN_BUDGET);
      expect(baseMeasure.withinBudget).toBe(true);
      expect(mcpMeasure.withinBudget).toBe(true);

      // 1) DB-fallback spawn_subagent (run-tools.ts)
      const fallbackTools = createConvergedSubagentTools({
        db: env.db,
        dataDir: env.dir,
        runStore: env.runStore,
        threadId: 'thread_main',
        traceId: 'tr_fallback_spawn',
        flushEvents: () => {},
      } as never);
      const fallbackOut = (await (
        fallbackTools.spawn_subagent as unknown as {
          execute: (input: unknown, opts: unknown) => Promise<Record<string, unknown>>;
        }
      ).execute(
        {
          goal: 'Research topic asynchronously',
          template: 'research',
          name: 'async-fallback-check',
          context_mode: 'fresh',
          isolation: 'shared',
        },
        { toolCallId: 'tc_fb_spawn', messages: [] },
      )) as Record<string, unknown>;
      expect(fallbackOut['ok']).toBe(true);
      expect(fallbackOut['async_auto_notify']).toBe(true);
      expect(String(fallbackOut['note'] ?? '')).toContain('asynchronously');
      expect(String(fallbackOut['note'] ?? '')).toContain('thread_inbox');

      // 2) Production SubagentRuntime.spawnSubagent
      const gateway = createScriptedGateway(env.db, env.vault, async () =>
        textResponse('Quick finish'),
      );
      const runtime = new SubagentRuntime({
        db: env.db,
        runStore: env.runStore,
        gateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
      });
      const rtOut = await runtime.spawnSubagent(
        {
          goal: 'Run worker task asynchronously',
          template: 'worker',
          name: 'async-rt-check',
          context_mode: 'fresh',
          isolation: 'shared',
        },
        { threadId: 'thread_main', traceId: 'tr_rt_spawn' },
      );
      expect(rtOut.ok).toBe(true);
      expect(rtOut.async_auto_notify).toBe(true);
      expect(rtOut.note).toContain('asynchronously');
      expect(rtOut.note).toContain('thread_inbox');
      await runtime.waitForAllSubagents();
    } finally {
      env.cleanup();
    }
  });
});

// =============================================================================
// 2. Strict Append-Only In-Loop Prefix Cache, 1568px Ingest Resize & 2-Stage Compaction
// =============================================================================
describe('ADR-0124 WS1.3: Strict Append-Only prefix cache, 1568px ingest resize & two-stage batch compaction', () => {
  it('keeps messages[] 100% Append-Only across 8 consecutive tool + visual steps below thresholds (zero prefix mutation)', async () => {
    const env = createTestEnv('ailora-ws1-append-only-');
    try {
      const smallPng = makeValidPng(320, 240);
      writeFileSync(join(env.workspaceRoot, 'sample.png'), smallPng);

      const pendingVisuals: TemporaryVisualObservationInput[] = [];
      const readTool = createUnifiedReadTool({
        workspaceRoot: env.workspaceRoot,
        dataDir: env.dir,
        spillDir: env.spillDir,
        mediaScratchDir: env.mediaScratchDir,
        modelCapabilities: { vision: true, pdf: false, audio: false, video: false },
        apiProtocol: 'openai_chat',
        onPendingVisualObservation: (obs) => pendingVisuals.push(obs),
      });

      const capturedPrompts: unknown[][] = [];
      let callCount = 0;
      const gateway = createScriptedGateway(
        env.db,
        env.vault,
        async (rawOpts) => {
          callCount += 1;
          capturedPrompts.push(
            structuredClone((rawOpts as { prompt?: unknown[] }).prompt ?? []) as unknown[],
          );
          if (callCount === 1) {
            return toolCallResponse('read', { path: 'sample.png' }, 'tc_read_img');
          }
          if (callCount <= 8) {
            return toolCallResponse('work', { step: callCount }, `tc_work_${callCount}`);
          }
          return textResponse('All 8 steps completed with strict Append-Only prefix.');
        },
        { apiProtocol: 'openai_chat' },
      );

      const tools: ToolSet = {
        read: readTool,
        work: tool({
          description: 'Produce a moderately large tool output below threshold',
          inputSchema: z.object({ step: z.number() }),
          execute: async ({ step }) => ({
            ok: true,
            step,
            // ~2.4 KiB per step — well below 75% of 128k context window, yet large enough
            // that old unconditional maskModelTrajectoryObservations would have mutated step 1!
            payload: `step-${step}:${'A'.repeat(2_400)}`,
          }),
        }),
      };

      const res = await runUnifiedAgentLoop({
        role: 'main',
        traceId: 'tr_append_only',
        threadId: 'thread_main',
        gateway,
        apiProtocol: 'openai_chat',
        streaming: false,
        systemPrompt: 'Strict Append-Only verification.',
        initialMessages: [{ role: 'user', content: 'Inspect image and run 7 work steps.' }],
        tools,
        contextWindow: 128_000,
        consumePendingVisualObservations: () => pendingVisuals.splice(0, pendingVisuals.length),
      });

      expect(res.status).toBe('completed');
      expect(res.stepsCompleted).toBe(9);
      expect(res.compactedCount).toBe(0);
      expect(res.stage1MaskCompactions).toBe(0);
      expect(res.stage2PairedCompactions).toBe(0);
      expect(capturedPrompts).toHaveLength(9);

      // Core KV prompt-cache invariant: EVERY step k+1 starts with the EXACT byte-for-byte
      // serialized prefix of step k (ZERO retroactive masking or mutation below threshold!)
      for (let k = 0; k < capturedPrompts.length - 1; k += 1) {
        const prev = capturedPrompts[k]!;
        const nextPrefix = capturedPrompts[k + 1]!.slice(0, prev.length);
        expect(JSON.stringify(nextPrefix)).toBe(JSON.stringify(prev));
      }
      // Temporary visual observation from step 1 remains unmutated inside the same turn
      expect(JSON.stringify(capturedPrompts[8])).toContain(TEMPORARY_VISUAL_OBSERVATION_MARKER);
    } finally {
      env.cleanup();
    }
  });

  it('deterministically downscales >1568px images & contact sheets at ingest while leaving original disk/Collection files 100% untouched', async () => {
    const env = createTestEnv('ailora-ws1-resize-');
    try {
      const largePng = makeValidPng(2400, 1600);
      const largeDiskPath = join(env.workspaceRoot, 'hi-res.png');
      writeFileSync(largeDiskPath, largePng);
      const originalSha256 = createHash('sha256').update(largePng).digest('hex');

      // 1) Pure-Node fallback path (`disableFfmpeg: true`) deterministically produces 1568x1045 PNG
      const pureNodeResized = await resizeImageForModelIngest({
        buffer: largePng,
        format: 'png',
        mimeType: 'image/png',
        width: 2400,
        height: 1600,
        maxLongEdgePx: READ_IMAGE_MAX_LONG_EDGE_PX,
        disableFfmpeg: true,
      });
      expect(pureNodeResized.resized).toBe(true);
      expect(pureNodeResized.width).toBe(1568);
      expect(pureNodeResized.height).toBe(1045);
      expect(detectImageMagicFormat(pureNodeResized.bytes)).toBe('png');
      expect(parseImageHeaderDimensions(pureNodeResized.bytes, 'png')).toEqual({
        width: 1568,
        height: 1045,
      });
      const decodedBack = decodePngPixels(pureNodeResized.bytes);
      expect(decodedBack?.width).toBe(1568);
      expect(decodedBack?.height).toBe(1045);

      // 1b) Portrait image (>1568px tall) preserves portrait aspect ratio without stretching
      const portraitPng = makeValidPng(1600, 2400);
      const portraitResized = await resizeImageForModelIngest({
        buffer: portraitPng,
        format: 'png',
        mimeType: 'image/png',
        width: 1600,
        height: 2400,
        maxLongEdgePx: READ_IMAGE_MAX_LONG_EDGE_PX,
      });
      expect(portraitResized.resized).toBe(true);
      expect(portraitResized.height).toBe(1568);
      expect(portraitResized.width).toBeLessThanOrEqual(1050);
      expect(portraitResized.width).toBeGreaterThanOrEqual(1040);

      // 2) Already-small image (<= 1568px) is NOT re-encoded
      const smallPng = makeValidPng(800, 600);
      const smallRes = await resizeImageForModelIngest({
        buffer: smallPng,
        format: 'png',
        mimeType: 'image/png',
        width: 800,
        height: 600,
      });
      expect(smallRes.resized).toBe(false);
      expect(smallRes.bytes).toBe(smallPng);

      // 3) Full executeUnifiedRead on workspace image (native multimodal)
      const visionCaps: ModelModalCapabilities = {
        vision: true,
        pdf: false,
        audio: false,
        video: false,
      };
      const readNative = await executeUnifiedRead(
        { path: 'hi-res.png' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: visionCaps,
          apiProtocol: 'anthropic_messages',
        },
      );
      expect(readNative.ok).toBe(true);
      expect(readNative.width).toBe(2400);
      expect(readNative.height).toBe(1600);
      expect(readNative.resized_for_model).toBe(true);
      expect(readNative.encoded_width).toBe(1568);
      expect(readNative.encoded_height).toBe(1045);
      expect(readNative._nativeAttachment).toBeDefined();
      const attachedBuf = Buffer.from(readNative._nativeAttachment!.base64, 'base64');
      const attachedFmt = detectImageMagicFormat(attachedBuf)!;
      expect(attachedFmt).not.toBeNull();
      const attachedDims = parseImageHeaderDimensions(attachedBuf, attachedFmt);
      expect(Math.max(attachedDims.width ?? 0, attachedDims.height ?? 0)).toBeLessThanOrEqual(
        READ_IMAGE_MAX_LONG_EDGE_PX,
      );

      // Original file on disk MUST remain 100% bit-for-bit untouched!
      const afterDiskBytes = readFileSync(largeDiskPath);
      expect(createHash('sha256').update(afterDiskBytes).digest('hex')).toBe(originalSha256);
      expect(afterDiskBytes.byteLength).toBe(largePng.byteLength);

      // 4) Collection `library://` image resize leaves stored Collection file untouched too
      const libRel = 'library/orig-hi-res.png';
      mkdirSync(join(env.dir, 'library'), { recursive: true });
      writeFileSync(join(env.dir, libRel), largePng);
      const nowIso = new Date().toISOString();
      withImmediateTx(env.db, () => {
        env.db
          .prepare(
            `INSERT INTO library_items (id, title, artifact_kind, mime_type, bytes, storage_path, content_hash, deleted_at, created_at)
             VALUES ('lib_hires', 'Hi-Res Shot', 'media', 'image/png', ?, ?, ?, NULL, ?)`,
          )
          .run(largePng.byteLength, libRel, originalSha256, nowIso);
      });
      const queuedObs: TemporaryVisualObservationInput[] = [];
      const readLibChat = await executeUnifiedRead(
        { path: 'library://lib_hires' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          db: env.db,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: visionCaps,
          apiProtocol: 'openai_chat',
          onPendingVisualObservation: (obs) => queuedObs.push(obs),
        },
      );
      expect(readLibChat.ok).toBe(true);
      expect(readLibChat.resized_for_model).toBe(true);
      expect(queuedObs).toHaveLength(1);
      expect(queuedObs[0]!.width).toBe(1568);
      expect(queuedObs[0]!.height).toBe(1045);
      expect(
        createHash('sha256')
          .update(readFileSync(join(env.dir, libRel)))
          .digest('hex'),
      ).toBe(originalSha256);

      // 5) Oversized video contact sheet (>1568px tall) is also downscaled before model attachment
      writeFileSync(join(env.workspaceRoot, 'tall.mp4'), Buffer.from('ftypisom-tall'));
      const tallSheetPng = makeValidPng(640, 2200);
      const sheetAbs = join(env.mediaScratchDir, 'tall-sheet.png');
      writeFileSync(sheetAbs, tallSheetPng);
      const tallSheetSha = createHash('sha256').update(tallSheetPng).digest('hex');

      const readVid = await executeUnifiedRead(
        { path: 'tall.mp4' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: visionCaps,
          apiProtocol: 'anthropic_messages',
          ffprobeRunner: async () => ({
            ok: true,
            durationSec: 20,
            width: 640,
            height: 2200,
            hasAudio: false,
            hasVideo: true,
          }),
          ffmpegKeyframesRunner: async () => ({
            ok: true,
            contactSheetAbsPath: sheetAbs,
            contactSheetRelPath: '.scratch/media/tall-sheet.png',
            mimeType: 'image/png',
            bytes: tallSheetPng,
            frameCount: 6,
            width: 640,
            height: 2200,
          }),
        },
      );
      expect(readVid.ok).toBe(true);
      expect(readVid.resized_for_model).toBe(true);
      expect(readVid.encoded_height).toBe(READ_IMAGE_MAX_LONG_EDGE_PX);
      expect(readVid.encoded_width).toBeLessThanOrEqual(READ_IMAGE_MAX_LONG_EDGE_PX);
      // Saved scratch contact sheet on disk stays untouched
      expect(createHash('sha256').update(readFileSync(sheetAbs)).digest('hex')).toBe(tallSheetSha);
    } finally {
      env.cleanup();
    }
  });

  it('accurately measures inline media footprint (16 MiB / 32-image ceilings) and executes two-stage threshold batch compaction while preserving tool-call pairing & resuming Append-Only', async () => {
    const env = createTestEnv('ailora-ws1-compaction-');
    try {
      // 1) Verify native multimodal tool-result token estimation is unified across
      //    estimateModelMessageTokens & estimateMaskableMessageTokens (NEVER stringifies raw base64)
      const bigBase64 = Buffer.alloc(600 * 1024, 0x41).toString('base64');
      const nativeToolMsg: ModelMessage = {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'tc_native_1',
            toolName: 'read',
            output: {
              type: 'content',
              value: [
                { type: 'text', text: '{"ok":true,"modality":"image"}' },
                {
                  type: 'file',
                  mediaType: 'image/jpeg',
                  data: { type: 'data', data: bigBase64 },
                },
              ],
            },
          } as never,
        ],
      };
      const estimatedTok = estimateModelMessageTokens(nativeToolMsg);
      const maskableTok = estimateMaskableMessageTokens(
        nativeToolMsg as unknown as MaskableModelMessage,
      );
      expect(estimatedTok).toBe(maskableTok);
      expect(estimatedTok).toBeLessThan(2_000); // ~1,050 tokens, NOT >200,000!
      const footprint = measureInlineMediaFootprint([nativeToolMsg]);
      expect(footprint.imageCount).toBe(1);
      expect(footprint.totalBinaryBytes).toBeGreaterThanOrEqual(600 * 1024);

      // 1b) [Major-1] Stage-2 compactPairedModelMessages at 75% threshold MUST retain the
      //     latest-step 600KB base64 image/PDF tool-result (never mistakenly drop it!)
      const pdfBase64 = Buffer.alloc(600 * 1024, 0x42).toString('base64');
      const trajectoryWithLatestMedia: MaskableModelMessage[] = [
        {
          role: 'user',
          content: 'Analyze the older notes and then inspect the latest PDF & image.',
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'tc_old_1',
              toolName: 'read',
              input: { path: 'old1.md' },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'tc_old_1',
              toolName: 'read',
              output: { type: 'text', value: 'Old note 1: ' + 'X'.repeat(18_000) },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'tc_old_2',
              toolName: 'read',
              input: { path: 'old2.md' },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'tc_old_2',
              toolName: 'read',
              output: { type: 'text', value: 'Old note 2: ' + 'Y'.repeat(18_000) },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'tc_latest_media',
              toolName: 'read',
              input: { path: 'report.pdf' },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'tc_latest_media',
              toolName: 'read',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: '{"ok":true,"modality":"pdf","path":"report.pdf"}' },
                  { type: 'file-data', mediaType: 'application/pdf', data: pdfBase64 },
                  { type: 'image-data', mediaType: 'image/png', data: bigBase64 },
                ],
              },
            },
          ],
        },
      ];
      const stage2Compact = compactPairedModelMessages(trajectoryWithLatestMedia, {
        summaryText: '- Read old1.md and old2.md.',
        maxTokens: 9_000, // 75% of 12,000 window; older text alone (~9.5k) triggers compaction
        targetTokens: 4_800, // 40% target
        systemTokens: 500,
      });
      expect(stage2Compact.compacted).toBe(true);
      expect(assertPairedToolMessagesIntegrity(stage2Compact.messages).ok).toBe(true);
      const compactedJson = JSON.stringify(stage2Compact.messages);
      expect(compactedJson).toContain('<conversation_compaction');
      // Latest-step 600KB PDF + image tool-result MUST be 100% retained intact!
      expect(compactedJson).toContain('tc_latest_media');
      expect(compactedJson).toContain('report.pdf');
      expect(compactedJson).toContain(pdfBase64.slice(0, 64));
      expect(compactedJson).toContain(bigBase64.slice(0, 64));

      // Verify exact protocol constants
      expect(IN_LOOP_INLINE_MEDIA_MAX_BYTES).toBe(16 * 1024 * 1024);
      expect(IN_LOOP_INLINE_IMAGE_MAX_COUNT).toBe(32);

      // 2) Inline image count ceiling triggers Stage 1 batch soft masking (preserving latest visual)
      //    and immediately resumes Append-Only without running Stage 2!
      const tinyPng = makeValidPng(40, 30);
      writeFileSync(join(env.workspaceRoot, 'frame.png'), tinyPng);
      const pendingVisuals: TemporaryVisualObservationInput[] = [];
      const readTool = createUnifiedReadTool({
        workspaceRoot: env.workspaceRoot,
        dataDir: env.dir,
        spillDir: env.spillDir,
        mediaScratchDir: env.mediaScratchDir,
        modelCapabilities: { vision: true, pdf: false, audio: false, video: false },
        apiProtocol: 'openai_chat',
        onPendingVisualObservation: (obs) => pendingVisuals.push(obs),
      });

      let imgLoopStep = 0;
      const imgPrompts: unknown[][] = [];
      const imgGateway = createScriptedGateway(
        env.db,
        env.vault,
        async (rawOpts) => {
          imgLoopStep += 1;
          imgPrompts.push(
            structuredClone((rawOpts as { prompt?: unknown[] }).prompt ?? []) as unknown[],
          );
          if (imgLoopStep <= 3) {
            return toolCallResponse('read', { path: 'frame.png' }, `tc_img_${imgLoopStep}`);
          }
          if (imgLoopStep === 4) {
            return toolCallResponse('noop', { n: 1 }, 'tc_noop_1');
          }
          if (imgLoopStep === 5) {
            return toolCallResponse('noop', { n: 2 }, 'tc_noop_2');
          }
          return textResponse('Finished after Stage 1 media ceiling batch compaction.');
        },
        { apiProtocol: 'openai_chat' },
      );

      const imgRes = await runUnifiedAgentLoop({
        role: 'main',
        traceId: 'tr_media_ceiling',
        threadId: 'thread_main',
        gateway: imgGateway,
        apiProtocol: 'openai_chat',
        streaming: false,
        systemPrompt: 'Inspect images with low test image ceiling.',
        initialMessages: [{ role: 'user', content: 'Inspect 3 images then run 2 noops.' }],
        tools: {
          read: readTool,
          noop: tool({
            description: 'No-op',
            inputSchema: z.object({ n: z.number() }),
            execute: async ({ n }) => ({ ok: true, n }),
          }),
        },
        inlineImageMaxCount: 2,
        consumePendingVisualObservations: () => pendingVisuals.splice(0, pendingVisuals.length),
      });

      expect(imgRes.status).toBe('completed');
      // Steps 1->2->3 stayed Append-Only (<= 2 images before step 3). Before step 4, 3 images > ceiling 2 -> Stage 1 ran!
      expect(imgRes.stage1MaskCompactions).toBe(1);
      expect(imgRes.stage2PairedCompactions).toBe(0);
      // Step 4 prompt MUST preserve latest visual observation from step 3 while masking older ones
      const step4Str = JSON.stringify(imgPrompts[3]);
      expect(step4Str).toContain('<visual_observation_masked');
      expect(step4Str).toContain(TEMPORARY_VISUAL_OBSERVATION_MARKER);
      // Immediately resumes strict Append-Only after batch compaction (step 5 extends step 4, step 6 extends step 5)!
      expect(JSON.stringify(imgPrompts[4]!.slice(0, imgPrompts[3]!.length))).toBe(
        JSON.stringify(imgPrompts[3]),
      );
      expect(JSON.stringify(imgPrompts[5]!.slice(0, imgPrompts[4]!.length))).toBe(
        JSON.stringify(imgPrompts[4]),
      );

      // 2b) Inline binary byte ceiling (`inlineMediaMaxBytes`) triggers Stage 1 batch soft masking
      //     before HTTP 413 even when image count <= 32 and token count < 75%!
      const mediumPng = makeValidPng(400, 300);
      writeFileSync(join(env.workspaceRoot, 'big-frame.png'), mediumPng);
      const bytePendingVisuals: TemporaryVisualObservationInput[] = [];
      const byteReadTool = createUnifiedReadTool({
        workspaceRoot: env.workspaceRoot,
        dataDir: env.dir,
        spillDir: env.spillDir,
        mediaScratchDir: env.mediaScratchDir,
        modelCapabilities: { vision: true, pdf: false, audio: false, video: false },
        apiProtocol: 'openai_chat',
        onPendingVisualObservation: (obs) => bytePendingVisuals.push(obs),
      });
      let byteLoopStep = 0;
      const byteGateway = createScriptedGateway(
        env.db,
        env.vault,
        async () => {
          byteLoopStep += 1;
          if (byteLoopStep <= 2) {
            return toolCallResponse('read', { path: 'big-frame.png' }, `tc_bytes_${byteLoopStep}`);
          }
          return textResponse('Done after binary byte ceiling batch mask.');
        },
        { apiProtocol: 'openai_chat' },
      );
      const byteRes = await runUnifiedAgentLoop({
        role: 'main',
        traceId: 'tr_media_bytes_ceiling',
        threadId: 'thread_main',
        gateway: byteGateway,
        apiProtocol: 'openai_chat',
        streaming: false,
        systemPrompt: 'Binary byte ceiling check.',
        initialMessages: [{ role: 'user', content: 'Inspect big-frame.png twice.' }],
        tools: { read: byteReadTool },
        inlineMediaMaxBytes: Math.max(1_024, Math.floor(mediumPng.byteLength * 1.5)),
        consumePendingVisualObservations: () =>
          bytePendingVisuals.splice(0, bytePendingVisuals.length),
      });
      expect(byteRes.status).toBe('completed');
      expect(byteRes.stage1MaskCompactions).toBe(1);
      expect(byteRes.stage2PairedCompactions).toBe(0);

      // 3) Token ceiling (75% syncTriggerTokens) exceeding Stage 1 triggers Stage 2 paired-safe compaction
      //    with strict tool_call/tool_result pairing integrity and resumes Append-Only afterward!
      let tokStep = 0;
      const tokPrompts: unknown[][] = [];
      const tokGateway = createScriptedGateway(env.db, env.vault, async (rawOpts) => {
        tokStep += 1;
        tokPrompts.push(
          structuredClone((rawOpts as { prompt?: unknown[] }).prompt ?? []) as unknown[],
        );
        if (tokStep <= 7) {
          return toolCallResponse('bulk', { idx: tokStep }, `tc_bulk_${tokStep}`);
        }
        return textResponse('Compacted cleanly with valid tool pairing.');
      });

      const tokRes = await runUnifiedAgentLoop({
        role: 'subagent',
        traceId: 'tr_stage2_compact',
        threadId: 'thread_main',
        gateway: tokGateway,
        streaming: false,
        systemPrompt: 'Compact safely at 75% threshold.',
        initialMessages: [{ role: 'user', content: 'Run bulk reads until compaction triggers.' }],
        tools: {
          bulk: tool({
            description: 'Return medium text payload (~650 tokens)',
            inputSchema: z.object({ idx: z.number() }),
            execute: async ({ idx }) => ({
              ok: true,
              idx,
              // ~2,400 ASCII chars (~650 tokens, below 1,500-token Stage 1 stub threshold)
              // so 6 steps cross 75% of 4,096 contextWindow (3,072 tokens) and force Stage 2!
              chunk: `item-${idx}:${'z'.repeat(2_300)}`,
            }),
          }),
        },
        contextWindow: 4_096,
      });

      expect(tokRes.status).toBe('completed');
      expect(tokRes.stage2PairedCompactions).toBeGreaterThanOrEqual(1);
      expect(tokRes.compactedCount).toBeGreaterThanOrEqual(1);
      const integrity = assertPairedToolMessagesIntegrity(
        tokRes.messages as unknown as readonly MaskableModelMessage[],
      );
      expect(integrity.ok).toBe(true);
      expect(integrity.issues).toEqual([]);
      // Final step after compaction stayed strictly Append-Only
      const penultimate = tokPrompts[tokPrompts.length - 2]!;
      const last = tokPrompts[tokPrompts.length - 1]!;
      expect(JSON.stringify(last.slice(0, penultimate.length))).toBe(JSON.stringify(penultimate));
    } finally {
      env.cleanup();
    }
  });
});

// =============================================================================
// 3. Soft Step Checkpoints, Resume Preserving worker_conversation_v1 & Stagnation
// =============================================================================
describe('ADR-0124 WS1.2: Soft step checkpoints, resume, stagnation detection, decoupled caps & 24h TTL', () => {
  it('pauses subagent cleanly at soft step_checkpoint, wakes main via progress, preserves worker_conversation_v1, and resumes seamlessly to completion', async () => {
    const env = createTestEnv('ailora-ws1-checkpoint-');
    try {
      const seenPrompts: unknown[][] = [];
      const statusEvents: SubagentStatusNotification[] = [];
      const wsHub = new RealtimeWsHub(env.db);
      const emittedWsFrames: WsServerFrame[] = [];

      let scriptedCalls = 0;
      const workerGateway = createScriptedGateway(env.db, env.vault, async (rawOpts) => {
        scriptedCalls += 1;
        seenPrompts.push(
          structuredClone((rawOpts as { prompt?: unknown[] }).prompt ?? []) as unknown[],
        );
        if (scriptedCalls <= 4) {
          return toolCallResponse('write', { stage: scriptedCalls }, `tc_w_${scriptedCalls}`);
        }
        return textResponse('Completed stages 1..4 cleanly across soft checkpoint.');
      });
      const workerRuntime = new SubagentRuntime({
        db: env.db,
        runStore: env.runStore,
        gateway: workerGateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
        workspaceToolsFactory: () => ({
          write: tool({
            description: 'Stage write',
            inputSchema: z.object({ stage: z.number() }),
            execute: async ({ stage }) => ({ ok: true, stage, written: `stage-${stage}.txt` }),
          }),
        }),
        onSubagentStatus: (evt) => {
          statusEvents.push(evt);
          const activeCount = countActiveSubagentsByLane(env.db, evt.lane, evt.threadId);
          emittedWsFrames.push(
            WsServerFrameSchema.parse({
              kind: 'subagent.status',
              thread_id: evt.threadId,
              run_id: evt.runId,
              subagent_name: evt.subagentName,
              template: evt.template,
              lane: evt.lane,
              status: evt.status,
              ...(evt.pausedReason ? { paused_reason: evt.pausedReason } : {}),
              ...(evt.cumulativeSteps !== undefined
                ? { cumulative_steps: evt.cumulativeSteps }
                : {}),
              ...(evt.resumeSegments !== undefined ? { resume_segments: evt.resumeSegments } : {}),
              ...(evt.stepBudgetSegment !== undefined
                ? { step_budget_segment: evt.stepBudgetSegment }
                : {}),
              active_count: activeCount,
              updated_at: new Date().toISOString(),
            }),
          );
          wsHub.emitSubagentStatus({
            threadId: evt.threadId,
            runId: evt.runId,
            subagentName: evt.subagentName,
            template: evt.template,
            lane: evt.lane,
            status: evt.status,
            pausedReason: evt.pausedReason,
            cumulativeSteps: evt.cumulativeSteps,
            resumeSegments: evt.resumeSegments,
            stepBudgetSegment: evt.stepBudgetSegment,
            activeCount,
            errorSummary: evt.errorSummary,
          });
        },
      });

      // Spawn with max_rounds: 3 -> hits soft step_checkpoint after 3 steps (NEVER fails!)
      const spawned = await workerRuntime.spawnSubagent(
        {
          goal: 'Execute 4 stages',
          template: 'worker',
          name: 'checkpoint-worker',
          context_mode: 'fresh',
          isolation: 'shared',
          max_rounds: 3,
        },
        { threadId: 'thread_main', traceId: 'tr_cp_1' },
      );
      expect(spawned.ok).toBe(true);
      await workerRuntime.waitForAllSubagents();

      const pausedRow = env.runStore.requireRun(spawned.run_id!);
      expect(pausedRow.status).toBe('paused');
      expect(pausedRow.current_round).toBe(3);

      const recoveryAfterPause = parseRunRecoveryState(pausedRow.recovery_state_json);
      expect(recoveryAfterPause.paused_reason).toBe('step_checkpoint');
      expect(recoveryAfterPause.cumulative_steps).toBe(3);
      expect(recoveryAfterPause.resume_segments).toBe(0);
      expect(recoveryAfterPause.step_budget_segment).toBe(3);
      expect(recoveryAfterPause.paused_at).toBeDefined();

      // Full worker_conversation_v1 preserved
      const persistedBeforeResume = loadSubagentConversationV1(env.db, spawned.run_id!);
      expect(persistedBeforeResume).not.toBeNull();
      expect(persistedBeforeResume!.stepIndex).toBe(3);
      expect(persistedBeforeResume!.messages.length).toBeGreaterThanOrEqual(7); // initial user + 3x(assistant+tool)

      // Zero error agent messages; progress wakeup enqueued into thread_inbox mentioning run_id!
      const msgsAfterPause = listAgentMessagesByRun(env.db, spawned.run_id!);
      expect(msgsAfterPause.some((m) => m.kind === 'error')).toBe(false);
      const progressMsg = msgsAfterPause.find((m) => m.kind === 'progress');
      expect(progressMsg).toBeDefined();
      expect(progressMsg!.content).toContain(spawned.run_id!);
      expect(progressMsg!.content).toContain('soft step checkpoint');

      const inboxItems = listThreadInbox(env.db, 'thread_main', { statuses: ['pending'] });
      expect(inboxItems.some((item) => item.source_run_id === spawned.run_id)).toBe(true);

      // Emitted subagent.status carried checkpoint fields & active_count === 0 (paused does not consume cap!)
      const pausedStatusFrame = emittedWsFrames.find(
        (f) => f.kind === 'subagent.status' && f.status === 'paused',
      );
      expect(pausedStatusFrame).toBeDefined();
      if (pausedStatusFrame && pausedStatusFrame.kind === 'subagent.status') {
        expect(pausedStatusFrame.paused_reason).toBe('step_checkpoint');
        expect(pausedStatusFrame.cumulative_steps).toBe(3);
        expect(pausedStatusFrame.resume_segments).toBe(0);
        expect(pausedStatusFrame.step_budget_segment).toBe(3);
        expect(pausedStatusFrame.active_count).toBe(0);
      }

      // Inspect summary reports checkpoint metadata cleanly
      const inspectBefore = await workerRuntime.manageSubagents(
        { action: 'inspect', run_id: spawned.run_id!, include_recent: false },
        { threadId: 'thread_main' },
      );
      expect(inspectBefore.ok).toBe(true);
      expect(inspectBefore.summary?.paused_reason).toBe('step_checkpoint');
      expect(inspectBefore.summary?.cumulative_steps).toBe(3);
      expect(inspectBefore.summary?.resume_segments).toBe(0);

      // Resume seamlessly -> grants fresh segment budget (30), increments resume_segments to 1,
      // keeps cumulative_steps monotonic (3 -> 4 -> 5), and finishes with prior conversation intact!
      const resumed = await workerRuntime.manageSubagents(
        {
          action: 'resume',
          run_id: spawned.run_id!,
          instruction: 'Continue with stage 4 and conclude.',
          include_recent: false,
        },
        { threadId: 'thread_main' },
      );
      expect(resumed.ok).toBe(true);
      await workerRuntime.waitForAllSubagents();

      const completedRow = env.runStore.requireRun(spawned.run_id!);
      expect(completedRow.status).toBe('completed');
      expect(completedRow.current_round).toBe(5); // 3 prior steps + stage 4 tool step + final completion step
      expect(completedRow.max_rounds).toBe(3 + SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT); // 33

      const recoveryAfterResume = parseRunRecoveryState(completedRow.recovery_state_json);
      expect(recoveryAfterResume.resume_segments).toBe(1);
      expect(recoveryAfterResume.step_budget_segment).toBe(SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT);
      expect(recoveryAfterResume.paused_reason).toBeUndefined();

      // Resumed model prompt (index 3) MUST contain prior stage 1..3 tool outputs from worker_conversation_v1!
      const resumedPromptStr = JSON.stringify(seenPrompts[3]);
      expect(resumedPromptStr).toContain('stage-1.txt');
      expect(resumedPromptStr).toContain('stage-3.txt');
      expect(resumedPromptStr).toContain('Continue with stage 4');

      // Done wakeup delivered to main
      const finalMsgs = listAgentMessagesByRun(env.db, spawned.run_id!);
      expect(finalMsgs.some((m) => m.kind === 'done')).toBe(true);

      // Enforce SUBAGENT_MAX_RESUME_SEGMENTS = 10 ceiling in reopenSubagentRunForResume
      const ceilingRun = env.runStore.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'subagent:ceiling-test',
        trace_id: 'tr_ceil',
        thread_id: 'thread_main',
        session_key: 'ailora:subagent:thread_main:ceil',
        title: 'Ceiling test',
        intent: 'Test max resume segments',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 30, max_cost_usd: 2, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'worker',
        template: 'worker',
      });
      env.runStore.transitionRun(ceilingRun.run.id, 'running');
      env.runStore.transitionRun(ceilingRun.run.id, 'paused', {
        reason: 'step_checkpoint',
        currentRound: 300,
        recoveryState: {
          paused_reason: 'step_checkpoint',
          cumulative_steps: 300,
          resume_segments: SUBAGENT_MAX_RESUME_SEGMENTS,
          step_budget_segment: 30,
          paused_at: new Date().toISOString(),
        },
      });
      expect(() => env.runStore.reopenSubagentRunForResume(ceilingRun.run.id)).toThrow(
        /maximum resume segment ceiling/i,
      );
    } finally {
      env.cleanup();
    }
  });

  it('detects period-2 alternating cycles (A->B->A->B) and 4 consecutive all-error steps, pausing subagents cleanly with diagnostics', async () => {
    const env = createTestEnv('ailora-ws1-stagnation-');
    try {
      expect(STAGNATION_PERIOD2_MIN_CYCLES).toBe(2);
      expect(STAGNATION_CONSECUTIVE_ERROR_STEPS).toBe(4);

      // 1) Period-2 alternating cycle (`A -> B -> A -> B`) inside SubagentRuntime
      let p2Step = 0;
      const p2Gateway = createScriptedGateway(env.db, env.vault, async () => {
        p2Step += 1;
        if (p2Step % 2 === 1) {
          return toolCallResponse('read', { path: 'a.txt' }, `tc_p2_a_${p2Step}`);
        }
        return toolCallResponse('glob', { pattern: '*.ts' }, `tc_p2_b_${p2Step}`);
      });
      const p2Runtime = new SubagentRuntime({
        db: env.db,
        runStore: env.runStore,
        gateway: p2Gateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
        workspaceToolsFactory: () => ({
          read: tool({
            description: 'Read stub',
            inputSchema: z.object({ path: z.string() }),
            execute: async ({ path }) => ({ ok: true, path, content: 'unchanged' }),
          }),
          glob: tool({
            description: 'Glob stub',
            inputSchema: z.object({ pattern: z.string() }),
            execute: async ({ pattern }) => ({ ok: true, pattern, matches: ['a.txt'] }),
          }),
        }),
      });

      const p2Spawn = await p2Runtime.spawnSubagent(
        {
          goal: 'Period-2 loop check',
          template: 'research',
          name: 'p2-stagnant',
          context_mode: 'fresh',
          isolation: 'shared',
          max_rounds: 20,
        },
        { threadId: 'thread_main', traceId: 'tr_p2' },
      );
      expect(p2Spawn.ok).toBe(true);
      await p2Runtime.waitForAllSubagents();

      expect(p2Step).toBe(4); // Stopped right at A->B->A->B (2 full cycles), NOT step 20!
      const p2Row = env.runStore.requireRun(p2Spawn.run_id!);
      expect(p2Row.status).toBe('paused');
      const p2Recovery = parseRunRecoveryState(p2Row.recovery_state_json);
      expect(p2Recovery.paused_reason).toBe('stagnation');
      expect(p2Recovery.stagnation_kind).toBe('period2_cycle');
      const p2Msgs = listAgentMessagesByRun(env.db, p2Spawn.run_id!);
      expect(p2Msgs.some((m) => m.kind === 'progress' && m.content.includes('period2_cycle'))).toBe(
        true,
      );

      // 2) 4 consecutive all-error steps with distinct tool arguments (`E1 -> E2 -> E3 -> E4`)
      let errStep = 0;
      const errGateway = createScriptedGateway(env.db, env.vault, async () => {
        errStep += 1;
        return toolCallResponse('read', { path: `missing-${errStep}.txt` }, `tc_err_${errStep}`);
      });
      const errRuntime = new SubagentRuntime({
        db: env.db,
        runStore: env.runStore,
        gateway: errGateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
        workspaceToolsFactory: () => ({
          read: tool({
            description: 'Always fails with distinct error',
            inputSchema: z.object({ path: z.string() }),
            execute: async ({ path }) => ({
              ok: false,
              error_code: 'ERR_NOT_FOUND',
              error: `File ${path} does not exist`,
            }),
          }),
        }),
      });

      const errSpawn = await errRuntime.spawnSubagent(
        {
          goal: 'Consecutive error check',
          template: 'research',
          name: 'err-stagnant',
          context_mode: 'fresh',
          isolation: 'shared',
          max_rounds: 20,
        },
        { threadId: 'thread_main', traceId: 'tr_err4' },
      );
      expect(errSpawn.ok).toBe(true);
      await errRuntime.waitForAllSubagents();

      expect(errStep).toBe(4);
      const errRow = env.runStore.requireRun(errSpawn.run_id!);
      expect(errRow.status).toBe('paused');
      const errRecovery = parseRunRecoveryState(errRow.recovery_state_json);
      expect(errRecovery.paused_reason).toBe('stagnation');
      expect(errRecovery.stagnation_kind).toBe('consecutive_errors');
      const errMsgs = listAgentMessagesByRun(env.db, errSpawn.run_id!);
      const errProgress = errMsgs.find((m) => m.kind === 'progress');
      expect(errProgress?.content).toContain('consecutive_errors');
      expect(errProgress?.content).toContain('missing-4.txt');

      // 3) Interleaved success resets consecutive-error counter (3 errors + 1 ok + 2 errors -> completes!)
      let mixStep = 0;
      const mixGateway = createScriptedGateway(env.db, env.vault, async () => {
        mixStep += 1;
        if (mixStep <= 6) {
          return toolCallResponse('probe', { idx: mixStep }, `tc_mix_${mixStep}`);
        }
        return textResponse('Recovered cleanly after interleaved success.');
      });
      const mixRes = await runUnifiedAgentLoop({
        role: 'main',
        traceId: 'tr_mix_ok',
        threadId: 'thread_main',
        gateway: mixGateway,
        streaming: false,
        systemPrompt: 'Test reset on success.',
        initialMessages: [{ role: 'user', content: 'Probe 6 times.' }],
        tools: {
          probe: tool({
            description: 'Fails on steps 1,2,3,5,6; succeeds on step 4',
            inputSchema: z.object({ idx: z.number() }),
            execute: async ({ idx }) =>
              idx === 4
                ? { ok: true, found: true }
                : { ok: false, error_code: 'ERR_MISS', error: `miss ${idx}` },
          }),
        },
      });
      expect(mixRes.status).toBe('completed');
      expect(mixRes.stepsCompleted).toBe(7);
    } finally {
      env.cleanup();
    }
  });

  it('decouples MAX_ACTIVE_SUBAGENTS from paused/awaiting runs, enforces per-thread paused cap (12), and expires >24h paused checkpoints in housekeeping', async () => {
    const env = createTestEnv('ailora-ws1-caps-ttl-');
    try {
      // Seed 6 static `'paused'` runs + 2 `'awaiting_approval'` + 2 `'awaiting_user'` on interactive lane
      const makeSeedRun = (
        slug: string,
        status: 'paused' | 'awaiting_approval' | 'awaiting_user',
        lane: 'interactive' | 'cron' = 'interactive',
      ) => {
        const spawned = env.runStore.spawnRun({
          schema_version: '1.0',
          idempotency_key: `seed:${slug}`,
          trace_id: `tr_${slug}`,
          thread_id: 'thread_main',
          session_key: `ailora:subagent:thread_main:${slug}`,
          title: slug,
          intent: slug,
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: { max_rounds: 30, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
          input_refs: [],
          agent_role: 'worker',
          template: 'worker',
          lane,
          subagent_name: slug,
        });
        env.runStore.transitionRun(spawned.run.id, 'running');
        env.runStore.transitionRun(spawned.run.id, status, {
          reason: status === 'paused' ? 'step_checkpoint' : status,
          ...(status === 'paused'
            ? {
                recoveryState: {
                  paused_reason: 'step_checkpoint',
                  cumulative_steps: 30,
                  resume_segments: 0,
                  step_budget_segment: 30,
                  paused_at: new Date().toISOString(),
                },
              }
            : {}),
        });
        return spawned.run.id;
      };

      for (let i = 1; i <= 6; i += 1) makeSeedRun(`paused-${i}`, 'paused');
      makeSeedRun('await-apr-1', 'awaiting_approval');
      makeSeedRun('await-apr-2', 'awaiting_approval');
      makeSeedRun('await-usr-1', 'awaiting_user');
      makeSeedRun('await-usr-2', 'awaiting_user');
      makeSeedRun('cron-paused-1', 'paused', 'cron');

      // Static paused/awaiting runs MUST count as 0 active slots!
      expect(countActiveSubagentsByLane(env.db, 'interactive')).toBe(0);
      expect(countActiveSubagentsByLane(env.db, 'cron')).toBe(0);

      // All 6 interactive active slots AND all 2 cron active slots are still available!
      let releaseHold!: () => void;
      const hold = new Promise<void>((r) => {
        releaseHold = r;
      });
      const holdGateway = createScriptedGateway(env.db, env.vault, async () => {
        await hold;
        return textResponse('done');
      });
      const runtime = new SubagentRuntime({
        db: env.db,
        runStore: env.runStore,
        gateway: holdGateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
      });

      for (let i = 1; i <= MAX_ACTIVE_SUBAGENTS; i += 1) {
        const res = await runtime.spawnSubagent(
          {
            goal: `Active interactive ${i}`,
            template: 'research',
            name: `live-int-${i}`,
            context_mode: 'fresh',
            isolation: 'shared',
          },
          { threadId: 'thread_main', traceId: `tr_live_i_${i}`, lane: 'interactive' },
        );
        expect(res.ok).toBe(true);
      }
      expect(countActiveSubagentsByLane(env.db, 'interactive')).toBe(MAX_ACTIVE_SUBAGENTS);

      const overflowInt = await runtime.spawnSubagent(
        {
          goal: '7th active interactive must be rejected',
          template: 'research',
          name: 'live-int-7',
          context_mode: 'fresh',
          isolation: 'shared',
        },
        { threadId: 'thread_main', traceId: 'tr_live_i_7', lane: 'interactive' },
      );
      expect(overflowInt.ok).toBe(false);
      expect(overflowInt.error_code).toBe('ERR_CONFLICT');

      for (let c = 1; c <= MAX_ACTIVE_CRON_SUBAGENTS; c += 1) {
        const res = await runtime.spawnSubagent(
          {
            goal: `Active cron ${c}`,
            template: 'research',
            name: `live-cron-${c}`,
            context_mode: 'fresh',
            isolation: 'shared',
          },
          { threadId: 'thread_main', traceId: `tr_live_c_${c}`, lane: 'cron' },
        );
        expect(res.ok).toBe(true);
      }
      expect(countActiveSubagentsByLane(env.db, 'cron')).toBe(MAX_ACTIVE_CRON_SUBAGENTS);

      releaseHold();
      await runtime.waitForAllSubagents();

      // Per-thread paused retention cap (`MAX_PAUSED_SUBAGENTS_PER_THREAD = 12`)
      // We already have 7 paused runs on thread_main (6 interactive + 1 cron); add 7 more -> 14 total!
      const extraPausedIds: string[] = [];
      for (let j = 1; j <= 7; j += 1) {
        extraPausedIds.push(makeSeedRun(`extra-paused-${j}`, 'paused'));
      }
      const newestPausedId = extraPausedIds[extraPausedIds.length - 1]!;
      const capRes = enforcePausedSubagentRetentionCap(env.db, 'thread_main', {
        excludeRunId: newestPausedId,
      });
      expect(capRes.expiredRunIds).toHaveLength(2); // 14 - 12 = 2 oldest expired
      const remainingPaused = env.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM runs WHERE thread_id = 'thread_main' AND status = 'paused'",
        )
        .get() as { cnt: number };
      expect(remainingPaused.cnt).toBe(MAX_PAUSED_SUBAGENTS_PER_THREAD);
      expect(env.runStore.requireRun(newestPausedId).status).toBe('paused');

      // 24h Steward housekeeping expiry for unclaimed paused checkpoints
      const nowMs = Date.now() + 2 * 60 * 60 * 1000;
      const oldPausedIso = new Date(nowMs - PAUSED_SUBAGENT_TTL_MS - 60_000).toISOString();
      const freshPausedIso = new Date(nowMs - 60 * 60 * 1000).toISOString();

      const staleId = extraPausedIds[0]!;
      const freshId = newestPausedId;
      const pinnedId = extraPausedIds[1]!;

      env.db
        .prepare('UPDATE runs SET updated_at = ?, recovery_state_json = ? WHERE id = ?')
        .run(
          oldPausedIso,
          JSON.stringify({ paused_reason: 'step_checkpoint', paused_at: oldPausedIso }),
          staleId,
        );
      env.db
        .prepare('UPDATE runs SET updated_at = ?, recovery_state_json = ? WHERE id = ?')
        .run(
          freshPausedIso,
          JSON.stringify({ paused_reason: 'step_checkpoint', paused_at: freshPausedIso }),
          freshId,
        );
      // Pin `pinnedId` with a pending human checkpoint so housekeeping MUST NOT expire it!
      env.db
        .prepare('UPDATE runs SET updated_at = ?, recovery_state_json = ? WHERE id = ?')
        .run(
          oldPausedIso,
          JSON.stringify({ paused_reason: 'human_checkpoint', paused_at: oldPausedIso }),
          pinnedId,
        );
      env.db
        .prepare(
          `INSERT INTO human_checkpoints (id, run_id, thread_id, card_message_id, kind, title, prompt, status, created_at, updated_at)
           VALUES ('hcp_pin_1', ?, 'thread_main', 'msg_hcp_pin_1', 'plan', 'Pending plan', 'Review plan', 'pending', ?, ?)`,
        )
        .run(pinnedId, oldPausedIso, oldPausedIso);

      const dryHk = runNightlyHousekeeping({
        db: env.db,
        dataDir: env.dir,
        nowMs,
        dryRun: true,
        diskUsedRatioFn: () => 0.1,
      });
      expect(dryHk.expiredPausedSubagents).toBe(1);
      expect(env.runStore.requireRun(staleId).status).toBe('paused'); // dryRun did not mutate

      const realHk = runNightlyHousekeeping({
        db: env.db,
        dataDir: env.dir,
        nowMs,
        dryRun: false,
        diskUsedRatioFn: () => 0.1,
      });
      expect(realHk.expiredPausedSubagents).toBe(1);
      expect(env.runStore.requireRun(staleId).status).toBe('cancelled');
      expect(env.runStore.requireRun(freshId).status).toBe('paused');
      expect(env.runStore.requireRun(pinnedId).status).toBe('paused');
      expect(existsSync(env.workspaceRoot)).toBe(true);

      // [Minor] Housekeeping subagent.status event populates subagent_name, template, lane & active_count
      const expiredStatusEvent = env.db
        .prepare(
          `SELECT payload_json FROM event_log
           WHERE event_type = 'subagent.status' AND entity_id = ?
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(staleId) as { payload_json: string } | undefined;
      expect(expiredStatusEvent).toBeDefined();
      const expiredPayload = JSON.parse(expiredStatusEvent!.payload_json) as Record<
        string,
        unknown
      >;
      expect(expiredPayload).toMatchObject({
        run_id: staleId,
        thread_id: 'thread_main',
        subagent_name: 'extra-paused-1',
        template: 'worker',
        lane: 'interactive',
        status: 'cancelled',
        paused_reason: 'step_checkpoint',
        active_count: 0,
      });
    } finally {
      env.cleanup();
    }
  });
});
