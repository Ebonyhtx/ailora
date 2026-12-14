/**
 * Post-turn action validator (`ADR-0021` §2.6).
 *
 * The model may describe work it did, but it may not claim work it never started. This
 * deterministic check looks for first-person completion claims and verifies that a tool
 * with the corresponding side effect actually ran successfully in this turn. It replaces
 * the retired semantic intent router as the safety net against "只说不做".
 */
export type TurnEvidenceCategory = 'delegate' | 'commitment' | 'watch' | 'memory' | 'collection';

export interface TurnToolEvidence {
  readonly name: string;
  readonly ok: boolean;
}

export interface TurnClaim {
  readonly category: TurnEvidenceCategory;
  readonly text: string;
}

export interface TurnClaimCheck {
  readonly suspicious: boolean;
  readonly claims: readonly TurnClaim[];
  readonly missing: readonly TurnEvidenceCategory[];
}

const CLAIM_PATTERNS: ReadonlyArray<{
  readonly category: TurnEvidenceCategory;
  readonly pattern: RegExp;
}> = [
  {
    category: 'delegate',
    pattern:
      /(?:^|[。！？!?\n，,])\s*(?:我\s*)?(?:已经|已|都|这就|刚刚)?\s*(?:帮你|替你|给你)?\s*(?:写好|写完|写成了?|做好|做完|建好|创建好|生成好|生成完|保存好|存好|放进收藏|放入收藏|上传好|改好|更新好|整理好|交办|安排下去|派给|正在写|正在做|在台下做|在台下写)/m,
  },
  {
    category: 'delegate',
    pattern:
      /(?:文档|文件|报告|文章|笔记|散文|手册|表格|幻灯片|PPT|PDF|应用|页面|网页|代码|补丁|方案)\s*(?:已经|已|都)?\s*(?:写好|写完|做好|建好|生成好|保存好|存好|放进收藏|放入收藏|改好|更新好|整理好)/,
  },
  {
    category: 'commitment',
    pattern:
      /(?:提醒|闹钟|定时|日程|约定)\s*(?:已经|已|都|也)?\s*(?:设好|设置好|建好|加好|安排好|定好|排好)/,
  },
  {
    category: 'watch',
    pattern:
      /(?:已经|已|都)\s*(?:把.{0,20})?(?:记在|收进|放进|加入|存进|挂到)\s*(?:了)?\s*(?:关注|追踪|watch)/,
  },
  {
    category: 'memory',
    pattern:
      /(?:已经|已|都)\s*(?:把.{0,20})?(?:记住|记下|记好|调整好|改好|更新好).{0,12}(?:偏好|习惯|称呼|以后|不再|别)/,
  },
  {
    category: 'collection',
    pattern:
      /(?:已经|已|都)\s*(?:把.{0,20})?(?:恢复|还原|清空|删掉|删除)(?:了)?\s*(?:收藏|回收站|文件|应用)/,
  },
];

const NEGATION_BEFORE = /(?:还没|没有|没|尚未|未曾|不曾|不用|不必|不需要|不需要再)\s*$/;

function isNegated(text: string, index: number): boolean {
  const window = text.slice(Math.max(0, index - 8), index);
  return NEGATION_BEFORE.test(window);
}

function evidenceSatisfies(
  category: TurnEvidenceCategory,
  evidence: readonly TurnToolEvidence[],
): boolean {
  switch (category) {
    case 'delegate':
      return evidence.some((e) => e.ok && e.name === 'delegate_worker');
    case 'commitment':
      return evidence.some((e) => e.ok && e.name === 'manage_commitment');
    case 'watch':
      return evidence.some((e) => e.ok && e.name === 'manage_watch');
    case 'memory':
      return evidence.some(
        (e) => e.ok && (e.name === 'update_preference' || e.name === 'propose_personality_edit'),
      );
    case 'collection':
      return evidence.some((e) => e.ok && e.name === 'manage_collection_trash');
  }
}

export function findUnbackedCompletionClaims(
  replyText: string,
  evidence: readonly TurnToolEvidence[],
): TurnClaimCheck {
  const deduped = new Map<TurnEvidenceCategory, TurnClaim>();
  for (const { category, pattern } of CLAIM_PATTERNS) {
    const match = pattern.exec(replyText);
    if (!match || match.index === undefined) continue;
    if (isNegated(replyText, match.index)) continue;
    if (evidenceSatisfies(category, evidence)) continue;
    if (!deduped.has(category)) {
      deduped.set(category, {
        category,
        text: replyText
          .slice(match.index, match.index + 48)
          .replace(/\s+/g, ' ')
          .trim(),
      });
    }
  }
  const claims = [...deduped.values()];
  return {
    suspicious: claims.length > 0,
    claims,
    missing: claims.map((claim) => claim.category),
  };
}

export function buildClaimCorrectionPrompt(claims: readonly TurnClaim[]): string {
  const missing = claims.map((claim) => `「${claim.text}」`).join('、');
  return [
    '<turn_validator>',
    `Your previous draft claimed completion: ${missing}. No matching tool ran successfully in this turn.`,
    'Do one of two things now:',
    '1. Call the correct tool (`delegate_worker` for files/documents/apps/research, `manage_commitment` for reminders, `manage_watch` for goals, `update_preference` / `propose_personality_edit` for memory).',
    '2. If you are not going to do it now, rewrite the reply honestly: say it has not been done yet and ask whether to start.',
    'Do not repeat the completion claim without a tool call. Return only the user-facing reply.',
    '</turn_validator>',
  ].join('\n');
}

export function buildHonestFallbackReply(claims: readonly TurnClaim[]): string {
  if (claims.some((claim) => claim.category === 'delegate')) {
    return '抱歉，我刚才说快了：这件事还没有真正交到台下，也没有生成文件。要我现在就开始做吗？';
  }
  if (claims.some((claim) => claim.category === 'commitment')) {
    return '抱歉，我刚才说快了：提醒还没有真正设好。要我现在替你设上吗？';
  }
  if (claims.some((claim) => claim.category === 'watch')) {
    return '抱歉，我刚才说快了：这件事还没有真正记进关注。要我现在记下吗？';
  }
  if (claims.some((claim) => claim.category === 'memory')) {
    return '抱歉，我刚才说快了：这条偏好还没有真正记下来。要我现在记住吗？';
  }
  return '抱歉，我刚才说快了：这件事还没有真正办成。要我现在去做吗？';
}
