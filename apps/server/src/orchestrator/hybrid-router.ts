import type { SopSpec, WorkerAdapterKind } from '@ailora/protocol';
import { z } from 'zod';
import type { ModelGateway } from '../llm/index.js';
import { BUILT_IN_SOPS, type BuiltInSopId } from './built-in-sops.js';

export type HybridRouteStage = 'L0_deterministic' | 'L1_sop_dag' | 'L2_llm_planner';

export interface RouteTurnInput {
  readonly threadId: string;
  readonly text: string;
  readonly hasAttachments: boolean;
  readonly activeRunId?: string | undefined;
  readonly traceId: string;
}

export interface HybridRouteDecision {
  readonly stage: HybridRouteStage;
  readonly action: 'spark' | 'direct' | 'dispatch' | 'steer' | 'cancel' | 'parallel_split';
  readonly adapter: WorkerAdapterKind;
  readonly sopId?: BuiltInSopId | undefined;
  readonly title?: string | undefined;
  readonly acceptanceCriteria?: readonly string[] | undefined;
  readonly subtasks?:
    | ReadonlyArray<{
        readonly title: string;
        readonly intent: string;
        readonly adapter?: WorkerAdapterKind | undefined;
      }>
    | undefined;
}

const L2PlannerDecisionSchema = z
  .object({
    action: z.enum(['direct', 'dispatch', 'steer', 'parallel_split']),
    adapter: z.enum(['builtin', 'codex', 'claude_code', 'acp', 'http_agent']).default('builtin'),
    title: z.string().max(120).optional(),
    acceptance_criteria: z.array(z.string().max(240)).max(6).optional(),
    subtasks: z
      .array(
        z.object({
          title: z.string().min(1).max(80),
          intent: z.string().min(1).max(400),
          adapter: z.enum(['builtin', 'codex', 'claude_code', 'acp', 'http_agent']).optional(),
        }),
      )
      .max(3)
      .optional(),
  })
  .strict();

/**
 * A request to produce documents/files is always a durable Worker deliverable,
 * never a Direct Turn that can merely claim it dispatched one.
 */
export function isDocumentIntent(text: string): boolean {
  const zh =
    /(?:写|撰写|起草|生成|整理|输出|做|准备|给我)\s*(?:\d+\s*[份个篇册本]|[一二三四五六七八九十两]+\s*[份个篇册本]|几[份个篇册本])?\s*(?:MD|md|Markdown|markdown|文档|文件|报告|笔记|文章|短文|手册|清单|表格|幻灯片|PPT|PDF|Word|Excel)/;
  const en =
    /(?:write|draft|generate|create|prepare|produce)\s+(?:\d+\s+)?(?:md|markdown|documents?|files?|reports?|notes?|essays?|articles?|slides?|decks?|pdfs?|spreadsheets?)/i;
  return zh.test(text) || en.test(text);
}

/**
 * Verifies an SOP step DAG contains zero cycles using topological Kahn traversal.
 */
export function verifySopDagAcyclic(spec: SopSpec): boolean {
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const s of spec.steps) {
    inDegree.set(s.step_id, 0);
    dependents.set(s.step_id, []);
  }
  for (const s of spec.steps) {
    for (const dep of s.depends_on) {
      if (!inDegree.has(dep)) return false;
      inDegree.set(s.step_id, (inDegree.get(s.step_id) ?? 0) + 1);
      dependents.get(dep)!.push(s.step_id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const nxt of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(nxt) ?? 0) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  return visited === spec.steps.length;
}

/**
 * Three-stage Hybrid ROUTER (`L0 Deterministic Rules` -> `L1 Acyclic SOP/DAG` -> `L2 Cached LLM Planner`):
 * minimizes token overhead for everyday chat while enabling parallel multi-worker planning on demand.
 */
export class HybridRouter {
  constructor(private readonly gateway: ModelGateway) {}

  async routeTurn(input: RouteTurnInput): Promise<HybridRouteDecision> {
    const trimmed = input.text.trim();

    // L0: Deterministic 0-token rules
    if (/^(?:\/spark\s+|记一下[:：\s]*)/i.test(trimmed)) {
      return {
        stage: 'L0_deterministic',
        action: 'spark',
        adapter: 'builtin',
      };
    }

    if (input.activeRunId && /^(?:停下|停止|取消任务|\/stop|\/cancel)\b/i.test(trimmed)) {
      return {
        stage: 'L0_deterministic',
        action: 'cancel',
        adapter: 'builtin',
      };
    }

    if (
      isDocumentIntent(trimmed) ||
      /^(?:\/run\s+|我要创建一个应用|创建一个应用|帮我(?:在后台|自动|调研并整理|加一个?画板|建一个?画板|新建画板|创建画板|加一个?应用|建一个?应用)|Help me create (?:a board|an app))/i.test(
        trimmed,
      )
    ) {
      return {
        stage: 'L0_deterministic',
        action: 'dispatch',
        adapter: 'builtin',
        title: trimmed.replace(/^\/run\s+/i, '').slice(0, 64),
      };
    }

    // L1: Deterministic Acyclic SOP/DAG Matcher
    const sopId = this.matchBuiltInSop(trimmed);
    if (sopId) {
      const matchedSop = BUILT_IN_SOPS.find((s) => s.id === sopId);
      if (matchedSop && verifySopDagAcyclic(matchedSop.spec)) {
        return {
          stage: 'L1_sop_dag',
          action: 'dispatch',
          adapter: 'builtin',
          sopId,
          title: matchedSop.titleZh,
        };
      }
    }

    // L0 Fast-path: reserve L2 planner strictly for ambiguous multi-step/parallel action requests
    // Simple single-URL checks ("https://... 这个网页你能访问吗") remain direct so CHAT reads them directly.
    const isSimpleUrlCheck =
      /^[\s\S]*https?:\/\/[^\s]+[\s\S]{0,36}$/i.test(trimmed) &&
      !/(?:编写|开发|同时|分别|并行|构建|生成应用|计算器|build|parallel)/i.test(trimmed);
    const needsL2Planner =
      !isSimpleUrlCheck &&
      trimmed.length > 42 &&
      !/(?:^请问|^聊聊|^你好|^早|^晚安|^谢谢)/.test(trimmed) &&
      /(?:编写|开发|爬虫|抓取|计算器|网页|调研并|分析并|同时|分别|并行|修改代码|脚本|refactor|build|script|implement)/i.test(
        trimmed,
      );
    if (!needsL2Planner || !this.gateway.isScenarioReady('quick')) {
      return {
        stage: 'L0_deterministic',
        action: input.activeRunId && trimmed.length <= 28 ? 'steer' : 'direct',
        adapter: 'builtin',
      };
    }

    // L2: Cached lightweight LLM router for ambiguous/parallel multi-step requests
    try {
      const res = await this.gateway.generateText({
        tier: 'fast_cheap',
        scenario: 'quick',
        plane: 'orchestrator',
        layer: 'router',
        traceId: input.traceId,
        cacheKey: 'ailora:router:v1',
        disableReasoning: true,
        maxOutputTokens: 256,
        system: [
          'Classify user turns into strictly valid JSON for an orchestrator router.',
          'Schema: {"action":"direct"|"dispatch"|"steer"|"parallel_split","adapter":"builtin"|"codex"|"claude_code"|"acp"|"http_agent","title"?:string,"acceptance_criteria"?:string[],"subtasks"?:[{"title":string,"intent":string}]}',
          'Use "direct" for normal conversation/advice, "dispatch" for one autonomous deliverable, "parallel_split" ONLY when explicitly independent parallel tracks are asked.',
        ].join('\n'),
        prompt: JSON.stringify({
          has_active_run: Boolean(input.activeRunId),
          has_attachments: input.hasAttachments,
          user_text: trimmed.slice(0, 600),
        }),
      });
      const rawJson = res.text.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
      const parsed = L2PlannerDecisionSchema.safeParse(JSON.parse(rawJson));
      if (parsed.success) {
        return {
          stage: 'L2_llm_planner',
          action: parsed.data.action,
          adapter: parsed.data.adapter,
          ...(parsed.data.title ? { title: parsed.data.title } : {}),
          ...(parsed.data.acceptance_criteria
            ? { acceptanceCriteria: parsed.data.acceptance_criteria }
            : {}),
          ...(parsed.data.subtasks ? { subtasks: parsed.data.subtasks } : {}),
        };
      }
    } catch {
      // Fail gracefully to deterministic direct chat route
    }

    return {
      stage: 'L0_deterministic',
      action: 'direct',
      adapter: 'builtin',
    };
  }

  private matchBuiltInSop(text: string): BuiltInSopId | null {
    if (
      /(?:案头晨报|每日晨报|daily\s*digest)/i.test(text) &&
      /(?:生成|来一份|运行|跑一下|run)/i.test(text)
    ) {
      return 'sop.digest.daily';
    }
    if (
      /(?:每周回顾|周报手记|weekly\s*review)/i.test(text) &&
      /(?:生成|整理|运行|run)/i.test(text)
    ) {
      return 'sop.review.weekly';
    }
    if (
      /(?:整理收藏|整理关注|library\s*triage)/i.test(text) &&
      /(?:自动|台下|运行|整理一遍)/i.test(text)
    ) {
      return 'sop.library.triage';
    }
    return null;
  }
}
