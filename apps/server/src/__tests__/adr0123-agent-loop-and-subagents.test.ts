import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tool, type ModelMessage, type ToolSet } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  HEARTBEAT_REFLECTION_MAX_DEFER_MS,
  HEARTBEAT_WINDOW_MAX_DEFER_MS,
  MAIN_EXCLUDED_SPECIALIST_TOOL_NAMES,
  MAIN_FIXED_PREFIX_TOKEN_BUDGET,
  MAX_ACTIVE_CRON_SUBAGENTS,
  MAX_ACTIVE_SUBAGENTS,
  SOFT_DELEGATION_NUDGE_HEAVY_STEPS,
  SUBAGENT_FORBIDDEN_TOOL_NAMES,
  SUBAGENT_FORK_MAX_MESSAGES,
  SUBAGENT_FORK_MAX_TOKENS,
  SUBAGENT_PREFIX_TARGET_MAX_TOKENS,
  TOOL_OUTPUT_SPILL_DEFAULT_BYTES,
  toolsForMainAgent,
  toolsForSubagentTemplate,
  type BuiltinSubagentTemplate,
  type ModelModalCapabilities,
} from '@ailora/protocol';
import {
  TEMPORARY_VISUAL_OBSERVATION_MARKER,
  assertPairedToolMessagesIntegrity,
  compactPairedModelMessages,
  createTemporaryVisualObservationMessage,
  estimateMaskingTokens,
  maskModelTrajectoryObservations,
  maskOldVisualObservations,
  spillOversizedToolOutput,
  type MaskableModelMessage,
  type TemporaryVisualObservationInput,
} from '../config/context-masking.js';
import { insertAgentMessage, listAgentMessagesByRun } from '../db/agent-messages-store.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { listThreadInbox } from '../db/thread-inbox-store.js';
import { loadTurnAgentContext, measureMainFixedPrefixTokens } from '../interaction/agent-core.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import { ModelGateway } from '../llm/index.js';
import {
  MainAgentLoopFacade,
  SubagentRuntime,
  type McpExecutorPort,
  type McpToolDescriptor,
  type WorkspaceToolsFactoryContext,
} from '../orchestrator/agent-loop-runtime.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate } from '../steward/attention-gate.js';
import { MemorySteward } from '../steward/claims.js';
import {
  HEARTBEAT_QUIET_REFLECTION_MS,
  requestHeartbeatEvent,
  runHeartbeatWake,
} from '../steward/heartbeat.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { runUnifiedAgentLoop } from '../worker/agent-loop.js';
import { loadCustomSubagentTemplate } from '../worker/custom-agent-templates.js';
import { createUnifiedReadTool, executeUnifiedRead } from '../worker/multimodal-read.js';
import {
  loadSubagentConversationV1,
  saveSubagentConversationV1,
} from '../worker/worker-conversation.js';
import { buildForkSubagentHistory, buildSubagentSystemPrompt } from '../worker/worker-prompts.js';

type MockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

const EXEC_OPTS = (id: string) => ({ toolCallId: id, messages: [] }) as never;

const MOCK_USAGE = {
  inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 12, text: 12, reasoning: 0 },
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

/** Creates a minimal valid PNG binary buffer with the specified pixel dimensions. */
function makeMinimalPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrCrc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc]);
}

function createScriptedGateway(
  db: DatabaseSync,
  vault: SealedVault,
  doGenerate: (options: unknown) => Promise<MockResponse>,
  options?: {
    readonly modelId?: string;
    readonly provider?: 'openai' | 'anthropic' | 'google' | 'openai_compatible';
    readonly apiProtocol?:
      'openai_chat' | 'anthropic_messages' | 'google_genai' | 'openai_responses';
    readonly reasoningEffort?: 'off' | 'low' | 'medium' | 'high' | 'max' | 'default';
  },
): ModelGateway {
  const provider = options?.provider ?? 'openai_compatible';
  const modelId = options?.modelId ?? 'scripted-model';
  const route = {
    provider,
    modelId,
    credentialHandle: 'cred://primary',
    baseUrl: provider === 'openai_compatible' ? 'https://127.0.0.1:19999/v1' : undefined,
    apiProtocol: options?.apiProtocol ?? 'openai_chat',
    reasoningEffort: options?.reasoningEffort,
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

function createTestEnv(prefix = 'ailora-adr0123-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const workspaceRoot = join(dir, 'workspace');
  const spillDir = join(workspaceRoot, '.scratch', 'tool-outputs');
  const mediaScratchDir = join(workspaceRoot, '.scratch', 'media');
  mkdirSync(spillDir, { recursive: true });
  mkdirSync(mediaScratchDir, { recursive: true });
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('adr0123-test-master-key-1234');
  vault.setSecret('cred://primary', 'sk-adr0123-secret-token-value');
  return {
    dir,
    workspaceRoot,
    spillDir,
    mediaScratchDir,
    db,
    vault,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// =============================================================================
// 1. 3-Model Adaptive 5-Modality `read` Matrix + Cross-Protocol Anti-400 + Security
// =============================================================================
describe('ADR-0123 Pillar 1: 3-model adaptive multimodal `read` & cross-protocol anti-400', () => {
  it('handles text_only model across text/spill, PDF fallback, image honest/fallback, audio ASR/unavailable, and video text-only', async () => {
    const env = createTestEnv('ailora-read-textonly-');
    try {
      const textCaps: ModelModalCapabilities = {
        vision: false,
        pdf: false,
        audio: false,
        video: false,
      };

      // 1a. Text pagination + auto-spill (> 12 KiB)
      const bigLines = Array.from(
        { length: 420 },
        (_, i) => `Line ${i + 1}: ${'x'.repeat(60)}`,
      ).join('\n');
      writeFileSync(join(env.workspaceRoot, 'big.log'), bigLines, 'utf8');
      const paged = await executeUnifiedRead(
        { path: 'big.log', start_line: 10, end_line: 25 },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: textCaps,
          apiProtocol: 'openai_chat',
        },
      );
      expect(paged.ok).toBe(true);
      expect(paged.modality).toBe('text');
      expect(paged.content).toContain('10: Line 10:');
      expect(paged.content).toContain('25: Line 25:');

      const spilled = await executeUnifiedRead(
        { path: 'big.log', start_line: 1, end_line: 400 },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: textCaps,
          apiProtocol: 'openai_chat',
        },
      );
      expect(spilled.ok).toBe(true);
      expect(spilled.spilled).toBe(true);
      expect(spilled.spill_path).toContain('.scratch/tool-outputs/');

      // 1b. PDF deterministic local text fallback when capabilities.pdf === false
      writeFileSync(join(env.workspaceRoot, 'spec.pdf'), Buffer.from('%PDF-1.4\nfake-pdf'));
      const pdfFallback = await executeUnifiedRead(
        { path: 'spec.pdf', pages: '1-2' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: textCaps,
          apiProtocol: 'openai_chat',
          pdfTextExtractor: async () => ({
            ok: true,
            text: 'Page 1: Quarterly revenue summary\nPage 2: Forecast notes',
            totalPages: 5,
          }),
        },
      );
      expect(pdfFallback.ok).toBe(true);
      expect(pdfFallback.modality).toBe('pdf');
      expect(pdfFallback.native_pdf).toBe(false);
      expect(pdfFallback.content).toContain('Quarterly revenue summary');

      // 1c. Image on text_only without vision fallback -> honest dimensions + active_model_text_only
      writeFileSync(join(env.workspaceRoot, 'diagram.png'), makeMinimalPng(640, 480));
      const imgHonest = await executeUnifiedRead(
        { path: 'diagram.png' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: textCaps,
          apiProtocol: 'openai_chat',
        },
      );
      expect(imgHonest.ok).toBe(true);
      expect(imgHonest.modality).toBe('image');
      expect(imgHonest.vision_available).toBe(false);
      expect(imgHonest.reason).toBe('active_model_text_only');
      expect(imgHonest.width).toBe(640);
      expect(imgHonest.height).toBe(480);

      // 1d. Image on text_only WITH user-configured vision fallback respecting `question`
      let receivedQuestion: string | undefined;
      const imgFallback = await executeUnifiedRead(
        { path: 'diagram.png', question: 'What is the main heading?' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: textCaps,
          apiProtocol: 'openai_chat',
          visionFallbackModel: async (req) => {
            receivedQuestion = req.question;
            return {
              ok: true,
              analysis: 'The diagram shows "Architecture v2" with 3 boxes.',
              model: 'configured-vision-model',
            };
          },
        },
      );
      expect(imgFallback.ok).toBe(true);
      expect(imgFallback.vision_available).toBe(true);
      expect(receivedQuestion).toBe('What is the main heading?');
      expect(imgFallback.analysis).toContain('Architecture v2');

      // 1e. Audio on text_only: local ASR transcript vs honest unavailable (zero cloud fallback)
      writeFileSync(join(env.workspaceRoot, 'voice.mp3'), Buffer.from('ID3-fake-mp3'));
      const audioAsr = await executeUnifiedRead(
        { path: 'voice.mp3' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: textCaps,
          apiProtocol: 'openai_chat',
          localAsrRunner: async () => ({
            ok: true,
            durationSec: 4,
            segments: [{ start_sec: 0, end_sec: 4, text: 'Hello from local sherpa-onnx ASR.' }],
          }),
        },
      );
      expect(audioAsr.ok).toBe(true);
      expect(audioAsr.audio_available).toBe(true);
      expect(audioAsr.transcript).toContain('sherpa-onnx');

      const audioUnavailable = await executeUnifiedRead(
        { path: 'voice.mp3' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: textCaps,
          apiProtocol: 'openai_chat',
          localAsrRunner: async () => ({
            ok: false,
            unavailable: true,
            unavailable_reason: 'unavailable',
            error: 'Local sherpa-onnx venv not installed',
          }),
        },
      );
      expect(audioUnavailable.ok).toBe(false);
      expect(audioUnavailable.audio_available).toBe(false);
      expect(audioUnavailable.reason).toBe('unavailable');

      // 1f. Video on text_only: ffprobe + local ASR + visual_frames_skipped='model_text_only'
      writeFileSync(join(env.workspaceRoot, 'clip.mp4'), Buffer.from('ftypisom-fake-mp4'));
      const videoTextOnly = await executeUnifiedRead(
        { path: 'clip.mp4' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: textCaps,
          apiProtocol: 'openai_chat',
          ffprobeRunner: async () => ({
            ok: true,
            durationSec: 45,
            width: 1280,
            height: 720,
            hasAudio: true,
            hasVideo: true,
          }),
          localAsrRunner: async () => ({
            ok: true,
            durationSec: 45,
            segments: [{ start_sec: 0, end_sec: 45, text: 'Product demo narration.' }],
          }),
        },
      );
      expect(videoTextOnly.ok).toBe(true);
      expect(videoTextOnly.modality).toBe('video');
      expect(videoTextOnly.visual_frames_skipped).toBe('model_text_only');
      expect(videoTextOnly.transcript).toContain('Product demo narration');
    } finally {
      env.cleanup();
    }
  });

  it('handles vision_only across anthropic/google native toModelOutput, openai_chat temporary visual injection + next-turn auto-masking, and video keyframe contact sheet', async () => {
    const env = createTestEnv('ailora-read-vision-');
    try {
      const visionCaps: ModelModalCapabilities = {
        vision: true,
        pdf: true,
        audio: false,
        video: false,
      };
      const pngBytes = makeMinimalPng(800, 600);
      writeFileSync(join(env.workspaceRoot, 'chart.png'), pngBytes);
      writeFileSync(join(env.workspaceRoot, 'brief.pdf'), Buffer.from('%PDF-1.4\nhello-pdf'));
      writeFileSync(join(env.workspaceRoot, 'demo.mp4'), Buffer.from('ftypisom-demo-mp4'));

      // 2a. Anthropic & Google native `toModelOutput` returns `{ type: 'content', value: [text, file] }`
      for (const apiProtocol of ['anthropic_messages', 'google_genai'] as const) {
        const readTool = createUnifiedReadTool({
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: visionCaps,
          apiProtocol,
        });
        const imgOut = await readTool.execute!(
          { path: 'chart.png' },
          EXEC_OPTS(`tc_img_${apiProtocol}`),
        );
        const modelOut = readTool.toModelOutput!({
          toolCallId: `tc_img_${apiProtocol}`,
          input: { path: 'chart.png' },
          output: imgOut,
        } as never) as { type: string; value: Array<Record<string, unknown>> };
        expect(modelOut.type).toBe('content');
        expect(modelOut.value.some((p) => p['type'] === 'text')).toBe(true);
        const filePart = modelOut.value.find((p) => p['type'] === 'file');
        expect(filePart).toBeDefined();
        expect(filePart?.['mediaType']).toBe('image/png');

        const pdfOut = await readTool.execute!(
          { path: 'brief.pdf' },
          EXEC_OPTS(`tc_pdf_${apiProtocol}`),
        );
        const pdfModelOut = readTool.toModelOutput!({
          toolCallId: `tc_pdf_${apiProtocol}`,
          input: { path: 'brief.pdf' },
          output: pdfOut,
        } as never) as { type: string; value: Array<Record<string, unknown>> };
        expect(pdfModelOut.type).toBe('content');
        expect(pdfModelOut.value.find((p) => p['type'] === 'file')?.['mediaType']).toBe(
          'application/pdf',
        );
      }

      // 2b. Video on `vision && !video`: contact sheet saved into `.scratch/media/` + pixels fed to model
      const contactSheetPath = join(env.mediaScratchDir, 'demo-sheet.png');
      const sheetBytes = makeMinimalPng(960, 540);
      const videoVision = await executeUnifiedRead(
        { path: 'demo.mp4', start_sec: 5, end_sec: 25 },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: visionCaps,
          apiProtocol: 'anthropic_messages',
          ffprobeRunner: async () => ({
            ok: true,
            durationSec: 60,
            width: 1920,
            height: 1080,
            hasAudio: true,
            hasVideo: true,
          }),
          localAsrRunner: async () => ({
            ok: true,
            durationSec: 20,
            segments: [{ start_sec: 5, end_sec: 25, text: 'Keyframe demo section.' }],
          }),
          ffmpegKeyframesRunner: async (req) => {
            expect(req.startSec).toBe(5);
            expect(req.endSec).toBe(25);
            writeFileSync(contactSheetPath, sheetBytes);
            return {
              ok: true,
              contactSheetAbsPath: contactSheetPath,
              contactSheetRelPath: '.scratch/media/demo-sheet.png',
              mimeType: 'image/png',
              bytes: sheetBytes,
              frameCount: 6,
              width: 960,
              height: 540,
            };
          },
        },
      );
      expect(videoVision.ok).toBe(true);
      expect(videoVision.contact_sheet_path).toBe('.scratch/media/demo-sheet.png');
      expect(videoVision._nativeAttachment?.mediaType).toBe('image/png');
      expect(existsSync(contactSheetPath)).toBe(true);

      // 2c. `openai_chat` Anti-400 Guardrail END-TO-END inside `runUnifiedAgentLoop` (amended by ADR-0124 WS1):
      // Step 1 calls `read(chart.png)` -> tool returns plain JSON (no binary on role:'tool') & queues visual obs.
      // Step 2 receives temporary `role: 'user'` visual observation carrying raw image pixels!
      // Step 3 (below compaction/media threshold) stays STRICTLY Append-Only so KV prompt cache stays intact!
      // Cross-turn `maskOldVisualObservations(loopRes.messages)` strips temporary raw pixels cleanly.
      const promptSnapshots: unknown[] = [];
      let loopCall = 0;
      const gateway = createScriptedGateway(
        env.db,
        env.vault,
        async (rawOpts) => {
          loopCall += 1;
          promptSnapshots.push((rawOpts as { prompt?: unknown }).prompt);
          if (loopCall === 1) {
            return toolCallResponse('read', { path: 'chart.png' }, 'tc_read_png');
          }
          if (loopCall === 2) {
            return toolCallResponse('ping', {}, 'tc_ping_next');
          }
          return textResponse('I inspected chart.png cleanly.');
        },
        { provider: 'openai_compatible', apiProtocol: 'openai_chat' },
      );

      const pendingVisuals: TemporaryVisualObservationInput[] = [];
      const readToolChat = createUnifiedReadTool({
        workspaceRoot: env.workspaceRoot,
        dataDir: env.dir,
        spillDir: env.spillDir,
        mediaScratchDir: env.mediaScratchDir,
        modelCapabilities: visionCaps,
        apiProtocol: 'openai_chat',
        onPendingVisualObservation: (obs) => pendingVisuals.push(obs),
      });
      const tools: ToolSet = {
        read: readToolChat,
        ping: tool({
          description: 'Ping',
          inputSchema: z.object({}),
          execute: async () => ({ ok: true }),
        }),
      };

      const loopRes = await runUnifiedAgentLoop({
        role: 'main',
        traceId: 'tr_openai_chat_visual',
        threadId: 'thread_main',
        gateway,
        scenario: 'dialogue',
        tier: 'balanced',
        systemPrompt: 'Test visual observation masking.',
        initialMessages: [{ role: 'user', content: 'Inspect chart.png then ping.' }],
        tools,
        apiProtocol: 'openai_chat',
        streaming: false,
        consumePendingVisualObservations: () => pendingVisuals.splice(0, pendingVisuals.length),
      });

      expect(loopRes.status).toBe('completed');
      expect(loopCall).toBe(3);

      // Step 2 prompt MUST contain temporary `role: 'user'` visual observation with image bytes
      const step2Json = JSON.stringify(promptSnapshots[1]);
      expect(step2Json).toContain(TEMPORARY_VISUAL_OBSERVATION_MARKER);
      expect(step2Json).toContain('"mediaType":"image/png"');

      // Step 3 prompt MUST remain strictly Append-Only below threshold (Step 2 prefix unchanged for KV cache)
      const step2Arr = promptSnapshots[1] as unknown[];
      const step3Arr = promptSnapshots[2] as unknown[];
      expect(step3Arr.slice(0, step2Arr.length)).toEqual(step2Arr);
      // Cross-turn masking strips temporary visual observation pixels cleanly between turns
      const crossTurnMasked = maskOldVisualObservations(
        loopRes.messages as unknown as readonly MaskableModelMessage[],
      );
      const crossTurnJson = JSON.stringify(crossTurnMasked);
      expect(crossTurnJson).toContain('<visual_observation_masked');
      expect(crossTurnJson).not.toContain(TEMPORARY_VISUAL_OBSERVATION_MARKER);
    } finally {
      env.cleanup();
    }
  });

  it('handles omni_multimodal native PDF/audio/video + segmented prompt on over-budget video + library://<id> & symlink/traversal guards', async () => {
    const env = createTestEnv('ailora-read-omni-');
    try {
      const omniCaps: ModelModalCapabilities = {
        vision: true,
        pdf: true,
        audio: true,
        video: true,
      };
      writeFileSync(join(env.workspaceRoot, 'doc.pdf'), Buffer.from('%PDF-1.4\nomni'));
      writeFileSync(join(env.workspaceRoot, 'note.wav'), Buffer.from('RIFF-wav'));
      writeFileSync(join(env.workspaceRoot, 'short.mp4'), Buffer.from('ftyp-short-mp4'));

      // Native audio
      const nativeAudio = await executeUnifiedRead(
        { path: 'note.wav' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: omniCaps,
          apiProtocol: 'google_genai',
          ffprobeRunner: async () => ({
            ok: true,
            durationSec: 15,
            hasAudio: true,
            hasVideo: false,
          }),
        },
      );
      expect(nativeAudio.ok).toBe(true);
      expect(nativeAudio.native_audio).toBe(true);
      expect(nativeAudio._nativeAttachment?.mediaType).toBe('audio/wav');

      // Native video within budget
      const nativeVideo = await executeUnifiedRead(
        { path: 'short.mp4' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: omniCaps,
          apiProtocol: 'google_genai',
          ffprobeRunner: async () => ({
            ok: true,
            durationSec: 30,
            width: 1280,
            height: 720,
            hasAudio: true,
            hasVideo: true,
          }),
        },
      );
      expect(nativeVideo.ok).toBe(true);
      expect(nativeVideo.native_video).toBe(true);
      expect(nativeVideo._nativeAttachment?.mediaType).toBe('video/mp4');

      // Over-budget video (> 120s) prompts segmented windows cleanly
      const longVideo = await executeUnifiedRead(
        { path: 'short.mp4' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: omniCaps,
          apiProtocol: 'google_genai',
          ffprobeRunner: async () => ({
            ok: true,
            durationSec: 900,
            width: 1920,
            height: 1080,
            hasAudio: true,
            hasVideo: true,
          }),
        },
      );
      expect(longVideo.ok).toBe(true);
      expect(longVideo.prompt_segmented_read).toBe(true);

      // `library://<id>` valid read vs deleted-item rejection
      const libStorageRel = 'library/valid.txt';
      mkdirSync(join(env.dir, 'library'), { recursive: true });
      writeFileSync(join(env.dir, libStorageRel), 'Collection item content line 1\nline 2', 'utf8');
      const nowIso = new Date().toISOString();
      withImmediateTx(env.db, () => {
        env.db
          .prepare(
            `INSERT INTO library_items (id, title, artifact_kind, mime_type, bytes, storage_path, content_hash, deleted_at, created_at)
             VALUES ('lib_valid', 'Valid Note', 'file', 'text/plain', 37, ?, 'abc', NULL, ?)`,
          )
          .run(libStorageRel, nowIso);
        env.db
          .prepare(
            `INSERT INTO library_items (id, title, artifact_kind, mime_type, bytes, storage_path, content_hash, deleted_at, created_at)
             VALUES ('lib_deleted', 'Deleted Note', 'file', 'text/plain', 10, ?, 'def', ?, ?)`,
          )
          .run(libStorageRel, nowIso, nowIso);
      });

      const libOk = await executeUnifiedRead(
        { path: 'library://lib_valid' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          db: env.db,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: omniCaps,
          apiProtocol: 'google_genai',
        },
      );
      expect(libOk.ok).toBe(true);
      expect(libOk.content).toContain('Collection item content line 1');

      const libDeleted = await executeUnifiedRead(
        { path: 'library://lib_deleted' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          db: env.db,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: omniCaps,
          apiProtocol: 'google_genai',
        },
      );
      expect(libDeleted.ok).toBe(false);
      expect(libDeleted.error_code).toBe('ERR_NOT_FOUND');

      // Traversal & symlink escape rejection
      const traversal = await executeUnifiedRead(
        { path: '../vault.enc' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: omniCaps,
          apiProtocol: 'google_genai',
        },
      );
      expect(traversal.ok).toBe(false);
      expect(traversal.error_code).toBe('ERR_SANDBOX_PATH_VIOLATION');

      const libTraversal = await executeUnifiedRead(
        { path: 'library://../secret' },
        {
          workspaceRoot: env.workspaceRoot,
          dataDir: env.dir,
          db: env.db,
          spillDir: env.spillDir,
          mediaScratchDir: env.mediaScratchDir,
          modelCapabilities: omniCaps,
          apiProtocol: 'google_genai',
        },
      );
      expect(libTraversal.ok).toBe(false);
      expect(libTraversal.error_code).toBe('ERR_SANDBOX_PATH_VIOLATION');

      const outsideFile = join(env.dir, 'outside-secret.txt');
      writeFileSync(outsideFile, 'TOP_SECRET', 'utf8');
      const linkPath = join(env.workspaceRoot, 'escape-link.txt');
      let symlinkCreated = false;
      try {
        symlinkSync(outsideFile, linkPath);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow symlinkSync; skip only OS symlink creation.
      }
      if (symlinkCreated) {
        const symlinkRead = await executeUnifiedRead(
          { path: 'escape-link.txt' },
          {
            workspaceRoot: env.workspaceRoot,
            dataDir: env.dir,
            spillDir: env.spillDir,
            mediaScratchDir: env.mediaScratchDir,
            modelCapabilities: omniCaps,
            apiProtocol: 'google_genai',
          },
        );
        expect(symlinkRead.ok).toBe(false);
        expect(symlinkRead.error_code).toBe('ERR_SANDBOX_PATH_VIOLATION');
      }
    } finally {
      env.cleanup();
    }
  });
});

// =============================================================================
// 2. Exact Main Tool Count (19 / 20), <= 5,000 Fixed-Prefix Budget, 3-Layer Context & Soft Nudge
// =============================================================================
describe('ADR-0123 Pillar 2: Main 19/20 tools, <= 5,000 prefix budget, 3-layer stability & soft nudge', () => {
  it('enforces exact 19 base / 20 max tools, zero legacy dual-registration, and <= 5,000 fixed-prefix tokens', () => {
    const env = createTestEnv('ailora-main-budget-');
    try {
      const gateway = createScriptedGateway(env.db, env.vault, async () => textResponse('ok'));
      const store = new RunStore(env.db);
      const facade = new MainAgentLoopFacade({
        db: env.db,
        runStore: store,
        gateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
        sandboxAvailable: true,
      });

      const base19 = facade.assembleMainToolSet({
        threadId: 'thread_main',
        traceId: 'tr_19',
        companionTools: {},
        hasEnabledMcpServers: false,
        sandboxAvailable: true,
      });
      const baseNames = Object.keys(base19).sort();
      expect(baseNames).toHaveLength(19);
      expect(baseNames).toEqual(
        toolsForMainAgent({ hasEnabledMcpServers: false, sandboxAvailable: true }).sort(),
      );

      const withMcp20 = facade.assembleMainToolSet({
        threadId: 'thread_main',
        traceId: 'tr_20',
        companionTools: {},
        hasEnabledMcpServers: true,
        sandboxAvailable: true,
      });
      expect(Object.keys(withMcp20)).toHaveLength(20);
      expect(withMcp20['mcp']).toBeDefined();

      // Zero excluded specialist tools and zero legacy dual-registered tools
      for (const excluded of [
        ...MAIN_EXCLUDED_SPECIALIST_TOOL_NAMES,
        'delegate_worker',
        'steer_worker',
        'inspect_worker',
        'recall_messages',
        'recall_episodes',
        'recall_run_logs',
        'present_media',
        'present_question',
        'present_setup_card',
        'manage_watch',
        'manage_commitment',
        'manage_plugin',
        'manage_collection_trash',
        'read_webpage',
        'set_user_preference',
        'rename_companion',
        'edit_companion_doc',
        'tidy_memory_doc',
      ]) {
        expect(withMcp20[excluded]).toBeUndefined();
      }

      // Measured fixed-prefix budget <= MAIN_FIXED_PREFIX_TOKEN_BUDGET (5,000)
      const measured19 = measureMainFixedPrefixTokens({
        hasEnabledMcpServers: false,
        sandboxAvailable: true,
      });
      expect(measured19.toolCount).toBe(19);
      expect(measured19.withinBudget).toBe(true);
      expect(measured19.totalFixedPrefixTokens).toBeLessThanOrEqual(MAIN_FIXED_PREFIX_TOKEN_BUDGET);

      const measured20 = measureMainFixedPrefixTokens({
        hasEnabledMcpServers: true,
        sandboxAvailable: true,
      });
      expect(measured20.toolCount).toBe(20);
      expect(measured20.withinBudget).toBe(true);
      expect(measured20.totalFixedPrefixTokens).toBeLessThanOrEqual(MAIN_FIXED_PREFIX_TOKEN_BUDGET);

      // `createInteractionAgentTools` produces zero legacy keys and zero `manage_collection_trash`
      const interactionTools = createInteractionAgentTools({
        db: env.db,
        runStore: store,
        threadId: 'thread_main',
        traceId: 'tr_interaction_tools',
        dataDir: env.dir,
        flushEvents: () => undefined,
      });
      expect(Object.keys(interactionTools).sort()).toEqual([
        'manage_goals',
        'manage_plugins',
        'manage_schedules',
        'manage_subagents',
        'memory',
        'present',
        'recall',
        'send_message',
        'spawn_subagent',
        'web_fetch',
      ]);
      expect(interactionTools['manage_collection_trash']).toBeUndefined();
    } finally {
      env.cleanup();
    }
  });

  it('keeps Layer 1 prefixSha256 byte-stable while placing model_capabilities in Layer 3 dynamic suffix', () => {
    const env = createTestEnv('ailora-3layer-');
    try {
      const steward = new MemorySteward(env.db);
      const baseCaps = {
        tools: true,
        structuredOutput: true,
        reasoning: false,
        imageGen: false,
        videoGen: false,
        promptCaching: true,
        midConversationSystem: false,
        nativeWebSearch: false,
      };
      const ctx1 = loadTurnAgentContext(
        env.db,
        steward,
        env.dir,
        'hello',
        'thread_main',
        'hello',
        '[]',
        { ...baseCaps, vision: true, pdf: true, audio: false, video: false },
      );
      const ctx2 = loadTurnAgentContext(
        env.db,
        steward,
        env.dir,
        'hello',
        'thread_main',
        'hello',
        '[]',
        { ...baseCaps, vision: false, pdf: false, audio: false, video: false },
      );

      expect(ctx1.prefixSha256).toBe(ctx2.prefixSha256);
      expect(ctx1.promptParts.immutablePrefix).not.toContain('model_capabilities');
      expect(ctx1.promptParts.dynamicSuffix).toContain(
        'model_capabilities: vision=true pdf=true audio=false video=false',
      );
      expect(ctx2.promptParts.dynamicSuffix).toContain(
        'model_capabilities: vision=false pdf=false audio=false video=false',
      );
    } finally {
      env.cleanup();
    }
  });

  it('triggers non-blocking soft delegation nudge after >= 4 consecutive heavy steps and injects step-boundary inbox messages', async () => {
    const env = createTestEnv('ailora-nudge-inbox-');
    try {
      let step = 0;
      const seenPrompts: string[] = [];
      const gateway = createScriptedGateway(env.db, env.vault, async (rawOpts) => {
        step += 1;
        seenPrompts.push(JSON.stringify((rawOpts as { prompt?: unknown }).prompt));
        if (step <= SOFT_DELEGATION_NUDGE_HEAVY_STEPS) {
          return toolCallResponse('grep', { query: `pattern_${step}` }, `tc_heavy_${step}`);
        }
        return textResponse('Finished after soft nudge and inbox update.');
      });

      const tools: ToolSet = {
        grep: tool({
          description: 'Search workspace',
          inputSchema: z.object({ query: z.string() }),
          execute: async ({ query }) => ({ ok: true, hits: [query] }),
        }),
      };

      const nudgeCounts: number[] = [];
      let inboxDelivered = false;
      const result = await runUnifiedAgentLoop({
        role: 'main',
        traceId: 'tr_nudge',
        threadId: 'thread_main',
        gateway,
        scenario: 'dialogue',
        tier: 'balanced',
        systemPrompt: 'Main agent test',
        initialMessages: [{ role: 'user', content: 'Scan workspace' }],
        tools,
        streaming: false,
        onSoftDelegationNudge: (count) => nudgeCounts.push(count),
        pollInbox: () => {
          if (step === 2 && !inboxDelivered) {
            inboxDelivered = true;
            return [
              {
                id: 'inb_1',
                kind: 'user_message',
                senderLabel: 'user',
                text: 'Also check the auth directory while you are at it.',
              },
            ];
          }
          return [];
        },
      });

      expect(result.status).toBe('completed');
      expect(result.softDelegationNudgeCount).toBe(1);
      expect(nudgeCounts).toEqual([SOFT_DELEGATION_NUDGE_HEAVY_STEPS]);
      expect(result.inboxInjectedCount).toBe(1);
      expect(seenPrompts[2]).toContain('Also check the auth directory');
      expect(seenPrompts[SOFT_DELEGATION_NUDGE_HEAVY_STEPS]).toContain('<delegation_nudge');
    } finally {
      env.cleanup();
    }
  });
});

// =============================================================================
// 3. Lean Persona-Free Subagent Templates (<= 1,200 tok) & `fork` Anti-400 Sanitization
// =============================================================================
describe('ADR-0123 Pillar 3: Persona-free subagent prefixes & `fork` anti-400 tool sanitization', () => {
  it('keeps every built-in subagent template <= 1,200 tokens with ZERO persona docs or <self_manifest>', () => {
    const templates: readonly BuiltinSubagentTemplate[] = [
      'research',
      'worker',
      'browser',
      'email',
    ];
    for (const tpl of templates) {
      const allowedToolNames = toolsForSubagentTemplate(tpl, { hasEnabledMcpServers: true });
      const prompt = buildSubagentSystemPrompt({
        template: tpl,
        allowedToolNames,
        sandboxAvailable: true,
      });
      const tokens = estimateMaskingTokens(prompt);
      expect(tokens).toBeLessThanOrEqual(SUBAGENT_PREFIX_TARGET_MAX_TOKENS);
      expect(prompt).not.toContain('SOUL.md');
      expect(prompt).not.toContain('IDENTITY.md');
      expect(prompt).not.toContain('USER.md');
      expect(prompt).not.toContain('MEMORY.md');
      expect(prompt).not.toContain('<self_manifest>');
    }
  });

  it('sanitizes forked main history by projecting out-of-toolset tool calls into plain text (0 unknown tool_calls, user-aligned, <= 16 msgs / <= 24k tok)', () => {
    const mainHistory: ModelMessage[] = [
      { role: 'assistant', content: 'Leading orphan assistant message that must be trimmed.' },
      { role: 'user', content: 'Remember my preference and check my goals.' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Updating preference and goals.' },
          {
            type: 'tool-call',
            toolCallId: 'tc_mem',
            toolName: 'memory',
            input: { action: 'set_preference', key: 'tone', value: 'concise' },
          },
          {
            type: 'tool-call',
            toolCallId: 'tc_goals',
            toolName: 'manage_goals',
            input: { action: 'create', title: 'Q4 Launch' },
          },
          {
            type: 'tool-call',
            toolCallId: 'tc_present',
            toolName: 'present',
            input: { kind: 'media', asset_ids: ['avatar:all'] },
          },
          {
            type: 'tool-call',
            toolCallId: 'tc_read_ok',
            toolName: 'read',
            input: { path: 'README.md' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'tc_mem',
            toolName: 'memory',
            output: { type: 'text', value: '{"ok":true,"secret":"sk-leak-1234567890abcdef"}' },
          },
          {
            type: 'tool-result',
            toolCallId: 'tc_goals',
            toolName: 'manage_goals',
            output: { type: 'text', value: '{"ok":true,"goal_id":"gol_1"}' },
          },
          {
            type: 'tool-result',
            toolCallId: 'tc_present',
            toolName: 'present',
            output: { type: 'text', value: '{"ok":true,"rendered_count":1}' },
          },
          {
            type: 'tool-result',
            toolCallId: 'tc_read_ok',
            toolName: 'read',
            output: { type: 'text', value: '1: # Project README' },
          },
        ],
      },
      { role: 'assistant', content: 'All set! Now let us research competitors.' },
    ];

    for (const template of ['research', 'browser', 'email'] as const) {
      const allowed = new Set(toolsForSubagentTemplate(template, { hasEnabledMcpServers: false }));
      const fork = buildForkSubagentHistory({
        mainMessages: mainHistory,
        allowedToolNames: allowed,
      });

      expect(fork.messages.length).toBeGreaterThan(0);
      expect(fork.messages.length).toBeLessThanOrEqual(SUBAGENT_FORK_MAX_MESSAGES);
      expect(fork.estimatedTokens).toBeLessThanOrEqual(SUBAGENT_FORK_MAX_TOKENS);
      expect(fork.messages[0]?.role).toBe('user');
      expect(
        assertPairedToolMessagesIntegrity(fork.messages as unknown as MaskableModelMessage[]).ok,
      ).toBe(true);
      expect(fork.projectedDisallowedToolCount).toBeGreaterThanOrEqual(3);

      const serialized = JSON.stringify(fork.messages);
      expect(serialized).not.toContain('sk-leak-1234567890abcdef');
      for (const msg of fork.messages) {
        if (!Array.isArray(msg.content)) continue;
        for (const part of msg.content as readonly unknown[]) {
          if (!part || typeof part !== 'object') continue;
          const rec = part as Record<string, unknown>;
          if (rec['type'] === 'tool-call' || rec['type'] === 'tool-result') {
            expect(allowed.has(String(rec['toolName']))).toBe(true);
          }
        }
      }
    }
  });
});

// =============================================================================
// 4. All 4 Built-in Templates + Custom `workspace/agents/<slug>.md` Subtraction
// =============================================================================
describe('ADR-0123 Pillar 4: 4 built-in subagent templates + custom `<slug>.md` subtraction', () => {
  it('enforces exact tool counts for research (7/8 + readOnlyHint MCP), worker (22/23), browser (8 + session owner), email (4 least-privilege)', async () => {
    const env = createTestEnv('ailora-templates-');
    try {
      const gateway = createScriptedGateway(env.db, env.vault, async () => textResponse('ok'));
      const store = new RunStore(env.db);
      const factoryContexts: WorkspaceToolsFactoryContext[] = [];
      const mcpCatalog: readonly McpToolDescriptor[] = [
        { server: 'docs', name: 'search_docs', readOnlyHint: true, destructiveHint: false },
        { server: 'docs', name: 'delete_page', readOnlyHint: false, destructiveHint: true },
        { server: 'docs', name: 'mutate_no_hint', readOnlyHint: false, destructiveHint: false },
      ];
      let mcpCallCount = 0;
      const mcpExecutor: McpExecutorPort = {
        hasEnabledServers: () => true,
        listTools: async () => mcpCatalog,
        callTool: async (req) => {
          mcpCallCount += 1;
          return { ok: true, called: `${req.server}.${req.tool}` };
        },
      };

      const runtime = new SubagentRuntime({
        db: env.db,
        runStore: store,
        gateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
        sandboxAvailable: true,
        mcpExecutor,
        workspaceToolsFactory: (ctx) => {
          factoryContexts.push(ctx);
          return {};
        },
      });

      const mkParams = (
        runId: string,
        template: BuiltinSubagentTemplate,
        hasEnabledMcpServers: boolean,
        expectedRecipients?: readonly string[],
      ) => ({
        runId,
        threadId: 'thread_main',
        subagentName: `${template}-${runId}`,
        template,
        baseTemplate: template,
        allowedToolNames: toolsForSubagentTemplate(template, {
          hasEnabledMcpServers,
          sandboxAvailable: true,
        }),
        workspaceCwd: '.',
        sandboxAvailable: true,
        inboundEmail: false,
        expectedRecipients,
        apiProtocol: 'openai_chat' as const,
        modelCapabilities: { vision: false, pdf: false, audio: false, video: false },
        traceId: `tr_${runId}`,
        abortSignal: new AbortController().signal,
        onPendingVisualObservation: () => undefined,
      });

      // research: 7 without MCP / 8 with MCP + readOnlyWorkspace + readOnlyHint MCP guard
      const research7 = runtime.assembleSubagentTools(mkParams('run_r7', 'research', false));
      expect(Object.keys(research7)).toHaveLength(7);

      const research8 = runtime.assembleSubagentTools(mkParams('run_r8', 'research', true));
      expect(Object.keys(research8)).toHaveLength(8);
      expect(factoryContexts.find((c) => c.runId === 'run_r8')?.readOnlyWorkspace).toBe(true);

      const mcpListRes = (await research8['mcp']!.execute!(
        { action: 'list' },
        EXEC_OPTS('tc_mcp_list'),
      )) as { ok: boolean; tools: McpToolDescriptor[] };
      expect(mcpListRes.ok).toBe(true);
      expect(mcpListRes.tools).toHaveLength(1);
      expect(mcpListRes.tools[0]!.name).toContain('search_docs');
      expect(mcpListRes.tools[0]!.name).toContain('<external_data ');
      expect(mcpListRes.tools[0]!.name).toContain('trust="untrusted"');

      const mcpReadOnlyCall = (await research8['mcp']!.execute!(
        { action: 'call', server: 'docs', tool: 'search_docs', args: {} },
        EXEC_OPTS('tc_mcp_ok'),
      )) as { ok: boolean };
      expect(mcpReadOnlyCall.ok).toBe(true);
      expect(mcpCallCount).toBe(1);

      const mcpDestructiveDenied = (await research8['mcp']!.execute!(
        { action: 'call', server: 'docs', tool: 'delete_page', args: {} },
        EXEC_OPTS('tc_mcp_deny'),
      )) as { ok: boolean; error_code?: string };
      expect(mcpDestructiveDenied.ok).toBe(false);
      expect(mcpDestructiveDenied.error_code).toBe('ERR_POLICY_DENIED');
      expect(mcpCallCount).toBe(1);

      // worker: 22 without MCP / 23 with MCP
      const worker22 = runtime.assembleSubagentTools(mkParams('run_w22', 'worker', false));
      expect(Object.keys(worker22)).toHaveLength(22);

      const worker23 = runtime.assembleSubagentTools(mkParams('run_w23', 'worker', true));
      expect(Object.keys(worker23)).toHaveLength(23);

      // browser: ALWAYS 8 tools + per-run browserSessionOwnerRunId
      const browser8 = runtime.assembleSubagentTools(mkParams('run_b8', 'browser', true));
      expect(Object.keys(browser8)).toHaveLength(8);
      expect(factoryContexts.find((c) => c.runId === 'run_b8')?.browserSessionOwnerRunId).toBe(
        'run_b8',
      );

      // email: ALWAYS 4 tools, strictly forbids shell/write/edit/apply_patch/browser/mcp + binds expectedRecipients
      const email4 = runtime.assembleSubagentTools(
        mkParams('run_e4', 'email', true, ['alice@example.com']),
      );
      expect(Object.keys(email4).sort()).toEqual([
        'read',
        'request_human_checkpoint',
        'send_email',
        'send_message',
      ]);
      for (const forbidden of ['shell', 'write', 'edit', 'apply_patch', 'browser', 'mcp', 'git']) {
        expect(email4[forbidden]).toBeUndefined();
      }
      expect(factoryContexts.find((c) => c.runId === 'run_e4')?.expectedRecipients).toEqual([
        'alice@example.com',
      ]);
    } finally {
      env.cleanup();
    }
  });

  it('loads custom workspace/agents/<slug>.md and strictly subtracts SUBAGENT_FORBIDDEN_TOOL_NAMES', () => {
    const env = createTestEnv('ailora-custom-tpl-');
    try {
      const agentsDir = join(env.workspaceRoot, 'agents');
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(
        join(agentsDir, 'security-auditor.md'),
        [
          '---',
          'name: Security Auditor',
          'description: Audits repository files for security issues.',
          'base_template: research',
          'tools:',
          '  - read',
          '  - grep',
          '  - spawn_subagent',
          '  - present',
          '  - memory',
          '  - manage_goals',
          '  - delegate_worker',
          '---',
          'Inspect files carefully and report exact paths and line numbers to main.',
        ].join('\n'),
        'utf8',
      );

      const loaded = loadCustomSubagentTemplate(env.workspaceRoot, 'security-auditor');
      expect(loaded).not.toBeNull();
      expect(loaded!.slug).toBe('security-auditor');
      expect(loaded!.baseTemplate).toBe('research');
      expect(loaded!.resolvedTools).toContain('read');
      expect(loaded!.resolvedTools).toContain('grep');
      expect(loaded!.resolvedTools).toContain('send_message');
      for (const forbidden of SUBAGENT_FORBIDDEN_TOOL_NAMES) {
        expect(loaded!.resolvedTools).not.toContain(forbidden);
      }
    } finally {
      env.cleanup();
    }
  });
});

// =============================================================================
// 5. 4-Lane Caps, Heartbeat Fix, Paired Compaction, Model Honesty, Resume, Stop & Taint
// =============================================================================
describe('ADR-0123 Pillar 5: 4-Lane scheduling, Heartbeat fix, paired compaction, resume, stop & inbound_email taint', () => {
  it('enforces independent Lane 2 interactive (6) vs Lane 3 cron (2) concurrency caps', async () => {
    const env = createTestEnv('ailora-lanes-');
    try {
      let releaseAll!: () => void;
      const holdPromise = new Promise<void>((resolve) => {
        releaseAll = resolve;
      });
      const gateway = createScriptedGateway(env.db, env.vault, async () => {
        await holdPromise;
        return textResponse('done');
      });
      const store = new RunStore(env.db);
      const runtime = new SubagentRuntime({
        db: env.db,
        runStore: store,
        gateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
      });

      for (let i = 1; i <= MAX_ACTIVE_SUBAGENTS; i += 1) {
        const res = await runtime.spawnSubagent(
          {
            goal: `Interactive task ${i}`,
            template: 'research',
            name: `int-${i}`,
            context_mode: 'fresh',
            isolation: 'shared',
          },
          { threadId: 'thread_main', traceId: `tr_int_${i}`, lane: 'interactive' },
        );
        expect(res.ok).toBe(true);
      }

      const seventh = await runtime.spawnSubagent(
        {
          goal: 'Interactive task 7',
          template: 'research',
          name: 'int-7',
          context_mode: 'fresh',
          isolation: 'shared',
        },
        { threadId: 'thread_main', traceId: 'tr_int_7', lane: 'interactive' },
      );
      expect(seventh.ok).toBe(false);
      expect(seventh.error_code).toBe('ERR_CONFLICT');

      for (let c = 1; c <= MAX_ACTIVE_CRON_SUBAGENTS; c += 1) {
        const cronRes = await runtime.spawnSubagent(
          {
            goal: `Cron task ${c}`,
            template: 'research',
            name: `cron-${c}`,
            context_mode: 'fresh',
            isolation: 'shared',
          },
          { threadId: 'thread_main', traceId: `tr_cron_${c}`, lane: 'cron' },
        );
        expect(cronRes.ok).toBe(true);
        expect(cronRes.lane).toBe('cron');
      }

      const thirdCron = await runtime.spawnSubagent(
        {
          goal: 'Cron task 3',
          template: 'research',
          name: 'cron-3',
          context_mode: 'fresh',
          isolation: 'shared',
        },
        { threadId: 'thread_main', traceId: 'tr_cron_3', lane: 'cron' },
      );
      expect(thirdCron.ok).toBe(false);
      expect(thirdCron.error_code).toBe('ERR_CONFLICT');

      releaseAll();
      await runtime.waitForAllSubagents();
    } finally {
      env.cleanup();
    }
  });

  it('fixes heartbeat.ts paused-run starvation, enforces 5m window / 30m reflection deferral caps, and keeps pending approvals 0-delay/0-LLM', async () => {
    const env = createTestEnv('ailora-hb-fix-');
    try {
      const store = new RunStore(env.db);
      const gate = new AttentionGate(env.db, { dataDir: env.dir });
      // 2026-12-31 09:00 Asia/Shanghai = 2026-12-31T01:00:00.000Z
      const nineAmMs = Date.parse('2026-12-31T01:00:00.000Z');
      const userMsgMs = nineAmMs + 30 * 60_000; // 09:30 local
      const userMsgIso = new Date(userMsgMs).toISOString();

      withImmediateTx(env.db, () => {
        env.db.prepare("UPDATE user_state SET timezone = 'Asia/Shanghai' WHERE id = 1").run();
        env.db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
             VALUES ('msg_hb_u1', 'thread_main', 'user', ?, NULL, NULL, 0, ?)`,
          )
          .run(JSON.stringify({ text: 'Check my goals later' }), userMsgIso);
      });

      let judgeCalls = 0;
      const mockHbGateway = {
        isTierReady: () => true,
        isScenarioReady: () => true,
        generateText: async () => {
          judgeCalls += 1;
          return {
            text: '{"decision":"silent","reason":"nothing_new"}',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            costUsd: 0,
            provider: 'openai',
            model: 'mock',
            tier: 'fast_cheap' as const,
            finishReason: 'stop',
          };
        },
      };

      // 1) Fixed window (09:00) is NOT deferred by an active running subagent
      const runningRun = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'hb_running_subagent',
          trace_id: 'tr_hb_running',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Active subagent',
          intent: 'Running task',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: { max_rounds: 4, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
          input_refs: [],
        },
        new Date(nineAmMs - 5 * 60_000).toISOString(),
      ).run;
      store.transitionRun(runningRun.id, 'running', {
        nowIso: new Date(nineAmMs - 5 * 60_000).toISOString(),
      });

      const windowDuringSubagent = await runHeartbeatWake({
        db: env.db,
        gateway: mockHbGateway as never,
        gate,
        dataDir: env.dir,
        nowMs: nineAmMs + 60_000, // 09:01 local
      });
      expect(windowDuringSubagent.trigger).toBe('window');
      expect(windowDuringSubagent.skipped).toBe(false);

      // 2) PAUSED subagent MUST NOT starve quiet reflection (historic heartbeat.ts:442 fix!)
      store.transitionRun(runningRun.id, 'paused', { nowIso: userMsgIso });
      const reflectionAfterPaused = await runHeartbeatWake({
        db: env.db,
        gateway: mockHbGateway as never,
        gate,
        dataDir: env.dir,
        nowMs: userMsgMs + HEARTBEAT_QUIET_REFLECTION_MS + 60_000, // 09:46 local
      });
      expect(reflectionAfterPaused.trigger).toBe('reflection');
      expect(reflectionAfterPaused.skipped).toBe(false);

      // 3) Quiet reflection with a genuinely RUNNING subagent defers until HEARTBEAT_REFLECTION_MAX_DEFER_MS (30m), then fires!
      const secondMsgMs = userMsgMs + 60 * 60_000; // 10:30 local
      const secondMsgIso = new Date(secondMsgMs).toISOString();
      withImmediateTx(env.db, () => {
        env.db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
             VALUES ('msg_hb_u2', 'thread_main', 'user', ?, NULL, NULL, 0, ?)`,
          )
          .run(JSON.stringify({ text: 'Second reflection trigger' }), secondMsgIso);
      });
      store.transitionRun(runningRun.id, 'running', { nowIso: secondMsgIso });

      // At +16m (before 30m deferral cap): postponed because running subagent is active
      const deferredRefl = await runHeartbeatWake({
        db: env.db,
        gateway: mockHbGateway as never,
        gate,
        dataDir: env.dir,
        nowMs: secondMsgMs + HEARTBEAT_QUIET_REFLECTION_MS + 60_000,
      });
      expect(deferredRefl.skipped).toBe(true);
      expect(deferredRefl.reason).toBe('not_due');

      // At +15m + 30m + 1s (past 30m deferral cap): reflection fires instead of starving!
      const cappedRefl = await runHeartbeatWake({
        db: env.db,
        gateway: mockHbGateway as never,
        gate,
        dataDir: env.dir,
        nowMs:
          secondMsgMs + HEARTBEAT_QUIET_REFLECTION_MS + HEARTBEAT_REFLECTION_MAX_DEFER_MS + 1_000,
      });
      expect(cappedRefl.trigger).toBe('reflection');
      expect(cappedRefl.skipped).toBe(false);

      // 4) Fixed window (13:00) defers briefly on live main stream, then stops deferring after HEARTBEAT_WINDOW_MAX_DEFER_MS (5m)
      const onePmMs = Date.parse('2026-12-31T05:00:00.000Z'); // 13:00 Asia/Shanghai
      const onePmIso = new Date(onePmMs).toISOString();
      const failedRun = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'hb_failed_candidate',
          trace_id: 'tr_hb_failed',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Failed nightly sync',
          intent: 'Nightly sync',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: { max_rounds: 4, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
          input_refs: [],
        },
        new Date(onePmMs - 5 * 60_000).toISOString(),
      ).run;
      store.transitionRun(failedRun.id, 'running', {
        nowIso: new Date(onePmMs - 4 * 60_000).toISOString(),
      });
      store.transitionRun(failedRun.id, 'failed', {
        nowIso: new Date(onePmMs - 3 * 60_000).toISOString(),
      });
      withImmediateTx(env.db, () => {
        env.db
          .prepare(
            `INSERT INTO active_streams (stream_id, thread_id, status, created_at, updated_at)
             VALUES ('str_live', 'thread_main', 'streaming', ?, ?)`,
          )
          .run(onePmIso, onePmIso);
      });
      const deferredWindow = await runHeartbeatWake({
        db: env.db,
        gateway: mockHbGateway as never,
        gate,
        dataDir: env.dir,
        nowMs: onePmMs + 10_000,
      });
      expect(deferredWindow.reason).toBe('user_actively_engaged');

      const cappedWindow = await runHeartbeatWake({
        db: env.db,
        gateway: mockHbGateway as never,
        gate,
        dataDir: env.dir,
        nowMs: onePmMs + HEARTBEAT_WINDOW_MAX_DEFER_MS + 1_000,
      });
      expect(cappedWindow.trigger).toBe('window');
      expect(cappedWindow.reason).not.toBe('user_actively_engaged');

      // 5) Pending approval event stays 0-delay / 0-LLM even while live stream + running subagent are active!
      const judgeCallsBeforeApproval = judgeCalls;
      const approvalNowMs = onePmMs + 20 * 60_000;
      const approvalNowIso = new Date(approvalNowMs).toISOString();
      withImmediateTx(env.db, () => {
        env.db
          .prepare(
            `INSERT INTO approvals (id, run_id, card_message_id, connector, destination, use_case, impact_summary, scope, risk_tier, status, expires_at, created_at)
             VALUES ('apr_urgent_1', ?, 'msg_apr_1', 'email', 'alice@example.com', 'email_send', 'Send report to alice@example.com', 'once', 'medium', 'pending', ?, ?)`,
          )
          .run(
            runningRun.id,
            new Date(approvalNowMs + 24 * 60 * 60_000).toISOString(),
            approvalNowIso,
          );
      });
      requestHeartbeatEvent(env.db, {
        trigger: 'approval:apr_urgent_1',
        nowMs: approvalNowMs,
        delayMs: 0,
      });
      const approvalWake = await runHeartbeatWake({
        db: env.db,
        gateway: mockHbGateway as never,
        gate,
        dataDir: env.dir,
        nowMs: approvalNowMs,
      });
      expect(approvalWake.decision).toBe('notify');
      expect(approvalWake.candidate_kind).toBe('waiting_approval');
      expect(judgeCalls).toBe(judgeCallsBeforeApproval);
    } finally {
      env.cleanup();
    }
  });

  it('preserves strict paired assistant(tool-call) <-> tool(tool-result) integrity across observation masking, visual masking, spill & compaction', () => {
    const env = createTestEnv('ailora-paired-mask-');
    try {
      const longPayload = 'A'.repeat(TOOL_OUTPUT_SPILL_DEFAULT_BYTES + 4_000);
      const spillRes = spillOversizedToolOutput({
        spillDir: env.spillDir,
        toolName: 'shell',
        rawText: longPayload,
      });
      expect(spillRes.spilled).toBe(true);
      expect(spillRes.spillRelPath).toContain('.scratch/tool-outputs/');

      const msgs: MaskableModelMessage[] = [
        { role: 'user', content: 'Start debugging' },
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', toolCallId: 'c1', toolName: 'shell', input: { command: 'ls' } },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'shell',
              output: { type: 'text', value: longPayload },
            },
          ],
        },
        createTemporaryVisualObservationMessage({
          path: 'screenshot.png',
          mimeType: 'image/png',
          summary: 'Chart preview',
          modality: 'image',
          imageBytes: makeMinimalPng(200, 100),
          width: 200,
          height: 100,
        }),
        { role: 'user', content: 'Check step 2' },
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', toolCallId: 'c2', toolName: 'read', input: { path: 'a.ts' } },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c2',
              toolName: 'read',
              output: { type: 'text', value: 'B'.repeat(8000) },
            },
          ],
        },
        { role: 'assistant', content: 'Done debugging.' },
      ];

      const visualMasked = maskOldVisualObservations(msgs);
      expect(JSON.stringify(visualMasked)).toContain('<visual_observation_masked');
      expect(JSON.stringify(visualMasked)).not.toContain(TEMPORARY_VISUAL_OBSERVATION_MARKER);

      const trajMasked = maskModelTrajectoryObservations(visualMasked, {
        keepRecentUnits: 1,
        largeResultTokenThreshold: 200,
      });
      expect(assertPairedToolMessagesIntegrity(trajMasked).ok).toBe(true);

      const compacted = compactPairedModelMessages(visualMasked, {
        summaryText: 'Earlier steps summarized.',
        maxTokens: 600,
        targetTokens: 300,
      });
      expect(compacted.compacted).toBe(true);
      expect(assertPairedToolMessagesIntegrity(compacted.messages).ok).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it('supports seamless resume of paused/failed/completed subagents, cascading stop hooks, diagnosable errors, and inbound_email taint isolation', async () => {
    const env = createTestEnv('ailora-resume-stop-');
    try {
      let attempt = 0;
      const gateway = createScriptedGateway(env.db, env.vault, async () => {
        attempt += 1;
        if (attempt === 1) {
          return toolCallResponse(
            'send_message',
            { to: 'main', kind: 'done', content: 'Phase 1 finished.' },
            'tc_p1',
          );
        }
        return toolCallResponse(
          'send_message',
          { to: 'main', kind: 'done', content: 'Phase 2 resumed seamlessly.' },
          'tc_p2',
        );
      });
      const store = new RunStore(env.db);
      const cleanupCalls: string[] = [];
      const runtime = new SubagentRuntime({
        db: env.db,
        runStore: store,
        gateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
        createWorktree: async ({ runId }) => ({ worktreeRelCwd: `worktrees/${runId}` }),
        cleanupWorktree: async ({ runId }) => {
          cleanupCalls.push(`worktree:${runId}`);
        },
        quiesceSandboxJobs: async (runId) => {
          cleanupCalls.push(`sandbox:${runId}`);
        },
        closeBrowserSessionsForRun: async (runId) => {
          cleanupCalls.push(`browser:${runId}`);
        },
        processTreeKill: async (runId) => {
          cleanupCalls.push(`proc:${runId}`);
        },
      });

      const spawned = await runtime.spawnSubagent(
        {
          goal: 'Run phase 1',
          template: 'research',
          name: 'resumable-1',
          context_mode: 'fresh',
          isolation: 'shared',
        },
        { threadId: 'thread_main', traceId: 'tr_res_1', lane: 'interactive' },
      );
      expect(spawned.ok).toBe(true);
      await runtime.waitForSubagent(spawned.run_id!);
      expect(store.getRunById(spawned.run_id!)?.status).toBe('completed');

      saveSubagentConversationV1(env.db, {
        runId: spawned.run_id!,
        template: 'research',
        workspaceCwd: '.',
        messages: [
          { role: 'user', content: 'Original goal' },
          { role: 'assistant', content: 'Phase 1 done.' },
        ],
        stepIndex: 1,
      });
      expect(loadSubagentConversationV1(env.db, spawned.run_id!)?.messages.length).toBe(2);

      const resumedMsg = await runtime.sendMessageFromMain({
        threadId: 'thread_main',
        to: 'resumable-1',
        kind: 'instruction',
        content: 'Please also verify phase 2.',
      });
      expect(resumedMsg.ok).toBe(true);
      expect(resumedMsg.resumed).toBe(true);
      await runtime.waitForSubagent(spawned.run_id!);
      const msgs = listAgentMessagesByRun(env.db, spawned.run_id!);
      expect(msgs.some((m) => m.content.includes('Phase 2 resumed seamlessly'))).toBe(true);

      // Pause & resume via manage_subagents(action='resume')
      store.reopenSubagentRunForResume(spawned.run_id!);
      store.transitionRun(spawned.run_id!, 'paused');
      const resumedPaused = await runtime.manageSubagents(
        {
          action: 'resume',
          run_id: spawned.run_id!,
          include_recent: false,
          instruction: 'Continue',
        },
        { threadId: 'thread_main' },
      );
      expect(resumedPaused.ok).toBe(true);
      await runtime.waitForSubagent(spawned.run_id!);

      // Seed secondary threads so FK constraints on runs/agent_messages/thread_inbox hold cleanly
      const seedTs = new Date().toISOString();
      withImmediateTx(env.db, () => {
        for (const tid of ['thread_stop', 'thread_fail', 'thread_email']) {
          env.db
            .prepare(
              `INSERT OR IGNORE INTO threads (id, kind, title, created_at, updated_at)
               VALUES (?, 'branch', ?, ?, ?)`,
            )
            .run(tid, tid, seedTs, seedTs);
        }
      });

      // Cascading stop hooks on git_worktree subagent
      let releaseHold!: () => void;
      const hold = new Promise<void>((r) => {
        releaseHold = r;
      });
      const holdGateway = createScriptedGateway(env.db, env.vault, async () => {
        await hold;
        return textResponse('never');
      });
      const stopRuntime = new SubagentRuntime({
        db: env.db,
        runStore: store,
        gateway: holdGateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
        createWorktree: async ({ runId }) => ({ worktreeRelCwd: `worktrees/${runId}` }),
        cleanupWorktree: async ({ runId }) => {
          cleanupCalls.push(`worktree:${runId}`);
        },
        quiesceSandboxJobs: async (runId) => {
          cleanupCalls.push(`sandbox:${runId}`);
        },
        closeBrowserSessionsForRun: async (runId) => {
          cleanupCalls.push(`browser:${runId}`);
        },
        processTreeKill: async (runId) => {
          cleanupCalls.push(`proc:${runId}`);
        },
      });
      const wtSpawned = await stopRuntime.spawnSubagent(
        {
          goal: 'Isolated worktree job',
          template: 'worker',
          name: 'wt-stop-1',
          context_mode: 'fresh',
          isolation: 'git_worktree',
        },
        { threadId: 'thread_stop', traceId: 'tr_stop_1', lane: 'interactive' },
      );
      expect(wtSpawned.ok).toBe(true);
      const stopOutcome = await stopRuntime.manageSubagents(
        {
          action: 'stop',
          run_id: wtSpawned.run_id!,
          include_recent: false,
          reason: 'user_cancelled',
        },
        { threadId: 'thread_stop' },
      );
      expect(stopOutcome.ok).toBe(true);
      expect(stopOutcome.status).toBe('cancelled');
      expect(cleanupCalls).toContain(`worktree:${wtSpawned.run_id!}`);
      expect(cleanupCalls).toContain(`sandbox:${wtSpawned.run_id!}`);
      expect(cleanupCalls).toContain(`browser:${wtSpawned.run_id!}`);
      expect(cleanupCalls).toContain(`proc:${wtSpawned.run_id!}`);
      releaseHold();

      // Diagnosable subagent failure routes structured error to agent_messages + thread_inbox
      const failGateway = createScriptedGateway(env.db, env.vault, async () => {
        throw new Error('Upstream model timeout during subagent run');
      });
      const failRuntime = new SubagentRuntime({
        db: env.db,
        runStore: store,
        gateway: failGateway,
        dataDir: env.dir,
        workspaceRoot: env.workspaceRoot,
      });
      const failingSpawn = await failRuntime.spawnSubagent(
        {
          goal: 'Will fail deterministically',
          template: 'research',
          name: 'fail-1',
          context_mode: 'fresh',
          isolation: 'shared',
        },
        { threadId: 'thread_fail', traceId: 'tr_fail_1', lane: 'interactive' },
      );
      expect(failingSpawn.ok).toBe(true);
      await failRuntime.waitForSubagent(failingSpawn.run_id!);
      const errMsgs = listAgentMessagesByRun(env.db, failingSpawn.run_id!);
      expect(errMsgs.some((m) => m.kind === 'error' && m.content.includes('timeout'))).toBe(true);
      const failInbox = listThreadInbox(env.db, 'thread_fail', { statuses: ['pending'] });
      expect(failInbox.some((item) => item.kind === 'subagent_message')).toBe(true);

      // `inbound_email` taint checks: blocks ACP/A2A, blocks present(kind='setup'), strips main tools, skips claims
      const taintedAcp = await runtime.spawnSubagent(
        {
          goal: 'External agent',
          template: 'worker',
          context_mode: 'fresh',
          isolation: 'shared',
          runtime_backend: 'acp',
        },
        { threadId: 'thread_email', traceId: 'tr_em_1', originChannel: 'inbound_email' },
      );
      expect(taintedAcp.ok).toBe(false);
      expect(taintedAcp.error_code).toBe('ERR_POLICY_DENIED');

      const emailMainTools = createInteractionAgentTools({
        db: env.db,
        runStore: store,
        threadId: 'thread_email',
        traceId: 'tr_em_2',
        originChannel: 'inbound_email',
        dataDir: env.dir,
        flushEvents: () => undefined,
      });
      expect(emailMainTools['memory']).toBeUndefined();
      expect(emailMainTools['manage_goals']).toBeUndefined();
      expect(emailMainTools['manage_plugins']).toBeUndefined();
      expect(emailMainTools['mcp']).toBeUndefined();

      const setupBlocked = (await emailMainTools['present']!.execute!(
        { kind: 'setup', setup_kind: 'email_setup', title: 'Setup' },
        EXEC_OPTS('tc_setup_em'),
      )) as { ok: boolean; error_code?: string };
      expect(setupBlocked.ok).toBe(false);
      expect(setupBlocked.error_code).toBe('ERR_POLICY_DENIED');

      // Steward claims skips inbound_email turns & raw large tool outputs
      let claimLlmCalls = 0;
      const claimsGateway = createScriptedGateway(env.db, env.vault, async () => {
        claimLlmCalls += 1;
        return textResponse('[]');
      });
      const steward = new MemorySteward(env.db, claimsGateway);
      await steward.processTurnAsync({
        traceId: 'tr_cl_1',
        threadId: 'thread_email',
        messageId: 'msg_em_1',
        userText: 'Please remember I love spicy food.',
        originChannel: 'inbound_email',
      });
      await steward.processTurnAsync({
        traceId: 'tr_cl_2',
        threadId: 'thread_main',
        messageId: 'msg_dump_1',
        userText: 'X'.repeat(5_000),
      });
      expect(claimLlmCalls).toBe(0);

      // Direct agent_messages CRUD sanity check
      const inserted = insertAgentMessage(env.db, {
        threadId: 'thread_main',
        runId: spawned.run_id!,
        fromRole: 'main',
        fromAgentId: 'main',
        toRole: 'subagent',
        toAgentId: spawned.run_id!,
        kind: 'instruction',
        content: 'Direct check',
      });
      expect(inserted.id).toMatch(/^amsg_/);
    } finally {
      env.cleanup();
    }
  });
});
