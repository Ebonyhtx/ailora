import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ModelGateway } from '../llm/index.js';

export interface MainPreferenceDecision {
  readonly deliver: boolean;
  readonly source: 'explicit' | 'failure' | 'semantic_model' | 'fallback';
  readonly reason: string;
}

function readOptional(filePath: string, limit = 1600): string {
  if (!existsSync(filePath)) return '';
  try {
    return readFileSync(filePath, 'utf8').slice(0, limit);
  } catch {
    return '';
  }
}

/**
 * Semantic main-agent preference gate for proactive/routine outcomes. Explicit user
 * reminders and failures bypass the semantic check; everything else asks the fast model
 * (using the user's proactive preferences and portrait) whether this result deserves
 * attention now, before the Attention Gate applies quiet hours/budget/dedupe.
 * Semantic failures/timeouts are fail-closed: silence (or digest) is always safer than
 * interrupting the user because the classifier itself failed.
 */
export async function evaluateMainPreferenceGate(input: {
  readonly gateway: ModelGateway;
  readonly db: DatabaseSync;
  readonly dataDir?: string | undefined;
  readonly runId: string;
  readonly traceId: string;
  readonly goal: string;
  readonly summaryMd: string;
  readonly status: 'completed' | 'failed';
  readonly isRoutine: boolean;
  readonly userRequested?: boolean | undefined;
  readonly nowIso?: string | undefined;
}): Promise<MainPreferenceDecision> {
  if (!input.isRoutine) {
    return { deliver: true, source: 'fallback', reason: 'interactive_task' };
  }
  if (input.userRequested) {
    return { deliver: true, source: 'explicit', reason: 'explicit_user_reminder' };
  }
  if (input.status === 'failed') {
    return { deliver: true, source: 'failure', reason: 'failure_needs_attention' };
  }
  if (!input.gateway.isTierReady('fast_cheap')) {
    return { deliver: false, source: 'fallback', reason: 'no_fast_model' };
  }
  const preferences = readOptional(
    input.dataDir ? join(input.dataDir, 'memory', 'PROACTIVE_PREFERENCES.md') : '',
  );
  let portrait = '';
  if (input.dataDir) {
    portrait = readOptional(join(input.dataDir, 'memory', 'USER.md'));
  } else {
    try {
      const row = input.db
        .prepare("SELECT content_md FROM identity_docs WHERE doc_key = 'USER.md'")
        .get() as { content_md: string } | undefined;
      portrait = (row?.content_md ?? '').slice(0, 1600);
    } catch {
      portrait = '';
    }
  }
  try {
    const generated = await input.gateway.generateText({
      tier: 'fast_cheap',
      scenario: 'steward',
      plane: 'steward',
      traceId: input.traceId,
      runId: input.runId,
      disableReasoning: true,
      maxOutputTokens: 12,
      abortSignal: AbortSignal.timeout(4_000),
      system:
        "You are Ailora's main-agent preference gate. Decide whether a proactive result is worth interrupting the user with right now, respecting their proactive preferences. Reply with exactly one word: SEND or SKIP.",
      prompt: `User preferences:\n${preferences || '(none recorded)'}\n\nUser portrait:\n${portrait || '(none recorded)'}\n\nIncoming result title: ${input.goal}\nResult:\n${input.summaryMd.slice(0, 1800)}`,
    });
    const verdict = generated.text.trim().toUpperCase();
    if (/^SKIP\b/.test(verdict)) {
      return { deliver: false, source: 'semantic_model', reason: 'semantic_prefer_skip' };
    }
    if (/^SEND\b/.test(verdict)) {
      return { deliver: true, source: 'semantic_model', reason: 'semantic_prefer_send' };
    }
    return { deliver: false, source: 'fallback', reason: 'unparseable_verdict' };
  } catch {
    return { deliver: false, source: 'fallback', reason: 'model_error' };
  }
}
