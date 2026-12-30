import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
} from 'react';
import type { PresenceState, ProgressState } from '@ailora/protocol';
import { ComposerDock } from '../ComposerDock.js';
import { useVoiceDictation, type VoiceDictationErrorKind } from '../../hooks/useVoiceDictation.js';
import { ailoraApi } from '../../lib/api.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { buildUploadTitle } from '../../lib/upload-title.js';
import type { CopyBundle } from '../../lib/i18n.js';
import type {
  BoardRecord,
  ComposerContextRef,
  LibraryItemRecord,
  LocaleCode,
  MessageAttachmentRef,
  MessageQuote,
} from '../../lib/types.js';

export interface ComposerDraft {
  readonly text: string;
  readonly attachments: readonly MessageAttachmentRef[];
  readonly refs: readonly ComposerContextRef[];
  readonly quote: MessageQuote | null;
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  text: '',
  attachments: [],
  refs: [],
  quote: null,
};

export interface ComposerDraftActions {
  readonly isComposerEmpty: () => boolean;
  readonly clearDraft: () => void;
  readonly clearTextOnly: () => void;
  readonly restoreDraft: (draft: ComposerDraft) => void;
  readonly restoreTextOnly: (text: string) => void;
  readonly focus: () => void;
}

export interface ComposerHandle {
  readonly focus: () => void;
  readonly isEmpty: () => boolean;
  readonly getDraft: () => ComposerDraft;
  readonly setDraft: (draft: ComposerDraft) => void;
  readonly restoreTextOnly: (text: string) => void;
  readonly clearDraft: () => void;
  readonly seedIdempotent: (
    prefix: string,
    bareSeeds: readonly string[],
    watchPrefix: string,
  ) => void;
  readonly citeToChat: (seed: string | ComposerContextRef) => void;
  readonly setReplyQuote: (quote: MessageQuote | null) => void;
  readonly appendAttachment: (entry: MessageAttachmentRef) => void;
  readonly stageFiles: (fileList: FileList | readonly File[]) => Promise<void>;
  readonly applyDictationSegment: (segment: string, isFinal: boolean) => void;
}

export interface ComposerIslandProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly activeThreadId?: string | undefined;
  readonly presence?: PresenceState | undefined;
  readonly progress?: ProgressState | undefined;
  readonly streaming?: boolean | undefined;
  readonly transientNote: string | null;
  readonly transientAction?:
    | {
        readonly label: string;
        readonly onAction: () => void;
      }
    | null
    | undefined;
  readonly connectionNotice?:
    | {
        readonly message: string;
        readonly actionLabel?: string | undefined;
        readonly onAction?: (() => void) | undefined;
      }
    | null
    | undefined;
  readonly mentionBoards?: readonly BoardRecord[] | undefined;
  readonly mentionItems?: readonly LibraryItemRecord[] | undefined;
  /** Non-reactive snapshot ref owned by parent so view switches preserve unsent drafts with 0 parent renders. */
  readonly draftSnapshotRef?: MutableRefObject<ComposerDraft> | undefined;
  readonly onMounted?: ((handle: ComposerHandle) => void) | undefined;
  readonly onListeningChange?: ((listening: boolean) => void) | undefined;
  readonly onLibraryItemUploaded?: ((item: LibraryItemRecord) => void) | undefined;
  readonly onAttachmentStaged?: ((entry: MessageAttachmentRef) => void) | undefined;
  readonly onNotifyError: (
    message: string,
    action?: { readonly label: string; readonly onAction: () => void },
  ) => void;
  readonly onOpenVoiceSettings?: (() => void) | undefined;
  readonly onSubmitDraft: (draft: ComposerDraft, actions: ComposerDraftActions) => Promise<void>;
  readonly onStop?: (() => void) | undefined;
}

/**
 * Isolated composer state island (ADR-0094).
 * Owns draft text, staged attachments/refs, reply quote, typing timer, and voice dictation locally
 * so keystrokes and 10-30 Hz streaming ASR interim updates never re-render App or ChatStream.
 */
export const ComposerIsland = memo(
  forwardRef<ComposerHandle, ComposerIslandProps>(function ComposerIsland(
    {
      copy,
      locale,
      activeThreadId,
      presence,
      progress,
      streaming,
      transientNote,
      transientAction,
      connectionNotice,
      mentionBoards,
      mentionItems,
      draftSnapshotRef,
      onMounted,
      onListeningChange,
      onLibraryItemUploaded,
      onAttachmentStaged,
      onNotifyError,
      onOpenVoiceSettings,
      onSubmitDraft,
      onStop,
    },
    ref,
  ) {
    const initial = draftSnapshotRef?.current ?? EMPTY_COMPOSER_DRAFT;
    const [composerText, setComposerText] = useState<string>(initial.text);
    const [stagedAttachments, setStagedAttachments] = useState<MessageAttachmentRef[]>([
      ...initial.attachments,
    ]);
    const [stagedRefs, setStagedRefs] = useState<ComposerContextRef[]>([...initial.refs]);
    const [replyQuote, setReplyQuote] = useState<MessageQuote | null>(initial.quote);
    const [composerTyping, setComposerTyping] = useState(false);

    const composerRef = useRef<HTMLTextAreaElement | null>(null);
    const uploadInputRef = useRef<HTMLInputElement | null>(null);
    const typingTimerRef = useRef<number | null>(null);
    const mountedRef = useRef(true);
    const mentionItemsRef = useRef(mentionItems);
    mentionItemsRef.current = mentionItems;

    const draftRef = useRef<ComposerDraft>({
      text: composerText,
      attachments: stagedAttachments,
      refs: stagedRefs,
      quote: replyQuote,
    });
    draftRef.current = {
      text: composerText,
      attachments: stagedAttachments,
      refs: stagedRefs,
      quote: replyQuote,
    };
    if (draftSnapshotRef) {
      draftSnapshotRef.current = draftRef.current;
    }

    const syncDraft = useCallback(
      (next: ComposerDraft) => {
        draftRef.current = next;
        if (draftSnapshotRef) {
          draftSnapshotRef.current = next;
        }
      },
      [draftSnapshotRef],
    );

    const setTextSynced = useCallback(
      (nextText: string) => {
        syncDraft({ ...draftRef.current, text: nextText });
        if (mountedRef.current) {
          setComposerText(nextText);
        }
      },
      [syncDraft],
    );

    const getCurrentText = useCallback(() => draftRef.current.text, []);

    const focusAtEnd = useCallback(() => {
      window.requestAnimationFrame(() => {
        const el = composerRef.current;
        if (!el) return;
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      });
    }, []);

    const getSelectionAnchor = useCallback(() => {
      const el = composerRef.current;
      const len = draftRef.current.text.length;
      if (!el) return { start: len, end: len };
      const start = typeof el.selectionStart === 'number' ? el.selectionStart : len;
      const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
      return { start, end };
    }, []);

    const handleVoiceError = useCallback(
      (kind: VoiceDictationErrorKind) => {
        const settingsAction = onOpenVoiceSettings
          ? { label: copy.voiceOpenSettings, onAction: onOpenVoiceSettings }
          : undefined;
        switch (kind) {
          case 'VOICE_CLOUD_NOT_CONFIGURED':
            onNotifyError(copy.common.voiceCloudNotConfigured, settingsAction);
            return;
          case 'VOICE_CLOUD_AUTH_FAILED':
            onNotifyError(copy.common.voiceCloudAuthFailed, settingsAction);
            return;
          case 'VOICE_CLOUD_UNAVAILABLE':
            onNotifyError(copy.common.voiceCloudUnavailable, settingsAction);
            return;
          case 'VOICE_MODELS_MISSING':
            onNotifyError(copy.voiceModelsMissing, settingsAction);
            return;
          case 'VOICE_RUNTIME_MISSING':
            onNotifyError(copy.voiceRuntimeMissing, settingsAction);
            return;
          case 'VOICE_DISABLED':
            onNotifyError(copy.voiceDisabled, settingsAction);
            return;
          case 'VOICE_BUSY':
            onNotifyError(copy.voiceBusy);
            return;
          case 'VOICE_DURATION_LIMIT':
            onNotifyError(copy.voiceDurationLimit);
            return;
          case 'mic_permission_denied':
            onNotifyError(copy.voiceMicDenied);
            return;
          case 'mic_not_found':
            onNotifyError(copy.voiceMicNotFound);
            return;
          case 'insecure_context':
            onNotifyError(copy.voiceInsecureContext);
            return;
          case 'mic_unsupported':
            onNotifyError(copy.voiceUnsupported);
            return;
          default:
            onNotifyError(copy.voiceSessionFailed);
        }
      },
      [copy, onNotifyError, onOpenVoiceSettings],
    );

    const voice = useVoiceDictation({
      locale,
      threadId: activeThreadId,
      onError: handleVoiceError,
      getSelectionAnchor,
      getCurrentText,
      setComposerText: setTextSynced,
    });

    const resetDictationForDraftReplace = useCallback(() => {
      voice.discard();
    }, [voice.discard]);

    // Allow Escape to cancel active dictation even when focus remains on the microphone button.
    useEffect(() => {
      if (voice.state !== 'listening' && voice.state !== 'polishing') return;
      const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
        if (e.key === 'Escape' && !e.defaultPrevented) {
          e.preventDefault();
          voice.cancel();
        }
      };
      window.addEventListener('keydown', onWindowKeyDown);
      return () => window.removeEventListener('keydown', onWindowKeyDown);
    }, [voice.cancel, voice.state]);

    const isListening = Boolean(voice.recording || composerTyping);
    const prevListeningRef = useRef<boolean>(false);
    useEffect(() => {
      if (prevListeningRef.current !== isListening) {
        prevListeningRef.current = isListening;
        onListeningChange?.(isListening);
      }
    }, [isListening, onListeningChange]);

    useEffect(() => {
      return () => {
        if (typingTimerRef.current !== null) {
          window.clearTimeout(typingTimerRef.current);
          typingTimerRef.current = null;
        }
        if (prevListeningRef.current) {
          prevListeningRef.current = false;
          onListeningChange?.(false);
        }
      };
    }, [onListeningChange]);

    const clearTypingState = useCallback(() => {
      if (typingTimerRef.current !== null) {
        window.clearTimeout(typingTimerRef.current);
        typingTimerRef.current = null;
      }
      if (mountedRef.current) {
        setComposerTyping(false);
      }
    }, []);

    const handleChangeText = useCallback(
      (next: string) => {
        voice.notifyUserEdit();
        setTextSynced(next);
      },
      [setTextSynced, voice.notifyUserEdit],
    );

    const handleTypingChange = useCallback((typing: boolean) => {
      setComposerTyping(typing);
      if (typingTimerRef.current !== null) {
        window.clearTimeout(typingTimerRef.current);
        typingTimerRef.current = null;
      }
      if (typing) {
        typingTimerRef.current = window.setTimeout(() => {
          setComposerTyping(false);
          typingTimerRef.current = null;
        }, 2200);
      }
    }, []);

    const appendAttachment = useCallback(
      (entry: MessageAttachmentRef) => {
        const base = mountedRef.current
          ? draftRef.current
          : (draftSnapshotRef?.current ?? draftRef.current);
        const nextAttachments = [
          ...base.attachments.filter((a) => a.library_item_id !== entry.library_item_id),
          entry,
        ];
        syncDraft({ ...base, attachments: nextAttachments });
        if (mountedRef.current) {
          setStagedAttachments(nextAttachments);
        }
      },
      [draftSnapshotRef, syncDraft],
    );

    const stageFiles = useCallback(
      async (fileList: FileList | readonly File[]) => {
        const files = Array.from(fileList).slice(0, 6);
        const used = new Set((mentionItemsRef.current ?? []).map((item) => item.title));
        for (const file of files) {
          try {
            const title = buildUploadTitle(file, locale, used);
            const item = await ailoraApi.uploadLibraryFile(file, title, 'chat');
            onLibraryItemUploaded?.(item);
            const nextEntry: MessageAttachmentRef = {
              library_item_id: item.id,
              title: item.title,
              mime_type: item.mime_type,
              artifact_kind: item.artifact_kind,
              bytes: item.bytes,
            };
            if (onAttachmentStaged) {
              onAttachmentStaged(nextEntry);
            } else {
              appendAttachment(nextEntry);
            }
          } catch (err) {
            onNotifyError(formatLocalizedError(err, locale));
          }
        }
      },
      [appendAttachment, locale, onAttachmentStaged, onLibraryItemUploaded, onNotifyError],
    );

    const isEmpty = useCallback(() => {
      const current = draftRef.current;
      return (
        !current.text.trim() &&
        current.attachments.length === 0 &&
        current.refs.length === 0 &&
        current.quote === null
      );
    }, []);

    const clearDraft = useCallback(() => {
      resetDictationForDraftReplace();
      syncDraft(EMPTY_COMPOSER_DRAFT);
      if (mountedRef.current) {
        setComposerText('');
        setStagedAttachments([]);
        setStagedRefs([]);
        setReplyQuote(null);
      }
      clearTypingState();
    }, [clearTypingState, resetDictationForDraftReplace, syncDraft]);

    const clearTextOnly = useCallback(() => {
      resetDictationForDraftReplace();
      setTextSynced('');
      clearTypingState();
    }, [clearTypingState, resetDictationForDraftReplace, setTextSynced]);

    const setDraft = useCallback(
      (draft: ComposerDraft) => {
        resetDictationForDraftReplace();
        const cloned: ComposerDraft = {
          text: draft.text,
          attachments: [...draft.attachments],
          refs: [...draft.refs],
          quote: draft.quote ?? null,
        };
        syncDraft(cloned);
        if (mountedRef.current) {
          setComposerText(cloned.text);
          setStagedAttachments([...cloned.attachments]);
          setStagedRefs([...cloned.refs]);
          setReplyQuote(cloned.quote);
          focusAtEnd();
        }
      },
      [focusAtEnd, resetDictationForDraftReplace, syncDraft],
    );

    const restoreTextOnly = useCallback(
      (text: string) => {
        resetDictationForDraftReplace();
        setTextSynced(text);
        if (mountedRef.current) {
          focusAtEnd();
        }
      },
      [focusAtEnd, resetDictationForDraftReplace, setTextSynced],
    );

    const seedIdempotent = useCallback(
      (prefix: string, bareSeeds: readonly string[], watchPrefix: string) => {
        const trimmed = prefix.trim();
        const targetValuePrefix =
          trimmed.endsWith(':') || trimmed.endsWith('：') ? trimmed : `${trimmed} `;
        const prev = draftRef.current.text;
        const prevTrim = prev.trim();
        let nextText = prev;
        if (!prev.trimStart().startsWith(trimmed)) {
          if (
            !prevTrim ||
            bareSeeds.includes(prevTrim) ||
            (prevTrim.startsWith(watchPrefix) && prevTrim.length <= 28 && /[:：]$/.test(prevTrim))
          ) {
            nextText = targetValuePrefix;
          } else {
            nextText = `${targetValuePrefix}${prev}`;
          }
        }
        if (nextText !== prev) {
          resetDictationForDraftReplace();
          setTextSynced(nextText);
        }
        focusAtEnd();
      },
      [focusAtEnd, resetDictationForDraftReplace, setTextSynced],
    );

    const citeToChat = useCallback(
      (seed: string | ComposerContextRef) => {
        if (typeof seed === 'string') {
          const lineCount = seed.split(/\r?\n/).length;
          const isLongCite = seed.length >= 600 || lineCount >= 10;
          if (isLongCite) {
            const firstLine =
              seed
                .split(/\r?\n/)
                .map((line) => line.trim())
                .find(Boolean) ?? '';
            const nextRefs: ComposerContextRef[] = [
              ...draftRef.current.refs.slice(-7),
              {
                id: `snippet:${Date.now()}:cite`,
                kind: 'snippet',
                title: firstLine.slice(0, 40) || copy.composerRefSnippet,
                content: seed.slice(0, 30_000),
              },
            ];
            syncDraft({ ...draftRef.current, refs: nextRefs });
            setStagedRefs(nextRefs);
          } else {
            resetDictationForDraftReplace();
            const prev = draftRef.current.text;
            setTextSynced(prev.trim() ? `${prev.trimEnd()}\n${seed}` : seed);
          }
        } else {
          const nextRefs = [
            ...draftRef.current.refs.filter((r) => r.id !== seed.id).slice(-7),
            seed,
          ];
          syncDraft({ ...draftRef.current, refs: nextRefs });
          setStagedRefs(nextRefs);
        }
        focusAtEnd();
      },
      [
        copy.composerRefSnippet,
        focusAtEnd,
        resetDictationForDraftReplace,
        setTextSynced,
        syncDraft,
      ],
    );

    const handleSetReplyQuote = useCallback(
      (quote: MessageQuote | null) => {
        syncDraft({ ...draftRef.current, quote });
        setReplyQuote(quote);
        if (quote !== null) {
          window.requestAnimationFrame(() => composerRef.current?.focus());
        }
      },
      [syncDraft],
    );

    const handleRefValue: ComposerHandle = {
      focus: () => {
        window.requestAnimationFrame(() => composerRef.current?.focus());
      },
      isEmpty,
      getDraft: () => draftRef.current,
      setDraft,
      restoreTextOnly,
      clearDraft,
      seedIdempotent,
      citeToChat,
      setReplyQuote: handleSetReplyQuote,
      appendAttachment,
      stageFiles,
      applyDictationSegment: voice.applyDictationSegment,
    };

    const handleObjectRef = useRef<ComposerHandle>(handleRefValue);
    handleObjectRef.current = handleRefValue;

    useImperativeHandle(
      ref,
      () => ({
        focus: () => handleObjectRef.current.focus(),
        isEmpty: () => handleObjectRef.current.isEmpty(),
        getDraft: () => handleObjectRef.current.getDraft(),
        setDraft: (d) => handleObjectRef.current.setDraft(d),
        restoreTextOnly: (t) => handleObjectRef.current.restoreTextOnly(t),
        clearDraft: () => handleObjectRef.current.clearDraft(),
        seedIdempotent: (p, b, w) => handleObjectRef.current.seedIdempotent(p, b, w),
        citeToChat: (s) => handleObjectRef.current.citeToChat(s),
        setReplyQuote: (q) => handleObjectRef.current.setReplyQuote(q),
        appendAttachment: (entry) => handleObjectRef.current.appendAttachment(entry),
        stageFiles: (f) => handleObjectRef.current.stageFiles(f),
        applyDictationSegment: (seg, fin) =>
          handleObjectRef.current.applyDictationSegment(seg, fin),
      }),
      [],
    );

    useLayoutEffect(() => {
      mountedRef.current = true;
      onMounted?.(handleObjectRef.current);
      return () => {
        mountedRef.current = false;
      };
    }, [onMounted]);

    const triggerSend = useCallback(() => {
      const snapshot = draftRef.current;
      if (voice.state !== 'idle') {
        voice.discard();
      }
      void onSubmitDraft(snapshot, {
        isComposerEmpty: isEmpty,
        clearDraft,
        clearTextOnly,
        restoreDraft: setDraft,
        restoreTextOnly,
        focus: () => {
          window.requestAnimationFrame(() => composerRef.current?.focus());
        },
      });
    }, [
      clearDraft,
      clearTextOnly,
      isEmpty,
      onSubmitDraft,
      restoreTextOnly,
      setDraft,
      voice.discard,
      voice.state,
    ]);

    const handleKeyDown = useCallback(
      (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Escape' && (voice.state === 'listening' || voice.state === 'polishing')) {
          e.preventDefault();
          voice.cancel();
          return;
        }
        // ADR-0114: On touch / coarse-pointer devices, Enter inserts a newline naturally so
        // mobile users can compose multi-line messages and tap the explicit Send button.
        // On desktop, pair `isComposing` with `keyCode === 229` for Safari IME safety.
        const isTouchPointer =
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(pointer: coarse)').matches;
        if (
          e.key === 'Enter' &&
          !e.shiftKey &&
          !isTouchPointer &&
          !e.nativeEvent.isComposing &&
          e.keyCode !== 229
        ) {
          e.preventDefault();
          triggerSend();
        }
      },
      [triggerSend, voice.cancel, voice.state],
    );

    const handleRemoveRef = useCallback(
      (refId: string) => {
        const nextRefs = draftRef.current.refs.filter((r) => r.id !== refId);
        syncDraft({ ...draftRef.current, refs: nextRefs });
        setStagedRefs(nextRefs);
      },
      [syncDraft],
    );

    const handleUpdateSnippetRef = useCallback(
      (refId: string, content: string) => {
        const nextRefs = draftRef.current.refs.map((r) => (r.id === refId ? { ...r, content } : r));
        syncDraft({ ...draftRef.current, refs: nextRefs });
        setStagedRefs(nextRefs);
      },
      [syncDraft],
    );

    const handleAddSnippetRef = useCallback(
      (pastedText: string) => {
        const firstLine =
          pastedText
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find(Boolean) ?? '';
        const refId = `snippet:${Date.now()}`;
        const nextRefs: ComposerContextRef[] = [
          ...draftRef.current.refs.slice(-7),
          {
            id: refId,
            kind: 'snippet',
            title: firstLine.slice(0, 40) || copy.composerRefSnippet,
            content: pastedText.slice(0, 30_000),
          },
        ];
        syncDraft({ ...draftRef.current, refs: nextRefs });
        setStagedRefs(nextRefs);
      },
      [copy.composerRefSnippet, syncDraft],
    );

    const handleAddContextRef = useCallback(
      (ctxRef: ComposerContextRef) => {
        if (draftRef.current.refs.some((r) => r.id === ctxRef.id)) return;
        const nextRefs = [...draftRef.current.refs.slice(-7), ctxRef];
        syncDraft({ ...draftRef.current, refs: nextRefs });
        setStagedRefs(nextRefs);
      },
      [syncDraft],
    );

    const handleClearReplyQuote = useCallback(() => {
      syncDraft({ ...draftRef.current, quote: null });
      setReplyQuote(null);
    }, [syncDraft]);

    const handleRemoveAttachment = useCallback(
      (libId: string) => {
        const nextAttachments = draftRef.current.attachments.filter(
          (x) => x.library_item_id !== libId,
        );
        syncDraft({ ...draftRef.current, attachments: nextAttachments });
        setStagedAttachments(nextAttachments);
      },
      [syncDraft],
    );

    return (
      <ComposerDock
        composerRef={composerRef}
        uploadInputRef={uploadInputRef}
        copy={copy}
        locale={locale}
        value={composerText}
        stagedRefs={stagedRefs}
        stagedAttachments={stagedAttachments}
        transientNote={transientNote}
        transientAction={transientAction}
        connectionNotice={connectionNotice}
        recording={voice.recording}
        voiceState={voice.state}
        audioLevelRef={voice.audioLevelRef}
        voiceInputMode={voice.inputMode}
        voicePausedByManualEdit={voice.pausedByManualEdit}
        presence={presence}
        progress={progress}
        onChangeText={handleChangeText}
        onTypingChange={handleTypingChange}
        onRemoveRef={handleRemoveRef}
        onUpdateSnippetRef={handleUpdateSnippetRef}
        onAddSnippetRef={handleAddSnippetRef}
        replyQuote={replyQuote}
        mentionBoards={mentionBoards}
        mentionItems={mentionItems}
        onAddContextRef={handleAddContextRef}
        onClearReplyQuote={handleClearReplyQuote}
        onStageFiles={stageFiles}
        onRemoveAttachment={handleRemoveAttachment}
        onToggleVoice={voice.toggle}
        onVoicePressStart={voice.pressStart}
        onVoicePressEnd={voice.pressEnd}
        onCancelVoice={voice.cancel}
        streaming={streaming}
        onStop={onStop}
        onSend={triggerSend}
        onKeyDown={handleKeyDown}
      />
    );
  }),
);
