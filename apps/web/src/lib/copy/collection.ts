/**
 * Collection workspace, trash, preview and device-file copy domain.
 * ZH is the source of truth for keys; EN is typed as CollectionCopy so missing or extra keys fail typecheck.
 */
export interface CollectionCopy {
  readonly staticPage: string;
  readonly interactiveApp: string;
  readonly subtitlePinned: string;
  readonly subtitleArchived: string;
  readonly fromChat: string;
  readonly dropFilesHint: string;
  readonly confirmEmptyTrashBtn: string;
  readonly appBadge: string;
  readonly webAppBadge: string;
  readonly previewTab: string;
  readonly sourceTab: string;
  readonly editSourceBtn: string;
  readonly readTab: string;
  readonly editTab: string;
  readonly editContentBtn: string;
  readonly splitPreviewLabel: string;
  readonly copied: string;
  readonly copyBtn: string;
  readonly downloadLabel: string;
  readonly zoomOut: string;
  readonly zoomFit: string;
  readonly zoomIn: string;
  readonly clearBoxBtn: string;
  readonly citeImageRegionBtn: string;
  readonly citeImageRegionContent: (
    title: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ) => string;
  readonly imageRegionHint: string;
  readonly citeClipContent: (title: string, start: string, end: string) => string;
  readonly clipStartLabel: string;
  readonly clipEndLabel: string;
  readonly pauseBtn: string;
  readonly playRangeBtn: string;
  readonly citeClipBtn: string;
  readonly linesSuffix: string;
  readonly charsSuffix: string;
  readonly saveShortcutHint: string;
  readonly filterAll: string;
  readonly filterApps: string;
  readonly filterDocs: string;
  readonly filterImages: string;
  readonly filterVideos: string;
  readonly filterFiles: string;
  readonly sourceFilterLabel: string;
  readonly sourceAll: string;
  readonly sourceChat: string;
  readonly sourceWatch: string;
  readonly sourceApps: string;
  readonly sourceFilterOptionAria: (label: string) => string;
  readonly sourceFilterTriggerAria: (current: string) => string;
  readonly appActionsHeading: string;
  readonly appActionsHint: string;
  readonly appActionStarted: (label: string) => string;
  readonly appActionConfirmPrompt: (label: string) => string;
  readonly appActionConfirmBtn: string;
  readonly gridViewLabel: string;
  readonly listViewLabel: string;
  readonly pinnedToRibbonTitle: string;
  readonly pinnedBadge: string;
  readonly selectedStateLabel: string;
  readonly tapToSelectLabel: string;
  readonly moveEarlier: string;
  readonly moveLater: string;
  readonly emptyCollectionHint: string;
  readonly formatPlaceholder: string;
  readonly spreadsheetLoading: string;
  readonly spreadsheetRowsShown: (shown: number, total: number) => string;
  readonly spreadsheetPreviewUnavailable: string;
  readonly slidesLoading: string;
  readonly slideNumberLabel: (index: number) => string;
  readonly slidesPreviewUnavailable: string;
  readonly documentLoading: string;
  readonly documentPreviewUnavailable: string;
  readonly downloadFileBtn: string;
  readonly trashDaysRemaining: (days: number) => string;
  readonly parentFolderLabel: string;
  readonly readerTab: string;
  readonly selectFileToPreview: string;
  readonly generatedVideoClipTitle: string;
  readonly savedArtworkTitle: string;
}

export const COLLECTION_ZH: CollectionCopy = {
  staticPage: '静态页面',
  interactiveApp: '交互应用',
  subtitlePinned: '已置顶',
  subtitleArchived: '收在收藏',
  fromChat: '来自对话',
  dropFilesHint: '松手即可收入收藏',
  confirmEmptyTrashBtn: '确认清空',
  appBadge: '应用',
  webAppBadge: '网页应用',
  previewTab: '预览',
  sourceTab: '源码',
  editSourceBtn: '编辑源码',
  readTab: '阅读',
  editTab: '编辑',
  editContentBtn: '编辑内容',
  splitPreviewLabel: '分栏对照',
  copied: '已复制',
  copyBtn: '复制',
  downloadLabel: '下载',
  zoomOut: '缩小',
  zoomFit: '适应',
  zoomIn: '放大',
  clearBoxBtn: '清除框选',
  citeImageRegionBtn: '把框选区域带去对话',
  citeImageRegionContent: (title, x1, y1, x2, y2) =>
    `引用图片选区「${title}」：x=${x1}%..${x2}%，y=${y1}%..${y2}%`,
  imageRegionHint: '在画面上拖曳框选一处细节，可直接带去对话',
  citeClipContent: (title, start, end) => `引用视频片段「${title}」：${start} 至 ${end}`,
  clipStartLabel: '起点',
  clipEndLabel: '终点',
  pauseBtn: '暂停',
  playRangeBtn: '播放此段',
  citeClipBtn: '带这段画面去对话',
  linesSuffix: '行',
  charsSuffix: '字',
  saveShortcutHint: '按 Ctrl/Cmd + S 快速保存',
  filterAll: '全部',
  filterApps: '应用',
  filterDocs: '文档',
  filterImages: '图片',
  filterVideos: '视频',
  filterFiles: '文件',
  sourceFilterLabel: '来源',
  sourceAll: '全部',
  sourceChat: '对话',
  sourceWatch: '关注',
  sourceApps: '应用',
  sourceFilterOptionAria: (label) => `来源：${label}`,
  sourceFilterTriggerAria: (current) => `按来源筛选（当前：${current}）`,
  appActionsHeading: '应用动作',
  appActionsHint: '应用只能执行自己声明的动作；外部动作仍会走审批。',
  appActionStarted: (label) => `已交给 Ailora 执行「${label}」`,
  appActionConfirmPrompt: (label) => `确认执行「${label}」？`,
  appActionConfirmBtn: '确认执行',
  gridViewLabel: '网格视图',
  listViewLabel: '列表视图',
  pinnedToRibbonTitle: '已置顶在书签栏',
  pinnedBadge: '置顶',
  selectedStateLabel: '已选中',
  tapToSelectLabel: '点击选择',
  moveEarlier: '前移',
  moveLater: '后移',
  emptyCollectionHint: '这里还静悄悄的，拖入或上传文件，或让人帮你搭个小应用就会收在这里',
  formatPlaceholder: '文字',
  spreadsheetLoading: '正在解析表格内容…',
  spreadsheetRowsShown: (shown, total) => `显示 ${shown} / 共 ${total} 行`,
  spreadsheetPreviewUnavailable: '暂无法预览此表格，请通过右上角下载查看原文件。',
  slidesLoading: '正在整理幻灯片页面…',
  slideNumberLabel: (index) => `第 ${index} 页`,
  slidesPreviewUnavailable: '暂无法预览此演示文稿，请下载原文件查看。',
  documentLoading: '正在加载文档正文…',
  documentPreviewUnavailable: '请点击右上角下载查看原文档。',
  downloadFileBtn: '下载文件',
  trashDaysRemaining: (days) => `保留 ${days} 天`,
  parentFolderLabel: '上一级',
  readerTab: '阅读',
  selectFileToPreview: '点选左侧文件以预览',
  generatedVideoClipTitle: '收藏的视频片段',
  savedArtworkTitle: '收藏的画作图片',
};

export const COLLECTION_EN: CollectionCopy = {
  staticPage: 'Static Page',
  interactiveApp: 'Interactive App',
  subtitlePinned: 'Pinned',
  subtitleArchived: 'Archived',
  fromChat: 'From chat',
  dropFilesHint: 'Drop files to add to Library',
  confirmEmptyTrashBtn: 'Confirm Empty',
  appBadge: 'App',
  webAppBadge: 'Web App',
  previewTab: 'Preview',
  sourceTab: 'Source',
  editSourceBtn: 'Edit',
  readTab: 'Read',
  editTab: 'Edit',
  editContentBtn: 'Edit',
  splitPreviewLabel: 'Split preview',
  copied: 'Copied',
  copyBtn: 'Copy',
  downloadLabel: 'Download',
  zoomOut: 'Zoom out',
  zoomFit: 'Fit',
  zoomIn: 'Zoom in',
  clearBoxBtn: 'Clear Box',
  citeImageRegionBtn: 'Discuss Selected Area',
  citeImageRegionContent: (title, x1, y1, x2, y2) =>
    `Selected image region on "${title}": x=${x1}%..${x2}%, y=${y1}%..${y2}%`,
  imageRegionHint: 'Drag across the image to mark a detail for chat',
  citeClipContent: (title, start, end) => `Referenced video clip of "${title}": ${start} to ${end}`,
  clipStartLabel: 'Start',
  clipEndLabel: 'End',
  pauseBtn: 'Pause',
  playRangeBtn: 'Play range',
  citeClipBtn: 'Cite Clip',
  linesSuffix: 'lines',
  charsSuffix: 'chars',
  saveShortcutHint: 'Ctrl/Cmd+S to save',
  filterAll: 'All',
  filterApps: 'Apps',
  filterDocs: 'Docs',
  filterImages: 'Images',
  filterVideos: 'Videos',
  filterFiles: 'Files',
  sourceFilterLabel: 'Source',
  sourceAll: 'All',
  sourceChat: 'Chat',
  sourceWatch: 'Watch',
  sourceApps: 'Apps',
  sourceFilterOptionAria: (label) => `Source: ${label}`,
  sourceFilterTriggerAria: (current) => `Filter by source (current: ${current})`,
  appActionsHeading: 'App actions',
  appActionsHint:
    'Apps can only run their declared actions; external actions still require approval.',
  appActionStarted: (label) => `Started "${label}" with Ailora`,
  appActionConfirmPrompt: (label) => `Run "${label}"?`,
  appActionConfirmBtn: 'Run',
  gridViewLabel: 'Grid view',
  listViewLabel: 'List view',
  pinnedToRibbonTitle: 'Pinned to ribbon',
  pinnedBadge: 'Pinned',
  selectedStateLabel: 'Selected',
  tapToSelectLabel: 'Tap to select',
  moveEarlier: 'Move earlier',
  moveLater: 'Move later',
  emptyCollectionHint: 'Nothing collected yet — drop files here, upload, or ask to build an app.',
  formatPlaceholder: 'text',
  spreadsheetLoading: 'Reading spreadsheet…',
  spreadsheetRowsShown: (shown, total) => `${shown} shown of ${total} rows`,
  spreadsheetPreviewUnavailable: 'Unable to parse spreadsheet preview. Use Download above.',
  slidesLoading: 'Reading slides…',
  slideNumberLabel: (index) => `Slide ${index}`,
  slidesPreviewUnavailable: 'Unable to preview slides. Use Download above.',
  documentLoading: 'Reading document…',
  documentPreviewUnavailable: 'Use Download above to view this document.',
  downloadFileBtn: 'Download File',
  trashDaysRemaining: (days) => `${days}d left`,
  parentFolderLabel: 'Parent folder',
  readerTab: 'Reader',
  selectFileToPreview: 'Select a file to preview',
  generatedVideoClipTitle: 'Generated Video Clip',
  savedArtworkTitle: 'Saved Artwork',
};
