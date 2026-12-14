import type { WorkerAdapterKind } from '@ailora/protocol';
import { BUILT_IN_SOPS, type BuiltInSopId } from '../orchestrator/index.js';

/**
 * Temporary rollback path for the retired semantic router.
 *
 * Set `AILORA_LEGACY_SEMANTIC_ROUTER=1` to pre-route document/SOP phrasings exactly as the
 * old `HybridRouter` did. Default is off. This file is scheduled for deletion in Wave 3;
 * it exists only so a deployment can fall back for one release without a code revert.
 */
export interface LegacySemanticRoute {
  readonly action: 'dispatch' | 'direct';
  readonly intent: string;
  readonly title?: string | undefined;
  readonly sopId?: BuiltInSopId | undefined;
  readonly adapter: WorkerAdapterKind;
}

export function isLegacyDocumentIntent(text: string): boolean {
  const zh =
    /(?:写|撰写|起草|生成|整理|输出|做|准备|给我)\s*(?:\d+\s*[份个篇册本]|[一二三四五六七八九十两]+\s*[份个篇册本]|几[份个篇册本])?\s*(?:MD|md|Markdown|markdown|文档|文件|报告|笔记|文章|短文|手册|清单|表格|幻灯片|PPT|PDF|Word|Excel)/;
  const en =
    /(?:write|draft|generate|create|prepare|produce)\s+(?:\d+\s+)?(?:md|markdown|documents?|files?|reports?|notes?|essays?|articles?|slides?|decks?|pdfs?|spreadsheets?)/i;
  return zh.test(text) || en.test(text);
}

function matchLegacyBuiltInSop(text: string): BuiltInSopId | null {
  if (
    /(?:案头晨报|每日晨报|daily\s*digest)/i.test(text) &&
    /(?:生成|来一份|运行|跑一下|run)/i.test(text)
  ) {
    return 'sop.digest.daily';
  }
  if (/(?:每周回顾|周报手记|weekly\s*review)/i.test(text) && /(?:生成|整理|运行|run)/i.test(text)) {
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

export function resolveLegacySemanticRoute(text: string): LegacySemanticRoute {
  const trimmed = text.trim();
  if (
    isLegacyDocumentIntent(trimmed) ||
    /^(?:\/run\s+|我要创建一个应用|创建一个应用|帮我(?:在后台|自动|调研并整理|加一个?画板|建一个?画板|新建画板|创建画板|加一个?应用|建一个?应用)|Help me create (?:a board|an app))/i.test(
      trimmed,
    )
  ) {
    return {
      action: 'dispatch',
      intent: trimmed.replace(/^\/run\s+/i, ''),
      title: trimmed.replace(/^\/run\s+/i, '').slice(0, 64),
      adapter: 'builtin',
    };
  }

  const sopId = matchLegacyBuiltInSop(trimmed);
  if (sopId) {
    const matched = BUILT_IN_SOPS.find((s) => s.id === sopId);
    if (matched) {
      return {
        action: 'dispatch',
        intent: trimmed,
        title: matched.titleZh,
        sopId,
        adapter: 'builtin',
      };
    }
  }

  return { action: 'direct', intent: trimmed, adapter: 'builtin' };
}
