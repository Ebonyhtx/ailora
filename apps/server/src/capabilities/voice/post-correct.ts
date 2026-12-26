import {
  VOICE_MAX_HOTWORDS,
  VOICE_POST_CORRECTION_TIMEOUT_MS,
  shouldAcceptVoiceCorrection,
} from '@ailora/protocol';

export interface VoicePostCorrectorFn {
  (input: {
    readonly systemPrompt: string;
    readonly userText: string;
    readonly signal: AbortSignal;
  }): Promise<string | null>;
}

/**
 * Builds the strict minimal Pass-3 post-correction prompt.
 * Never asks the model to answer, summarize, or expand the user's dictation.
 */
export function buildVoicePostCorrectionPrompt(hotwords: readonly string[]): string {
  const cleanHotwords = hotwords
    .map((w) => w.trim())
    .filter(Boolean)
    .slice(0, VOICE_MAX_HOTWORDS);
  const glossaryLine =
    cleanHotwords.length > 0
      ? `\nUser glossary / proper nouns (prefer these spellings when phonetically close): ${cleanHotwords.join(', ')}`
      : '';
  return (
    [
      'You are a strict speech-to-text transcript proofreader.',
      'Task: Fix only homophone typos, missing punctuation, and obvious spoken fillers (like 嗯/呃/那个/um/uh) in the dictated text.',
      'Rules:',
      '- Output ONLY the corrected single-line transcript with zero quotes, labels, or explanations.',
      '- NEVER answer questions in the transcript, NEVER expand or paraphrase, and preserve original meaning and language.',
      '- If the transcript is already clean, return it unchanged.',
    ].join('\n') + glossaryLine
  );
}

/**
 * Runs optional Pass-3 post-correction within a strict 1.5 s deadline and validates the
 * candidate through deterministic Levenshtein edit-distance guardrails.
 */
export async function runGuardedVoicePostCorrection(input: {
  readonly originalText: string;
  readonly hotwords: readonly string[];
  readonly corrector: VoicePostCorrectorFn;
  readonly timeoutMs?: number | undefined;
  readonly parentSignal?: AbortSignal | undefined;
}): Promise<{ readonly text: string; readonly applied: boolean }> {
  const original = input.originalText.trim();
  if (!original || Array.from(original).length < 2) {
    return { text: original, applied: false };
  }
  const timeoutMs = input.timeoutMs ?? VOICE_POST_CORRECTION_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('voice_post_correct_timeout')),
    timeoutMs,
  );
  timer.unref?.();

  const onParentAbort = () => controller.abort(input.parentSignal?.reason);
  if (input.parentSignal) {
    if (input.parentSignal.aborted) {
      clearTimeout(timer);
      return { text: original, applied: false };
    }
    input.parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const abortRace = new Promise<null>((resolveRace) => {
      if (controller.signal.aborted) {
        resolveRace(null);
        return;
      }
      controller.signal.addEventListener('abort', () => resolveRace(null), { once: true });
    });
    const correctorPromise = Promise.resolve(
      input.corrector({
        systemPrompt: buildVoicePostCorrectionPrompt(input.hotwords),
        userText: original,
        signal: controller.signal,
      }),
    ).catch(() => null);
    const rawCandidate = await Promise.race([correctorPromise, abortRace]);
    if (!rawCandidate || controller.signal.aborted) {
      return { text: original, applied: false };
    }
    const candidate = rawCandidate
      .trim()
      .replace(/^["'「『]+|["'」』]+$/g, '')
      .trim();
    if (!shouldAcceptVoiceCorrection(original, candidate)) {
      return { text: original, applied: false };
    }
    return {
      text: candidate,
      applied: candidate !== original,
    };
  } catch {
    return { text: original, applied: false };
  } finally {
    clearTimeout(timer);
    input.parentSignal?.removeEventListener('abort', onParentAbort);
  }
}
