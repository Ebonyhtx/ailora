import type { AcceptanceSafeSummaryKey } from '@ailora/protocol';

/** Test-only deterministic presenter copy for mock callbacks (production runtime has no fallback prose). */
export function testPresentationText(input: {
  readonly safeSummaryKey: AcceptanceSafeSummaryKey;
  readonly title: string;
  readonly hasDeliverables: boolean;
  readonly isInteractiveApp: boolean;
  readonly userSafeNotes?: readonly string[] | undefined;
  readonly reminderDetail?: string | undefined;
}): string {
  const title = input.title.trim() || '这件事';
  const warningNote = input.userSafeNotes?.[0];
  switch (input.safeSummaryKey) {
    case 'delivered_interactive_app':
      return input.hasDeliverables
        ? `「${title}」已经做好了，成品放在下面的卡片里，点开就能用。`
        : `「${title}」已经做好了。`;
    case 'delivered_with_warning':
      return input.hasDeliverables
        ? `「${title}」已经做好了，成品放在下面的卡片里。${warningNote ? ` ${warningNote}` : ''}`
        : `「${title}」已经做好了。${warningNote ? ` ${warningNote}` : ''}`;
    case 'repaired_delivered':
      return input.hasDeliverables
        ? `「${title}」已经重新整理好，成品放在下面的卡片里。`
        : `「${title}」已经重新整理好。`;
    case 'degraded_delivered':
      return input.hasDeliverables
        ? `「${title}」已经做好了一部分，成品放在下面的卡片里；还有一处没能完全达到约定，我先如实停在这里。`
        : `「${title}」这次没能完全达到约定，我先停在这里，等你说一声再接着处理。`;
    case 'delivery_failed':
      return input.isInteractiveApp
        ? `这次「${title}」我还没能稳妥地做完，不想把没整理好的东西直接塞给你。我先停在这里；你说一声，我再重新整理一版。`
        : `这次「${title}」没能顺利完成。我先停在这里，没把半成品当成结果交给你；你说一声，我再接着处理。`;
    case 'verifier_unavailable':
      return `这次「${title}」我没能完成最后一道核对，所以暂时不把它当作已经确认好的成品交给你；你愿意先收下，还是等我稍后再试一次？`;
    case 'billing_pause':
      return `这次「${title}」停在额度不足这里了，已经完成的部分我都留着；充值后跟我说一声，我就接着做。`;
    case 'needs_user_decision':
      return `「${title}」这里需要你先定一下方向，我先停在这里等你回话。`;
    case 'approval_required':
      return `「${title}」这里需要你先确认一下，确认之后我再继续。`;
    case 'reminder_delivered': {
      const detail = input.reminderDetail?.trim();
      return detail ? `到点了，${title}：${detail}` : `到点了，${title}`;
    }
    case 'delivered':
    default:
      return input.hasDeliverables
        ? `「${title}」已经做好了，成品放在下面的卡片里。`
        : `「${title}」已经做好了。`;
  }
}
