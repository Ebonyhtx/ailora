import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, Plus, Quote, X } from 'lucide-react';
import type { ThemeId } from '@ailora/design-tokens';
import type { BoardBridgeEnvelope } from '@ailora/protocol';
import { buildSandboxedBoardDocument, verifyBoardBridgeMessage } from '../lib/board-bridge.js';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import type {
  BoardConfig,
  BoardRecord,
  LibraryItemRecord,
  LocaleCode,
  SparkRecord,
  SpreadTab,
} from '../lib/types.js';

export interface ReadingSpreadProps {
  readonly open: boolean;
  readonly activeTab: SpreadTab;
  readonly resolvedTheme: ThemeId;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly sparks: readonly SparkRecord[];
  readonly libraryItems: readonly LibraryItemRecord[];
  readonly boards: readonly BoardRecord[];
  readonly activeBoardId: string | null;
  readonly onClose: () => void;
  readonly onChangeTab: (tab: SpreadTab, boardId?: string) => void;
  readonly onCreateSpark: (content: string) => Promise<void>;
  readonly onUpdateSparkStatus: (id: string, status: SparkRecord['status']) => Promise<void>;
  readonly onToggleBoardPin: (id: string, pinned: boolean) => Promise<void>;
  readonly onCiteToChat: (excerpt: string) => void;
  readonly onBoardAction: (envelope: BoardBridgeEnvelope) => void;
}

function parseBoardConfig(raw: string): BoardConfig {
  try {
    return JSON.parse(raw) as BoardConfig;
  } catch {
    return {};
  }
}

export function ReadingSpread({
  open,
  activeTab,
  resolvedTheme,
  copy,
  locale,
  timezone,
  sparks,
  libraryItems,
  boards,
  activeBoardId,
  onClose,
  onChangeTab,
  onCreateSpark,
  onUpdateSparkStatus,
  onToggleBoardPin,
  onCiteToChat,
  onBoardAction,
}: ReadingSpreadProps) {
  const [sparkInput, setSparkInput] = useState('');
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const activeBoard =
    boards.find((b) => b.id === activeBoardId) ??
    boards.find((b) => b.pinned_to_rail === 1) ??
    boards[0] ??
    null;

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow ?? null;
      const envelope = verifyBoardBridgeMessage(event, iframeWindow);
      if (!envelope) return;
      if (envelope.action === 'quote_to_chat') {
        const text = typeof envelope.payload?.text === 'string' ? envelope.payload.text : '';
        if (text) onCiteToChat(text);
        return;
      }
      onBoardAction(envelope);
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onCiteToChat, onBoardAction]);

  const handleSparkSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = sparkInput.trim();
    if (!trimmed) return;
    setSparkInput('');
    await onCreateSpark(trimmed);
  };

  const title =
    activeTab === 'notes'
      ? copy.navNotes
      : activeTab === 'library'
        ? copy.navHome
        : (activeBoard?.title ?? copy.navHome);

  const citeCurrentView = () => {
    if (activeTab === 'board' && activeBoard) {
      onCiteToChat(`> 参照「${activeBoard.title}」\n`);
    } else if (activeTab === 'notes' && sparks[0]) {
      onCiteToChat(`> 惦记：${sparks[0].content}\n`);
    } else {
      onCiteToChat(`> 关于「${title}」：\n`);
    }
  };

  return (
    <aside
      aria-label="Open-Book Reading Spread"
      aria-hidden={!open}
      inert={!open}
      className="wing-panel wing-right"
      data-open={open ? 'true' : 'false'}
    >
      <div
        className="flex items-center justify-between gap-2 px-4 py-3"
        style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.backLabel}
            className="ailora-hit md:hidden rounded-full inline-flex items-center justify-center border-0 bg-transparent cursor-pointer"
          >
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
          <h2 className="ailora-serif text-base font-medium m-0 truncate">{title}</h2>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={citeCurrentView}
            className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3 text-xs font-medium cursor-pointer"
            style={{
              background: 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-subtle)',
              color: 'var(--ailora-text-secondary)',
            }}
          >
            <Quote size={13} aria-hidden="true" />
            <span>{copy.spreadCiteBtn}</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.closeLabel}
            className="ailora-hit hidden md:inline-flex rounded-full items-center justify-center border-0 bg-transparent cursor-pointer"
            style={{ color: 'var(--ailora-text-secondary)' }}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Sub-navigation pills inside Right Spread */}
      <div
        className="flex items-center gap-1.5 px-4 py-2 overflow-x-auto"
        style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
      >
        <button
          type="button"
          aria-pressed={activeTab === 'notes'}
          onClick={() => onChangeTab('notes')}
          className="ailora-hit rounded-full px-3 text-xs font-medium cursor-pointer shrink-0"
          style={{
            background: activeTab === 'notes' ? 'var(--ailora-surface-subtle)' : 'transparent',
            color:
              activeTab === 'notes' ? 'var(--ailora-text-primary)' : 'var(--ailora-text-secondary)',
            border:
              activeTab === 'notes'
                ? '1px solid var(--ailora-border-strong)'
                : '1px solid transparent',
          }}
        >
          {copy.navNotes}
        </button>
        <button
          type="button"
          aria-pressed={activeTab === 'library'}
          onClick={() => onChangeTab('library')}
          className="ailora-hit rounded-full px-3 text-xs font-medium cursor-pointer shrink-0"
          style={{
            background: activeTab === 'library' ? 'var(--ailora-surface-subtle)' : 'transparent',
            color:
              activeTab === 'library'
                ? 'var(--ailora-text-primary)'
                : 'var(--ailora-text-secondary)',
            border:
              activeTab === 'library'
                ? '1px solid var(--ailora-border-strong)'
                : '1px solid transparent',
          }}
        >
          {copy.navHome}
        </button>
        {boards.map((board) => {
          const isSelected = activeTab === 'board' && activeBoard?.id === board.id;
          return (
            <button
              key={board.id}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onChangeTab('board', board.id)}
              className="ailora-hit rounded-full px-3 text-xs font-medium cursor-pointer shrink-0"
              style={{
                background: isSelected ? 'var(--ailora-surface-subtle)' : 'transparent',
                color: isSelected ? 'var(--ailora-text-primary)' : 'var(--ailora-text-secondary)',
                border: isSelected
                  ? '1px solid var(--ailora-border-strong)'
                  : '1px solid transparent',
              }}
            >
              {board.title}
            </button>
          );
        })}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 pb-10 ailora-scroll">
        {activeTab === 'notes' ? (
          <div className="space-y-4">
            <form onSubmit={handleSparkSubmit} className="flex gap-2">
              <input
                type="text"
                value={sparkInput}
                onChange={(e) => setSparkInput(e.target.value)}
                placeholder={copy.composerSparkTip}
                className="flex-1 min-w-0 rounded-xl px-3 py-2 text-sm"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-strong)',
                }}
              />
              <button
                type="submit"
                aria-label={copy.composerSparkTip}
                className="ailora-hit rounded-xl px-3 inline-flex items-center justify-center cursor-pointer border-0"
                style={{
                  background: 'var(--ailora-accent-seal)',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
              >
                <Plus size={16} aria-hidden="true" />
              </button>
            </form>

            {sparks.length === 0 ? (
              <p className="text-sm ailora-serif" style={{ color: 'var(--ailora-text-muted)' }}>
                {locale === 'en-US'
                  ? 'Keep passing thoughts and gentle reminders here.'
                  : '随手记下的灵光与惦记，会安静放在这里。'}
              </p>
            ) : (
              <ul className="space-y-2 list-none p-0 m-0">
                {sparks.map((sp) => (
                  <li
                    key={sp.id}
                    className="rounded-xl p-3 space-y-2"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <p className="m-0 ailora-serif text-sm leading-relaxed">{sp.content}</p>
                    <div className="flex items-center justify-between text-xs">
                      <span style={{ color: 'var(--ailora-text-muted)' }}>
                        {formatDeskDate(sp.created_at, locale, timezone)}
                      </span>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => onCiteToChat(`> 惦记：${sp.content}\n`)}
                          className="ailora-hit rounded-lg px-2.5 text-xs cursor-pointer border-0 bg-transparent"
                          style={{ color: 'var(--ailora-accent-indigo)' }}
                        >
                          {copy.spreadCiteBtn}
                        </button>
                        {sp.status !== 'archived' ? (
                          <button
                            type="button"
                            onClick={() => onUpdateSparkStatus(sp.id, 'archived')}
                            className="ailora-hit rounded-lg px-2.5 text-xs cursor-pointer border-0 bg-transparent"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            归档
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}

        {activeTab === 'library' ? (
          <div className="space-y-5">
            {boards.length > 0 ? (
              <section>
                <h3
                  className="text-xs font-medium uppercase tracking-wider mb-2.5"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {locale === 'en-US' ? 'Custom Boards' : '画板陈列'}
                </h3>
                <ul className="space-y-2 list-none p-0 m-0">
                  {boards.map((board) => (
                    <li
                      key={board.id}
                      className="rounded-xl p-3 flex items-center justify-between gap-2"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => onChangeTab('board', board.id)}
                        className="ailora-hit text-left font-medium text-sm border-0 bg-transparent cursor-pointer flex-1"
                      >
                        {board.title}
                      </button>
                      <button
                        type="button"
                        onClick={() => onToggleBoardPin(board.id, board.pinned_to_rail !== 1)}
                        className="ailora-hit rounded-lg px-3 text-xs cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        {board.pinned_to_rail === 1 ? '已置顶顶栏' : '钉回顶栏'}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section>
              <h3
                className="text-xs font-medium uppercase tracking-wider mb-2.5"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {locale === 'en-US' ? 'Saved Pages & Deliverables' : '留存文档与成果'}
              </h3>
              {libraryItems.length === 0 ? (
                <p className="text-sm ailora-serif" style={{ color: 'var(--ailora-text-muted)' }}>
                  {locale === 'en-US' ? 'Your desk shelf is ready.' : '书架还没有放进新的成果件。'}
                </p>
              ) : (
                <ul className="space-y-2 list-none p-0 m-0">
                  {libraryItems.map((item) => (
                    <li
                      key={item.id}
                      className="rounded-xl p-3"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                      }}
                    >
                      <div className="font-medium text-sm">{item.title}</div>
                      <div className="text-xs mt-1" style={{ color: 'var(--ailora-text-muted)' }}>
                        {item.artifact_kind} · {formatDeskDate(item.created_at, locale, timezone)}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        ) : null}

        {activeTab === 'board' && activeBoard ? (
          <div className="space-y-3 h-full flex flex-col">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                sandbox · null-origin
              </span>
              <button
                type="button"
                onClick={() => onToggleBoardPin(activeBoard.id, activeBoard.pinned_to_rail !== 1)}
                className="ailora-hit rounded-xl px-3 text-xs cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                }}
              >
                {copy.unpinBoard}
              </button>
            </div>
            <iframe
              ref={iframeRef}
              title={activeBoard.title}
              sandbox="allow-scripts"
              srcDoc={buildSandboxedBoardDocument(
                activeBoard.id,
                activeBoard.title,
                parseBoardConfig(activeBoard.config_json).html ??
                  `<article><h2>${activeBoard.title}</h2><p>${parseBoardConfig(activeBoard.config_json).summary ?? '定制画板已准备就绪。'}</p><button type="button" onclick="window.ailoraBoard.citeToChat('来自画板：${activeBoard.title}')">引用到对话</button></article>`,
                resolvedTheme,
              )}
              className="w-full flex-1 min-h-[360px] rounded-2xl border"
              style={{ borderColor: 'var(--ailora-border-subtle)' }}
            />
          </div>
        ) : null}
      </div>
    </aside>
  );
}
