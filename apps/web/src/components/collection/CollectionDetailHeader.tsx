import { Code as Code2, Columns2, CornerUpRight, History, Pin, PinOff, Square } from 'lucide-react';
import type { CopyBundle } from '../../lib/i18n.js';
import type {
  BoardConfig,
  BoardRecord,
  ComposerContextRef,
  LibraryItemRecord,
} from '../../lib/types.js';
import { formatDisplayTitle, type LibraryItemKind } from '../collection-helpers.js';
import { StatefulButton } from '../aceternity/stateful-button.js';
import { InteractiveHoverButton } from '../magicui/interactive-hover-button.js';
import {
  AnimatedCheck,
  AnimatedEye,
  AnimatedSparkle,
  AnimatedTrash,
  AnimatedCheck as Check,
  AnimatedDownload as Download,
  AnimatedPencil as Pencil,
} from '../motion/icons/index.js';
import { Button } from '../ui/button.js';
import { Tooltip } from '../ui/Tooltip.js';
import {
  isRevisionHistoryEligibleItem,
  type CollectionDeleteTarget,
} from './collection-preview-cache.js';

export interface CollectionDetailHeaderTitleProps {
  readonly copy: CopyBundle;
  readonly activeBoard: BoardRecord | null;
  readonly activeItem: LibraryItemRecord | null;
  readonly activeHeaderTitle: string;
  readonly activeHeaderSubtitle: string | null;
  readonly renamingDetail: boolean;
  readonly detailTitleDraft: string;
  readonly savingTitle: boolean;
  readonly renameError: string | null;
  readonly onChangeDetailTitleDraft: (next: string) => void;
  readonly onClearRenameError: () => void;
  readonly onStartRename: (initialTitle: string) => void;
  readonly onCancelRename: () => void;
  readonly onSubmitRename: (e: React.FormEvent) => Promise<void>;
}

export function CollectionDetailTitleSlot({
  copy,
  activeBoard,
  activeItem,
  activeHeaderTitle,
  activeHeaderSubtitle,
  renamingDetail,
  detailTitleDraft,
  savingTitle,
  renameError,
  onChangeDetailTitleDraft,
  onClearRenameError,
  onStartRename,
  onCancelRename,
  onSubmitRename,
}: CollectionDetailHeaderTitleProps) {
  return (
    <div className="min-w-0 flex-1">
      {renamingDetail && (activeBoard || activeItem) ? (
        <form onSubmit={(e) => void onSubmitRename(e)} className="flex items-center gap-1.5">
          <input
            type="text"
            value={detailTitleDraft}
            disabled={savingTitle}
            aria-label={copy.fieldTitleLabel}
            onChange={(e) => {
              onChangeDetailTitleDraft(e.target.value);
              if (renameError) onClearRenameError();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !savingTitle) {
                onCancelRename();
              }
            }}
            autoFocus
            className="ailora-field ailora-serif text-lg font-medium px-3 py-1 w-full max-w-[360px]"
          />
          <button
            type="submit"
            disabled={savingTitle || !detailTitleDraft.trim()}
            aria-label={copy.docSaveBtn}
            className="icon-btn"
          >
            <AnimatedCheck size={16} weight="fill" />
          </button>
        </form>
      ) : activeBoard || activeItem ? (
        <button
          type="button"
          onClick={() => onStartRename(activeBoard?.title ?? activeItem?.title ?? '')}
          title={activeBoard?.title ?? activeItem?.title}
          className="group/title inline-flex items-center gap-2 border-0 bg-transparent p-0 text-left cursor-pointer max-w-full"
          style={{ color: 'var(--ailora-text-primary)' }}
        >
          <h1 className="ailora-serif text-xl font-medium m-0 truncate">{activeHeaderTitle}</h1>
          <Pencil
            size={16}
            weight="regular"
            aria-hidden="true"
            className="shrink-0 opacity-0 group-hover/title:opacity-65 transition-opacity"
            style={{ color: 'var(--ailora-text-muted)' }}
          />
        </button>
      ) : (
        <h1 className="ailora-serif collection-browse-title font-semibold m-0 truncate">
          {activeHeaderTitle}
        </h1>
      )}

      {activeHeaderSubtitle ? (
        <div className="text-xs truncate mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
          {activeHeaderSubtitle}
        </div>
      ) : null}
    </div>
  );
}

export interface CollectionDetailHeaderActionsProps {
  readonly copy: CopyBundle;
  readonly viewingTrash: boolean;
  readonly trashCount: number;
  readonly selectMode: boolean;
  readonly confirmEmptyTrash: boolean;
  readonly trashBusyId: string | null;
  readonly canEmptyTrash: boolean;
  readonly activeBoard: BoardRecord | null;
  readonly activeBoardCfg: BoardConfig | null;
  readonly activeItem: LibraryItemRecord | null;
  readonly activeItemKind: LibraryItemKind | null;
  readonly htmlViewMode: 'preview' | 'source';
  readonly editingDoc: boolean;
  readonly docDirty: boolean;
  readonly splitPreview: boolean;
  readonly savingDoc: boolean;
  readonly savedDocNotice: boolean;
  readonly copiedDoc: boolean;
  readonly promotingBoard: boolean;
  readonly rawText: string;
  readonly onToggleTrashSelectMode: () => void;
  readonly onSetConfirmEmptyTrash: (open: boolean) => void;
  readonly onConfirmEmptyTrash: () => void;
  readonly onEditAppInChat?: ((title: string) => void) | undefined;
  readonly onCiteToChat: (seed: string | ComposerContextRef) => void;
  readonly onToggleBoardPin: (board: BoardRecord) => void;
  readonly onRequestDelete: (target: CollectionDeleteTarget) => void;
  readonly onSetHtmlViewMode: (mode: 'preview' | 'source') => void;
  readonly onSetEditingDoc: (editing: boolean) => void;
  readonly onDiscardDocEdits: () => void;
  readonly onSaveDoc: () => void;
  readonly onToggleSplitPreview: () => void;
  readonly onCopyDocText: () => void;
  readonly onPromoteLibraryItem?: ((itemId: string) => void) | undefined;
  readonly onOpenHistory: () => void;
}

export function CollectionDetailHeaderActions({
  copy,
  viewingTrash,
  trashCount,
  selectMode,
  confirmEmptyTrash,
  trashBusyId,
  canEmptyTrash,
  activeBoard,
  activeBoardCfg,
  activeItem,
  activeItemKind,
  htmlViewMode,
  editingDoc,
  docDirty,
  splitPreview,
  savingDoc,
  savedDocNotice,
  copiedDoc,
  promotingBoard,
  rawText,
  onToggleTrashSelectMode,
  onSetConfirmEmptyTrash,
  onConfirmEmptyTrash,
  onEditAppInChat,
  onCiteToChat,
  onToggleBoardPin,
  onRequestDelete,
  onSetHtmlViewMode,
  onSetEditingDoc,
  onDiscardDocEdits,
  onSaveDoc,
  onToggleSplitPreview,
  onCopyDocText,
  onPromoteLibraryItem,
  onOpenHistory,
}: CollectionDetailHeaderActionsProps) {
  if (viewingTrash) {
    return (
      <>
        {trashCount > 0 ? (
          <button
            type="button"
            aria-pressed={selectMode}
            onClick={onToggleTrashSelectMode}
            className="rounded-full px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer "
            style={{
              background: selectMode
                ? 'var(--ailora-accent-seal)'
                : 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-subtle)',
              color: selectMode ? 'var(--ailora-accent-seal-ink)' : 'var(--ailora-text-primary)',
            }}
          >
            {selectMode ? (
              <Check size={18} weight="regular" aria-hidden="true" />
            ) : (
              <Square size={18} aria-hidden="true" />
            )}
            <span>{selectMode ? copy.collectionSelectDoneBtn : copy.collectionSelectBtn}</span>
          </button>
        ) : null}
        {trashCount > 0 && canEmptyTrash ? (
          confirmEmptyTrash ? (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onSetConfirmEmptyTrash(false)}
                className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                {copy.cancelAction}
              </button>
              <button
                type="button"
                disabled={trashBusyId === 'empty'}
                onClick={onConfirmEmptyTrash}
                className="rounded-full px-3.5 py-1.5 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                style={{
                  background: 'var(--ailora-accent-danger)',
                  color: '#ffffff',
                }}
              >
                {copy.collection.confirmEmptyTrashBtn}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onSetConfirmEmptyTrash(true)}
              className="rounded-full px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
                color: 'var(--ailora-accent-danger)',
              }}
            >
              <AnimatedTrash size={18} weight="regular" />
              <span>{copy.collectionEmptyTrashBtn}</span>
            </button>
          )
        ) : null}
      </>
    );
  }

  if (activeBoard && activeBoardCfg) {
    return (
      <>
        {onEditAppInChat ? (
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={() => onEditAppInChat(activeBoard.title)}
            className="h-[34px] min-h-[34px] rounded-full px-3.5 text-xs"
          >
            <AnimatedSparkle size={15} weight="regular" />
            <span>{copy.editAppBtn}</span>
          </Button>
        ) : null}
        <InteractiveHoverButton
          icon={<CornerUpRight size={14} aria-hidden="true" />}
          onClick={() =>
            onCiteToChat({
              id: `board:${activeBoard.id}`,
              kind: 'board',
              title: activeBoard.title,
              subtitle: copy.collection.appBadge,
              board_id: activeBoard.id,
              ...(activeBoard.entry_library_item_id
                ? { library_item_id: activeBoard.entry_library_item_id }
                : {}),
            })
          }
        >
          {copy.citeToChat}
        </InteractiveHoverButton>
        <button
          type="button"
          onClick={() => onToggleBoardPin(activeBoard)}
          className="collection-ghost-btn rounded-full px-3 min-h-[44px] text-xs inline-flex items-center gap-1.5 cursor-pointer border-0"
        >
          {activeBoard.pinned_to_rail === 1 ? (
            <PinOff size={16} aria-hidden="true" />
          ) : (
            <Pin size={16} aria-hidden="true" />
          )}
          <span>{activeBoard.pinned_to_rail === 1 ? copy.moveToCollection : copy.pinToRibbon}</span>
        </button>
        <Tooltip label={copy.branchDelete}>
          <button
            type="button"
            aria-label={copy.branchDelete}
            onClick={() => onRequestDelete({ kind: 'board', id: activeBoard.id, mode: 'trash' })}
            className="icon-btn"
          >
            <AnimatedTrash size={18} weight="regular" />
          </button>
        </Tooltip>
      </>
    );
  }

  if (!activeItem) return null;

  return (
    <>
      {activeItemKind === 'html' ? (
        <>
          {activeItem.presentation_surface === 'app_bundle' ? null : (
            <div
              className="inline-flex rounded-full p-0.5"
              style={{
                background: 'var(--ailora-surface-subtle)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            >
              <button
                type="button"
                onClick={() => {
                  onSetHtmlViewMode('preview');
                  onSetEditingDoc(false);
                }}
                className="rounded-full px-2.5 py-1 text-xs inline-flex items-center gap-1 border-0 cursor-pointer "
                style={{
                  background:
                    htmlViewMode === 'preview' ? 'var(--ailora-surface-elevated)' : 'transparent',
                  color:
                    htmlViewMode === 'preview'
                      ? 'var(--ailora-text-primary)'
                      : 'var(--ailora-text-secondary)',
                }}
              >
                <AnimatedEye size={16} weight="regular" />
                <span>{copy.collection.previewTab}</span>
              </button>
              <button
                type="button"
                onClick={() => onSetHtmlViewMode('source')}
                className="rounded-full px-2.5 py-1 text-xs inline-flex items-center gap-1 border-0 cursor-pointer "
                style={{
                  background:
                    htmlViewMode === 'source' ? 'var(--ailora-surface-elevated)' : 'transparent',
                  color:
                    htmlViewMode === 'source'
                      ? 'var(--ailora-text-primary)'
                      : 'var(--ailora-text-secondary)',
                }}
              >
                <Code2 size={16} aria-hidden="true" />
                <span>{copy.collection.sourceTab}</span>
              </button>
            </div>
          )}

          {onPromoteLibraryItem && activeItem.presentation_surface !== 'app_bundle' ? (
            <button
              type="button"
              disabled={promotingBoard}
              onClick={() => onPromoteLibraryItem(activeItem.id)}
              className="ailora-btn ailora-btn-paper ailora-btn-sm rounded-full"
            >
              <Pin size={16} aria-hidden="true" />
              <span>{copy.pinToRibbon}</span>
            </button>
          ) : null}

          {activeItem.presentation_surface !== 'app_bundle' && htmlViewMode === 'source' ? (
            editingDoc ? (
              <>
                <button
                  type="button"
                  onClick={onDiscardDocEdits}
                  className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  {copy.cancelAction}
                </button>
                <StatefulButton
                  type="button"
                  size="sm"
                  state={savingDoc ? 'loading' : savedDocNotice ? 'success' : 'idle'}
                  loadingLabel={copy.docSaving}
                  successLabel={copy.docSaved}
                  onClick={onSaveDoc}
                  className="rounded-full"
                >
                  {copy.docSaveBtn}
                </StatefulButton>
              </>
            ) : (
              <button
                type="button"
                onClick={() => onSetEditingDoc(true)}
                className="rounded-full px-3 py-1.5 text-xs cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                {copy.collection.editSourceBtn}
              </button>
            )
          ) : null}
        </>
      ) : activeItemKind === 'markdown' || activeItemKind === 'code' ? (
        <>
          {activeItemKind === 'markdown' ? (
            <div
              className="inline-flex rounded-full p-0.5"
              style={{
                background: 'var(--ailora-surface-subtle)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            >
              <button
                type="button"
                onClick={() => {
                  if (editingDoc && docDirty) return;
                  onSetEditingDoc(false);
                }}
                className="rounded-full px-2.5 py-1 text-xs border-0 cursor-pointer "
                style={{
                  background: !editingDoc ? 'var(--ailora-surface-elevated)' : 'transparent',
                  color: !editingDoc
                    ? 'var(--ailora-text-primary)'
                    : 'var(--ailora-text-secondary)',
                }}
              >
                {copy.collection.readTab}
              </button>
              <button
                type="button"
                onClick={() => onSetEditingDoc(true)}
                className="rounded-full px-2.5 py-1 text-xs border-0 cursor-pointer "
                style={{
                  background: editingDoc ? 'var(--ailora-surface-elevated)' : 'transparent',
                  color: editingDoc ? 'var(--ailora-text-primary)' : 'var(--ailora-text-secondary)',
                }}
              >
                {copy.collection.editTab}
              </button>
            </div>
          ) : !editingDoc ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onSetEditingDoc(true)}
              className="h-[34px] min-h-[34px] rounded-full px-3.5 text-xs"
            >
              {copy.collection.editContentBtn}
            </Button>
          ) : null}

          {editingDoc && activeItemKind === 'markdown' ? (
            <Tooltip label={copy.collection.splitPreviewLabel}>
              <button
                type="button"
                aria-label={copy.collection.splitPreviewLabel}
                aria-pressed={splitPreview}
                onClick={onToggleSplitPreview}
                className="hidden lg:inline-flex icon-btn"
              >
                <Columns2 size={16} aria-hidden="true" />
              </button>
            </Tooltip>
          ) : null}

          {editingDoc || docDirty ? (
            <>
              <button
                type="button"
                onClick={onDiscardDocEdits}
                className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                {copy.cancelAction}
              </button>
              <button
                type="button"
                disabled={savingDoc}
                onClick={onSaveDoc}
                className="ailora-btn ailora-btn-pine ailora-btn-sm rounded-full"
              >
                {savingDoc ? copy.docSaving : copy.docSaveBtn}
              </button>
            </>
          ) : savedDocNotice ? (
            <span
              className="inline-flex items-center gap-1 text-xs px-2"
              style={{ color: 'var(--ailora-accent-sage)' }}
            >
              <Check size={16} weight="fill" aria-hidden="true" />
              {copy.docSaved}
            </span>
          ) : null}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCopyDocText}
            className="h-[34px] min-h-[34px] rounded-full px-3.5 text-xs"
          >
            {copiedDoc ? <Check size={14} aria-hidden="true" /> : null}
            <span>{copiedDoc ? copy.collection.copied : copy.collection.copyBtn}</span>
          </Button>
        </>
      ) : null}

      <div className="collection-detail-trailing-actions inline-flex items-center gap-1.5">
        {isRevisionHistoryEligibleItem(activeItem) ? (
          <button
            type="button"
            onClick={onOpenHistory}
            className="inline-flex items-center gap-1.5 rounded-full px-3 min-h-[44px] text-xs border cursor-pointer"
            style={{
              background: 'var(--ailora-surface-elevated)',
              borderColor: 'var(--ailora-border-subtle)',
              color: 'var(--ailora-text-primary)',
            }}
          >
            <History size={15} aria-hidden="true" />
            <span>{copy.collection.revisionHistoryBtn}</span>
          </button>
        ) : null}
        <InteractiveHoverButton
          icon={<CornerUpRight size={14} aria-hidden="true" />}
          onClick={() =>
            onCiteToChat({
              id: `lib:${activeItem.id}`,
              kind: 'library',
              title: formatDisplayTitle(activeItem.title, copy, activeItem.mime_type),
              library_item_id: activeItem.id,
              ...(rawText ? { content: rawText.slice(0, 8000) } : {}),
            })
          }
        >
          {copy.citeToChat}
        </InteractiveHoverButton>

        <div className="collection-detail-icon-actions flex items-center gap-0.5 shrink-0">
          {activeItem.presentation_surface === 'app_bundle' ? null : (
            <Tooltip label={copy.collection.downloadLabel}>
              <a
                href={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                download={activeItem.title}
                aria-label={copy.collection.downloadLabel}
                className="icon-btn"
              >
                <Download size={16} weight="regular" aria-hidden="true" />
              </a>
            </Tooltip>
          )}

          <Tooltip label={copy.branchDelete}>
            <button
              type="button"
              aria-label={copy.branchDelete}
              onClick={() => onRequestDelete({ kind: 'item', id: activeItem.id, mode: 'trash' })}
              className="icon-btn"
            >
              <AnimatedTrash size={18} weight="regular" />
            </button>
          </Tooltip>
        </div>
      </div>
    </>
  );
}
