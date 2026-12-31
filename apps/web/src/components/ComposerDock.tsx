import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, RefObject } from 'react';
import type { PresenceState, ProgressState, VoiceInputMode } from '@ailora/protocol';
import { Film, Loader2, Square as Stop, Target } from 'lucide-react';
import { Tooltip } from './ui/Tooltip.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import { FluidSilkWave } from './motion/FluidSilkWave.js';
import { BorderBeam } from './magicui/border-beam.js';
import type { VoiceAudioLevelFrame } from '../lib/voice-capture.js';
import {
  AnimatedArrowUp,
  AnimatedMicrophone,
  AnimatedPlus,
  AnimatedX,
  AnimatedAlignLeft as AlignLeft,
  AnimatedClock as Clock,
  AnimatedFileText as FileText,
  AnimatedFolderOpen as FolderOpen,
  AnimatedLayoutGrid as LayoutGrid,
  AnimatedLink as Link2,
  AnimatedMaximize2 as Maximize2,
  AnimatedMinimize as Minimize2,
} from './motion/icons/index.js';
import { useMagnetic } from '../lib/use-magnetic.js';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  BoardRecord,
  ComposerContextRef,
  ComposerContextRefKind,
  LibraryItemRecord,
  LocaleCode,
  MessageAttachmentRef,
  MessageQuote,
} from '../lib/types.js';

export interface ComposerDockProps {
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly uploadInputRef: RefObject<HTMLInputElement | null>;
  readonly copy: CopyBundle;
  readonly locale?: LocaleCode | undefined;
  readonly value: string;
  readonly stagedRefs: readonly ComposerContextRef[];
  readonly stagedAttachments: readonly MessageAttachmentRef[];
  readonly replyQuote?: MessageQuote | null | undefined;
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
  readonly recording: boolean;
  readonly voiceState?: 'idle' | 'listening' | 'polishing' | undefined;
  readonly audioLevelRef?: RefObject<VoiceAudioLevelFrame> | undefined;
  readonly voiceInputMode?: VoiceInputMode | undefined;
  readonly voicePausedByManualEdit?: boolean | undefined;
  readonly streaming?: boolean | undefined;
  readonly presence?: PresenceState | undefined;
  readonly progress?: ProgressState | undefined;
  readonly onChangeText: (next: string) => void;
  readonly onTypingChange: (typing: boolean) => void;
  readonly onRemoveRef: (id: string) => void;
  readonly onUpdateSnippetRef: (id: string, content: string) => void;
  readonly onAddSnippetRef: (pastedText: string) => void;
  readonly onAddContextRef?: ((ref: ComposerContextRef) => void) | undefined;
  readonly mentionBoards?: readonly BoardRecord[] | undefined;
  readonly mentionItems?: readonly LibraryItemRecord[] | undefined;
  readonly onClearReplyQuote: () => void;
  readonly onStageFiles: (files: FileList | readonly File[]) => void;
  readonly onRemoveAttachment: (libraryItemId: string) => void;
  readonly onToggleVoice: () => void;
  readonly onVoicePressStart?: (() => void) | undefined;
  readonly onVoicePressEnd?: (() => void) | undefined;
  readonly onCancelVoice?: (() => void) | undefined;
  readonly onSend: () => void;
  readonly onStop?: (() => void) | undefined;
  readonly onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
}

function renderRefIcon(kind: ComposerContextRefKind) {
  switch (kind) {
    case 'board':
      return <LayoutGrid size={16} weight="regular" aria-hidden="true" />;
    case 'goal':
      return <Target size={16} aria-hidden="true" />;
    case 'commitment':
      return <Clock size={16} weight="regular" aria-hidden="true" />;
    case 'file':
      return <FolderOpen size={16} weight="regular" aria-hidden="true" />;
    case 'link':
      return <Link2 size={16} weight="regular" aria-hidden="true" />;
    case 'snippet':
      return <AlignLeft size={16} weight="regular" aria-hidden="true" />;
    case 'library':
    default:
      return <FileText size={16} weight="regular" aria-hidden="true" />;
  }
}

function isLongPasteText(text: string): boolean {
  if (text.length >= 600) return true;
  const lineCount = text.split(/\r?\n/).length;
  return lineCount >= 10;
}

export function ComposerDock({
  composerRef,
  uploadInputRef,
  copy,
  value,
  stagedRefs,
  stagedAttachments,
  replyQuote,
  transientNote,
  transientAction,
  connectionNotice,
  recording,
  voiceState = recording ? 'listening' : 'idle',
  audioLevelRef,
  voiceInputMode = 'toggle',
  voicePausedByManualEdit = false,
  presence,
  onChangeText,
  onTypingChange,
  onRemoveRef,
  onUpdateSnippetRef,
  onAddSnippetRef,
  onAddContextRef,
  mentionBoards = [],
  mentionItems = [],
  onClearReplyQuote,
  streaming = false,
  onStageFiles,
  onRemoveAttachment,
  onToggleVoice,
  onVoicePressStart,
  onVoicePressEnd,
  onCancelVoice,
  onSend,
  onStop,
  onKeyDown,
}: ComposerDockProps) {
  const [expanded, setExpanded] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [paletteDismissedFor, setPaletteDismissedFor] = useState<string | null>(null);
  const [editingRefId, setEditingRefId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [imagePreview, setImagePreview] = useState<{ url: string; title: string } | null>(null);
  const [refPreview, setRefPreview] = useState<ComposerContextRef | null>(null);
  const {
    ref: previewDialogRef,
    onCancel: onPreviewCancel,
    onClickBackdrop: onPreviewBackdrop,
    dialogProps: previewDialogProps,
  } = useAiloraDialog(Boolean(imagePreview || refPreview), () => {
    setImagePreview(null);
    setRefPreview(null);
  });
  const dockRef = useRef<HTMLDivElement | null>(null);
  const holdActiveRef = useRef(false);
  const suppressNextVoiceClickRef = useRef(false);

  const isHoldMode = voiceInputMode === 'hold' && Boolean(onVoicePressStart && onVoicePressEnd);
  const isVoicePolishing = voiceState === 'polishing';
  const isVoiceListening = voiceState === 'listening';
  const isVoiceActive = voiceState !== 'idle';
  const onVoicePressEndRef = useRef(onVoicePressEnd);
  onVoicePressEndRef.current = onVoicePressEnd;

  const endHoldSession = (clearSuppressClick: boolean) => {
    if (clearSuppressClick) {
      suppressNextVoiceClickRef.current = false;
    }
    if (!holdActiveRef.current) return;
    holdActiveRef.current = false;
    onVoicePressEndRef.current?.();
  };

  useEffect(() => {
    if (!isHoldMode) {
      endHoldSession(true);
      return;
    }
    const onWindowBlur = () => {
      endHoldSession(true);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        endHoldSession(true);
      }
    };
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      endHoldSession(true);
    };
  }, [isHoldMode]);

  const handleVoicePointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    if (!isHoldMode) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    holdActiveRef.current = true;
    suppressNextVoiceClickRef.current = true;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore synthetic pointer capture errors
    }
    onVoicePressStart?.();
  };

  const handleVoicePointerUp = () => {
    // Keep suppressNextVoiceClickRef=true so the trailing native click after pointerup is absorbed.
    endHoldSession(false);
  };

  const handleVoicePointerCancel = () => {
    endHoldSession(true);
  };

  const handleVoiceLostPointerCapture = () => {
    // Normal pointerup releases capture right before click; only clear click suppression when
    // pointer capture is lost mid-hold (without a preceding pointerup).
    if (!holdActiveRef.current) return;
    endHoldSession(true);
  };

  const handleVoiceClick = () => {
    if (isHoldMode) {
      if (suppressNextVoiceClickRef.current) {
        suppressNextVoiceClickRef.current = false;
        return;
      }
      // Keyboard Enter/Space fallback stays accessible in hold mode.
      onToggleVoice();
      return;
    }
    onToggleVoice();
  };

  const lineBreaks = useMemo(() => (value.match(/\n/g) ?? []).length, [value]);
  const hasVoiceText = value.length > 0;
  const showExpandToggle = expanded || (!isVoiceActive && (value.length >= 90 || lineBreaks >= 2));
  const canSend = Boolean(value.trim() || stagedAttachments.length > 0 || stagedRefs.length > 0);
  const sendMagnet = useMagnetic<HTMLButtonElement>();

  const slashMatch = /^\/([^\s]*)$/.exec(value);
  const mentionMatch = !slashMatch ? /(?:^|\s)@([^\s@]*)$/.exec(value) : null;
  const paletteQuery = slashMatch
    ? (slashMatch[1] ?? '')
    : mentionMatch
      ? (mentionMatch[1] ?? '')
      : '';
  const paletteKey = slashMatch
    ? `slash:${paletteQuery}`
    : mentionMatch
      ? `mention:${paletteQuery}`
      : null;

  const slashCommands = useMemo(
    () =>
      [
        {
          id: 'cmd-app',
          token: '/app',
          title: copy.chat.slashAppTitle,
          desc: copy.chat.slashAppDesc,
          insert: copy.chat.slashAppInsert,
        },
        {
          id: 'cmd-sum',
          token: '/sum',
          title: copy.chat.slashSumTitle,
          desc: copy.chat.slashSumDesc,
          insert: copy.chat.slashSumInsert,
        },
        {
          id: 'cmd-remind',
          token: '/remind',
          title: copy.chat.slashRemindTitle,
          desc: copy.chat.slashRemindDesc,
          insert: copy.chat.slashRemindInsert,
        },
        {
          id: 'cmd-find',
          token: '/find',
          title: copy.chat.slashFindTitle,
          desc: copy.chat.slashFindDesc,
          insert: copy.chat.slashFindInsert,
        },
        {
          id: 'cmd-pause',
          token: '/pause',
          title: copy.chat.slashPauseTitle,
          desc: copy.chat.slashPauseDesc,
          insert: copy.chat.slashPauseInsert,
        },
        {
          id: 'cmd-resume',
          token: '/resume',
          title: copy.chat.slashResumeTitle,
          desc: copy.chat.slashResumeDesc,
          insert: copy.chat.slashResumeInsert,
        },
        {
          id: 'cmd-redo',
          token: '/redo',
          title: copy.chat.slashRedoTitle,
          desc: copy.chat.slashRedoDesc,
          insert: copy.chat.slashRedoInsert,
        },
        {
          id: 'cmd-steer',
          token: '/steer',
          title: copy.chat.slashSteerTitle,
          desc: copy.chat.slashSteerDesc,
          insert: copy.chat.slashSteerInsert,
        },
      ]
        .filter(
          (cmd) =>
            !paletteQuery ||
            cmd.token.toLowerCase().includes(paletteQuery.toLowerCase()) ||
            cmd.title.toLowerCase().includes(paletteQuery.toLowerCase()),
        )
        .sort((a, b) => {
          const q = paletteQuery.toLowerCase();
          if (!q) return 0;
          const aToken = a.token.toLowerCase();
          const bToken = b.token.toLowerCase();
          const aPrefix = aToken.startsWith(`/${q}`) || aToken.startsWith(q) ? 0 : 1;
          const bPrefix = bToken.startsWith(`/${q}`) || bToken.startsWith(q) ? 0 : 1;
          return aPrefix - bPrefix;
        }),
    [copy.chat, paletteQuery],
  );

  const mentionCandidates = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase();
    const out: Array<{
      readonly id: string;
      readonly kind: ComposerContextRefKind;
      readonly title: string;
      readonly subtitle: string;
      readonly ref: ComposerContextRef;
    }> = [];
    for (const b of mentionBoards) {
      if (q && !b.title.toLowerCase().includes(q)) continue;
      out.push({
        id: `board:${b.id}`,
        kind: 'board',
        title: b.title,
        subtitle: copy.collection.appBadge,
        ref: { id: `board:${b.id}`, kind: 'board', title: b.title, board_id: b.id },
      });
    }
    for (const item of mentionItems) {
      if (q && !item.title.toLowerCase().includes(q)) continue;
      out.push({
        id: `lib:${item.id}`,
        kind: 'library',
        title: item.title,
        subtitle: copy.collection.filterDocs,
        ref: { id: `lib:${item.id}`, kind: 'library', title: item.title, library_item_id: item.id },
      });
    }
    return out.slice(0, 6);
  }, [
    copy.collection.appBadge,
    copy.collection.filterDocs,
    mentionBoards,
    mentionItems,
    paletteQuery,
  ]);

  const showSlashPalette =
    Boolean(slashMatch) && paletteDismissedFor !== paletteKey && slashCommands.length > 0;
  const showMentionPalette =
    Boolean(mentionMatch) &&
    Boolean(onAddContextRef) &&
    paletteDismissedFor !== paletteKey &&
    mentionCandidates.length > 0;
  const paletteVisible = showSlashPalette || showMentionPalette;
  const paletteLen = showSlashPalette
    ? slashCommands.length
    : showMentionPalette
      ? mentionCandidates.length
      : 0;

  useEffect(() => {
    setPaletteIndex(0);
  }, [paletteKey]);

  const applySlashCommand = (insertText: string) => {
    onChangeText(insertText);
    onTypingChange(true);
    setPaletteDismissedFor(null);
    window.requestAnimationFrame(() => composerRef.current?.focus());
  };

  const applyMentionCandidate = (ref: ComposerContextRef) => {
    if (!onAddContextRef) return;
    onAddContextRef(ref);
    const cleaned = value.replace(/(?:^|\s)@[^\s@]*$/, (m) => (m.startsWith(' ') ? ' ' : ''));
    onChangeText(cleaned);
    setPaletteDismissedFor(null);
    window.requestAnimationFrame(() => composerRef.current?.focus());
  };

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const syncHeight = () => {
      if (isVoiceActive && value.length === 0) {
        el.style.height = '0px';
        return;
      }
      if (expanded) {
        el.style.height = 'auto';
        el.style.height = `${Math.min(440, Math.max(200, el.scrollHeight))}px`;
        return;
      }
      el.style.height = 'auto';
      el.style.height = `${Math.min(220, Math.max(40, el.scrollHeight))}px`;
    };
    syncHeight();
    let lastWidth = el.clientWidth;
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (el.clientWidth !== lastWidth) {
              lastWidth = el.clientWidth;
              syncHeight();
            }
          })
        : null;
    observer?.observe(el);
    window.addEventListener('resize', syncHeight);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', syncHeight);
    };
  }, [composerRef, expanded, isVoiceActive, value]);

  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    const publishHeight = () => {
      const height = Math.round(el.getBoundingClientRect().height);
      document.documentElement.style.setProperty('--ailora-composer-height', `${height}px`);
    };
    publishHeight();
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(publishHeight) : null;
    observer?.observe(el);
    window.addEventListener('resize', publishHeight);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', publishHeight);
      document.documentElement.style.removeProperty('--ailora-composer-height');
    };
  }, []);

  const handleTokenClick = (ref: ComposerContextRef) => {
    if (ref.kind === 'snippet') {
      setEditingRefId(ref.id);
      setEditingText(ref.content ?? '');
      return;
    }
    if (ref.content) {
      setRefPreview(ref);
      return;
    }
    if (ref.url) {
      window.open(ref.url, '_blank', 'noopener,noreferrer');
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (paletteVisible && paletteLen > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPaletteIndex((prev) => (prev + 1) % paletteLen);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPaletteIndex((prev) => (prev - 1 + paletteLen) % paletteLen);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setPaletteDismissedFor(paletteKey);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (showSlashPalette) {
          const picked = slashCommands[Math.min(paletteIndex, slashCommands.length - 1)];
          if (e.key === 'Enter' && picked && picked.insert.trim() === value.trim()) {
            setPaletteDismissedFor(paletteKey);
            onKeyDown(e);
            return;
          }
          e.preventDefault();
          if (picked) applySlashCommand(picked.insert);
          return;
        }
        e.preventDefault();
        if (showMentionPalette) {
          const picked = mentionCandidates[Math.min(paletteIndex, mentionCandidates.length - 1)];
          if (picked) applyMentionCandidate(picked.ref);
        }
        return;
      }
    }
    if (
      e.key === 'Escape' &&
      (voiceState === 'listening' || voiceState === 'polishing') &&
      onCancelVoice
    ) {
      e.preventDefault();
      onCancelVoice();
      return;
    }
    if (
      e.key === 'Backspace' &&
      value.length === 0 &&
      !editingRefId &&
      (stagedRefs.length > 0 || stagedAttachments.length > 0)
    ) {
      e.preventDefault();
      const lastRef = stagedRefs.at(-1);
      if (lastRef) {
        onRemoveRef(lastRef.id);
      } else {
        const lastAttachment = stagedAttachments.at(-1);
        if (lastAttachment) onRemoveAttachment(lastAttachment.library_item_id);
      }
      return;
    }
    onKeyDown(e);
  };

  const snippetPreview = (ref: ComposerContextRef): string => {
    const source = (ref.content ?? ref.title).replace(/\s+/g, ' ').trim();
    return source.length > 56 ? `${source.slice(0, 56)}…` : source;
  };

  return (
    <div ref={dockRef} className="composer-dock">
      {connectionNotice ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="composer-connection-bar"
          className="composer-connection-bar"
        >
          <span>{connectionNotice.message}</span>
          {connectionNotice.actionLabel && connectionNotice.onAction ? (
            <button
              type="button"
              onClick={connectionNotice.onAction}
              className="composer-connection-action"
            >
              {connectionNotice.actionLabel}
            </button>
          ) : null}
        </div>
      ) : null}
      {transientNote ? (
        <div
          role="status"
          className="mb-2 mx-auto w-fit max-w-[92%] flex items-center gap-2 rounded-full px-3.5 py-1 text-xs"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-subtle)',
            color: 'var(--ailora-text-secondary)',
          }}
        >
          <span>{transientNote}</span>
          {transientAction ? (
            <button
              type="button"
              onClick={transientAction.onAction}
              className="composer-transient-action shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium border-0 cursor-pointer"
              style={{
                background: 'var(--ailora-accent-seal)',
                color: 'var(--ailora-accent-seal-ink)',
              }}
            >
              {transientAction.label}
            </button>
          ) : null}
        </div>
      ) : null}

      {paletteVisible ? (
        <div
          role="listbox"
          aria-label={showSlashPalette ? copy.chat.slashPaletteAria : copy.chat.mentionPaletteAria}
          className="mb-2 mx-auto w-full max-w-[660px] rounded-2xl p-1.5"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-strong)',
            boxShadow: 'var(--ailora-shadow-lifted)',
          }}
        >
          {showSlashPalette
            ? slashCommands.map((cmd, idx) => (
                <button
                  key={cmd.id}
                  type="button"
                  role="option"
                  aria-selected={idx === paletteIndex}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySlashCommand(cmd.insert);
                  }}
                  onMouseEnter={() => setPaletteIndex(idx)}
                  className="flex w-full items-center justify-between gap-3 rounded-xl border-0 px-3 py-2 text-left text-xs cursor-pointer transition-colors"
                  style={{
                    background:
                      idx === paletteIndex
                        ? 'color-mix(in srgb, var(--ailora-accent-seal) 10%, var(--ailora-surface-paper))'
                        : 'transparent',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span
                      className="ailora-mono rounded-md px-1.5 py-0.5 text-xs font-medium shrink-0"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-accent-seal)',
                      }}
                    >
                      {cmd.token}
                    </span>
                    <span className="font-medium truncate">{cmd.title}</span>
                  </span>
                  <span className="truncate text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                    {cmd.desc}
                  </span>
                </button>
              ))
            : mentionCandidates.map((cand, idx) => (
                <button
                  key={cand.id}
                  type="button"
                  role="option"
                  aria-selected={idx === paletteIndex}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMentionCandidate(cand.ref);
                  }}
                  onMouseEnter={() => setPaletteIndex(idx)}
                  className="flex w-full items-center justify-between gap-3 rounded-xl border-0 px-3 py-2 text-left text-xs cursor-pointer transition-colors"
                  style={{
                    background:
                      idx === paletteIndex
                        ? 'color-mix(in srgb, var(--ailora-accent-seal) 10%, var(--ailora-surface-paper))'
                        : 'transparent',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span
                      className="inline-flex shrink-0"
                      style={{ color: 'var(--ailora-accent-seal)' }}
                    >
                      {renderRefIcon(cand.kind)}
                    </span>
                    <span className="font-medium truncate">{cand.title}</span>
                  </span>
                  <span className="shrink-0 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                    {cand.subtitle}
                  </span>
                </button>
              ))}
        </div>
      ) : null}

      <div className="composer-pill-beam-host" data-focused={composerFocused ? 'true' : 'false'}>
        {composerFocused || streaming ? (
          <BorderBeam duration={4.4} colorFrom="#ffaa40" colorTo="#9c40ff" />
        ) : null}
        <div
          className="composer-pill"
          data-voice-active={isVoiceActive ? 'true' : 'false'}
          onKeyDown={(e) => {
            if (
              e.key === 'Escape' &&
              !e.defaultPrevented &&
              (voiceState === 'listening' || voiceState === 'polishing') &&
              onCancelVoice
            ) {
              e.preventDefault();
              onCancelVoice();
            }
          }}
          onFocusCapture={() => setComposerFocused(true)}
          onBlurCapture={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setComposerFocused(false);
            }
          }}
        >
          <span
            role="status"
            aria-live="polite"
            data-testid="composer-voice-status"
            data-voice-state={voiceState}
            className="sr-only"
          >
            {voiceState !== 'idle' && voicePausedByManualEdit
              ? copy.common.voicePausedByManualEdit
              : voiceState === 'polishing'
                ? copy.voicePolishing
                : voiceState === 'listening'
                  ? copy.voiceListening
                  : ''}
          </span>

          {replyQuote ? (
            <div className="composer-quote">
              <span className="composer-quote-label">
                {replyQuote.role === 'user' ? copy.composerReplyToMe : copy.composerReplyToAilora}
              </span>
              <span className="composer-quote-text">{replyQuote.excerpt}</span>
              <button
                type="button"
                aria-label={copy.composerClearReply}
                onClick={onClearReplyQuote}
                className="composer-quote-close"
              >
                <AnimatedX size={16} weight="regular" />
              </button>
            </div>
          ) : null}

          {stagedRefs.length > 0 || stagedAttachments.length > 0 ? (
            <div className="composer-tokens">
              {stagedRefs.map((ref) => (
                <div
                  key={ref.id}
                  data-ref-kind={ref.kind}
                  data-editing={editingRefId === ref.id ? 'true' : undefined}
                  className="composer-token"
                >
                  <button
                    type="button"
                    className="composer-token-main"
                    onClick={() => handleTokenClick(ref)}
                    aria-label={ref.kind === 'snippet' ? copy.composerTokenEdit : ref.title}
                  >
                    {ref.kind === 'snippet' ? (
                      <span className="composer-token-quote" aria-hidden="true">
                        “
                      </span>
                    ) : (
                      <span
                        className="composer-token-icon"
                        style={{ color: 'var(--ailora-accent-seal)' }}
                      >
                        {renderRefIcon(ref.kind)}
                      </span>
                    )}
                    <span className="composer-token-text">
                      {ref.kind === 'snippet' ? snippetPreview(ref) : ref.title}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`${copy.composerRemoveRef} ${ref.title}`}
                    onClick={() => {
                      if (editingRefId === ref.id) setEditingRefId(null);
                      onRemoveRef(ref.id);
                    }}
                    className="composer-token-remove"
                  >
                    <AnimatedX size={16} weight="regular" />
                  </button>
                </div>
              ))}

              {stagedAttachments.map((att) => {
                const isImg = att.mime_type.startsWith('image/');
                const isVid = att.mime_type.startsWith('video/');
                return (
                  <div key={att.library_item_id} className="composer-token">
                    {isImg ? (
                      <button
                        type="button"
                        className="composer-token-thumb"
                        aria-label={copy.common.viewAttachmentTemplate.replace(
                          '{title}',
                          att.title,
                        )}
                        onClick={() =>
                          setImagePreview({
                            url: `/api/library/${encodeURIComponent(att.library_item_id)}/raw`,
                            title: att.title,
                          })
                        }
                      >
                        <img
                          src={`/api/library/${encodeURIComponent(att.library_item_id)}/raw`}
                          alt={att.title}
                          width={26}
                          height={26}
                          loading="lazy"
                          decoding="async"
                        />
                      </button>
                    ) : (
                      <span className="composer-token-icon">
                        {isVid ? (
                          <Film size={16} aria-hidden="true" />
                        ) : (
                          <FileText size={16} weight="regular" aria-hidden="true" />
                        )}
                      </span>
                    )}
                    <span className="composer-token-text">{att.title}</span>
                    <button
                      type="button"
                      aria-label={`${copy.composerRemoveAttachment} ${att.title}`}
                      onClick={() => onRemoveAttachment(att.library_item_id)}
                      className="composer-token-remove"
                    >
                      <AnimatedX size={16} weight="regular" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}

          {editingRefId ? (
            <div className="composer-token-editor">
              <textarea
                value={editingText}
                onChange={(e) => setEditingText(e.target.value)}
                rows={3}
                className="composer-token-editor-field"
                aria-label={copy.composerTokenEdit}
              />
              <div className="composer-token-editor-actions">
                <button
                  type="button"
                  className="composer-token-editor-done"
                  onClick={() => {
                    if (editingText.trim()) {
                      onUpdateSnippetRef(editingRefId, editingText);
                    } else {
                      onRemoveRef(editingRefId);
                    }
                    setEditingRefId(null);
                  }}
                >
                  {copy.composerTokenDone}
                </button>
                <button
                  type="button"
                  className="composer-token-editor-cancel"
                  onClick={() => setEditingRefId(null)}
                >
                  {copy.composerTokenCancel}
                </button>
              </div>
            </div>
          ) : null}

          <div
            className="composer-main-row"
            data-voice-active={isVoiceActive ? 'true' : 'false'}
            data-voice-has-text={hasVoiceText ? 'true' : 'false'}
          >
            <input
              ref={uploadInputRef}
              type="file"
              multiple
              aria-label={copy.composerAttachChat}
              className="hidden"
              onChange={(e) => {
                const files = e.target.files;
                if (files && files.length > 0) void onStageFiles(files);
                e.target.value = '';
              }}
            />
            <Tooltip label={copy.composerAttachChat}>
              <button
                type="button"
                className="icon-btn composer-attach-btn shrink-0"
                aria-label={copy.composerAttachChat}
                onClick={() => uploadInputRef.current?.click()}
              >
                <AnimatedPlus size={22} weight="regular" />
              </button>
            </Tooltip>

            <textarea
              id="ailoraComposer"
              ref={composerRef}
              rows={1}
              aria-label={copy.composerInputLabel}
              value={value}
              data-expanded={expanded ? 'true' : 'false'}
              onChange={(e) => {
                const nextVal = e.target.value;
                onChangeText(nextVal);
                onTypingChange(nextVal.trim().length > 0);
              }}
              onPaste={(e) => {
                const files = e.clipboardData?.files;
                if (files && files.length > 0) {
                  e.preventDefault();
                  void onStageFiles(files);
                  return;
                }
                const pasted = e.clipboardData?.getData('text/plain') ?? '';
                if (pasted && isLongPasteText(pasted)) {
                  e.preventDefault();
                  onAddSnippetRef(pasted);
                }
              }}
              onKeyDown={handleComposerKeyDown}
              placeholder={copy.composerPlaceholder}
              className="composer-textarea"
            />

            {showExpandToggle ? (
              <Tooltip label={expanded ? copy.composerCollapse : copy.composerExpand}>
                <button
                  type="button"
                  className="icon-btn shrink-0"
                  aria-label={expanded ? copy.composerCollapse : copy.composerExpand}
                  aria-pressed={expanded}
                  onClick={() => setExpanded((v) => !v)}
                >
                  {expanded ? (
                    <Minimize2 size={16} weight="regular" aria-hidden="true" />
                  ) : (
                    <Maximize2 size={16} weight="regular" aria-hidden="true" />
                  )}
                </button>
              </Tooltip>
            ) : null}

            {isVoiceActive ? (
              <div
                className="composer-voice-inline"
                data-testid="composer-voice-inline"
                data-voice-state={voiceState}
                data-paused={voicePausedByManualEdit ? 'true' : 'false'}
              >
                <FluidSilkWave
                  audioLevelRef={audioLevelRef}
                  state={
                    voicePausedByManualEdit
                      ? 'paused'
                      : isVoicePolishing
                        ? 'polishing'
                        : 'listening'
                  }
                />
                {voicePausedByManualEdit ? (
                  <span
                    className="composer-voice-label"
                    data-testid="composer-voice-label"
                    data-paused="true"
                  >
                    {copy.common.voicePausedByManualEdit}
                  </span>
                ) : null}
              </div>
            ) : null}

            <Tooltip
              label={
                isVoicePolishing
                  ? copy.voicePolishing
                  : isVoiceListening || recording
                    ? copy.voiceStopBtn
                    : voiceInputMode === 'hold'
                      ? copy.common.voiceHoldTooltip
                      : copy.composerVoice
              }
            >
              <button
                type="button"
                className={`icon-btn shrink-0 ${recording || isVoiceListening || isVoicePolishing ? 'is-active' : ''}`}
                data-recording={recording ? 'true' : 'false'}
                data-voice-state={voiceState}
                data-voice-mode={voiceInputMode}
                aria-label={copy.composerVoice}
                aria-pressed={recording || isVoiceListening || isVoicePolishing}
                onContextMenu={(e) => {
                  if (isHoldMode) e.preventDefault();
                }}
                onKeyDown={(e) => {
                  if (isHoldMode && (e.key === 'Enter' || e.key === ' ')) {
                    suppressNextVoiceClickRef.current = false;
                  }
                }}
                onPointerDown={handleVoicePointerDown}
                onPointerUp={handleVoicePointerUp}
                onPointerCancel={handleVoicePointerCancel}
                onLostPointerCapture={handleVoiceLostPointerCapture}
                onClick={handleVoiceClick}
              >
                {isVoicePolishing ? (
                  <Loader2
                    size={18}
                    className="animate-spin"
                    aria-hidden="true"
                    data-testid="composer-voice-polishing-icon"
                    style={{ color: 'var(--ailora-accent)' }}
                  />
                ) : isVoiceListening || recording ? (
                  <Stop
                    size={16}
                    aria-hidden="true"
                    style={{ color: 'var(--ailora-accent-seal)' }}
                  />
                ) : (
                  <AnimatedMicrophone
                    size={22}
                    weight="regular"
                    recording={presence === 'listening'}
                  />
                )}
              </button>
            </Tooltip>

            {streaming && onStop ? (
              <Tooltip label={copy.composerStop}>
                <button
                  type="button"
                  className={
                    canSend
                      ? 'icon-btn composer-stop-btn shrink-0'
                      : 'icon-btn icon-btn-seal composer-send-btn shrink-0'
                  }
                  aria-label={copy.composerStop}
                  data-streaming-stop="true"
                  onClick={onStop}
                  onPointerMove={!canSend ? sendMagnet.onPointerMove : undefined}
                  onPointerLeave={!canSend ? sendMagnet.onPointerLeave : undefined}
                >
                  <span className={!canSend ? 'composer-send-magnet' : undefined}>
                    <Stop size={15} fill="currentColor" aria-hidden="true" />
                  </span>
                </button>
              </Tooltip>
            ) : null}

            {canSend ? (
              <Tooltip label={streaming ? copy.composerSendInterrupt : copy.composerSend}>
                <button
                  type="button"
                  className="icon-btn icon-btn-seal composer-send-btn shrink-0"
                  aria-label={copy.composerSend}
                  data-streaming-interrupt={streaming ? 'true' : undefined}
                  onClick={onSend}
                  onPointerMove={sendMagnet.onPointerMove}
                  onPointerLeave={sendMagnet.onPointerLeave}
                >
                  <span className="composer-send-magnet">
                    <AnimatedArrowUp size={22} weight="regular" />
                  </span>
                </button>
              </Tooltip>
            ) : null}
          </div>
        </div>
      </div>

      <dialog
        ref={previewDialogRef}
        className="composer-preview-dialog"
        aria-label={imagePreview?.title ?? refPreview?.title ?? copy.composerPreviewLabel}
        onClose={() => {
          setImagePreview(null);
          setRefPreview(null);
        }}
        onCancel={onPreviewCancel}
        onClick={onPreviewBackdrop}
        {...previewDialogProps}
      >
        <div className="composer-preview-sheet" onClick={(e) => e.stopPropagation()}>
          <div className="composer-preview-head">
            <span className="composer-preview-title">
              {imagePreview?.title ?? refPreview?.title ?? ''}
            </span>
            <button
              type="button"
              aria-label={copy.closeLabel}
              className="composer-token-remove"
              onClick={() => {
                setImagePreview(null);
                setRefPreview(null);
              }}
            >
              <AnimatedX size={16} weight="regular" />
            </button>
          </div>
          {imagePreview ? (
            <img
              src={imagePreview.url}
              alt={imagePreview.title}
              width={720}
              height={540}
              loading="lazy"
              decoding="async"
              className="composer-preview-image w-auto h-auto"
            />
          ) : null}
          {refPreview ? (
            <pre className="composer-preview-text">{refPreview.content?.slice(0, 6000) ?? ''}</pre>
          ) : null}
        </div>
      </dialog>
    </div>
  );
}
