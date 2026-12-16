/**
 * Post-turn action validator (`ADR-0021` §2.6).
 *
 * The model may describe work it did, but it may not claim work it never started. This
 * deterministic check looks for first-person completion claims and verifies that a tool
 * with the corresponding side effect actually ran successfully in this turn. It replaces
 * the retired semantic intent router as the safety net against "只说不做".
 */
export type TurnEvidenceCategory =
  'delegate' | 'commitment' | 'watch' | 'memory' | 'collection' | 'presentation';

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

// Completion claims must carry an explicit completion marker: either an aspect prefix
// (`已经/已/都/这就/刚刚`) or a trailing `了` on the verb. Without that, ordinary capability
// answers such as “我可以帮你写好文章、做好应用” were false-positived, causing the visible
// streaming draft to be replaced after the fact (the 2026-12-16 “你能干什么” flash bug).
const CLAIM_PATTERNS: ReadonlyArray<{
  readonly category: TurnEvidenceCategory;
  readonly pattern: RegExp;
}> = [
  {
    category: 'delegate',
    pattern:
      /(?:^|[。！？!?\n，,；;])\s*(?:我\s*)?(?:已经|已|都|这就|刚刚|刚)\s*(?:帮你|替你|给你)?\s*(?:把[^。！？!?\n，,；;]{0,28})?(?:写好|写完|写成了?|做好|做完|建好|创建好|生成好|生成完|保存好|存好|放进收藏|放入收藏|上传好|改好|更新好|整理好|交办|安排下去|派给)/m,
  },
  {
    category: 'delegate',
    pattern:
      /(?:^|[。！？!?\n，,；;])\s*(?:(?:这次|今天|现在|刚才|刚刚)\s*)?(?:又|还|再|也)?\s*(?:我\s*)?(?:帮你|替你|给你)?\s*(?:把[^。！？!?\n，,；;]{0,28})?(?:写好|写完|写成|做好|做完|建好|创建好|生成好|生成完|保存好|存好|放进收藏|放入收藏|上传好|改好|更新好|整理好|交办|安排下去|派给)(?:[^。！？!?\n，,；;]{0,16})?了/m,
  },
  {
    category: 'delegate',
    pattern:
      /(?:文档|文件|报告|文章|笔记|散文|手册|表格|幻灯片|PPT|PDF|应用|页面|网页|代码|补丁|方案)[^。！？!?\n，,；;]{0,16}(?:(?:已经|已|都)\s*(?:写好|写完|做好|建好|生成好|保存好|存好|放进收藏|放入收藏|改好|更新好|整理好)|(?:写|做|建|生成|保存|存|放|改|更新|整理)(?:好|完|成)了)/,
  },
  {
    category: 'delegate',
    pattern: /(?:我\s*)?(?:正在|在台下)(?:帮你|替你|给你)?(?:写|做|建|生成)(?:着)?/m,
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
    category: 'memory',
    pattern:
      /(?:已经|已|都)?\s*(?:轻整理好|整理好|清理好|归并好).{0,10}(?:记忆|手稿|文稿|笔记|重复)/,
  },
  {
    category: 'collection',
    pattern:
      /(?:已经|已|都)\s*(?:把.{0,20})?(?:恢复|还原|清空|删掉|删除)(?:了)?\s*(?:收藏|回收站|文件|应用)/,
  },
  {
    category: 'presentation',
    pattern:
      /(?:已经|已|这就|都)\s*(?:为你|给你)?\s*(?:展示|呈现|显示|放上|放|发)(?:了|在)?[^。！？\n]{0,16}(?:形象|照片|图片|视频|音频|肖像|立绘|七态|素材|文件|文档|应用|原件)/,
  },
  {
    category: 'presentation',
    pattern:
      /(?:这(?:就)?是|以下(?:就)?是|给你看)\s*(?:我的|我原来的|Ailora\s*的)?\s*(?:七态|形象|样子|长相|肖像|立绘|照片|原样)/,
  },
];

const NEGATION_BEFORE = /(?:还没|没有|没|尚未|未曾|不曾|不用|不必|不需要|不需要再)\s*$/;

function isNegated(text: string, index: number): boolean {
  const window = text.slice(Math.max(0, index - 8), index);
  return NEGATION_BEFORE.test(window);
}

function isQuestionContext(text: string, index: number, matchedLength: number): boolean {
  const tail = text.slice(index + matchedLength, index + matchedLength + 8);
  // Only a question particle immediately following the completion declaration makes it a
  // question. A later clause question (“我帮你写好了，你看看行不行？”) is still a completed
  // work claim and must not be exempted.
  if (/^\s*[？?]/.test(tail)) return true;
  // 呢/吧 are only question particles with a question mark; “了呢。” / “了吧。” are declarations.
  if (/^\s*(?:了|啦)?\s*(?:呢|吧)\s*[？?]/.test(tail)) return true;
  return /^\s*(?:了|啦)?\s*(?:吗|麼|么|没|没有|嘛|不)(?:\s*[？?。！!]|\s*$)/.test(tail);
}

const ABILITY_OR_OFFER_CUE =
  /(?:可以|能够|能|会|擅长|支持|用于|用来|适合|方便|要我|要不要|需要我|如需|想要|要是|如果|等你|随时|只要|只需|例如|比如|像是?)/;

// Capability answers can put the modal cue after the action phrase, e.g.
// “帮你写好文章、做好应用，这些都可以。” — still a statement of ability, not a completion claim.
const CAPABILITY_TAIL_END =
  /(?:(?:这些|这(?:些)?|那(?:些)?|以上)[^。！？!?\n；;]{0,8}(?:可以|行|没问题|能做|能写|能帮你)|(?:都|全|就)(?:可以|行|没问题|能做|能写|能帮你|帮你))(?:的|呀|哦|啊|呢|吧)?$/;

// A capability answer may refer to an artifact that was already produced in an earlier turn,
// e.g. “之前给你做的阅读应用已经做好了”. That is not a completion claim for this turn.
const PAST_WORK_REFERENCE =
  /(?:之前|上次|以前|上回|早先|先前|此前)[^。！？!?\n；;]{0,18}(?:我\s*)?(?:给你|帮你|为你|让你|叫你|让我|给我)?(?:做|写|建|生成|整理|准备)(?:好|完|成)?的/;

function findClauseStart(text: string, index: number): number {
  const lower = Math.max(0, index - 60);
  for (let i = index - 1; i >= lower; i -= 1) {
    const ch = text[i];
    if (
      ch === '。' ||
      ch === '！' ||
      ch === '？' ||
      ch === '!' ||
      ch === '?' ||
      ch === '\n' ||
      ch === '；' ||
      ch === ';' ||
      ch === '，' ||
      ch === ','
    ) {
      return i + 1;
    }
  }
  return lower;
}

function trimClaimMatch(index: number, matched: string): { index: number; matched: string } {
  const lead = /^[。！？!?\n，,；;\s]+/.exec(matched)?.[0].length ?? 0;
  return { index: index + lead, matched: matched.slice(lead) };
}

/**
 * Rejects matches that appear inside a capability/offer clause rather than a report of
 * completed work. Example: “我可以帮你写好文章、做好应用” is a capability answer, while
 * “我已经帮你写好文章了” (aspect marker + 了) remains a completion claim.
 */
function isAbilityOrOfferContext(text: string, index: number, matched: string): boolean {
  const clauseStart = findClauseStart(text, index);
  const clauseWithClaim = text.slice(clauseStart, index + matched.length);
  if (PAST_WORK_REFERENCE.test(clauseWithClaim)) return true;
  const actionRel = matched.search(
    /(?:写好|写完|写成|做好|做完|建好|创建好|生成好|生成完|保存好|存好|放进收藏|放入收藏|上传好|改好|更新好|整理好|交办|安排下去|派给|正在写|正在做|在台下做|在台下写)/,
  );
  const prefixEnd = index + (actionRel >= 0 ? actionRel : matched.length);
  const clause = text.slice(clauseStart, prefixEnd);
  // Explicit aspect markers immediately before the action mean a completion report, not
  // a capability statement (even if the sentence also contains words like “能够” earlier).
  const hasAspect =
    /(?:已经|已|都|这就|刚刚|刚)\s*(?:帮你|替你|给你)?\s*(?:把[^。！？!?\n，,；;]{0,28})?$/.test(
      clause,
    );
  if (hasAspect) return false;
  if (!ABILITY_OR_OFFER_CUE.test(clause)) {
    if (/了/.test(matched)) return false;
    const after = text.slice(index + matched.length);
    const tailEnd = after.search(/[。！？!?\n；;]/);
    const fullSentenceTail = after.slice(0, tailEnd >= 0 ? tailEnd : after.length);
    return CAPABILITY_TAIL_END.test(fullSentenceTail) || CAPABILITY_TAIL_END.test(matched);
  }
  // A trailing 了 after the verb signals a completion claim; keep only clearly hypothetical
  // or modal constructions as non-claims in that case.
  if (/了/.test(matched)) {
    return /(?:可以|能够|会|教你|如何|怎么|怎样|例如|比如|像是?|将来|以后|下次)/.test(clause);
  }
  return true;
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
        (e) =>
          e.ok &&
          (e.name === 'update_preference' ||
            e.name === 'update_companion_name' ||
            e.name === 'propose_personality_edit' ||
            e.name === 'tidy_memory'),
      );
    case 'collection':
      return evidence.some((e) => e.ok && e.name === 'manage_collection_trash');
    case 'presentation':
      return evidence.some((e) => e.ok && e.name === 'present_media');
  }
}

function isMediaPresentationRequest(userText: string | undefined): boolean {
  if (!userText) return false;
  const text = userText.trim();
  if (!text) return false;
  return (
    /(?:给我看|让我看|看看|看一下|瞧瞧|展示|亮出|发给我|发出来|打开).{0,16}(?:形象|立绘|肖像|七态|长相|样子|素材|照片|图片|视频|头像|原样)/i.test(
      text,
    ) ||
    /(?:看看|展示|给我看|发给我).{0,10}你(?:自己|的?(?:形象|样子|长相|立绘|肖像|素材|照片|图片|视频))/i.test(
      text,
    ) ||
    /\b(?:show me|let me see|display)\b.{0,24}\b(?:yourself|your (?:avatar|portrait|look|states?|photo|image|assets?))\b/i.test(
      text,
    )
  );
}

export interface TurnClaimCheckOptions {
  readonly userText?: string | undefined;
}

export function findUnbackedCompletionClaims(
  replyText: string,
  evidence: readonly TurnToolEvidence[],
  options?: TurnClaimCheckOptions,
): TurnClaimCheck {
  const deduped = new Map<TurnEvidenceCategory, TurnClaim>();
  for (const { category, pattern } of CLAIM_PATTERNS) {
    if (evidenceSatisfies(category, evidence)) continue;
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const globalPattern = new RegExp(pattern.source, flags);
    let match: RegExpExecArray | null;
    while ((match = globalPattern.exec(replyText)) !== null) {
      if (match[0].length === 0) {
        globalPattern.lastIndex += 1;
        continue;
      }
      if (match.index === undefined) continue;
      const normalized = trimClaimMatch(match.index, match[0]);
      if (!normalized.matched) continue;
      if (isNegated(replyText, normalized.index)) continue;
      if (isQuestionContext(replyText, normalized.index, normalized.matched.length)) continue;
      if (isAbilityOrOfferContext(replyText, normalized.index, normalized.matched)) continue;
      if (!deduped.has(category)) {
        deduped.set(category, {
          category,
          text: replyText
            .slice(normalized.index, normalized.index + 48)
            .replace(/\s+/g, ' ')
            .trim(),
        });
      }
      break;
    }
  }
  const delegateClaim = deduped.get('delegate');
  if (
    delegateClaim &&
    /(?:整理好|清理好|归并好).{0,8}(?:记忆|笔记|偏好|称呼)|(?:记忆|笔记|偏好|称呼).{0,8}(?:整理好|清理好|归并好)/.test(
      delegateClaim.text,
    ) &&
    (deduped.has('memory') || evidenceSatisfies('memory', evidence))
  ) {
    deduped.delete('delegate');
  }
  if (
    options?.userText &&
    isMediaPresentationRequest(options.userText) &&
    !evidenceSatisfies('presentation', evidence) &&
    !deduped.has('presentation')
  ) {
    deduped.set('presentation', {
      category: 'presentation',
      text: options.userText.trim().slice(0, 48),
    });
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
    `Your previous draft claimed completion or showed something: ${missing}. No matching tool ran successfully in this turn.`,
    'Do one of two things now:',
    '1. Call the correct tool (`delegate_worker` for files/documents/apps/research, `present_media` for showing your avatar/media/files — use `asset_ids:["avatar:all"]` or `asset_ids:["avatar:<state>"]` from `<self_manifest>` or `library_item_ids` for Collection items, `manage_commitment` for reminders, `manage_watch` for goals, `update_preference` / `update_companion_name` / `propose_personality_edit` / `tidy_memory` for memory).',
    '2. If you are not going to do it now, rewrite the reply honestly: say it has not been done yet and ask whether to start.',
    'Do not repeat the claim without a tool call. Return only the user-facing reply.',
    '</turn_validator>',
  ].join('\n');
}

export function buildHonestFallbackReply(claims: readonly TurnClaim[]): string {
  if (claims.some((claim) => claim.category === 'delegate')) {
    return '抱歉，我刚才说快了：这件事还没有真正交到台下，也没有生成文件。要我现在就开始做吗？';
  }
  if (claims.some((claim) => claim.category === 'presentation')) {
    return '抱歉，我刚才说快了：这份内容还没有真正呈现在对话里。要我现在放给你看吗？';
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
