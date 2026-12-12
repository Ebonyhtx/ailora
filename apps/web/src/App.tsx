import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Mic, Plus, Square } from 'lucide-react';
import type { ThemeId, ThemePreference } from '@ailora/design-tokens';
import type { EventLogEntry, FocusMode, PresenceState } from '@ailora/protocol';
import { ChatStream } from './components/ChatStream.js';
import { CompanionFolio } from './components/CompanionFolio.js';
import {
  MobileDrawerDialog,
  PairingGate,
  RunDetailsDialog,
  SearchDialog,
  SettingsDialog,
} from './components/Dialogs.js';
import { PortraitFrame } from './components/PortraitFrame.js';
import { ReadingSpread } from './components/ReadingSpread.js';
import { StudioRibbon } from './components/StudioRibbon.js';
import { ApiRequestError, ailoraApi } from './lib/api.js';
import { getCopy } from './lib/i18n.js';
import { WebOutboxService } from './lib/idb-outbox.js';
import { applyClientTheme, getSavedThemePreference } from './lib/theme.js';
import type {
  ApprovalItem,
  BoardRecord,
  BuiltInSopSummary,
  CharacterViewState,
  DeviceRecord,
  FolioTab,
  GoalRecord,
  IdentityDocRecord,
  LibraryItemRecord,
  LocaleCode,
  MessageRecord,
  ModelConfigState,
  PairingInvitePayload,
  PresetAvatarId,
  RunRecord,
  RunStepRecord,
  SparkRecord,
  SpreadTab,
  ThreadRecord,
  UsageSummaryItem,
  WingMode,
} from './lib/types.js';
import { AiloraWsMultiplexer, type WsConnectionStatus } from './lib/ws-multiplexer.js';

interface BrowserSpeechRecognition {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((evt: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechCtor = new () => BrowserSpeechRecognition;

function getSpeechCtor(): SpeechCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: SpeechCtor;
    webkitSpeechRecognition?: SpeechCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function App() {
  const [authState, setAuthState] = useState<'checking' | 'paired' | 'unpaired'>('checking');
  const [pairingError, setPairingError] = useState<string | null>(null);

  const [themePref, setThemePref] = useState<ThemePreference>(() => getSavedThemePreference());
  const [resolvedTheme, setResolvedTheme] = useState<ThemeId>(() =>
    applyClientTheme(getSavedThemePreference()),
  );
  const [locale, setLocale] = useState<LocaleCode>('zh-CN');
  const [timezone, setTimezone] = useState<string>('UTC');
  const [focusMode, setFocusMode] = useState<FocusMode>('life');
  const [memoryPaused, setMemoryPaused] = useState(false);
  const [liveVideoEnabled, setLiveVideoEnabled] = useState(false);

  const [presence, setPresence] = useState<PresenceState>('idle');
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('disconnected');
  const [wingMode, setWingMode] = useState<WingMode>('none');
  const [folioTab, setFolioTab] = useState<FolioTab>('tracks');
  const [spreadTab, setSpreadTab] = useState<SpreadTab>('notes');
  const [activeBoardId, setActiveBoardId] = useState<string | null>(null);

  const [threads, setThreads] = useState<ThreadRecord[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>('thread_main');
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [streamingText, setStreamingText] = useState<string | null>(null);

  const [sparks, setSparks] = useState<SparkRecord[]>([]);
  const [goals, setGoals] = useState<GoalRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [boards, setBoards] = useState<BoardRecord[]>([]);
  const [libraryItems, setLibraryItems] = useState<LibraryItemRecord[]>([]);
  const [identityDocs, setIdentityDocs] = useState<IdentityDocRecord[]>([]);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [latestInvite, setLatestInvite] = useState<PairingInvitePayload | null>(null);
  const [characterState, setCharacterState] = useState<CharacterViewState | null>(null);
  const [modelConfig, setModelConfig] = useState<ModelConfigState | null>(null);
  const [usageSummary, setUsageSummary] = useState<UsageSummaryItem[]>([]);
  const [builtInSops, setBuiltInSops] = useState<BuiltInSopSummary[]>([]);

  const [composerText, setComposerText] = useState('');
  const [isComposingIme, setIsComposingIme] = useState(false);
  const [voiceHint, setVoiceHint] = useState<string | null>(null);
  const [isListeningVoice, setIsListeningVoice] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [inspectedRun, setInspectedRun] = useState<{
    run: RunRecord;
    steps: RunStepRecord[];
  } | null>(null);

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const outboxRef = useRef<WebOutboxService | null>(null);
  if (!outboxRef.current) {
    outboxRef.current = new WebOutboxService();
  }
  const wsRef = useRef<AiloraWsMultiplexer | null>(null);

  const copy = useMemo(() => getCopy(locale), [locale]);
  const pinnedBoards = useMemo(
    () => boards.filter((b) => b.pinned_to_rail === 1 && !b.archived_to_home_at),
    [boards],
  );

  const loadWorkspaceSnapshot = useCallback(async (targetThreadId: string) => {
    const [
      capsule,
      settings,
      threadsRes,
      msgsRes,
      sparksRes,
      goalsRes,
      approvalsRes,
      runsRes,
      boardsRes,
      libraryRes,
      identityRes,
      devicesRes,
    ] = await Promise.all([
      ailoraApi.getAttentionCapsule(),
      ailoraApi.getSettings(),
      ailoraApi.listThreads(),
      ailoraApi.listMessages(targetThreadId),
      ailoraApi.listSparks(),
      ailoraApi.listGoals(),
      ailoraApi.listApprovals(),
      ailoraApi.listRuns(),
      ailoraApi.listBoards(),
      ailoraApi.listLibrary(),
      ailoraApi.listIdentityDocs(),
      ailoraApi.listDevices(),
    ]);

    setFocusMode(capsule.user_state.focus_mode);
    setLocale(capsule.user_state.locale);
    setTimezone(capsule.user_state.timezone);
    setMemoryPaused(Boolean(capsule.user_state.memory_paused));

    if (settings.theme_id) {
      const nextPref = settings.theme_id as ThemePreference;
      setThemePref(nextPref);
      setResolvedTheme(applyClientTheme(nextPref));
    }

    setThreads(threadsRes.items);
    setMessages(msgsRes.items);
    setSparks(sparksRes.items);
    setGoals(goalsRes.items);
    setApprovals(approvalsRes.items);
    setRuns(runsRes.items);
    setBoards(boardsRes.items);
    setLibraryItems(libraryRes.items);
    setIdentityDocs(identityRes.items);
    setDevices(devicesRes.items);
    setAuthState('paired');

    void Promise.allSettled([
      ailoraApi.getCharacter(),
      ailoraApi.getModelConfig(),
      ailoraApi.getUsageSummary(),
      ailoraApi.listRoutines(),
    ]).then(([charRes, modelRes, usageRes, routinesRes]) => {
      if (charRes.status === 'fulfilled' && charRes.value.character) {
        setCharacterState(charRes.value);
        setLiveVideoEnabled(Boolean(charRes.value.character.avatar?.video_companion_enabled));
      }
      if (modelRes.status === 'fulfilled') setModelConfig(modelRes.value);
      if (usageRes.status === 'fulfilled' && Array.isArray(usageRes.value.items)) {
        setUsageSummary(usageRes.value.items);
      }
      if (routinesRes.status === 'fulfilled' && Array.isArray(routinesRes.value.built_in_sops)) {
        setBuiltInSops(routinesRes.value.built_in_sops);
      }
    });
  }, []);

  const refreshMessagesOnly = useCallback(async (threadId: string) => {
    const res = await ailoraApi.listMessages(threadId);
    setMessages(res.items);
  }, []);

  const handleSyncEvent = useCallback(
    (evt: EventLogEntry) => {
      if (evt.event_type === 'message.created' || evt.event_type === 'run.updated') {
        void refreshMessagesOnly(activeThreadId);
      }
      if (evt.event_type.startsWith('run.') || evt.event_type.startsWith('approval.')) {
        void ailoraApi
          .listRuns()
          .then((r) => {
            setRuns(r.items);
            const hasActive = r.items.some((x) => x.status === 'queued' || x.status === 'running');
            if (!hasActive) {
              setPresence((p) => (p === 'working' ? 'idle' : p));
            }
          })
          .catch(() => undefined);
        void ailoraApi
          .listApprovals()
          .then((a) => setApprovals(a.items))
          .catch(() => undefined);
      }
      if (evt.event_type === 'spark.updated') {
        void ailoraApi
          .listSparks()
          .then((s) => setSparks(s.items))
          .catch(() => undefined);
      }
      if (evt.event_type === 'board.updated') {
        void ailoraApi
          .listBoards()
          .then((b) => setBoards(b.items))
          .catch(() => undefined);
      }
      if (evt.event_type === 'identity.updated') {
        void ailoraApi
          .getCharacter()
          .then((ch) => {
            if (ch.character) {
              setCharacterState(ch);
              setLiveVideoEnabled(Boolean(ch.character.avatar?.video_companion_enabled));
            }
          })
          .catch(() => undefined);
        void ailoraApi
          .listIdentityDocs()
          .then((d) => setIdentityDocs(d.items))
          .catch(() => undefined);
      }
      if (evt.event_type === 'library.updated') {
        void ailoraApi
          .listLibrary()
          .then((l) => setLibraryItems(l.items))
          .catch(() => undefined);
      }
    },
    [activeThreadId, refreshMessagesOnly],
  );

  // Boot session probe (zero Day-0 401 bursts when unpaired)
  useEffect(() => {
    let active = true;
    const boot = async () => {
      try {
        const session = await ailoraApi.getSessionStatus().catch(() => null);
        if (!active) return;
        if (session && session.paired === false) {
          setAuthState('unpaired');
          return;
        }
        await loadWorkspaceSnapshot(activeThreadId);
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiRequestError && (err.status === 401 || err.status === 403)) {
          setAuthState('unpaired');
        } else {
          setAuthState('unpaired');
          setPairingError(err instanceof Error ? err.message : 'Unable to reach brain server');
        }
      }
    };

    void boot();
    return () => {
      active = false;
    };
  }, [activeThreadId, loadWorkspaceSnapshot]);

  // Activate live WebSocket sync & Outbox flush as soon as authState becomes paired
  useEffect(() => {
    if (authState !== 'paired') return;
    let active = true;

    const startRealtime = async () => {
      try {
        const events = await ailoraApi.getSyncEvents(0);
        if (!active) return;

        const mux = new AiloraWsMultiplexer({
          onStatus: (st) => setWsStatus(st),
          onPresence: (st) => setPresence(st),
          onStreamUpdate: (stream) => {
            if (stream.threadId !== activeThreadId) return;
            if (stream.status !== 'streaming') {
              setStreamingText(null);
              void refreshMessagesOnly(activeThreadId);
            } else {
              setStreamingText(stream.text);
            }
          },
          onEvent: handleSyncEvent,
          onCursorExpired: () => {
            void loadWorkspaceSnapshot(activeThreadId);
          },
          onAuthRequired: () => {
            setAuthState('unpaired');
          },
        });
        wsRef.current = mux;
        mux.connect(events.next_seq);

        await outboxRef.current?.flush((m) => ailoraApi.dispatchOutboxMutation(m));
      } catch {
        // Fallback delta poller covers transient WS handshake drops
      }
    };

    void startRealtime();
    return () => {
      active = false;
      wsRef.current?.disconnect();
      wsRef.current = null;
      setWsStatus('disconnected');
    };
  }, [authState, activeThreadId, handleSyncEvent, loadWorkspaceSnapshot, refreshMessagesOnly]);

  // Safety delta-sync loop while runs are active or WS is not yet connected
  useEffect(() => {
    if (authState !== 'paired') return;
    const hasActiveRuns = runs.some((r) => r.status === 'queued' || r.status === 'running');
    if (!hasActiveRuns && wsStatus === 'connected') return;

    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const sinceSeq = wsRef.current?.cursor.currentSeq ?? 0;
      void ailoraApi
        .getSyncEvents(sinceSeq)
        .then((res) => {
          if (res.items.length > 0) {
            const mux = wsRef.current;
            if (mux) {
              const applied = mux.cursor.applyBatch(res.items);
              mux.updateSinceSeq(res.next_seq);
              for (const evt of applied.accepted) {
                handleSyncEvent(evt);
              }
            } else {
              for (const evt of res.items) {
                handleSyncEvent(evt);
              }
            }
          } else if (wsRef.current) {
            wsRef.current.updateSinceSeq(res.next_seq);
          }
        })
        .catch(() => undefined);
    }, 2000);

    return () => window.clearInterval(timer);
  }, [authState, handleSyncEvent, runs, wsStatus]);

  // Flush queued Outbox automatically when coming online
  useEffect(() => {
    const onOnline = () => {
      void outboxRef.current
        ?.flush((m) => ailoraApi.dispatchOutboxMutation(m))
        .then(() => refreshMessagesOnly(activeThreadId))
        .catch(() => undefined);
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [activeThreadId, refreshMessagesOnly]);

  // Global keyboard shortcuts (docs/12-cross-platform-ux-matrix.md)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if ((e.metaKey || e.ctrlKey) && e.key === '.') {
        e.preventDefault();
        setWingMode((prev) => (prev === 'spread' ? 'none' : 'spread'));
      } else if (e.key === 'Escape') {
        setWingMode('none');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const seedComposer = useCallback((seedText: string) => {
    setComposerText((prev) => (prev.trim().length > 0 ? `${prev}\n${seedText}` : seedText));
    window.setTimeout(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }, 10);
  }, []);

  const handleSendMessage = async () => {
    const trimmed = composerText.trim();
    if (!trimmed) return;
    setComposerText('');
    setPresence('working');

    const mutationId = `mut_${crypto.randomUUID()}`;
    const optimisticUserMsg: MessageRecord = {
      id: mutationId,
      thread_id: activeThreadId,
      role: 'user',
      content_json: JSON.stringify({ text: trimmed }),
      client_mutation_id: mutationId,
      run_id: null,
      unread: 0,
      created_at: new Date().toISOString(),
      pending_sync: typeof navigator !== 'undefined' && navigator.onLine === false,
    };
    setMessages((prev) => [...prev, optimisticUserMsg]);

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await outboxRef.current?.enqueue({
        client_mutation_id: mutationId,
        entity_type: 'message',
        op: 'create',
        target_id: activeThreadId,
        payload: { thread_id: activeThreadId, text: trimmed },
        created_at: optimisticUserMsg.created_at,
      });
      setPresence('idle');
      return;
    }

    try {
      const outcome = await ailoraApi.postMessage(activeThreadId, {
        text: trimmed,
        client_mutation_id: mutationId,
      });
      setMessages((prev) => {
        const filtered = prev.filter((m) => m.id !== mutationId);
        const appended: MessageRecord[] = [outcome.userMessage];
        if (outcome.replyMessage) appended.push(outcome.replyMessage);
        return [...filtered, ...appended];
      });
      if (outcome.kind === 'durable_run' && outcome.run) {
        setRuns((prev) => [outcome.run!, ...prev]);
        setPresence('working');
      } else {
        setPresence('idle');
      }
      if (outcome.kind === 'spark') {
        void ailoraApi.listSparks().then((s) => setSparks(s.items));
      }
      if (outcome.kind === 'direct_reply') {
        void ailoraApi
          .getCharacter()
          .then((ch) => {
            if (ch.character) {
              setCharacterState(ch);
              setLiveVideoEnabled(Boolean(ch.character.avatar?.video_companion_enabled));
            }
          })
          .catch(() => undefined);
      }
    } catch {
      await outboxRef.current?.enqueue({
        client_mutation_id: mutationId,
        entity_type: 'message',
        op: 'create',
        target_id: activeThreadId,
        payload: { thread_id: activeThreadId, text: trimmed },
        created_at: optimisticUserMsg.created_at,
      });
      setMessages((prev) =>
        prev.map((m) => (m.id === mutationId ? { ...m, pending_sync: true } : m)),
      );
      setPresence('idle');
    }
  };

  const handleThemeChange = (nextPref: ThemePreference) => {
    setThemePref(nextPref);
    setResolvedTheme(applyClientTheme(nextPref, { animate: true }));
    void ailoraApi.patchSettings({ theme_id: nextPref }).catch(() => undefined);
  };

  const handleToggleVoice = () => {
    if (isListeningVoice) {
      setIsListeningVoice(false);
      setPresence('idle');
      return;
    }
    const SpeechApi = getSpeechCtor();
    if (!SpeechApi) {
      setVoiceHint(copy.voiceLocalUnsupported);
      return;
    }
    try {
      const rec = new SpeechApi();
      rec.lang = locale;
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      setVoiceHint(copy.voiceLocalBadge);
      setIsListeningVoice(true);
      setPresence('listening');
      rec.onresult = (evt) => {
        const transcript = evt.results[0]?.[0]?.transcript ?? '';
        if (transcript) {
          seedComposer(transcript);
        }
      };
      rec.onerror = () => {
        setIsListeningVoice(false);
        setPresence('idle');
      };
      rec.onend = () => {
        setIsListeningVoice(false);
        setPresence('idle');
      };
      rec.start();
    } catch {
      setVoiceHint(copy.voiceLocalUnsupported);
      setIsListeningVoice(false);
    }
  };

  const handleBootstrapPair = async (deviceName: string) => {
    setPairingError(null);
    try {
      const invite = await ailoraApi.createPairingInvite();
      await ailoraApi.redeemPairingInvite({
        invite_id: invite.invite_id,
        one_time_secret: invite.one_time_secret,
        device_name: deviceName,
      });
      await loadWorkspaceSnapshot(activeThreadId);
    } catch (err) {
      setPairingError(
        err instanceof Error
          ? err.message
          : 'Day-0 open pairing unavailable; paste an existing invite code below.',
      );
    }
  };

  const handleRedeemInvite = async (inviteId: string, secret: string, deviceName: string) => {
    setPairingError(null);
    try {
      await ailoraApi.redeemPairingInvite({
        invite_id: inviteId,
        one_time_secret: secret,
        device_name: deviceName,
      });
      await loadWorkspaceSnapshot(activeThreadId);
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : 'Pairing code rejected');
    }
  };

  if (authState === 'checking') {
    return (
      <div className="desk-stage items-center justify-center">
        <div className="ailora-grain" aria-hidden="true" />
        <p className="ailora-serif text-sm" style={{ color: 'var(--ailora-text-muted)' }}>
          {copy.appTitle}
        </p>
      </div>
    );
  }

  if (authState === 'unpaired') {
    return (
      <div className="desk-stage">
        <div className="ailora-grain" aria-hidden="true" />
        <PairingGate
          copy={copy}
          errorText={pairingError}
          onBootstrapPair={handleBootstrapPair}
          onRedeemInvite={handleRedeemInvite}
        />
      </div>
    );
  }

  return (
    <div className="desk-stage">
      <div className="ailora-grain" aria-hidden="true" />
      <a href="#composerInput" className="skip-link">
        {copy.skipToComposer}
      </a>

      <StudioRibbon
        copy={copy}
        presence={presence}
        presenceLabel={copy.presenceLabels[presence]}
        liveVideoEnabled={liveVideoEnabled}
        presetId={characterState?.character.avatar.preset_id}
        displayName={characterState?.character.display_name ?? 'Ailora'}
        wingMode={wingMode}
        spreadTab={spreadTab}
        activeBoardId={activeBoardId}
        threads={threads}
        activeThreadId={activeThreadId}
        pinnedBoards={pinnedBoards}
        onSelectThread={(threadId) => {
          setActiveThreadId(threadId);
          setWingMode('none');
          void refreshMessagesOnly(threadId);
        }}
        onCreateBranch={async (title) => {
          const created = await ailoraApi.createBranchThread({
            title,
            parent_thread_id: activeThreadId,
          });
          setThreads((prev) => [created, ...prev]);
          setActiveThreadId(created.id);
          await refreshMessagesOnly(created.id);
        }}
        onOpenFolio={() => setWingMode((m) => (m === 'folio' ? 'none' : 'folio'))}
        onSelectSpread={(tab, boardId) => {
          setSpreadTab(tab);
          if (boardId) setActiveBoardId(boardId);
          setWingMode('spread');
        }}
        onToggleSpread={() => setWingMode((m) => (m === 'spread' ? 'none' : 'spread'))}
        onWhisperAddBoard={() => seedComposer(copy.navAddBoardWhisper)}
        onWhisperEditPortrait={() => seedComposer(copy.portraitEditWhisper)}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenMobileDrawer={() => setDrawerOpen(true)}
      />

      <div className="desk-body" data-wing={wingMode}>
        <PortraitFrame
          presence={presence}
          statusLabel={copy.presenceLabels[presence]}
          editWhisperTooltip={copy.portraitEditWhisper}
          liveVideoEnabled={liveVideoEnabled}
          presetId={characterState?.character.avatar.preset_id as PresetAvatarId | undefined}
          displayName={characterState?.character.display_name ?? 'Ailora'}
          onOpenFolio={() => setWingMode((m) => (m === 'folio' ? 'none' : 'folio'))}
          onWhisperEdit={() => seedComposer(copy.portraitEditWhisper)}
        />

        <main className="desk-main-column">
          <ChatStream
            messages={messages}
            streamingText={streamingText}
            copy={copy}
            locale={locale}
            timezone={timezone}
            chapterDate={messages[0]?.created_at ?? new Date().toISOString()}
            onResolveChoice={async (_msgId, label) => {
              await ailoraApi.postMessage(activeThreadId, {
                text: label,
                client_mutation_id: `slip_${crypto.randomUUID()}`,
              });
              await refreshMessagesOnly(activeThreadId);
            }}
            onApproveSlip={async (_msgId, approvalId, decision, scope) => {
              const updated = await ailoraApi.decideApproval(approvalId, { decision, scope });
              setApprovals((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
            }}
            onSelectThemeFromSlip={(_msgId, nextTheme) => handleThemeChange(nextTheme)}
          />

          <div className="composer-dock">
            <div className="composer-pill">
              <button
                type="button"
                className="ailora-hit rounded-full inline-flex items-center justify-center border-0 bg-transparent cursor-pointer"
                title={copy.composerSparkTip}
                aria-label={copy.composerSparkTip}
                onClick={() => seedComposer('/spark ')}
                style={{ color: 'var(--ailora-text-secondary)' }}
              >
                <Plus size={18} aria-hidden="true" />
              </button>

              <textarea
                id="composerInput"
                ref={composerRef}
                rows={1}
                value={composerText}
                onChange={(e) => setComposerText(e.target.value)}
                onCompositionStart={() => setIsComposingIme(true)}
                onCompositionEnd={() => setIsComposingIme(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !isComposingIme) {
                    e.preventDefault();
                    void handleSendMessage();
                  }
                }}
                placeholder={copy.composerPlaceholder}
                className="composer-textarea"
              />

              {composerText.trim().length === 0 ? (
                <button
                  type="button"
                  onClick={handleToggleVoice}
                  aria-label={copy.voiceLocalBadge}
                  title={copy.voiceLocalBadge}
                  aria-pressed={isListeningVoice}
                  className="ailora-hit rounded-full inline-flex items-center justify-center border-0 bg-transparent cursor-pointer"
                  style={{
                    color: isListeningVoice
                      ? 'var(--ailora-accent-seal)'
                      : 'var(--ailora-text-secondary)',
                  }}
                >
                  <Mic size={18} aria-hidden="true" />
                </button>
              ) : null}

              {streamingText ? (
                <button
                  type="button"
                  onClick={() => void ailoraApi.stopThread(activeThreadId)}
                  aria-label={copy.composerStop}
                  className="ailora-hit rounded-full inline-flex items-center justify-center border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  <Square size={14} aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={composerText.trim().length === 0}
                  onClick={() => void handleSendMessage()}
                  aria-label={copy.composerSend}
                  className="ailora-hit rounded-full inline-flex items-center justify-center border-0 cursor-pointer disabled:opacity-40"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  <ArrowUp size={18} aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="flex items-center justify-between px-3 pt-1.5 text-[11px]">
              <span style={{ color: 'var(--ailora-text-muted)' }}>
                {voiceHint ?? copy.memoryHonesty}
              </span>
              {composerText.trim().length === 0 ? (
                <span style={{ color: 'var(--ailora-text-muted)' }}>{copy.voiceLocalBadge}</span>
              ) : null}
            </div>
          </div>
        </main>

        <CompanionFolio
          open={wingMode === 'folio'}
          activeTab={folioTab}
          presence={presence}
          presenceLabel={copy.presenceLabels[presence]}
          focusMode={focusMode}
          presetId={characterState?.character.avatar.preset_id as PresetAvatarId | undefined}
          copy={copy}
          locale={locale}
          timezone={timezone}
          goals={goals}
          runs={runs}
          approvals={approvals}
          identityDocs={identityDocs}
          builtInSops={builtInSops}
          onChangeTab={setFolioTab}
          onClose={() => setWingMode('none')}
          onChangeFocusMode={async (mode) => {
            setFocusMode(mode);
            await ailoraApi.setFocusMode(mode);
          }}
          onInspectRun={async (runId) => {
            const details = await ailoraApi.getRunDetails(runId);
            setInspectedRun(details);
          }}
          onTriggerSop={async (sopId) => {
            const res = await ailoraApi.triggerRoutineSop(sopId, activeThreadId);
            setRuns((prev) => [res.run, ...prev]);
          }}
          onDecideApproval={async (id, decision, scope) => {
            const updated = await ailoraApi.decideApproval(id, { decision, scope });
            setApprovals((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
          }}
          onSaveIdentityDoc={async (docKey, contentMd) => {
            const res = await ailoraApi.updateIdentityDoc(docKey, contentMd);
            setIdentityDocs((prev) => prev.map((d) => (d.doc_key === docKey ? res.doc : d)));
          }}
          onWhisperEditPortrait={() => {
            setWingMode('none');
            seedComposer(copy.portraitEditWhisper);
          }}
        />

        <ReadingSpread
          open={wingMode === 'spread'}
          activeTab={spreadTab}
          resolvedTheme={resolvedTheme}
          copy={copy}
          locale={locale}
          timezone={timezone}
          sparks={sparks}
          libraryItems={libraryItems}
          boards={boards}
          activeBoardId={activeBoardId}
          onClose={() => setWingMode('none')}
          onChangeTab={(tab, boardId) => {
            setSpreadTab(tab);
            if (boardId) setActiveBoardId(boardId);
          }}
          onCreateSpark={async (content) => {
            const created = await ailoraApi.createSpark({
              content,
              source_thread_id: activeThreadId,
            });
            setSparks((prev) => [created, ...prev]);
          }}
          onUpdateSparkStatus={async (id, status) => {
            const updated = await ailoraApi.patchSpark(id, { status });
            setSparks((prev) => prev.map((s) => (s.id === id ? updated : s)));
          }}
          onToggleBoardPin={async (id, pinned) => {
            const updated = await ailoraApi.patchBoard(id, {
              pinned_to_rail: pinned,
              archived_to_home_at: pinned ? null : new Date().toISOString(),
            });
            setBoards((prev) => prev.map((b) => (b.id === id ? updated : b)));
          }}
          onCiteToChat={(excerpt) => seedComposer(excerpt)}
          onBoardAction={(env) => {
            if (env.action) {
              seedComposer(`[${env.board_id}] ${env.action}`);
            }
          }}
        />
      </div>

      <SearchDialog
        open={searchOpen}
        copy={copy}
        onClose={() => setSearchOpen(false)}
        onRunSearch={(q) => ailoraApi.search(q)}
        onSelectThread={(threadId) => {
          setActiveThreadId(threadId);
          void refreshMessagesOnly(threadId);
        }}
      />

      <SettingsDialog
        open={settingsOpen}
        copy={copy}
        themePref={themePref}
        locale={locale}
        liveVideoEnabled={liveVideoEnabled}
        memoryPaused={memoryPaused}
        devices={devices}
        latestInvite={latestInvite}
        modelConfig={modelConfig}
        usageSummary={usageSummary}
        onClose={() => setSettingsOpen(false)}
        onSelectTheme={handleThemeChange}
        onSelectLocale={(nextLocale) => {
          setLocale(nextLocale);
          void ailoraApi.patchSettings({ locale: nextLocale });
        }}
        onToggleLiveVideo={(enabled) => {
          setLiveVideoEnabled(enabled);
          void ailoraApi
            .patchCharacter({ video_companion_enabled: enabled })
            .catch(() => undefined);
        }}
        onToggleMemoryPaused={(paused) => {
          setMemoryPaused(paused);
          void ailoraApi.patchSettings({ memory_paused: paused });
        }}
        onCreateInvite={async () => {
          const invite = await ailoraApi.createPairingInvite();
          setLatestInvite(invite);
        }}
        onRevokeDevice={async (id) => {
          await ailoraApi.revokeDevice(id);
          setDevices((prev) => prev.filter((d) => d.id !== id));
        }}
        onUnlockVault={async (masterKey) => {
          const st = await ailoraApi.unlockVault(masterKey);
          setModelConfig((prev) => (prev ? { ...prev, ...st } : { ...st, catalog: {} }));
        }}
        onSaveCredential={async (handle, secret) => {
          const res = await ailoraApi.saveCredential(handle, secret);
          setModelConfig((prev) =>
            prev
              ? { ...prev, configured_handles: res.configured_handles }
              : { vault_unlocked: true, configured_handles: res.configured_handles, catalog: {} },
          );
        }}
        onDeleteCredential={async (alias) => {
          const res = await ailoraApi.deleteCredential(alias);
          setModelConfig((prev) =>
            prev ? { ...prev, configured_handles: res.configured_handles } : null,
          );
        }}
        onSaveCatalog={async (catalog) => {
          const res = await ailoraApi.updateModelCatalog(catalog);
          setModelConfig((prev) =>
            prev
              ? { ...prev, catalog: res.catalog }
              : { vault_unlocked: true, configured_handles: [], catalog: res.catalog },
          );
        }}
        onExportBackup={async () => {
          const data = await ailoraApi.exportBackup();
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `ailora-workspace-backup-${new Date().toISOString().slice(0, 10)}.json`;
          a.click();
          URL.revokeObjectURL(url);
        }}
        onRestoreBackup={async (bundle) => {
          await ailoraApi.restoreBackup(bundle);
          await loadWorkspaceSnapshot(activeThreadId);
        }}
      />

      <RunDetailsDialog
        open={inspectedRun !== null}
        run={inspectedRun?.run ?? null}
        steps={inspectedRun?.steps ?? []}
        copy={copy}
        locale={locale}
        timezone={timezone}
        onClose={() => setInspectedRun(null)}
        onStopRun={async (runId) => {
          const updated = await ailoraApi.stopRun(runId);
          setInspectedRun((prev) => (prev ? { ...prev, run: updated } : null));
          setRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
        }}
      />

      <MobileDrawerDialog
        open={drawerOpen}
        copy={copy}
        pinnedBoards={pinnedBoards}
        onClose={() => setDrawerOpen(false)}
        onSelectDialogue={() => setWingMode('none')}
        onOpenSpread={(tab, boardId) => {
          setSpreadTab(tab);
          if (boardId) setActiveBoardId(boardId);
          setWingMode('spread');
        }}
        onOpenSettings={() => setSettingsOpen(true)}
      />
    </div>
  );
}
