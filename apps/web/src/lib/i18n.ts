import type {
  PresenceState,
  ProgressState,
  SystemNoticeCode,
  TurnErrorCode,
} from '@ailora/protocol';
import type { ApiProtocol, LocaleCode, ProviderKind } from './types.js';
import { CHAT_EN, CHAT_ZH, type ChatCopy } from './copy/chat.js';
import { COLLECTION_EN, COLLECTION_ZH, type CollectionCopy } from './copy/collection.js';
import { COMMON_EN, COMMON_ZH, type CommonCopy } from './copy/common.js';
import { ERRORS_EN, ERRORS_ZH, type ErrorsCopy } from './copy/errors.js';
import { FOOTPRINT_EN, FOOTPRINT_ZH, type FootprintCopy } from './copy/footprint.js';
import { WATCH_EN, WATCH_ZH, type WatchCopy } from './copy/watch.js';

export interface CopyBundle {
  readonly skipToComposer: string;
  readonly onboardingHeroLead: string;
  readonly onboardingModelLead: string;
  readonly onboardingPasteKey: string;
  readonly onboardingMoreOptions: string;
  readonly ribbonDialogue: string;
  readonly ribbonWatch: string;
  readonly ribbonCollection: string;
  readonly ribbonMailbox: string;
  readonly ribbonBrowser: string;
  readonly browserWorkspace: {
    readonly title: string;
    readonly subtitle: string;
    readonly urlPlaceholder: string;
    readonly openUrlBtn: string;
    readonly openingUrl: string;
    readonly tabSessions: string;
    readonly tabLogins: string;
    readonly tabLocalChrome: string;
    readonly emptyTitle: string;
    readonly emptyBody: string;
    readonly liveConnecting: string;
    readonly liveDisconnectedBanner: string;
    readonly liveReconnectBtn: string;
    readonly liveWatchHint: string;
    readonly liveTakeoverBanner: string;
    readonly livePauseBanner: string;
    readonly liveClosedNote: string;
    readonly liveNoFrameYet: string;
    readonly liveExtensionBanner: string;
    readonly liveExtensionPlaceholder: string;
    readonly liveDisconnectedError: string;
    readonly liveReconnectingError: string;
    readonly liveTakeoverError: string;
    readonly liveBlockedError: string;
    readonly liveRateLimitError: string;
    readonly liveGenericError: string;
    readonly tabsBarLabel: string;
    readonly backLabel: string;
    readonly forwardLabel: string;
    readonly reloadLabel: string;
    readonly addressLabel: string;
    readonly goBtn: string;
    readonly newTabLabel: string;
    readonly closeTabLabel: string;
    readonly sendTextPlaceholder: string;
    readonly sendTextBtn: string;
    readonly keyEnter: string;
    readonly keyBackspace: string;
    readonly scrollUp: string;
    readonly scrollDown: string;
    readonly rememberLoginCheckbox: string;
    readonly saveLoginBtn: string;
    readonly updateLoginBtn: string;
    readonly savedLoginBadge: string;
    readonly loginSavedToast: string;
    readonly resumedToast: string;
    readonly closeBrowserBtn: string;
    readonly openInWorkspaceBtn: string;
    readonly loginsHeading: string;
    readonly loginsDesc: string;
    readonly loginsEmpty: string;
    readonly loginsOpenBtn: string;
    readonly loginsForgetBtn: string;
    readonly loginsConfirmTitle: string;
    readonly loginsConfirmBody: (site: string) => string;
    readonly loginsCookieCount: (count: number) => string;
    readonly loginsExpiresAt: (date: string) => string;
    readonly localChromeHeading: string;
    readonly localChromeDesc: string;
    readonly downloadExtensionBtn: string;
    readonly downloadingExtension: string;
    readonly downloadExtensionFailed: string;
    readonly generatePairBtn: string;
    readonly pairCodeReady: string;
    readonly pairCodeMasked: (tail: string) => string;
    readonly pairRawDetailsLabel: string;
    readonly copyPairBundleBtn: string;
    readonly copiedPairBundle: string;
    readonly pairStepsTitle: string;
    readonly pairStep1: string;
    readonly pairStep2: string;
    readonly pairStep3: string;
    readonly connectedBadge: string;
    readonly offlineBadge: string;
    readonly grantedTabsHeading: string;
    readonly grantedTabsEmpty: string;
    readonly useExtensionTabInChatBtn: string;
    readonly viewActiveExtensionTabBtn: string;
    readonly useExtensionTabWhisper: (label: string) => string;
    readonly pendingApprovalsBanner: (count: number) => string;
    readonly jumpToApprovalsBtn: string;
    readonly revokeTokenBtn: string;
    readonly revokeOfflineTokenBtn: string;
    readonly providerCloud: string;
    readonly providerLocalChrome: string;
    readonly youControl: string;
    readonly startPageTab: string;
    readonly newSessionLabel: string;
    readonly recentSessionsTitle: string;
    readonly reopenBtn: string;
    readonly quickLoginsTitle: string;
    readonly quickLocalTabsTitle: string;
    readonly toggleKeyboardLabel: string;
    readonly imeInputProxyLabel: string;
    readonly ribbonNeedsTakeoverSuffix: string;
    readonly ribbonActiveSuffix: (count: number) => string;
  };
  readonly ribbonAddApp: string;
  readonly mailbox: {
    readonly title: string;
    readonly subtitle: string;
    readonly tabInbox: string;
    readonly tabSent: string;
    readonly copyAddressBtn: string;
    readonly copiedAddressToast: string;
    readonly openSettingsBtn: string;
    readonly refreshBtn: string;
    readonly setupInChatBtn: string;
    readonly setupInChatWhisper: string;
    readonly emptyUnconfiguredTitle: string;
    readonly emptyUnconfiguredDesc: string;
    readonly emptyPillarAddressTitle: string;
    readonly emptyPillarAddressDesc: string;
    readonly emptyPillarBranchTitle: string;
    readonly emptyPillarBranchDesc: string;
    readonly emptyPillarTrustTitle: string;
    readonly emptyPillarTrustDesc: string;
    readonly emptyInbox: string;
    readonly emptySent: string;
    readonly noSubject: string;
    readonly emptyBody: string;
    readonly fromLabel: string;
    readonly toLabel: string;
    readonly ccLabel: string;
    readonly authCheckTitle: string;
    readonly forwardedHeading: string;
    readonly attachmentsHeading: string;
    readonly openBranchBtn: string;
    readonly startBranchBtn: string;
    readonly openingBranchBtn: string;
    readonly openSourceThreadBtn: string;
    readonly inBranchBadge: string;
    readonly waitingBadge: string;
    readonly backToList: string;
    readonly loadError: string;
    readonly openBranchError: string;
    readonly inboundDisabledHint: string;
    readonly badgeBidirectional: string;
    readonly trustOwnerVerified: string;
    readonly trustOwnerUnverified: string;
    readonly trustExternal: string;
    readonly authPass: string;
    readonly authFailed: string;
    readonly authNone: string;
    readonly authUnknown: string;
    readonly manageBtn: string;
    readonly doneManageBtn: string;
    readonly selectAllBtn: string;
    readonly clearSelectionBtn: string;
    readonly selectedCountLabel: (count: number) => string;
    readonly selectEmailAria: (subject: string) => string;
    readonly deleteOneBtn: string;
    readonly deleteOneAria: (subject: string) => string;
    readonly deleteSelectedBtn: (count: number) => string;
    readonly confirmDeleteBtn: string;
    readonly cancelDeleteBtn: string;
    readonly deletingBtn: string;
    readonly deleteError: string;
    readonly deletedNotice: (count: number) => string;
  };
  readonly navSearch: string;
  readonly navSettings: string;
  readonly settingsTitle: string;
  readonly saveAction: string;
  readonly themeTitle: string;
  readonly languageTitle: string;
  readonly liveAvatarTitle: string;
  readonly memoryPauseTitle: string;
  readonly heartbeatTitle: string;
  readonly heartbeatDesc: string;
  readonly turnErrorCopy: Readonly<Record<TurnErrorCode, string>>;
  readonly turnErrorRetryHint: string;
  readonly systemNoticeCopy: Readonly<Record<SystemNoticeCode, string>>;
  readonly needRunChoiceHint: string;
  readonly commitmentSourceText: string;
  readonly commitmentModelNotes: string;
  readonly commitmentShowFull: string;
  readonly commitmentShowLess: string;
  readonly commitmentCopyText: string;
  readonly commitmentCopied: string;
  readonly devicesTitle: string;
  readonly navDockSplit: string;
  readonly navExpandFull: string;
  readonly branchMain: string;
  readonly branchHeading: string;
  readonly branchCreateBtn: string;
  readonly branchPin: string;
  readonly branchUnpin: string;
  readonly branchRename: string;
  readonly branchArchive: string;
  readonly branchRestore: string;
  readonly branchDelete: string;
  readonly branchArchivedSection: string;
  readonly companionTabTracks: string;
  readonly companionTabRequests: string;
  readonly companionTabPersonality: string;
  readonly companionTabBrowser: string;
  readonly browserBrowsing: string;
  readonly browserWaiting: string;
  readonly browserPaused: string;
  readonly browserEnded: string;
  readonly browserView: string;
  readonly browserTakeover: string;
  readonly browserHandback: string;
  readonly browserStop: string;
  readonly browserDismiss: string;
  readonly browserEmpty: string;
  readonly browserDialogTitle: string;
  readonly browserActiveHeading: string;
  readonly browserExpand: string;
  readonly companionCommitments: string;
  readonly companionShowAllCommitments: string;
  readonly companionCollapseCommitments: string;
  readonly todayLabel: string;
  readonly yesterdayLabel: string;
  readonly docTitles: {
    readonly 'IDENTITY.md': string;
    readonly 'SOUL.md': string;
    readonly 'USER.md': string;
    readonly 'MEMORY.md': string;
  };
  readonly docNotes: {
    readonly 'IDENTITY.md': string;
    readonly 'SOUL.md': string;
    readonly 'USER.md': string;
    readonly 'MEMORY.md': string;
  };
  readonly docSaved: string;
  readonly docUndo: string;
  readonly docSaving: string;
  readonly docSaveBtn: string;
  readonly requestStatus: {
    readonly pending: string;
    readonly approved: string;
    readonly changes_requested: string;
    readonly cancelled: string;
    readonly denied: string;
    readonly expired: string;
    readonly answered: string;
    readonly dismissed: string;
    readonly rejected: string;
    readonly stale: string;
  };
  readonly whisperEditPortrait: string;
  readonly whisperCreateApp: string;
  readonly composerPlaceholder: string;
  readonly composerSend: string;
  readonly composerSendQueue: string;
  readonly composerStop: string;
  readonly composerAttach: string;
  readonly composerAttachChat: string;
  readonly composerVoice: string;
  readonly composerExpand: string;
  readonly composerCollapse: string;
  readonly composerRemoveRef: string;
  readonly composerRefSnippet: string;
  readonly composerReplyToMe: string;
  readonly composerReplyToAilora: string;
  readonly composerClearReply: string;
  readonly composerTokenEdit: string;
  readonly composerTokenDone: string;
  readonly composerTokenCancel: string;
  readonly messageMenuCopy: string;
  readonly messageMenuReply: string;
  readonly messageMenuEditResend: string;
  readonly messageMenuReceipt: string;
  readonly receiptTitle: string;
  readonly receiptAria: string;
  readonly receiptLoading: string;
  readonly receiptLoadError: string;
  readonly receiptClaimsHeading: string;
  readonly receiptClaimsEmpty: string;
  readonly receiptClaimStatus: {
    readonly active: string;
    readonly superseded: string;
    readonly forgotten: string;
    readonly other: string;
  };
  readonly receiptOriginalQuote: string;
  readonly receiptSourceMessage: string;
  readonly receiptSourceLink: string;
  readonly receiptSourceConversation: string;
  readonly receiptTopics: {
    readonly preference: string;
    readonly fact: string;
    readonly person: string;
    readonly group: string;
    readonly rule: string;
    readonly project: string;
    readonly other: string;
  };
  readonly receiptRunStatuses: {
    readonly queued: string;
    readonly running: string;
    readonly completed: string;
    readonly failed: string;
    readonly cancelled: string;
    readonly interrupted: string;
    readonly paused: string;
    readonly other: string;
  };
  readonly receiptDetailsSummary: string;
  readonly receiptRawStatusLabel: string;
  readonly receiptProvenanceHeading: string;
  readonly receiptRunLabel: string;
  readonly receiptRunStatus: string;
  readonly receiptStepsLabel: string;
  readonly receiptSourcesLabel: string;
  readonly receiptAttachmentsLabel: string;
  readonly receiptApprovalsLabel: string;
  readonly receiptNone: string;
  readonly receiptNoRun: string;
  readonly receiptPrivacyNote: string;
  readonly receiptEntryTitle: string;
  readonly receiptEntryDesc: string;
  readonly scrollToBottom: string;
  readonly voiceUnsupported: string;
  readonly voiceListening: string;
  readonly voicePolishing: string;
  readonly voiceStopBtn: string;
  readonly voiceOpenSettings: string;
  readonly voiceModelsMissing: string;
  readonly voiceRuntimeMissing: string;
  readonly voiceDisabled: string;
  readonly voiceBusy: string;
  readonly voiceMicDenied: string;
  readonly voiceMicNotFound: string;
  readonly voiceInsecureContext: string;
  readonly voiceDurationLimit: string;
  readonly voiceSessionFailed: string;
  readonly memoryHonesty: string;
  readonly chapterSeal: string;
  readonly pendingSync: string;
  readonly messageSendFailed: string;
  readonly messageRetryBtn: string;
  readonly messageEditDraftBtn: string;
  readonly messageDiscardBtn: string;
  readonly draftRestoredBtn: string;
  readonly connectionOffline: string;
  readonly connectionReconnecting: string;
  readonly connectionDisconnected: string;
  readonly connectionReconnectBtn: string;
  readonly composingStatus: string;
  readonly closeLabel: string;
  readonly backLabel: string;
  readonly approveOnce: string;
  readonly denyBtn: string;
  readonly citeToChat: string;
  readonly editAppInChatPrefix: string;
  readonly editAppBtn: string;
  readonly pinToRibbon: string;
  readonly moveToCollection: string;
  readonly watchTitle: string;
  readonly watchCompletedTitle: string;
  readonly watchEmptyHint: string;
  readonly watchStarterHeading: string;
  readonly watchStarterSeedPrefix: string;
  readonly watchStarterSeedGeneral: string;
  readonly watchCategories: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly restoreDefaultAvatar: string;
  readonly collectionTitle: string;
  readonly collectionUpload: string;
  readonly collectionDeviceFiles: string;
  readonly collectionTrashBtn: string;
  readonly collectionTrashTitle: string;
  readonly collectionTrashHint: string;
  readonly collectionTrashEmpty: string;
  readonly collectionRestoreBtn: string;
  readonly collectionDeleteForeverBtn: string;
  readonly collectionEmptyTrashBtn: string;
  readonly collectionMovedToTrash: string;
  readonly collectionUndoBtn: string;
  readonly collectionTrashRestored: string;
  readonly searchPlaceholder: string;
  readonly searchClaimsHeading: string;
  readonly searchMessagesHeading: string;
  readonly searchLibraryHeading: string;
  readonly searchBoardsHeading: string;
  readonly searchGoalsHeading: string;
  readonly searchWorkspaceHeading: string;
  readonly searchFilesHeading: string;
  readonly searchNoResults: string;
  readonly searchNoLibrary: string;
  readonly searchNoWorkspace: string;
  readonly searchNoFiles: string;
  readonly searchEmptyHint: string;
  readonly searchShortcutHintMac: string;
  readonly searchShortcutHintOther: string;
  readonly searchClearLabel: string;
  readonly searchTypeImage: string;
  readonly searchTypeVideo: string;
  readonly searchTypeAudio: string;
  readonly searchTypeSpreadsheet: string;
  readonly searchTypeSlides: string;
  readonly searchTypeApp: string;
  readonly searchTypeDocument: string;
  readonly searchTypeFile: string;
  readonly settingsNoMatchTitle: string;
  readonly mcpEndpointPlaceholderHttp: string;
  readonly mcpEndpointPlaceholderStdio: string;
  readonly backupSectionTitle: string;
  readonly backupSectionDesc: string;
  readonly backupExportBtn: string;
  readonly backupRestoreBtn: string;
  readonly usageEmptyTitle: string;
  readonly usageNoTokenTitle: string;
  readonly surfaceLoadingLabel: string;
  readonly surfaceLoadingSlowHint: string;
  readonly surfaceLoadFailed: string;
  readonly surfaceLoadStaleFailed: string;
  readonly surfaceReloadBtn: string;
  readonly surfaceRetryBtn: string;
  readonly protocolAnthropicMessages: string;
  readonly protocolOpenAiResponses: string;
  readonly protocolGoogleGemini: string;
  readonly protocolOpenAiChat: string;
  readonly providerKindCompatible: string;
  readonly providerKindOpenAi: string;
  readonly providerKindAnthropic: string;
  readonly providerKindGoogle: string;
  readonly pricingNoteFallback: string;
  readonly catalogPricingNotes: Readonly<Record<string, string>>;
  readonly collectionSelectBtn: string;
  readonly collectionSelectDoneBtn: string;
  readonly collectionSelectAllBtn: string;
  readonly collectionClearSelectionBtn: string;
  readonly collectionSelectedPrefix: string;
  readonly collectionBulkTrashBtn: string;
  readonly collectionBulkRestoreBtn: string;
  readonly collectionBulkDeleteForeverBtn: string;
  readonly collectionBulkConfirmDeleteBtn: string;
  readonly collectionBulkCancelBtn: string;
  readonly collectionBulkConfirmDeleteHint: string;
  readonly collectionBulkTrashDone: string;
  readonly collectionBulkRestoreDone: string;
  readonly collectionBulkDeleteDone: string;
  readonly collectionBulkFailed: string;
  readonly collectionActionFailed: string;
  readonly ribbonAriaLabel: string;
  readonly companionSectionsAriaLabel: string;
  readonly formatBold: string;
  readonly formatItalic: string;
  readonly formatHeading1: string;
  readonly formatHeading2: string;
  readonly formatHeading3: string;
  readonly formatBulletList: string;
  readonly formatNumberedList: string;
  readonly formatQuote: string;
  readonly formatCode: string;
  readonly previousImage: string;
  readonly nextImage: string;
  readonly timeHour: string;
  readonly timeMinute: string;
  readonly timeNow: string;
  readonly numberDecrease: string;
  readonly numberIncrease: string;
  readonly composerInputLabel: string;
  readonly fieldTitleLabel: string;
  readonly fieldSubgoalTitleLabel: string;
  readonly fieldRoutineTitleLabel: string;
  readonly fieldAnswerLabel: string;
  readonly fieldCustomOptionLabel: string;
  readonly fieldEditorLabel: string;
  readonly fieldResetConfirmLabel: string;
  readonly fieldBackupFileLabel: string;
  readonly cancelAction: string;
  readonly editAction: string;
  readonly lightboxLabel: string;
  readonly searchErrorLabel: string;
  readonly confirmDeleteTitle: string;
  readonly confirmDeleteBody: string;
  readonly confirmDeleteConfirm: string;
  readonly confirmDeleteGoalTitle: string;
  readonly confirmDeleteGoalNoRoutines: string;
  readonly confirmDeleteGoalWithRoutines: string;
  readonly confirmDeleteGoalLoading: string;
  readonly confirmDeleteGoalLoadError: string;
  readonly goalRoutinesClosedNote: string;
  readonly goalRoutinesReopenedNote: string;
  readonly goalDeletedRoutinesNote: string;
  readonly goalRoutineClosedBadge: string;
  readonly confirmTrashTitle: string;
  readonly confirmTrashBody: string;
  readonly unknownLabel: string;
  readonly detailLoadingLabel: string;
  readonly detailLoadError: string;
  readonly retryAction: string;
  readonly sheetsTablistLabel: string;
  readonly removeReasoningLevel: string;
  readonly composerPreviewLabel: string;
  readonly composerRemoveAttachment: string;
  readonly fileTreeLoading: string;
  readonly presenceLabels: Record<PresenceState, string>;
  readonly progressLabels: Record<ProgressState, string>;
  readonly common: CommonCopy;
  readonly errors: ErrorsCopy;
  readonly chat: ChatCopy;
  readonly collection: CollectionCopy;
  readonly watch: WatchCopy;
  readonly footprint: FootprintCopy;
}

const ZH: CopyBundle = {
  skipToComposer: '跳至输入框',
  onboardingHeroLead: '先给伙伴和这台设备起个名字，再挑一个模型就能开始。一切都只留在这台设备里。',
  onboardingModelLead:
    '选一个常用服务，粘贴密钥就能开始；也可以先跳过，之后在「设置 → 模型」里补齐。',
  onboardingPasteKey: '粘贴 API 密钥',
  onboardingMoreOptions: '更多设置（模型与接口）',
  ribbonDialogue: '对话',
  ribbonWatch: '关注',
  ribbonCollection: '收藏',
  ribbonMailbox: '信箱',
  ribbonBrowser: '浏览',
  browserWorkspace: {
    title: '浏览器',
    subtitle: '随时看清云端浏览器画面，需要登录或验证时接手操作，完事交回继续。',
    urlPlaceholder: '输入网址，如 github.com',
    openUrlBtn: '打开网页',
    openingUrl: '正在打开…',
    tabSessions: '浏览会话',
    tabLogins: '已记住的登录',
    tabLocalChrome: '本机 Chrome',
    emptyTitle: '云端浏览器待命中',
    emptyBody:
      '输入网址就能直接打开，提前登好常用账号并记住登录态；Ailora 浏览网页时也会在这里实时显示。',
    liveConnecting: '正在连上实时画面…',
    liveDisconnectedBanner: '实时画面已断开，当前显示最近快照。',
    liveReconnectBtn: '重新连接',
    liveWatchHint: '正在观看实时画面，点「接管」即可直接点击和输入。',
    liveTakeoverBanner: '你正在控制此页面 · 可直接点击、滚动，或在下方输入中文发送',
    livePauseBanner: '此页面需要你登录或完成验证，点「接管」亲自处理后交回即可继续。',
    liveClosedNote: '本次浏览已结束。',
    liveNoFrameYet: '等待页面渲染画面…',
    liveExtensionBanner:
      '当前绑定的是你电脑 Chrome 里已授权的标签页；请直接在本机 Chrome 窗口查看或操作。',
    liveExtensionPlaceholder:
      '实时画面仅用于云端浏览器；本机 Chrome 标签请直接在 Chrome 窗口查看。',
    liveDisconnectedError: '实时画面已断开，请点「重新连接」后再试。',
    liveReconnectingError: '实时画面正在连接，请稍候再试。',
    liveTakeoverError: '请先点「接管」再操作页面。',
    liveBlockedError: '出于安全保护，不能访问本机或内网地址。',
    liveRateLimitError: '操作过快，请稍后再试。',
    liveGenericError: '页面操作未能完成，请重试。',
    tabsBarLabel: '浏览器标签页',
    backLabel: '后退',
    forwardLabel: '前进',
    reloadLabel: '刷新',
    addressLabel: '网址',
    goBtn: '前往',
    newTabLabel: '新建标签页',
    closeTabLabel: '关闭标签页',
    sendTextPlaceholder: '输入中文或验证码，回车发送',
    sendTextBtn: '填入',
    keyEnter: '回车',
    keyBackspace: '退格',
    scrollUp: '上滑',
    scrollDown: '下滑',
    rememberLoginCheckbox: '交回时记住这个网站的登录态',
    saveLoginBtn: '记住此站登录态',
    updateLoginBtn: '更新此站登录态',
    savedLoginBadge: '已记住登录态',
    loginSavedToast: '已加密记住这个网站的登录态',
    resumedToast: '已交回控制权，正在继续原任务',
    closeBrowserBtn: '关闭浏览器',
    openInWorkspaceBtn: '在完整窗口查看',
    loginsHeading: '已记住的网站登录',
    loginsDesc: '只保存你明确同意记住的站点登录态，按网站独立加密存放，可随时一键清除。',
    loginsEmpty: '还没有记住任何网站的登录态。打开网页登录后点「记住此站登录态」即可。',
    loginsOpenBtn: '打开',
    loginsForgetBtn: '清除',
    loginsConfirmTitle: '清除已记住的登录态',
    loginsConfirmBody: (site: string) =>
      `确定清除 ${site} 的已保存登录态吗？清除后下次访问该站点需要重新登录。`,
    loginsCookieCount: (count: number) => (count > 0 ? `${count} 项登录凭证` : '已保存站点状态'),
    loginsExpiresAt: (date: string) => `有效期至 ${date}`,
    localChromeHeading: '连接你电脑上的原生 Chrome',
    localChromeDesc:
      '装上 Ailora 浏览器伴侣扩展后，可在 Chrome 侧栏直接对话，并让 Ailora 通过原生浏览器协议实时查看、滚动与操作当前网页。',
    downloadExtensionBtn: '下载扩展包 (.zip)',
    downloadingExtension: '打包下载中…',
    downloadExtensionFailed: '下载扩展包失败，请稍后重试。',
    generatePairBtn: '生成一次配对码',
    pairCodeReady: '配对信息已生成（24 小时内有效）',
    pairCodeMasked: (tail: string) =>
      `配对信息已就绪（尾号 …${tail}），点上方按钮一键复制后粘贴到扩展侧栏即可连接。`,
    pairRawDetailsLabel: '查看原始配对信息',
    copyPairBundleBtn: '一键复制配对信息',
    copiedPairBundle: '已复制，去 Chrome 扩展侧栏粘贴点「连接」即可',
    pairStepsTitle: '三步连上本机 Chrome',
    pairStep1:
      '1. 点上方「下载扩展包 (.zip)」并解压，在电脑 Chrome 打开 chrome://extensions，开启开发者模式并加载解压文件夹。',
    pairStep2:
      '2. 点 Chrome 右上角 Ailora 头像图标（或按 Alt+Shift+A）打开侧栏，点「一键连接 Ailora」自动完成配对。',
    pairStep3:
      '3. 在任意网页直接对话即可让 Ailora 协助浏览与操作；需要纯对话时可随时在输入框上方切掉「协同浏览」。',
    connectedBadge: '已连接',
    offlineBadge: '未连接',
    grantedTabsHeading: '已连接的本机标签页',
    grantedTabsEmpty: '还没有已连接的本机标签页。连上扩展并打开任意网页即可自动同步。',
    useExtensionTabInChatBtn: '在对话中使用',
    viewActiveExtensionTabBtn: '查看进行中会话',
    useExtensionTabWhisper: (label: string) =>
      `请直接操作我已连接的本机 Chrome 标签页「${label}」：`,
    pendingApprovalsBanner: (count: number) =>
      count === 1 ? '有 1 项浏览操作待你确认' : `有 ${count} 项浏览操作待你确认`,
    jumpToApprovalsBtn: '前往对话确认',
    revokeTokenBtn: '断开撤销',
    revokeOfflineTokenBtn: '撤销配对码',
    providerCloud: '云端浏览器',
    providerLocalChrome: '本机 Chrome 标签',
    youControl: '你在控制',
    startPageTab: '起始页',
    newSessionLabel: '打开新网页',
    recentSessionsTitle: '最近浏览',
    reopenBtn: '重新打开',
    quickLoginsTitle: '已记住的站点',
    quickLocalTabsTitle: '已授权的本机标签',
    toggleKeyboardLabel: '输入辅助栏',
    imeInputProxyLabel: '页面键盘与中文输入',
    ribbonNeedsTakeoverSuffix: '（等待你接管）',
    ribbonActiveSuffix: (count: number) => `（${count} 个活跃会话）`,
  },
  ribbonAddApp: '新建应用',
  mailbox: {
    title: '信箱',
    subtitle: '助手的专属收发信箱；已验证来信会自动开独立邮件支线，不打扰主对话。',
    tabInbox: '收件箱',
    tabSent: '已发送',
    copyAddressBtn: '复制地址',
    copiedAddressToast: '已复制助手邮箱地址。',
    openSettingsBtn: '邮箱设置',
    refreshBtn: '刷新',
    setupInChatBtn: '在对话里帮我配好邮箱',
    setupInChatWhisper: '帮我给助手配置一个专属信箱',
    emptyUnconfiguredTitle: '还没有专属信箱',
    emptyUnconfiguredDesc:
      '配好专属信箱后，你可以直接转发或发邮件给助手，每条邮件链都会在独立的邮件支线里处理，不会占满主对话上下文。',
    emptyPillarAddressTitle: '专属收发地址',
    emptyPillarAddressDesc: '与私人邮箱分开，一键复制即可转发或对外联络。',
    emptyPillarBranchTitle: '独立邮件支线',
    emptyPillarBranchDesc: '每条邮件链单独跟进，不会把主对话塞满。',
    emptyPillarTrustTitle: '身份校验隔离',
    emptyPillarTrustDesc: '本人来信验签后直达，外部来信默认隔离查看。',
    emptyInbox: '收件箱眼下清净，还没有收到邮件。',
    emptySent: '还没有通过助手发出去的邮件。',
    noSubject: '无主题',
    emptyBody: '这封邮件没有正文内容。',
    fromLabel: '发件人',
    toLabel: '收件人',
    ccLabel: '抄送',
    authCheckTitle: '发件身份校验',
    forwardedHeading: '转发或引用的正文',
    attachmentsHeading: '附件列表（仅保留名称与大小）',
    openBranchBtn: '打开这封邮件的支线',
    startBranchBtn: '开一条支线让助手处理',
    openingBranchBtn: '正在开启邮件支线…',
    openSourceThreadBtn: '查看来源对话',
    inBranchBadge: '已在邮件支线',
    waitingBadge: '待查看',
    backToList: '返回列表',
    loadError: '信箱暂时没加载出来，点刷新再试一次。',
    openBranchError: '没能为这封邮件打开支线，请稍后再试。',
    inboundDisabledHint: '当前邮箱只开启了发信，尚未开启收信；可在设置中打开收信并配置签名密钥。',
    badgeBidirectional: '双向收发已开启',
    trustOwnerVerified: '本人已校验',
    trustOwnerUnverified: '身份未通过',
    trustExternal: '外部来信',
    authPass: '通过',
    authFailed: '未通过',
    authNone: '无记录',
    authUnknown: '未知',
    manageBtn: '批量管理',
    doneManageBtn: '完成',
    selectAllBtn: '全选',
    clearSelectionBtn: '取消全选',
    selectedCountLabel: (count: number) => `已选 ${count} 封`,
    selectEmailAria: (subject: string) => `选择邮件：${subject}`,
    deleteOneBtn: '删除',
    deleteOneAria: (subject: string) => `删除邮件：${subject}`,
    deleteSelectedBtn: (count: number) => `删除所选 (${count})`,
    confirmDeleteBtn: '确认删除',
    cancelDeleteBtn: '取消',
    deletingBtn: '正在删除…',
    deleteError: '删除邮件失败，请稍后再试。',
    deletedNotice: (count: number) =>
      count === 1 ? '已删除 1 封邮件。' : `已删除 ${count} 封邮件。`,
  },
  navSearch: '翻找',
  navSettings: '设置',
  settingsTitle: '设置',
  saveAction: '保存',
  themeTitle: '纸张与色调',
  languageTitle: '语言',
  liveAvatarTitle: '动态桌面肖像',
  memoryPauseTitle: '暂缓记下新的日常细节',
  heartbeatTitle: '主动联系',
  heartbeatDesc:
    '每天固定的早、中、晚三个时段安静看一眼，聊完安静十五分钟后回望一次；「主动提醒」也开着才会做普通巡视与回望。',
  turnErrorCopy: {
    turn_response_invalid: '这次回复没能整理成可用的内容，暂时没有写入对话。',
    model_unavailable: '模型暂时不可用，回复没有生成。',
    model_auth_failed: '模型密钥或余额校验未通过，请到「设置 → 模型」检查配置。',
    model_rate_limited: '模型服务当前请求较多，暂时触发了限流，请稍后再试。',
    model_timeout: '模型响应超时了，这次回复没有生成，可以再试一次。',
    model_unconfigured: '还没有配置可用的模型，请先到「设置 → 模型」添加服务。',
    model_context_overflow: '这次对话内容超出了模型的单次长度上限，可以开一条新对话继续。',
    presentation_unavailable: '这次结果没能整理成回复，暂时没有写入对话。',
    internal_error: '刚才处理时遇到了意外状况，这句话已经收到了。',
  },
  turnErrorRetryHint: '可以稍后再发一次试试。',
  systemNoticeCopy: {
    turn_stopped: '已停下当前回复。',
    run_stopped: '已停下正在进行的事情。',
    no_active_turn: '现在没有正在进行的事情。',
    run_paused: '已先暂停，需要继续时告诉我。',
    run_already_paused: '这件事已经在暂停中。',
    run_pause_blocked: '这件事现在没法暂停，可以让我取消它。',
    need_run_choice: '现在有几件事同时在忙，请告诉我要停哪一件。',
    run_started: '已经开始在台下推进。',
  },
  needRunChoiceHint: '请告诉我要停哪一件。',
  commitmentSourceText: '你当时说的原话',
  commitmentModelNotes: '模型补充说明',
  commitmentShowFull: '展开全文',
  commitmentShowLess: '收起原文',
  commitmentCopyText: '复制原文',
  commitmentCopied: '已复制',
  devicesTitle: '设备与配对',
  navDockSplit: '并排对照',
  navExpandFull: '展开全屏',
  branchMain: '主线',
  branchHeading: '对话切换',
  branchCreateBtn: '开启新支线',
  branchPin: '置顶',
  branchUnpin: '取消置顶',
  branchRename: '重命名',
  branchArchive: '归档',
  branchRestore: '恢复',
  branchDelete: '删除',
  branchArchivedSection: '已归档支线',
  companionTabTracks: '足迹',
  companionTabRequests: '请示',
  companionTabPersonality: '性格',
  companionTabBrowser: '浏览',
  browserBrowsing: '浏览中',
  browserWaiting: '等你接手',
  browserPaused: '已暂停',
  browserEnded: '已结束',
  browserView: '查看',
  browserTakeover: '接管',
  browserHandback: '交回',
  browserStop: '停止',
  browserDismiss: '收起',
  browserEmpty: '暂无浏览会话',
  browserDialogTitle: '浏览会话',
  browserActiveHeading: '进行中的浏览',
  browserExpand: '展开',
  companionCommitments: '约定',
  companionShowAllCommitments: '查看所有约定',
  companionCollapseCommitments: '收起约定',
  todayLabel: '今天',
  yesterdayLabel: '昨天',
  docTitles: {
    'IDENTITY.md': '自述',
    'SOUL.md': '心性',
    'USER.md': '关于你',
    'MEMORY.md': '记忆',
  },
  docNotes: {
    'IDENTITY.md':
      '关于这份手稿。它记着你替我取的称呼、性情与模样。每次开口前我都会先翻看一眼，我们一起改过的细节都会安安静静留在这里。',
    'SOUL.md':
      '关于这份手稿。它写着我与你相处时的分寸、脾气与原则。它不是死板的设定，会随着日子慢慢长出新的默契，你随时都能提笔修改。',
    'USER.md':
      '关于这份手稿。它记着你是什么样的人、你的偏好与相处习惯。由我们日常相处慢慢留意，推断的部分会轻轻标注，你随时都能提笔改写。',
    'MEMORY.md':
      '关于这份手稿。这里收着关于你、关于你的生活里真正值得长久记住的事。夜间整理时我会替你顺理一遍；凡是你想添上的，或者想划去的，随时直说便是。',
  },
  docSaved: '已留存',
  docUndo: '撤销',
  docSaving: '正在写下…',
  docSaveBtn: '保存',
  requestStatus: {
    pending: '待定',
    approved: '已同意',
    changes_requested: '待你修改',
    cancelled: '已取消',
    denied: '已拒绝',
    expired: '已过期',
    answered: '已答复',
    dismissed: '已收起',
    rejected: '已婉拒',
    stale: '已失效',
  },
  whisperEditPortrait: '请把虚拟形象改成 ',
  whisperCreateApp: '我要创建一个应用关于 ',
  composerPlaceholder: '写点什么，或交代一件事…',
  composerSend: '寄出',
  composerSendQueue: '继续寄出',
  composerStop: '停笔',
  composerAttach: '添加附件',
  composerAttachChat: '发送图片或文件',
  composerVoice: '语音输入',
  composerExpand: '展开输入区',
  composerCollapse: '收拢输入区',
  composerRemoveRef: '移去这条引用',
  composerRefSnippet: '摘录',
  composerReplyToMe: '回复我',
  composerReplyToAilora: '回复 Ailora',
  composerClearReply: '取消回复',
  composerTokenEdit: '改一改这段摘录',
  composerTokenDone: '改好了',
  composerTokenCancel: '不改了',
  messageMenuCopy: '复制',
  messageMenuReply: '回复',
  messageMenuEditResend: '再次编辑',
  messageMenuReceipt: '出处',
  receiptTitle: '回复出处',
  receiptAria: '回复出处',
  receiptLoading: '正在整理出处…',
  receiptLoadError: '出处暂时无法读取。',
  receiptClaimsHeading: '召回的已确认记忆',
  receiptClaimsEmpty: '这条回复没有引用已确认的记忆。',
  receiptClaimStatus: {
    active: '有效',
    superseded: '已替代',
    forgotten: '已遗忘',
    other: '其他',
  },
  receiptOriginalQuote: '原话',
  receiptSourceMessage: '来自消息',
  receiptSourceLink: '来源',
  receiptSourceConversation: '来自这段对话',
  receiptTopics: {
    preference: '偏好',
    fact: '事实',
    person: '人物',
    group: '群组',
    rule: '约定',
    project: '项目',
    other: '其他',
  },
  receiptRunStatuses: {
    queued: '排队中',
    running: '处理中',
    completed: '已完成',
    failed: '未完成',
    cancelled: '已取消',
    interrupted: '已中断',
    paused: '已暂停',
    other: '其他',
  },
  receiptDetailsSummary: '查看详情',
  receiptRawStatusLabel: '原始状态',
  receiptProvenanceHeading: '生成足迹',
  receiptRunLabel: '运行',
  receiptRunStatus: '状态',
  receiptStepsLabel: '步骤',
  receiptSourcesLabel: '来源',
  receiptAttachmentsLabel: '附件',
  receiptApprovalsLabel: '审批',
  receiptNone: '无',
  receiptNoRun: '这条回复没有关联任务运行。',
  receiptPrivacyNote:
    '逐条回执展示生成这条回复时实际召回的已确认记忆及其来源；外部网页内容始终按不可信数据处理。',
  receiptEntryTitle: '最近一条回复的出处',
  receiptEntryDesc: '查看这条回复引用了哪些记忆与来源',
  scrollToBottom: '回到最新',
  voiceUnsupported: '当前浏览器暂不支持本地语音录音。',
  voiceListening: '正在听写…',
  voicePolishing: '正在轻度润色…',
  voiceStopBtn: '停止听写',
  voiceOpenSettings: '前往设置',
  voiceModelsMissing: '本地语音模型尚未下载，请先到「设置 → 模型」完成下载。',
  voiceRuntimeMissing:
    '本机尚未安装本地语音运行环境（Python 与 sherpa-onnx），请查看「设置 → 模型」。',
  voiceDisabled: '本地语音输入已在设置中关闭。',
  voiceBusy: '当前已有语音听写正在进行，请稍后再试。',
  voiceMicDenied: '未能获得麦克风权限，请在浏览器地址栏允许访问麦克风。',
  voiceMicNotFound: '未检测到可用的麦克风设备。',
  voiceInsecureContext: '语音录音需要在本机 localhost 或 HTTPS 页面下使用。',
  voiceDurationLimit: '单次听写已达时长上限，已自动整理当前内容。',
  voiceSessionFailed: '本地语音连接已中断，请重试。',
  memoryHonesty: '删掉一段对话，不会抹掉我记住的事',
  chapterSeal: '笺',
  pendingSync: '待送达',
  messageSendFailed: '发送未成功',
  messageRetryBtn: '重试',
  messageEditDraftBtn: '移回草稿',
  messageDiscardBtn: '取消',
  draftRestoredBtn: '恢复原草稿',
  connectionOffline: '已离线，联网后自动送达',
  connectionReconnecting: '连接中断，正在重连…',
  connectionDisconnected: '连接暂时断开',
  connectionReconnectBtn: '重试连接',
  composingStatus: '凝思落笔中…',
  closeLabel: '收合',
  backLabel: '返回',
  approveOnce: '这一次准行',
  denyBtn: '先不了',
  citeToChat: '带去对话',
  editAppInChatPrefix: '帮我把应用「',
  editAppBtn: '继续修改',
  pinToRibbon: '放到书签栏',
  moveToCollection: '取消置顶',
  watchTitle: '关注',
  watchCompletedTitle: '已完成与归档',
  watchEmptyHint: '眼下还没有挂起的长期关注，挑一个方向聊聊吧。',
  watchStarterHeading: '想让我替你关注什么',
  watchStarterSeedPrefix: '我想让你帮我关注',
  watchStarterSeedGeneral: '我想让你帮我关注：',
  watchCategories: [
    { id: 'health', label: '健康与作息' },
    { id: 'reading', label: '阅读与成长' },
    { id: 'work', label: '项目与创作' },
    { id: 'schedule', label: '日程与追踪' },
    { id: 'life', label: '人际与生活' },
    { id: 'finance', label: '财务与清单' },
    { id: 'other', label: '其它事项' },
  ],
  restoreDefaultAvatar: '恢复默认小像',
  collectionTitle: '收藏',
  collectionUpload: '上传文件',
  collectionDeviceFiles: '设备文件',
  collectionTrashBtn: '回收站',
  collectionTrashTitle: '回收站',
  collectionTrashHint: '移到这里的文件与应用会安静保存 30 天，到期后才彻底清理。',
  collectionTrashEmpty: '回收站里空空的，没有被暂搁的东西。',
  collectionRestoreBtn: '放回收藏',
  collectionDeleteForeverBtn: '彻底删掉',
  collectionEmptyTrashBtn: '清空回收站',
  collectionMovedToTrash: '已移入回收站，30 天内可随时找回。',
  collectionUndoBtn: '撤回',
  collectionTrashRestored: '已放回收藏。',
  searchPlaceholder: '在记忆、旧信与收藏里翻找…',
  searchClaimsHeading: '记住的事',
  searchMessagesHeading: '过往对谈',
  searchLibraryHeading: '收藏',
  searchBoardsHeading: '应用',
  searchGoalsHeading: '关注',
  searchWorkspaceHeading: '工作区',
  searchFilesHeading: '设备文件',
  searchNoResults: '没有翻到匹配的内容。',
  searchNoLibrary: '收藏里没有找到匹配的文档。',
  searchNoWorkspace: '工作区里没有找到匹配的文件。',
  searchNoFiles: '设备文件里没有找到匹配的文件。',
  searchEmptyHint: '输入关键词后按回车开始翻找。',
  searchShortcutHintMac: '⌘K 打开翻找 · Esc 关闭',
  searchShortcutHintOther: 'Ctrl+K 打开翻找 · Esc 关闭',
  searchClearLabel: '清除搜索',
  searchTypeImage: '图片',
  searchTypeVideo: '视频',
  searchTypeAudio: '音频',
  searchTypeSpreadsheet: '表格',
  searchTypeSlides: '演示稿',
  searchTypeApp: '应用',
  searchTypeDocument: '文档',
  searchTypeFile: '文件',
  settingsNoMatchTitle: '没有匹配的设置项',
  mcpEndpointPlaceholderHttp: '填写外部工具服务地址',
  mcpEndpointPlaceholderStdio: '填写隔离进程的启动命令',
  backupSectionTitle: '选择性备份与恢复',
  backupSectionDesc: '勾选想打包带走的内容；模型密钥与私密凭据不会进备份包。',
  backupExportBtn: '导出备份包',
  backupRestoreBtn: '从备份包恢复',
  usageEmptyTitle: '这段时间还静悄悄的，没有用量记录。',
  usageNoTokenTitle: '这些调用没有记录 Token 明细。',
  surfaceLoadingLabel: '正在展开…',
  surfaceLoadingSlowHint: '展开比平时慢了些，你可以重试或先关闭。',
  surfaceLoadFailed: '这部分暂时没能打开，请重新加载。',
  surfaceLoadStaleFailed: '页面已更新或登录状态已过期，重新加载即可恢复。',
  surfaceReloadBtn: '重新加载',
  surfaceRetryBtn: '重试',
  protocolAnthropicMessages: 'Anthropic Messages 接口',
  protocolOpenAiResponses: 'OpenAI Responses 接口',
  protocolGoogleGemini: 'Google Gemini 接口',
  protocolOpenAiChat: 'OpenAI Chat 接口',
  providerKindCompatible: '兼容提供方',
  providerKindOpenAi: 'OpenAI',
  providerKindAnthropic: 'Anthropic',
  providerKindGoogle: 'Google Gemini',
  pricingNoteFallback: '价格说明以官方价目为准。',
  catalogPricingNotes: {
    '$2/$10 rate made permanent; planned Sep 2026 rise cancelled.':
      '$2/$10 价格已永久生效；原定 2026 年 9 月的涨价已取消。',
    '5m cache write $10; 1h write $16.': '5 分钟缓存写入 $10；1 小时缓存写入 $16。',
    '5m cache write $2; 1h write $4.': '5 分钟缓存写入 $2；1 小时缓存写入 $4。',
    '5m cache write $6.25; 1h write $10.': '5 分钟缓存写入 $6.25；1 小时缓存写入 $10。',
    '<=256K rate is limited-time 20% off; no end date published.':
      '≤256K 费率限时八折；未公布结束日期。',
    '>200K input bills the whole request at long-context rates.':
      '输入超过 200K 时，整次请求按长上下文费率计费。',
    'Base rates are off-peak; peak is 2x (01:00–04:00 and 06:00–10:00 UTC weekdays; Chinese public holidays are off-peak).':
      '基础价按非高峰时段计；高峰时段为 2 倍（工作日 UTC 01:00–04:00、06:00–10:00，中国法定节假日按非高峰）。',
    'Base rates are off-peak; peak is 2x (Chinese public holidays are off-peak).':
      '基础价按非高峰时段计；高峰时段为 2 倍（中国法定节假日按非高峰）。',
    'Cache read $1.00; 1h write $20.': '缓存读取 $1.00；1 小时缓存写入 $20。',
    'Deprecated; 400K context, Responses API only.':
      '已弃用；支持 400K 上下文，仅限 Responses API。',
    'Deprecated; API requests route to gemini-4-carbon and bill at Carbon rates.':
      '已弃用；API 请求会转至 gemini-4-carbon 并按 Carbon 费率计费。',
    'Deprecated; requests route to gemini-3.8-flash (same rates).':
      '已弃用；请求会转至 gemini-3.8-flash（费率相同）。',
    'Encrypted secrets excluded cleanly.': '加密凭据已排除。',
    'Global endpoint list price from 2026-12-01; non-global endpoints add ~10%.':
      '自 2026-12-01 起采用全球端点标价；非全球端点约加价 10%。',
    'Introductory price through 2026-11-30.': '优惠价截至 2026-11-30。',
    'K2 series closed to new users; retirement expected end of Dec 2026.':
      'K2 系列已停止向新用户开放；预计 2026 年 12 月底停用。',
    'Legacy; permanent 50% off displayed rates. Priority tier = 1.5x.':
      '旧版模型；展示价永久五折，优先档为 1.5 倍。',
    'Long-context ≥200k tokens bills at the higher tier for the whole request.':
      '长上下文 ≥200k Token 时，整次请求按更高档计费。',
    'Official pricing page lists 256K context; model page says 500K.':
      '官方定价页标注 256K 上下文；模型页标注 500K。',
    'Promotional price through 2026-12-31.': '促销价截至 2026-12-31。',
    'Short-context list price; >272K input bills the whole request at the higher tier.':
      '短上下文档标价；输入超过 272K 时，整次请求按更高档计费。',
    'gpt-5.6 alias routes to gpt-5.6-sol.': 'gpt-5.6 别名会路由至 gpt-5.6-sol。',
  },
  collectionSelectBtn: '选择',
  collectionSelectDoneBtn: '完成',
  collectionSelectAllBtn: '全选',
  collectionClearSelectionBtn: '清除选择',
  collectionSelectedPrefix: '已选',
  collectionBulkTrashBtn: '移入回收站',
  collectionBulkRestoreBtn: '放回收藏',
  collectionBulkDeleteForeverBtn: '彻底删掉',
  collectionBulkConfirmDeleteBtn: '确认彻底删除',
  collectionBulkCancelBtn: '取消',
  collectionBulkConfirmDeleteHint: '彻底删除后无法恢复，确定要清理这些项目吗？',
  collectionBulkTrashDone: '已把选中的项目移入回收站。',
  collectionBulkRestoreDone: '已把选中的项目放回收藏。',
  collectionBulkDeleteDone: '已彻底清理选中的项目。',
  collectionBulkFailed: '批量操作没有完成，请稍后再试。',
  collectionActionFailed: '这一步没有完成，请稍后再试。',
  ribbonAriaLabel: '案头书签',
  companionSectionsAriaLabel: '侧栏分区',
  formatBold: '加粗',
  formatItalic: '斜体',
  formatHeading1: '一级标题',
  formatHeading2: '二级标题',
  formatHeading3: '三级标题',
  formatBulletList: '无序列表',
  formatNumberedList: '有序列表',
  formatQuote: '引用',
  formatCode: '代码',
  previousImage: '上一张',
  nextImage: '下一张',
  timeHour: '时',
  timeMinute: '分',
  timeNow: '此刻',
  numberDecrease: '减少',
  numberIncrease: '增加',
  composerInputLabel: '给 Ailora 的话',
  fieldTitleLabel: '标题',
  fieldSubgoalTitleLabel: '子目标标题',
  fieldRoutineTitleLabel: '每日约定标题',
  fieldAnswerLabel: '填写回答',
  fieldCustomOptionLabel: '自定义选项',
  fieldEditorLabel: '文稿内容',
  fieldResetConfirmLabel: '输入 RESET 以确认清空',
  fieldBackupFileLabel: '选择备份文件',
  cancelAction: '取消',
  editAction: '修改',
  lightboxLabel: '图片预览',
  searchErrorLabel: '搜索没有完成，请稍后再试。',
  confirmDeleteTitle: '确认删除？',
  confirmDeleteBody: '删除后无法恢复，确定要继续吗？',
  confirmDeleteConfirm: '确认删除',
  confirmDeleteGoalTitle: '删除这个关注？',
  confirmDeleteGoalNoRoutines: '名下没有约定，删除后无法恢复；已收入收藏的成品会保留。',
  confirmDeleteGoalWithRoutines: '名下这些约定会一并删除，历史运行与已收入收藏的成品仍会保留：',
  confirmDeleteGoalLoading: '正在查看名下的约定…',
  confirmDeleteGoalLoadError: '没能确认名下约定，请稍后再试。',
  goalRoutinesClosedNote: '约定已随关注收起，恢复关注后会自动打开。',
  goalRoutinesReopenedNote: '关注已恢复，之前打开的约定也恢复了。',
  goalDeletedRoutinesNote: '已删除关注和名下约定，历史运行与收藏成品仍保留。',
  goalRoutineClosedBadge: '随关注收起',
  confirmTrashTitle: '移入回收站？',
  confirmTrashBody: '会先放进回收站，30 天内可以恢复。',
  unknownLabel: '未注明',
  detailLoadingLabel: '正在翻阅…',
  detailLoadError: '这一页暂时翻不出来，请再试一次。',
  retryAction: '重试',
  sheetsTablistLabel: '工作表切换',
  removeReasoningLevel: '移除推理等级',
  composerPreviewLabel: '附件预览',
  composerRemoveAttachment: '移除附件',
  fileTreeLoading: '正在整理文件…',
  presenceLabels: {
    idle: '在侧静候',
    listening: '正细听你说',
    thinking: '静心思索中',
    working: '正在静心处理',
    wait: '等你点个头',
    quiet: '安静',
    done: '刚办妥了',
  },
  progressLabels: {
    working: '正在静心处理',
    checking: '正在核对结果',
    awaiting_user: '等你点个头',
    needs_attention: '需要你看一下',
    idle: '在侧静候',
  },
  common: COMMON_ZH,
  errors: ERRORS_ZH,
  chat: CHAT_ZH,
  collection: COLLECTION_ZH,
  watch: WATCH_ZH,
  footprint: FOOTPRINT_ZH,
};

const EN: CopyBundle = {
  skipToComposer: 'Skip to composer',
  onboardingHeroLead:
    'Name your companion and this device, then pick a model to start. Everything stays on your own device.',
  onboardingModelLead:
    'Pick a service and paste your key to begin — or skip and finish later in Settings → Models.',
  onboardingPasteKey: 'Paste API key',
  onboardingMoreOptions: 'More options (model & endpoint)',
  ribbonDialogue: 'Dialogue',
  ribbonWatch: 'Watch',
  ribbonCollection: 'Collection',
  ribbonMailbox: 'Mailbox',
  ribbonBrowser: 'Browse',
  browserWorkspace: {
    title: 'Browser',
    subtitle:
      'Watch the cloud browser live, take over anytime for sign-in or checks, and hand it back seamlessly.',
    urlPlaceholder: 'Enter URL, e.g. github.com',
    openUrlBtn: 'Open site',
    openingUrl: 'Opening...',
    tabSessions: 'Sessions',
    tabLogins: 'Saved logins',
    tabLocalChrome: 'Local Chrome',
    emptyTitle: 'Cloud browser ready',
    emptyBody:
      'Enter any public URL to open your native cloud Chrome and sign in ahead of time. Active browsing runs also stream live here.',
    liveConnecting: 'Connecting live view...',
    liveDisconnectedBanner: 'Live view disconnected. Showing the latest snapshot.',
    liveReconnectBtn: 'Reconnect',
    liveWatchHint: 'Watching live stream. Click Take over to interact directly.',
    liveTakeoverBanner: 'You control this page - click, scroll, or send text below',
    livePauseBanner:
      'This page needs sign-in or verification. Take over, complete it, and hand back to continue.',
    liveClosedNote: 'This browser session has ended.',
    liveNoFrameYet: 'Waiting for page frame...',
    liveExtensionBanner:
      'Bound to a granted tab in your local Chrome window. View or interact directly in Chrome.',
    liveExtensionPlaceholder:
      'Live streaming applies to the cloud browser; view granted local tabs directly in Chrome.',
    liveDisconnectedError: 'Live view is disconnected. Click Reconnect and try again.',
    liveReconnectingError: 'Live view is connecting. Please try again in a moment.',
    liveTakeoverError: 'Take over the session before interacting with the page.',
    liveBlockedError: 'Navigation to local or private network addresses is blocked.',
    liveRateLimitError: 'Too many actions at once. Please slow down slightly.',
    liveGenericError: 'Could not complete that browser action. Please try again.',
    tabsBarLabel: 'Browser tabs',
    backLabel: 'Back',
    forwardLabel: 'Forward',
    reloadLabel: 'Reload',
    addressLabel: 'Address',
    goBtn: 'Go',
    newTabLabel: 'New tab',
    closeTabLabel: 'Close tab',
    sendTextPlaceholder: 'Type text or code, press Enter',
    sendTextBtn: 'Insert',
    keyEnter: 'Enter',
    keyBackspace: 'Backspace',
    scrollUp: 'Scroll up',
    scrollDown: 'Scroll down',
    rememberLoginCheckbox: 'Remember sign-in for this site on handback',
    saveLoginBtn: 'Remember site login',
    updateLoginBtn: 'Update site login',
    savedLoginBadge: 'Login remembered',
    loginSavedToast: 'Encrypted site sign-in saved',
    resumedToast: 'Handed back - resuming the task',
    closeBrowserBtn: 'Close browser',
    openInWorkspaceBtn: 'Open full workspace',
    loginsHeading: 'Saved site logins',
    loginsDesc: 'Only saved when you explicitly opt in. Encrypted per site and removable anytime.',
    loginsEmpty: 'No saved site logins yet. Sign into a site and click Remember site login.',
    loginsOpenBtn: 'Open',
    loginsForgetBtn: 'Remove',
    loginsConfirmTitle: 'Remove saved site login',
    loginsConfirmBody: (site: string) =>
      `Remove saved login state for ${site}? You will need to sign in again next time.`,
    loginsCookieCount: (count: number) =>
      count === 1
        ? '1 saved sign-in item'
        : count > 1
          ? `${count} saved sign-in items`
          : 'Site state saved',
    loginsExpiresAt: (date: string) => `Expires ${date}`,
    localChromeHeading: 'Connect your local Chrome',
    localChromeDesc:
      'Install the Ailora Chrome companion extension to chat right in Chrome’s side panel and let Ailora view, scroll, and operate the active webpage seamlessly.',
    downloadExtensionBtn: 'Download extension (.zip)',
    downloadingExtension: 'Downloading…',
    downloadExtensionFailed: 'Could not download the extension bundle. Try again.',
    generatePairBtn: 'Generate pairing code',
    pairCodeReady: 'Pairing details ready (valid for 24 hours)',
    pairCodeMasked: (tail: string) =>
      `Pairing bundle ready (ending ...${tail}). Copy above and paste into the extension side panel.`,
    pairRawDetailsLabel: 'Show raw pairing details',
    copyPairBundleBtn: 'Copy pairing bundle',
    copiedPairBundle: 'Copied - paste into the Chrome extension side panel and click Connect',
    pairStepsTitle: 'Connect in 3 steps',
    pairStep1:
      '1. Click Download extension (.zip) above and unzip it, then open chrome://extensions, turn on Developer mode, and load the unzipped folder.',
    pairStep2:
      '2. Click the Ailora portrait icon in Chrome (or press Alt+Shift+A) to open the Side Panel and click One-click connect.',
    pairStep3:
      '3. Chat directly on any webpage to let Ailora browse and act alongside you; toggle Companion browsing off anytime for chat-only mode.',
    connectedBadge: 'Connected',
    offlineBadge: 'Offline',
    grantedTabsHeading: 'Connected local tabs',
    grantedTabsEmpty:
      'No local tabs synced yet. Connect the extension and open any webpage to sync automatically.',
    useExtensionTabInChatBtn: 'Use in chat',
    viewActiveExtensionTabBtn: 'View active session',
    useExtensionTabWhisper: (label: string) => `Use my connected local Chrome tab "${label}":`,
    pendingApprovalsBanner: (count: number) =>
      count === 1
        ? '1 browser action is waiting for your confirmation'
        : `${count} browser actions are waiting for your confirmation`,
    jumpToApprovalsBtn: 'Confirm in chat',
    revokeTokenBtn: 'Revoke',
    revokeOfflineTokenBtn: 'Revoke code',
    providerCloud: 'Cloud browser',
    providerLocalChrome: 'Local Chrome tab',
    youControl: 'You control',
    startPageTab: 'Start page',
    newSessionLabel: 'Open new page',
    recentSessionsTitle: 'Recent',
    reopenBtn: 'Reopen',
    quickLoginsTitle: 'Saved sites',
    quickLocalTabsTitle: 'Granted local tabs',
    toggleKeyboardLabel: 'Text and key bar',
    imeInputProxyLabel: 'Page keyboard and text input',
    ribbonNeedsTakeoverSuffix: ' (needs takeover)',
    ribbonActiveSuffix: (count: number) => ` (${count} active)`,
  },
  ribbonAddApp: 'Create App',
  mailbox: {
    title: 'Mailbox',
    subtitle:
      'Dedicated inbox and sent mail for your assistant. Verified mail runs in isolated email branches instead of crowding the main chat.',
    tabInbox: 'Inbox',
    tabSent: 'Sent',
    copyAddressBtn: 'Copy address',
    copiedAddressToast: 'Assistant email address copied.',
    openSettingsBtn: 'Email settings',
    refreshBtn: 'Refresh',
    setupInChatBtn: 'Set up email in chat',
    setupInChatWhisper: 'Help me set up a dedicated mailbox for my assistant',
    emptyUnconfiguredTitle: 'No dedicated mailbox yet',
    emptyUnconfiguredDesc:
      'Once connected, you can email or forward messages to your assistant. Each email chain opens in its own isolated branch without cluttering your main thread.',
    emptyPillarAddressTitle: 'Dedicated address',
    emptyPillarAddressDesc: 'Separate from your personal inbox and ready to copy anytime.',
    emptyPillarBranchTitle: 'Isolated branches',
    emptyPillarBranchDesc: 'Every mail thread runs in its own branch without crowding main chat.',
    emptyPillarTrustTitle: 'Verified trust',
    emptyPillarTrustDesc: 'Verified owner mail routes directly while external mail stays isolated.',
    emptyInbox: 'Your assistant inbox is quiet right now.',
    emptySent: 'No outgoing emails sent yet.',
    noSubject: 'No subject',
    emptyBody: 'This email has no message body.',
    fromLabel: 'From',
    toLabel: 'To',
    ccLabel: 'Cc',
    authCheckTitle: 'Sender verification',
    forwardedHeading: 'Forwarded or quoted body',
    attachmentsHeading: 'Attachments (name and size only)',
    openBranchBtn: 'Open email branch',
    startBranchBtn: 'Hand to assistant in a new branch',
    openingBranchBtn: 'Opening branch...',
    openSourceThreadBtn: 'Open source thread',
    inBranchBadge: 'In branch',
    waitingBadge: 'Unread',
    backToList: 'Back to list',
    loadError: 'Could not load mailbox right now. Try refreshing.',
    openBranchError: 'Could not open an email branch for this message.',
    inboundDisabledHint:
      'Receiving is currently off for this address. Turn on receiving and add a signing secret in Settings to receive mail here.',
    badgeBidirectional: 'Send & receive active',
    trustOwnerVerified: 'Verified owner',
    trustOwnerUnverified: 'Unverified sender',
    trustExternal: 'External mail',
    authPass: 'Pass',
    authFailed: 'Failed',
    authNone: 'None',
    authUnknown: 'Unknown',
    manageBtn: 'Manage',
    doneManageBtn: 'Done',
    selectAllBtn: 'Select all',
    clearSelectionBtn: 'Clear',
    selectedCountLabel: (count: number) => `${count} selected`,
    selectEmailAria: (subject: string) => `Select email: ${subject}`,
    deleteOneBtn: 'Delete',
    deleteOneAria: (subject: string) => `Delete email: ${subject}`,
    deleteSelectedBtn: (count: number) => `Delete (${count})`,
    confirmDeleteBtn: 'Confirm delete',
    cancelDeleteBtn: 'Cancel',
    deletingBtn: 'Deleting…',
    deleteError: 'Could not delete email right now. Please try again.',
    deletedNotice: (count: number) =>
      count === 1 ? 'Deleted 1 email.' : `Deleted ${count} emails.`,
  },
  navSearch: 'Search',
  navSettings: 'Settings',
  settingsTitle: 'Settings',
  saveAction: 'Save',
  themeTitle: 'Paper & palette',
  languageTitle: 'Language',
  liveAvatarTitle: 'Living portrait',
  memoryPauseTitle: 'Pause recording new details',
  heartbeatTitle: 'Proactive check-ins',
  heartbeatDesc:
    'Looks quietly each morning, midday, and evening, and reflects once fifteen minutes after a conversation settles; ordinary check-ins and reflections also require Proactive reminders to be on.',
  turnErrorCopy: {
    turn_response_invalid:
      'This reply could not be put together cleanly, so nothing was added to the conversation.',
    model_unavailable: 'The model is unavailable right now, so no reply was generated.',
    model_auth_failed:
      'Model authentication or billing failed. Please check your key and balance in Settings → Models.',
    model_rate_limited:
      'The model service is rate-limiting requests right now. Please try again in a moment.',
    model_timeout: 'The model timed out before replying. You can try again.',
    model_unconfigured: 'No model is configured yet. Add one in Settings → Models to get started.',
    model_context_overflow:
      'This conversation exceeded the model length limit. Start a new thread to continue.',
    presentation_unavailable:
      'This result could not be turned into a reply, so nothing was added to the conversation.',
    internal_error: 'Something unexpected happened while handling this. Your message was kept.',
  },
  turnErrorRetryHint: 'You can try sending it again in a moment.',
  systemNoticeCopy: {
    turn_stopped: 'Stopped the current reply.',
    run_stopped: 'Stopped the running work.',
    no_active_turn: 'Nothing is running right now.',
    run_paused: 'Paused for now; tell me when to continue.',
    run_already_paused: 'This work is already paused.',
    run_pause_blocked: 'This work cannot be paused right now; I can cancel it instead.',
    need_run_choice: 'Several things are running at once; tell me which one to stop.',
    run_started: 'Started working on this quietly in the background.',
  },
  needRunChoiceHint: 'Tell me which one to stop.',
  commitmentSourceText: 'What you originally said',
  commitmentModelNotes: 'Model notes',
  commitmentShowFull: 'Show full text',
  commitmentShowLess: 'Collapse original',
  commitmentCopyText: 'Copy original',
  commitmentCopied: 'Copied',
  devicesTitle: 'Devices & pairing',
  navDockSplit: 'Dock Side-by-Side',
  navExpandFull: 'Expand Fullscreen',
  branchMain: 'Main',
  branchHeading: 'Threads',
  branchCreateBtn: 'Start New Branch',
  branchPin: 'Pin',
  branchUnpin: 'Unpin',
  branchRename: 'Rename',
  branchArchive: 'Archive',
  branchRestore: 'Restore',
  branchDelete: 'Delete',
  branchArchivedSection: 'Archived',
  companionTabTracks: 'Tracks',
  companionTabRequests: 'Requests',
  companionTabPersonality: 'Nature',
  companionTabBrowser: 'Browse',
  browserBrowsing: 'Browsing',
  browserWaiting: 'Waiting for you',
  browserPaused: 'Paused',
  browserEnded: 'Ended',
  browserView: 'View',
  browserTakeover: 'Take over',
  browserHandback: 'Hand back',
  browserStop: 'Stop',
  browserDismiss: 'Dismiss',
  browserEmpty: 'No browser sessions yet',
  browserDialogTitle: 'Browser session',
  browserActiveHeading: 'Active browser sessions',
  browserExpand: 'Expand',
  companionCommitments: 'Routines',
  companionShowAllCommitments: 'View all routines',
  companionCollapseCommitments: 'Collapse',
  todayLabel: 'Today',
  yesterdayLabel: 'Yesterday',
  docTitles: {
    'IDENTITY.md': 'Self',
    'SOUL.md': 'Soul',
    'USER.md': 'About You',
    'MEMORY.md': 'Memory',
  },
  docNotes: {
    'IDENTITY.md':
      'About this note. It holds the name, presence, and look we chose together, refreshed gently whenever things evolve.',
    'SOUL.md':
      'About this note. It captures temperament, tone, and principles for how we work and stay present together.',
    'USER.md':
      'About this note. It holds who you are, your preferences, and how we stay in step; inferred details are marked, and you can edit them anytime.',
    'MEMORY.md':
      'About this note. Durable facts, preferences, and ongoing commitments kept tidy across quiet nightly passes.',
  },
  docSaved: 'Saved',
  docUndo: 'Undo',
  docSaving: 'Saving…',
  docSaveBtn: 'Save',
  requestStatus: {
    pending: 'Pending',
    approved: 'Approved',
    changes_requested: 'Changes requested',
    cancelled: 'Cancelled',
    denied: 'Denied',
    expired: 'Expired',
    answered: 'Answered',
    dismissed: 'Dismissed',
    rejected: 'Declined',
    stale: 'Outdated',
  },
  whisperEditPortrait: 'Change look to ',
  whisperCreateApp: 'Create an app about ',
  composerPlaceholder: 'Write something, or leave a gentle note…',
  composerSend: 'Send',
  composerSendQueue: 'Send follow-up',
  composerStop: 'Stop',
  composerAttach: 'Attach file',
  composerAttachChat: 'Attach image or file',
  composerVoice: 'Voice Input',
  composerExpand: 'Expand input',
  composerCollapse: 'Compact input',
  composerRemoveRef: 'Remove block',
  composerRefSnippet: 'Snippet',
  composerReplyToMe: 'Replying to me',
  composerReplyToAilora: 'Replying to Ailora',
  composerClearReply: 'Cancel reply',
  composerTokenEdit: 'Edit this passage',
  composerTokenDone: 'Done',
  composerTokenCancel: 'Cancel',
  messageMenuCopy: 'Copy',
  messageMenuReply: 'Reply',
  messageMenuEditResend: 'Edit & resend',
  messageMenuReceipt: 'Receipt',
  receiptTitle: 'Reply receipt',
  receiptAria: 'Reply receipt',
  receiptLoading: 'Gathering sources...',
  receiptLoadError: 'Could not load this receipt.',
  receiptClaimsHeading: 'Confirmed memories recalled',
  receiptClaimsEmpty: 'This reply did not cite any confirmed memories.',
  receiptClaimStatus: {
    active: 'Active',
    superseded: 'Superseded',
    forgotten: 'Forgotten',
    other: 'Other',
  },
  receiptOriginalQuote: 'Original quote',
  receiptSourceMessage: 'From message',
  receiptSourceLink: 'Source',
  receiptSourceConversation: 'From this conversation',
  receiptTopics: {
    preference: 'Preference',
    fact: 'Fact',
    person: 'Person',
    group: 'Group',
    rule: 'Rule',
    project: 'Project',
    other: 'Other',
  },
  receiptRunStatuses: {
    queued: 'Queued',
    running: 'Running',
    completed: 'Completed',
    failed: 'Failed',
    cancelled: 'Cancelled',
    interrupted: 'Interrupted',
    paused: 'Paused',
    other: 'Other',
  },
  receiptDetailsSummary: 'Details',
  receiptRawStatusLabel: 'Raw status',
  receiptProvenanceHeading: 'Provenance',
  receiptRunLabel: 'Run',
  receiptRunStatus: 'Status',
  receiptStepsLabel: 'Steps',
  receiptSourcesLabel: 'Sources',
  receiptAttachmentsLabel: 'Attachments',
  receiptApprovalsLabel: 'Approvals',
  receiptNone: 'None',
  receiptNoRun: 'This reply has no run attached.',
  receiptPrivacyNote:
    'Each receipt lists the confirmed memories and sources actually recalled for this reply; external web content is always treated as untrusted data.',
  receiptEntryTitle: 'Receipt for the latest reply',
  receiptEntryDesc: 'See which memories and sources this reply used',
  scrollToBottom: 'Back to latest',
  voiceUnsupported: 'Local voice capture is not supported in this browser.',
  voiceListening: 'Listening…',
  voicePolishing: 'Polishing…',
  voiceStopBtn: 'Stop dictation',
  voiceOpenSettings: 'Open Settings',
  voiceModelsMissing:
    'Local voice models are not downloaded yet. Download them in Settings → Models.',
  voiceRuntimeMissing:
    'Local voice runtime (Python + sherpa-onnx) is not installed on this host. Check Settings → Models.',
  voiceDisabled: 'Local voice input is turned off in Settings.',
  voiceBusy: 'Another voice dictation session is already active. Try again in a moment.',
  voiceMicDenied: 'Microphone permission was denied. Allow microphone access in your browser.',
  voiceMicNotFound: 'No microphone device was detected.',
  voiceInsecureContext: 'Microphone capture requires localhost or HTTPS.',
  voiceDurationLimit: 'Maximum dictation length reached; your current draft has been finalized.',
  voiceSessionFailed: 'Local voice connection was interrupted. Please try again.',
  memoryHonesty: 'Deleting a conversation never erases what I remember.',
  chapterSeal: '笺',
  pendingSync: 'Queued',
  messageSendFailed: 'Not sent',
  messageRetryBtn: 'Retry',
  messageEditDraftBtn: 'Edit draft',
  messageDiscardBtn: 'Discard',
  draftRestoredBtn: 'Restore draft',
  connectionOffline: 'Offline - messages will send once back online',
  connectionReconnecting: 'Connection interrupted, reconnecting...',
  connectionDisconnected: 'Connection lost',
  connectionReconnectBtn: 'Reconnect',
  composingStatus: 'Composing…',
  closeLabel: 'Close',
  backLabel: 'Back',
  approveOnce: 'Allow Once',
  denyBtn: 'Not Now',
  citeToChat: 'Discuss in Chat',
  editAppInChatPrefix: 'Please help refine the app "',
  editAppBtn: 'Refine in Chat',
  pinToRibbon: 'Pin to Ribbon',
  moveToCollection: 'Unpin',
  watchTitle: 'Watch',
  watchCompletedTitle: 'Completed & archived',
  watchEmptyHint: 'Nothing active in Watch yet. Pick a focus area below to begin.',
  watchStarterHeading: 'What shall I keep watch on',
  watchStarterSeedPrefix: 'I would like you to help keep watch on ',
  watchStarterSeedGeneral: 'I would like you to help keep watch on: ',
  watchCategories: [
    { id: 'health', label: 'Health & Rest' },
    { id: 'reading', label: 'Reading & Growth' },
    { id: 'work', label: 'Projects & Craft' },
    { id: 'schedule', label: 'Schedule & Tracking' },
    { id: 'life', label: 'People & Life' },
    { id: 'finance', label: 'Finance & Lists' },
    { id: 'other', label: 'Something Else' },
  ],
  restoreDefaultAvatar: 'Restore Default Portrait',
  collectionTitle: 'Collection',
  collectionUpload: 'Upload',
  collectionDeviceFiles: 'Device Files',
  collectionTrashBtn: 'Trash',
  collectionTrashTitle: 'Trash',
  collectionTrashHint:
    'Items and apps moved here rest safely for 30 days before permanent removal.',
  collectionTrashEmpty: 'Trash is empty.',
  collectionRestoreBtn: 'Restore',
  collectionDeleteForeverBtn: 'Delete Forever',
  collectionEmptyTrashBtn: 'Empty Trash',
  collectionMovedToTrash: 'Moved to Trash for 30 days.',
  collectionUndoBtn: 'Undo',
  collectionTrashRestored: 'Restored to Collection.',
  searchPlaceholder: 'Search memories, letters, and Collection…',
  searchClaimsHeading: 'Remembered Facts',
  searchMessagesHeading: 'Past Conversations',
  searchLibraryHeading: 'Collection',
  searchBoardsHeading: 'Apps',
  searchGoalsHeading: 'Watch',
  searchWorkspaceHeading: 'Workspaces',
  searchFilesHeading: 'Device Files',
  searchNoResults: 'Nothing matched that search.',
  searchNoLibrary: 'No matching documents in Collection.',
  searchNoWorkspace: 'No matching files in Workspaces.',
  searchNoFiles: 'No matching device files.',
  searchEmptyHint: 'Type a keyword and press Enter to search.',
  searchShortcutHintMac: '⌘K opens Search · Esc closes',
  searchShortcutHintOther: 'Ctrl+K opens Search · Esc closes',
  searchClearLabel: 'Clear search',
  searchTypeImage: 'Image',
  searchTypeVideo: 'Video',
  searchTypeAudio: 'Audio',
  searchTypeSpreadsheet: 'Spreadsheet',
  searchTypeSlides: 'Slides',
  searchTypeApp: 'App',
  searchTypeDocument: 'Document',
  searchTypeFile: 'File',
  settingsNoMatchTitle: 'No matching settings',
  mcpEndpointPlaceholderHttp: 'Enter the tool service address',
  mcpEndpointPlaceholderStdio: 'Enter the isolated process command',
  backupSectionTitle: 'Selective Backup & Restore',
  backupSectionDesc:
    'Choose what to pack into a portable backup. Model keys and saved secrets stay out.',
  backupExportBtn: 'Export Backup',
  backupRestoreBtn: 'Restore from Backup',
  usageEmptyTitle: 'No activity recorded in this window yet.',
  usageNoTokenTitle: 'No token detail recorded for these calls.',
  surfaceLoadingLabel: 'Opening…',
  surfaceLoadingSlowHint: 'Taking longer than usual. You can try again or close this.',
  surfaceLoadFailed: 'This part could not open. Please reload.',
  surfaceLoadStaleFailed: 'The page was updated or your session expired. Reload to continue.',
  surfaceReloadBtn: 'Reload',
  surfaceRetryBtn: 'Try again',
  protocolAnthropicMessages: 'Anthropic Messages',
  protocolOpenAiResponses: 'OpenAI Responses',
  protocolGoogleGemini: 'Google Gemini',
  protocolOpenAiChat: 'OpenAI Chat',
  providerKindCompatible: 'Compatible provider',
  providerKindOpenAi: 'OpenAI',
  providerKindAnthropic: 'Anthropic',
  providerKindGoogle: 'Google Gemini',
  pricingNoteFallback: 'Pricing follows the official price list.',
  catalogPricingNotes: {},
  collectionSelectBtn: 'Select',
  collectionSelectDoneBtn: 'Done',
  collectionSelectAllBtn: 'Select all',
  collectionClearSelectionBtn: 'Clear selection',
  collectionSelectedPrefix: 'Selected',
  collectionBulkTrashBtn: 'Move to Trash',
  collectionBulkRestoreBtn: 'Restore',
  collectionBulkDeleteForeverBtn: 'Delete Forever',
  collectionBulkConfirmDeleteBtn: 'Confirm Delete',
  collectionBulkCancelBtn: 'Cancel',
  collectionBulkConfirmDeleteHint: 'Permanent deletion cannot be undone. Remove these items?',
  collectionBulkTrashDone: 'Moved selected items to Trash.',
  collectionBulkRestoreDone: 'Restored selected items.',
  collectionBulkDeleteDone: 'Permanently removed selected items.',
  collectionBulkFailed: 'That bulk action did not complete. Please try again.',
  collectionActionFailed: 'That action did not complete. Please try again.',
  ribbonAriaLabel: 'Workspace bookmark ribbon',
  companionSectionsAriaLabel: 'Companion sections',
  formatBold: 'Bold',
  formatItalic: 'Italic',
  formatHeading1: 'Heading 1',
  formatHeading2: 'Heading 2',
  formatHeading3: 'Heading 3',
  formatBulletList: 'Bullet list',
  formatNumberedList: 'Numbered list',
  formatQuote: 'Quote',
  formatCode: 'Code',
  previousImage: 'Previous image',
  nextImage: 'Next image',
  timeHour: 'Hour',
  timeMinute: 'Minute',
  timeNow: 'Now',
  numberDecrease: 'Decrease',
  numberIncrease: 'Increase',
  composerInputLabel: 'Message to Ailora',
  fieldTitleLabel: 'Title',
  fieldSubgoalTitleLabel: 'Sub-goal title',
  fieldRoutineTitleLabel: 'Daily routine title',
  fieldAnswerLabel: 'Your answer',
  fieldCustomOptionLabel: 'Custom option',
  fieldEditorLabel: 'Document content',
  fieldResetConfirmLabel: 'Type RESET to confirm reset',
  fieldBackupFileLabel: 'Choose backup file',
  cancelAction: 'Cancel',
  editAction: 'Edit',
  lightboxLabel: 'Image preview',
  searchErrorLabel: 'That search did not complete. Please try again.',
  confirmDeleteTitle: 'Delete this?',
  confirmDeleteBody: 'This cannot be undone. Continue?',
  confirmDeleteConfirm: 'Delete',
  confirmDeleteGoalTitle: 'Delete this Watch item?',
  confirmDeleteGoalNoRoutines:
    'No routines are linked. This cannot be undone; items saved in Collection are kept.',
  confirmDeleteGoalWithRoutines:
    'These linked routines will be deleted too; past runs and items saved in Collection are kept:',
  confirmDeleteGoalLoading: 'Checking linked routines…',
  confirmDeleteGoalLoadError: 'Could not check linked routines. Please try again.',
  goalRoutinesClosedNote:
    'Linked routines are closed with this Watch item and reopen when it is reopened.',
  goalRoutinesReopenedNote: 'Watch item reopened; previously active routines are back.',
  goalDeletedRoutinesNote:
    'Deleted the Watch item and its routines; past runs and items saved in Collection are kept.',
  goalRoutineClosedBadge: 'Closed with Watch item',
  confirmTrashTitle: 'Move to Trash?',
  confirmTrashBody: 'It will move to Trash and can be restored within 30 days.',
  unknownLabel: 'Not specified',
  detailLoadingLabel: 'Opening…',
  detailLoadError: 'That could not be opened. Please try again.',
  retryAction: 'Try again',
  sheetsTablistLabel: 'Sheet tabs',
  removeReasoningLevel: 'Remove reasoning level',
  composerPreviewLabel: 'Attachment preview',
  composerRemoveAttachment: 'Remove attachment',
  fileTreeLoading: 'Reading files…',
  presenceLabels: {
    idle: 'Quietly Present',
    listening: 'Listening Closely',
    thinking: 'Thinking Quietly',
    working: 'Working Quietly',
    wait: 'Awaiting Your Nod',
    quiet: 'Quiet',
    done: 'Done',
  },
  progressLabels: {
    working: 'Working Quietly',
    checking: 'Checking the Result',
    awaiting_user: 'Awaiting Your Nod',
    needs_attention: 'Needs Your Attention',
    idle: 'Quietly Present',
  },
  common: COMMON_EN,
  errors: ERRORS_EN,
  chat: CHAT_EN,
  collection: COLLECTION_EN,
  watch: WATCH_EN,
  footprint: FOOTPRINT_EN,
};

/** Chooses a localized server-provided label without an inline locale branch in UI modules. */
export function pickLocaleText(locale: LocaleCode, zh: string, en: string): string {
  return locale === 'en-US' ? en : zh;
}

export function pickLocaleList(
  locale: LocaleCode,
  zh: readonly string[],
  en: readonly string[],
): readonly string[] {
  return locale === 'en-US' ? en : zh;
}

export function getCopy(locale: LocaleCode): CopyBundle {
  return locale === 'en-US' ? EN : ZH;
}

export function formatDeskDate(iso: string, locale: LocaleCode, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: timeZone || undefined,
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

export function formatShortTime(iso: string, locale: LocaleCode, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: timeZone || undefined,
    }).format(new Date(iso));
  } catch {
    return iso.slice(11, 16);
  }
}

export function formatChapterDate(iso: string, locale: LocaleCode, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: timeZone || undefined,
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

export function formatCronHuman(cronExpr: string, locale: LocaleCode): string {
  const copy = getCopy(locale).common.cronFormat;
  const trimmed = cronExpr.trim();
  if (trimmed === '@once' || trimmed === 'once') {
    return copy.once;
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length < 5) return cronExpr;
  const [min = '*', hour = '*', dom = '*', , dow = '*'] = parts;
  const hh = hour.padStart(2, '0');
  const mm = min.padStart(2, '0');
  const time = `${hh}:${mm}`;
  if (dom === '*' && dow === '*') {
    return copy.dailyTemplate.replace('{time}', time);
  }
  if (dow !== '*' && dom === '*') {
    const weekday = copy.weekdayNames[dow] ?? copy.weekdayFallbackTemplate.replace('{dow}', dow);
    return copy.weeklyTemplate.replace('{weekday}', weekday).replace('{time}', time);
  }
  return copy.scheduledTemplate.replace('{time}', time);
}

export function formatCommitmentCadence(cronExpr: string, locale: LocaleCode): string {
  const copy = getCopy(locale).common.commitmentCadence;
  const trimmed = cronExpr.trim();
  if (trimmed === '@once' || trimmed === 'once') {
    return copy.once;
  }
  if (trimmed === '@hourly') {
    return copy.hourly;
  }
  if (trimmed === '@daily') {
    return copy.daily;
  }
  if (trimmed === '@weekly') {
    return copy.weekly;
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length < 5) return trimmed;
  const [min = '*', hour = '*', dom = '*', , dow = '*'] = parts;
  if (min.startsWith('*/')) {
    const step = min.slice(2);
    return copy.everyMinutesTemplate.replace('{step}', step);
  }
  if (hour.startsWith('*/')) {
    const step = hour.slice(2);
    return copy.everyHoursTemplate.replace('{step}', step);
  }
  if (dom === '*' && dow === '*') {
    return copy.daily;
  }
  if (dow !== '*' && dom === '*') {
    const weekday = copy.weekdayNames[dow] ?? copy.weekdayFallbackTemplate.replace('{dow}', dow);
    return copy.weekdayTemplate.replace('{weekday}', weekday);
  }
  return copy.scheduled;
}

export function formatCommitmentNextRun(
  nextRunAtIso: string,
  enabled: boolean,
  locale: LocaleCode,
  timeZone: string,
): string {
  const nextRunCopy = getCopy(locale).common.commitmentNextRun;
  if (!enabled) {
    return nextRunCopy.paused;
  }
  try {
    const tz = timeZone || undefined;
    const target = new Date(nextRunAtIso);
    if (Number.isNaN(target.getTime())) {
      return formatShortTime(nextRunAtIso, locale, timeZone);
    }
    const now = new Date();
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60_000);
    const keyFmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const timeStr = formatShortTime(nextRunAtIso, locale, timeZone);
    const targetKey = keyFmt.format(target);
    const todayKey = keyFmt.format(now);
    const tomorrowKey = keyFmt.format(tomorrow);
    if (targetKey === todayKey) {
      return nextRunCopy.todayTemplate.replace('{time}', timeStr);
    }
    if (targetKey === tomorrowKey) {
      return nextRunCopy.tomorrowTemplate.replace('{time}', timeStr);
    }
    const mdFmt = new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      month: 'short',
      day: 'numeric',
    });
    return `${mdFmt.format(target)} ${timeStr}`;
  } catch {
    return formatShortTime(nextRunAtIso, locale, timeZone);
  }
}

export function localizeApiProtocol(protocol: ApiProtocol, copy: CopyBundle): string {
  switch (protocol) {
    case 'anthropic_messages':
      return copy.protocolAnthropicMessages;
    case 'openai_responses':
      return copy.protocolOpenAiResponses;
    case 'google_genai':
      return copy.protocolGoogleGemini;
    default:
      return copy.protocolOpenAiChat;
  }
}

export function localizeProviderKind(kind: ProviderKind, copy: CopyBundle): string {
  if (kind === 'openai_compatible') return copy.providerKindCompatible;
  if (kind === 'openai') return copy.providerKindOpenAi;
  if (kind === 'anthropic') return copy.providerKindAnthropic;
  if (kind === 'google') return copy.providerKindGoogle;
  return kind;
}

export function localizeCatalogPricingNote(
  note: string,
  locale: LocaleCode,
  copy: CopyBundle,
): string {
  if (locale === 'en-US') return note;
  return copy.catalogPricingNotes[note.trim()] ?? copy.pricingNoteFallback;
}
