import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocaleCode } from '../lib/types.js';

export type VoiceDictationState = 'idle' | 'listening' | 'polishing';

export interface AnchoredDraftRange {
  readonly start: number;
  readonly end: number;
}

interface SpeechRecognitionResultLike {
  readonly isFinal?: boolean;
  readonly 0?: { readonly transcript?: string };
}

interface SpeechRecognitionEventLike {
  readonly resultIndex?: number;
  readonly results?: {
    readonly length: number;
    readonly [index: number]: SpeechRecognitionResultLike | undefined;
  };
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

/**
 * Splices a dictation transcript segment into `currentText` at `[range.start, range.end]`,
 * returning the updated text and updated anchored range covering the inserted segment.
 * Adds a separating space only when inserting into non-empty non-whitespace Latin/numeric context.
 */
export function applyAnchoredDraftSegment(
  currentText: string,
  range: AnchoredDraftRange,
  segment: string,
): { readonly text: string; readonly range: AnchoredDraftRange } {
  const safeStart = Math.max(0, Math.min(range.start, currentText.length));
  const safeEnd = Math.max(safeStart, Math.min(range.end, currentText.length));
  const before = currentText.slice(0, safeStart);
  const after = currentText.slice(safeEnd);
  const trimmed = segment.trim();
  if (!trimmed) {
    return {
      text: `${before}${after}`,
      range: { start: safeStart, end: safeStart },
    };
  }
  const needsLeadingSpace =
    before.length > 0 &&
    !/\s$/.test(before) &&
    /[A-Za-z0-9]$/.test(before) &&
    /^[A-Za-z0-9]/.test(trimmed);
  const inserted = needsLeadingSpace ? ` ${trimmed}` : trimmed;
  const nextStart = safeStart + (needsLeadingSpace ? 1 : 0);
  const nextEnd = nextStart + trimmed.length;
  return {
    text: `${before}${inserted}${after}`,
    range: { start: nextStart, end: nextEnd },
  };
}

export interface UseVoiceDictationOptions {
  readonly locale: LocaleCode;
  readonly onUnsupported: () => void;
  readonly getSelectionAnchor: () => AnchoredDraftRange;
  readonly getCurrentText: () => string;
  readonly setComposerText: (nextText: string) => void;
}

export interface UseVoiceDictationReturn {
  readonly state: VoiceDictationState;
  readonly recording: boolean;
  readonly frozenByManualEdit: boolean;
  readonly toggle: () => void;
  readonly stop: () => void;
  readonly resetAnchor: () => void;
  readonly notifyUserEdit: () => void;
  readonly applyDictationSegment: (segment: string, isFinal: boolean) => void;
}

/**
 * Isolated voice dictation hook (ADR-0094, Phase 3-ready).
 * Tracks an anchored `[start, end]` range for interim/final transcript splicing and freezes
 * automatic range replacement immediately when the user edits the draft manually.
 */
export function useVoiceDictation({
  locale,
  onUnsupported,
  getSelectionAnchor,
  getCurrentText,
  setComposerText,
}: UseVoiceDictationOptions): UseVoiceDictationReturn {
  const [state, setState] = useState<VoiceDictationState>('idle');
  const [frozenByManualEdit, setFrozenByManualEdit] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const anchorRangeRef = useRef<AnchoredDraftRange | null>(null);
  const frozenRef = useRef(false);

  const resetAnchor = useCallback(() => {
    anchorRangeRef.current = null;
    frozenRef.current = false;
    setFrozenByManualEdit(false);
  }, []);

  const notifyUserEdit = useCallback(() => {
    if (anchorRangeRef.current !== null && !frozenRef.current) {
      frozenRef.current = true;
      setFrozenByManualEdit(true);
    }
  }, []);

  const applyDictationSegment = useCallback(
    (segment: string, isFinal: boolean) => {
      if (frozenRef.current) {
        if (isFinal) {
          resetAnchor();
        }
        return;
      }
      const prev = getCurrentText();
      const baseRange = anchorRangeRef.current ?? getSelectionAnchor();
      const spliced = applyAnchoredDraftSegment(prev, baseRange, segment);
      anchorRangeRef.current = isFinal ? null : spliced.range;
      setComposerText(spliced.text);
    },
    [getCurrentText, getSelectionAnchor, resetAnchor, setComposerText],
  );

  const detachAndStopRecognition = useCallback(
    (rec: SpeechRecognitionLike | null, preferAbort: boolean) => {
      if (!rec) return;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        if (preferAbort && typeof rec.abort === 'function') {
          rec.abort();
        } else {
          rec.stop();
        }
      } catch {
        // ignore stop/abort errors on already-ended recognition instances
      }
    },
    [],
  );

  const stop = useCallback(() => {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    detachAndStopRecognition(rec, false);
    setState('idle');
    resetAnchor();
  }, [detachAndStopRecognition, resetAnchor]);

  const toggle = useCallback(() => {
    if (state !== 'idle' || recognitionRef.current) {
      stop();
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      onUnsupported();
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = locale;
      rec.interimResults = false;
      rec.continuous = false;
      resetAnchor();
      anchorRangeRef.current = getSelectionAnchor();
      rec.onresult = (evt) => {
        if (recognitionRef.current !== rec) return;
        const len = evt.results?.length ?? 0;
        const parts: string[] = [];
        for (let i = evt.resultIndex ?? 0; i < len; i += 1) {
          const t = evt.results?.[i]?.[0]?.transcript;
          if (t) parts.push(t);
        }
        const spoken = parts.join(' ').trim();
        if (spoken) {
          applyDictationSegment(spoken, true);
        }
      };
      rec.onerror = () => {
        if (recognitionRef.current !== rec) return;
        recognitionRef.current = null;
        detachAndStopRecognition(rec, false);
        setState('idle');
        resetAnchor();
      };
      rec.onend = () => {
        if (recognitionRef.current !== rec) return;
        recognitionRef.current = null;
        detachAndStopRecognition(rec, false);
        setState('idle');
        resetAnchor();
      };
      recognitionRef.current = rec;
      rec.start();
      setState('listening');
    } catch {
      recognitionRef.current = null;
      setState('idle');
      resetAnchor();
      onUnsupported();
    }
  }, [
    applyDictationSegment,
    detachAndStopRecognition,
    getSelectionAnchor,
    locale,
    onUnsupported,
    resetAnchor,
    state,
    stop,
  ]);

  useEffect(() => {
    return () => {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      detachAndStopRecognition(rec, true);
    };
  }, [detachAndStopRecognition]);

  return {
    state,
    recording: state === 'listening',
    frozenByManualEdit,
    toggle,
    stop,
    resetAnchor,
    notifyUserEdit,
    applyDictationSegment,
  };
}
