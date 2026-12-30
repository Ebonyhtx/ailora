import type { ThemeId } from '@ailora/design-tokens';
import type { CopyBundle } from '../../lib/i18n.js';
import type {
  AppIconSpec,
  BoardRecord,
  ComposerContextRef,
  LibraryItemRecord,
  LocaleCode,
  TrashListPayload,
} from '../../lib/types.js';

export interface CollectionWorkspaceProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly resolvedTheme: ThemeId;
  readonly docked: boolean;
  readonly allowDockSplit?: boolean | undefined;
  readonly boards: readonly BoardRecord[];
  readonly libraryItems: readonly LibraryItemRecord[];
  readonly loading?: boolean | undefined;
  readonly selectedBoardId: string | null;
  readonly selectedItemId?: string | null | undefined;
  readonly onSelectBoard: (boardId: string | null) => void;
  readonly onSelectItem?: ((itemId: string | null) => void) | undefined;
  readonly onImmersiveStageChange?: ((immersive: boolean) => void) | undefined;
  readonly onToggleDock: () => void;
  readonly onCiteToChat: (seed: string | ComposerContextRef) => void;
  readonly onEditAppInChat?: ((boardTitle: string) => void) | undefined;
  readonly onUploadFile: (file: File) => Promise<void>;
  readonly onUpdateLibraryItem: (
    id: string,
    input: { title?: string | undefined; content_text?: string | undefined },
  ) => Promise<void>;
  readonly onLibraryItemSynced?: ((item: LibraryItemRecord) => void) | undefined;
  readonly onDeleteLibraryItem: (id: string) => Promise<void>;
  readonly onPatchBoard: (
    id: string,
    input: {
      title?: string | undefined;
      icon?: string | undefined;
      app_icon?: AppIconSpec | null | undefined;
      pinned_to_rail?: boolean | undefined;
      archived_to_home_at?: string | null | undefined;
      state?: Record<string, unknown> | undefined;
      state_replace?: boolean | undefined;
      delete_keys?: readonly string[] | undefined;
    },
  ) => Promise<void>;
  readonly onReorderBoards: (orderedIds: readonly string[]) => Promise<void>;
  readonly onDeleteBoard: (id: string) => Promise<void>;
  readonly onPromoteLibraryToBoard?: ((itemId: string) => Promise<void>) | undefined;
  readonly trash?: TrashListPayload | null | undefined;
  readonly onLoadTrash?: (() => Promise<void>) | undefined;
  readonly onRestoreLibraryItem?: ((id: string) => Promise<void>) | undefined;
  readonly onRestoreBoard?: ((id: string) => Promise<void>) | undefined;
  readonly onPermanentDeleteLibraryItem?: ((id: string) => Promise<void>) | undefined;
  readonly onPermanentDeleteBoard?: ((id: string) => Promise<void>) | undefined;
  readonly onEmptyTrash?: (() => Promise<void>) | undefined;
  readonly filesTreeRequest?:
    | {
        readonly path?: string | undefined;
        readonly nonce: number;
      }
    | null
    | undefined;
  readonly onBulkTrash?:
    | ((input: {
        readonly boardIds: readonly string[];
        readonly libraryItemIds: readonly string[];
      }) => Promise<void>)
    | undefined;
  readonly onBulkRestore?:
    | ((input: {
        readonly boardIds: readonly string[];
        readonly libraryItemIds: readonly string[];
      }) => Promise<void>)
    | undefined;
  readonly onBulkPermanentDelete?:
    | ((input: {
        readonly boardIds: readonly string[];
        readonly libraryItemIds: readonly string[];
      }) => Promise<void>)
    | undefined;
  readonly goalRunIds?: readonly string[] | undefined;
}
