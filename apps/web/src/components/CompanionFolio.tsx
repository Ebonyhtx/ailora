import { useEffect, useState } from 'react';
import { ChevronLeft, Loader2, Pencil, X } from 'lucide-react';
import type { FocusMode, PresenceState } from '@ailora/protocol';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import type {
  ApprovalItem,
  BuiltInSopId,
  BuiltInSopSummary,
  FolioTab,
  GoalRecord,
  IdentityDocRecord,
  LocaleCode,
  PresetAvatarId,
  RunRecord,
} from '../lib/types.js';
import { PresetGlyph } from './PortraitFrame.js';

export interface CompanionFolioProps {
  readonly open: boolean;
  readonly activeTab: FolioTab;
  readonly presence: PresenceState;
  readonly presenceLabel: string;
  readonly focusMode: FocusMode;
  readonly presetId?: PresetAvatarId | undefined;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly goals: readonly GoalRecord[];
  readonly runs: readonly RunRecord[];
  readonly approvals: readonly ApprovalItem[];
  readonly identityDocs: readonly IdentityDocRecord[];
  readonly builtInSops?: readonly BuiltInSopSummary[] | undefined;
  readonly onChangeTab: (tab: FolioTab) => void;
  readonly onClose: () => void;
  readonly onChangeFocusMode: (mode: FocusMode) => void;
  readonly onInspectRun: (runId: string) => void;
  readonly onTriggerSop?: ((sopId: BuiltInSopId) => Promise<void>) | undefined;
  readonly onDecideApproval: (
    id: string,
    decision: 'approved' | 'denied',
    scope: 'once' | 'run',
  ) => void;
  readonly onSaveIdentityDoc: (
    docKey: IdentityDocRecord['doc_key'],
    contentMd: string,
  ) => Promise<void>;
  readonly onWhisperEditPortrait: () => void;
}

const IDENTITY_KEYS: ReadonlyArray<IdentityDocRecord['doc_key']> = [
  'IDENTITY.md',
  'SOUL.md',
  'MEMORY.md',
];

const FOCUS_MODES: readonly FocusMode[] = ['deep_focus', 'work', 'life', 'quiet'];

export function CompanionFolio({
  open,
  activeTab,
  presence,
  presenceLabel,
  focusMode,
  presetId = 'companion',
  copy,
  locale,
  timezone,
  goals,
  runs,
  approvals,
  identityDocs,
  builtInSops = [],
  onChangeTab,
  onClose,
  onChangeFocusMode,
  onInspectRun,
  onTriggerSop,
  onDecideApproval,
  onSaveIdentityDoc,
  onWhisperEditPortrait,
}: CompanionFolioProps) {
  const [selectedDocKey, setSelectedDocKey] = useState<IdentityDocRecord['doc_key']>('IDENTITY.md');
  const [draftContent, setDraftContent] = useState('');
  const [savingDoc, setSavingDoc] = useState(false);

  const currentDoc = identityDocs.find((d) => d.doc_key === selectedDocKey);
  useEffect(() => {
    if (currentDoc) {
      setDraftContent(currentDoc.content_md);
    }
  }, [currentDoc?.doc_key, currentDoc?.content_md]);

  const safeState = ['idle', 'listening', 'thinking', 'working', 'wait', 'quiet', 'done'].includes(
    presence,
  )
    ? presence
    : 'idle';

  const handleSaveDoc = async () => {
    if (!draftContent.trim()) return;
    setSavingDoc(true);
    try {
      await onSaveIdentityDoc(selectedDocKey, draftContent);
    } finally {
      setSavingDoc(false);
    }
  };

  return (
    <aside
      aria-label="Ailora Companion Folio"
      aria-hidden={!open}
      inert={!open}
      className="wing-panel wing-left"
      data-open={open ? 'true' : 'false'}
    >
      {/* Header: horizontal companion posture on desktop/mobile Folio */}
      <div
        className="flex items-center justify-between gap-3 px-4 py-3.5"
        data-preset={presetId}
        style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="relative shrink-0">
            {presetId !== 'companion' ? (
              <div
                className="flex h-12 w-12 items-center justify-center rounded-xl"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-strong)',
                  color: 'var(--ailora-accent-seal)',
                }}
                aria-label="Ailora companion"
              >
                <PresetGlyph presetId={presetId} size={24} />
              </div>
            ) : (
              <img
                src={`/assets/companion/ailora-${safeState}-poster.jpg`}
                alt="Ailora companion"
                width={48}
                height={48}
                className="rounded-xl object-cover"
              />
            )}
            <button
              type="button"
              onClick={onWhisperEditPortrait}
              aria-label={copy.portraitEditWhisper}
              className="absolute -right-2 -bottom-2 h-7 w-7 rounded-full flex items-center justify-center border cursor-pointer"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-strong)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              <Pencil size={11} aria-hidden="true" />
            </button>
          </div>
          <div className="min-w-0">
            <div className="ailora-serif text-base font-medium truncate">Ailora</div>
            <div className="text-xs truncate" style={{ color: 'var(--ailora-text-muted)' }}>
              {presenceLabel}
            </div>
          </div>
        </div>

        <button
          type="button"
          className="ailora-hit rounded-full inline-flex items-center justify-center border-0 bg-transparent cursor-pointer"
          style={{ color: 'var(--ailora-text-secondary)' }}
          onClick={onClose}
          aria-label={copy.closeLabel}
        >
          <span className="md:hidden">
            <ChevronLeft size={18} aria-hidden="true" />
          </span>
          <span className="hidden md:inline">
            <X size={18} aria-hidden="true" />
          </span>
        </button>
      </div>

      {/* Focus mode gentle strip */}
      <div
        className="flex items-center gap-1 px-3 py-2 overflow-x-auto"
        style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
      >
        {FOCUS_MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={focusMode === mode}
            onClick={() => onChangeFocusMode(mode)}
            className="ailora-hit shrink-0 rounded-full px-3 text-xs font-medium cursor-pointer border-0"
            style={{
              background: focusMode === mode ? 'var(--ailora-surface-subtle)' : 'transparent',
              color: focusMode === mode ? 'var(--ailora-text-primary)' : 'var(--ailora-text-muted)',
              border:
                focusMode === mode
                  ? '1px solid var(--ailora-border-strong)'
                  : '1px solid transparent',
            }}
          >
            {copy.focusLabels[mode]}
          </button>
        ))}
      </div>

      {/* Three labeled Folio Tabs */}
      <div
        role="tablist"
        aria-label="Folio sections"
        className="grid grid-cols-3 gap-1 px-3 py-2"
        style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
      >
        {(
          [
            ['tracks', copy.folioTracksTab],
            ['requests', copy.folioRequestsTab],
            ['identity', copy.folioIdentityTab],
          ] as const
        ).map(([tabKey, tabLabel]) => (
          <button
            key={tabKey}
            type="button"
            role="tab"
            aria-selected={activeTab === tabKey}
            onClick={() => onChangeTab(tabKey)}
            className="ailora-hit rounded-xl text-xs font-medium cursor-pointer border-0"
            style={{
              background: activeTab === tabKey ? 'var(--ailora-surface-elevated)' : 'transparent',
              color:
                activeTab === tabKey
                  ? 'var(--ailora-text-primary)'
                  : 'var(--ailora-text-secondary)',
              boxShadow: activeTab === tabKey ? '0 1px 4px rgba(0,0,0,0.06)' : 'none',
            }}
          >
            {tabLabel}
          </button>
        ))}
      </div>

      {/* Scrollable tab body with generous clearance */}
      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 pb-10 ailora-scroll space-y-5">
        {activeTab === 'tracks' ? (
          <>
            <section>
              <h2
                className="text-xs font-medium uppercase tracking-wider mb-2.5"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.folioTodosTitle}
              </h2>
              {builtInSops.length > 0 && onTriggerSop ? (
                <div className="flex flex-wrap gap-1.5 mb-3">
                  {builtInSops.map((sop) => (
                    <button
                      key={sop.sop_id}
                      type="button"
                      onClick={() => void onTriggerSop(sop.sop_id)}
                      className="ailora-hit rounded-full px-3 text-xs font-medium cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-strong)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {locale === 'en-US' ? sop.title_en : sop.title_zh}
                    </button>
                  ))}
                </div>
              ) : null}
              {goals.length === 0 ? (
                <p className="text-sm" style={{ color: 'var(--ailora-text-muted)' }}>
                  {locale === 'en-US' ? 'Everything is quiet.' : '眼下清静，没有挂起的约定。'}
                </p>
              ) : (
                <ul className="space-y-2 list-none p-0 m-0">
                  {goals.map((g) => (
                    <li
                      key={g.id}
                      className="rounded-xl px-3 py-2.5 text-sm"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                      }}
                    >
                      <div className="font-medium">{g.title}</div>
                      {g.subtitle ? (
                        <div
                          className="text-xs mt-0.5"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {g.subtitle}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h2
                className="text-xs font-medium uppercase tracking-wider mb-2.5"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.folioRunsTitle}
              </h2>
              {runs.length === 0 ? (
                <p className="text-sm" style={{ color: 'var(--ailora-text-muted)' }}>
                  {locale === 'en-US' ? 'No recent background tasks.' : '暂无台面下的行迹记录。'}
                </p>
              ) : (
                <ul className="space-y-1.5 list-none p-0 m-0">
                  {runs.map((run) => {
                    const isActive = run.status === 'running' || run.status === 'queued';
                    return (
                      <li key={run.id}>
                        <button
                          type="button"
                          onClick={() => onInspectRun(run.id)}
                          className="ailora-hit w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-left text-sm cursor-pointer"
                          style={{
                            background: 'var(--ailora-surface-elevated)',
                            border: '1px solid var(--ailora-border-subtle)',
                          }}
                        >
                          <span className="truncate font-medium">{run.title}</span>
                          <span
                            className="inline-flex items-center gap-1.5 text-xs shrink-0"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {isActive ? (
                              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                            ) : null}
                            <span>{run.status}</span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </>
        ) : null}

        {activeTab === 'requests' ? (
          <section>
            <h2
              className="text-xs font-medium uppercase tracking-wider mb-3"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {copy.folioRequestsTitle}
            </h2>
            {approvals.length === 0 ? (
              <p className="text-sm" style={{ color: 'var(--ailora-text-muted)' }}>
                {locale === 'en-US'
                  ? 'No pending or past requests.'
                  : '近期没有需要点头确认的请求。'}
              </p>
            ) : (
              <ul className="space-y-2.5 list-none p-0 m-0">
                {approvals.map((ap) => (
                  <li
                    key={ap.id}
                    className="rounded-xl p-3 space-y-2"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-sm font-medium">{ap.impact_summary}</div>
                      <span
                        className="text-[11px] px-2 py-0.5 rounded-full shrink-0"
                        style={{
                          background: 'var(--ailora-surface-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {ap.status}
                      </span>
                    </div>
                    <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                      {ap.connector} · {ap.destination} ·{' '}
                      {formatDeskDate(ap.created_at, locale, timezone)}
                    </div>
                    {ap.status === 'pending' ? (
                      <div className="flex flex-wrap gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => onDecideApproval(ap.id, 'approved', 'once')}
                          className="ailora-hit rounded-lg px-3 text-xs font-medium cursor-pointer border-0"
                          style={{
                            background: 'var(--ailora-accent-seal)',
                            color: 'var(--ailora-accent-seal-ink)',
                          }}
                        >
                          {copy.approveOnce}
                        </button>
                        <button
                          type="button"
                          onClick={() => onDecideApproval(ap.id, 'denied', 'once')}
                          className="ailora-hit rounded-lg px-3 text-xs cursor-pointer"
                          style={{
                            background: 'transparent',
                            border: '1px solid var(--ailora-border-strong)',
                          }}
                        >
                          {copy.denyBtn}
                        </button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}

        {activeTab === 'identity' ? (
          <section className="space-y-3">
            <div className="flex gap-1.5 flex-wrap">
              {IDENTITY_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={selectedDocKey === key}
                  onClick={() => setSelectedDocKey(key)}
                  className="ailora-hit ailora-mono rounded-lg px-2.5 text-xs cursor-pointer"
                  style={{
                    background:
                      selectedDocKey === key
                        ? 'var(--ailora-surface-subtle)'
                        : 'var(--ailora-surface-elevated)',
                    color:
                      selectedDocKey === key
                        ? 'var(--ailora-text-primary)'
                        : 'var(--ailora-text-secondary)',
                    border:
                      selectedDocKey === key
                        ? '1px solid var(--ailora-border-strong)'
                        : '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  {key}
                </button>
              ))}
            </div>

            <textarea
              aria-label={selectedDocKey}
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              rows={12}
              className="w-full rounded-xl p-3 text-sm ailora-serif leading-relaxed resize-y"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-strong)',
                color: 'var(--ailora-text-primary)',
              }}
            />

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={savingDoc}
                onClick={handleSaveDoc}
                className="ailora-hit rounded-xl px-4 text-xs font-medium cursor-pointer border-0 disabled:opacity-50"
                style={{
                  background: 'var(--ailora-accent-seal)',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
              >
                {copy.folioIdentitySave}
              </button>
              <span className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                {copy.memoryHonesty}
              </span>
            </div>
          </section>
        ) : null}
      </div>
    </aside>
  );
}
