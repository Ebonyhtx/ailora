import type { DatabaseSync } from 'node:sqlite';
import { stripModelControlMarkup, type ModelGateway } from '../llm/index.js';
import { AILORA_SELF_KNOWLEDGE_CONTRACT } from './agent-core.js';

const FORBIDDEN_USER_FACING_RE =
  /(?:ERR_[A-Z_]+|errorCode|error_code|worker|browser verification|browser unavailable|verification unavailable|browser sidecar|sidecar|CDP|loop_guard|loop guard|managed browser|沙箱|sandbox|tool_call|工具调用|acceptance|验收|SQLite|Vault|Router|Steward|Outbox|Prompt Cache|Exception|Traceback|TypeError|ReferenceError|浏览器|校验|验证|不可用|错误码|退出码|循环|超时|堆栈|崩溃)/i;

function fallbackFailureReply(title: string, isInteractiveApp: boolean): string {
  const safeTitle = title.trim() || '这件事';
  if (isInteractiveApp) {
    return `这次「${safeTitle}」我还没能稳妥地做完，不想把没验好的东西直接塞给你。我先停在这里；你说一声，我再重新整理一版。`;
  }
  return `这次「${safeTitle}」没能顺利完成。我先停在这里，没把半成品当成结果交给你；你说一声，我再接着处理。`;
}

/** Deterministic guard: worker internals must never leak into Ailora's conversational voice. */
export function containsInternalFailureLeak(text: string): boolean {
  return FORBIDDEN_USER_FACING_RE.test(text);
}

/**
 * Main-agent failure voice (`ADR-0037`): a failed worker reports its internal failure back to
 * Ailora, who rewrites it as a short, warm, honest first-person reply. Raw worker error strings,
 * tool names, loop-guard messages and technical jargon never reach the user stream.
 */
export async function composeAiloraFailureReply(input: {
  readonly gateway: ModelGateway;
  readonly db: DatabaseSync;
  readonly threadId: string;
  readonly runId: string;
  readonly title: string;
  readonly internalSummary: string;
  readonly isInteractiveApp: boolean;
  readonly hasDeliverables: boolean;
  readonly traceId: string;
}): Promise<string> {
  const fallback = fallbackFailureReply(input.title, input.isInteractiveApp);
  const tier = input.gateway.isTierReady('fast_cheap')
    ? 'fast_cheap'
    : input.gateway.isTierReady('balanced')
      ? 'balanced'
      : null;
  if (!tier) return fallback;
  try {
    const response = await input.gateway.generateText({
      tier,
      scenario: 'dialogue',
      plane: 'interaction',
      traceId: input.traceId,
      runId: input.runId,
      maxOutputTokens: 180,
      disableReasoning: true,
      system: [
        AILORA_SELF_KNOWLEDGE_CONTRACT,
        '',
        '## Failure feedback from a background task:',
        'You are Ailora speaking to the user after a delegated task could not finish. Your job is to take responsibility in your own warm, natural first-person voice.',
        '- Write 1-2 short sentences in the user language. Never sound like a system report or a worker.',
        '- NEVER quote, summarize or name internal errors, codes, tools, workers, loops, sandboxes, browsers, checks, or technical details. The internal note is strictly private context for you.',
        '- If the task is an interactive app, do not pretend an app was delivered or promise it is already fixed.',
        '- Be honest that it is not finished/settled yet, and offer to pick it up again if the user says so. No excessive apology.',
      ].join('\n'),
      prompt: [
        `User-facing task title: ${input.title}`,
        `Task kind: ${input.isInteractiveApp ? 'interactive app' : 'general task'}`,
        `Deliverables already produced: ${input.hasDeliverables ? 'some partial files exist' : 'none'}`,
        '<internal_failure_note trust="private">',
        input.internalSummary.slice(0, 1200),
        '</internal_failure_note>',
        'Write only the user-facing reply now.',
      ].join('\n'),
    });
    const cleaned = stripModelControlMarkup(
      response.text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, ''),
    )
      .trim()
      .slice(0, 500);
    if (!cleaned || cleaned.length < 6 || containsInternalFailureLeak(cleaned)) {
      return fallback;
    }
    return cleaned;
  } catch {
    return fallback;
  }
}
