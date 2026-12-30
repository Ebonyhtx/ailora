/**
 * Shared shell/utility copy domain (App, companion panel/bar, active runs, composer, dialogs, downloads, capability labels).
 * ZH is the source of truth for keys; EN is typed as CommonCopy so missing or extra keys fail typecheck.
 */
export interface CommonCopy {
  readonly themeLabels: Readonly<Record<string, string>>;
  readonly downloadOriginalByKind: Readonly<Record<string, string>>;
  readonly downloadFormat: Readonly<Record<string, string>>;
  readonly downloadOriginalFilesName: string;
  readonly downloadAllOriginalZip: string;
  readonly downloadAllAsZipTemplate: string;
  readonly deskDocumentLabel: string;
  readonly deskDocumentLanguage: 'zh-CN' | 'en';
  readonly zipFilename: string;
  readonly justNow: string;
  readonly minutesShortTemplate: string;
  readonly hoursShortTemplate: string;
  readonly daysShortTemplate: string;
  readonly waitingLongOne: string;
  readonly waitingLongTemplate: string;
  readonly capabilityUseCases: Readonly<Record<string, string>>;
  readonly capabilityConnectors: Readonly<Record<string, string>>;
  readonly capabilityPayment: string;
  readonly capabilityDelete: string;
  readonly capabilityMessage: string;
  readonly capabilityBrowser: string;
  readonly capabilitySearch: string;
  readonly capabilityFetch: string;
  readonly capabilityMcp: string;
  readonly capabilitySandbox: string;
  readonly capabilityFallback: string;
  readonly runStatusLabels: Readonly<Record<string, string>>;
  readonly activeBoardInProgress: string;
  readonly activeWaitingForYou: string;
  readonly activeStoppedHere: string;
  readonly activeChangePending: string;
  readonly activeNoStepSummary: string;
  readonly activeStartedTemplate: string;
  readonly activeWaitingForYouElapsedTemplate: string;
  readonly activeMoreItemsTemplate: string;
  readonly activeExpiresInTemplate: string;
  readonly activeConfirmationIgnored: string;
  readonly activeConfirmationExpired: string;
  readonly attentionDismissLabel: string;
  readonly attentionDismissAria: string;
  readonly companionQuietDesk: string;
  readonly companionStepsDoneTemplate: string;
  readonly companionWaitingBadge: string;
  readonly companionReminders: string;
  readonly companionMarkAllRead: string;
  readonly companionReminderDismissAriaTemplate: string;
  readonly companionRequestsEmpty: string;
  readonly companionRequestWaitingTemplate: string;
  readonly companionPanelAriaLabel: string;
  readonly companionThreadAlertsTitle: string;
  readonly searchPlaceholderAlt1: string;
  readonly searchPlaceholderAlt2: string;
  readonly prevSourceLabel: string;
  readonly nextSourceLabel: string;
  readonly closeAriaLabel: string;
  readonly viewAttachmentTemplate: string;
  readonly searchNoClaims: string;
  readonly searchNoMessages: string;
  readonly uploadSeqSuffixTemplate: string;
  readonly uploadImageLabel: string;
  readonly uploadFileLabel: string;
  readonly uploadDateMonth: 'numeric' | 'short';
  readonly stoppedReply: string;
  readonly addedToCollectionTemplate: string;
  readonly watchStarterQuotedTemplate: string;
  readonly requestOpenFailed: string;
  readonly sideThreadClosed: string;
  readonly editAppInChatSuffix: string;
  readonly bulkFailedSuffixTemplate: string;
  readonly cronFormat: {
    readonly once: string;
    readonly dailyTemplate: string;
    readonly weeklyTemplate: string;
    readonly scheduledTemplate: string;
    readonly weekdayNames: Readonly<Record<string, string>>;
    readonly weekdayFallbackTemplate: string;
  };
  readonly commitmentCadence: {
    readonly once: string;
    readonly hourly: string;
    readonly daily: string;
    readonly weekly: string;
    readonly everyMinutesTemplate: string;
    readonly everyHoursTemplate: string;
    readonly scheduled: string;
    readonly weekdayTemplate: string;
    readonly weekdayNames: Readonly<Record<string, string>>;
    readonly weekdayFallbackTemplate: string;
  };
  readonly commitmentNextRun: {
    readonly paused: string;
    readonly todayTemplate: string;
    readonly tomorrowTemplate: string;
  };
  readonly errorBoundaryTitle: string;
  readonly errorBoundaryBody: string;
  readonly errorBoundaryReload: string;
  readonly voiceListeningShort: string;
  readonly voicePolishingShort: string;
  readonly voicePausedByManualEdit: string;
  readonly voiceHoldTooltip: string;
  readonly voiceCloudNotConfigured: string;
  readonly voiceCloudAuthFailed: string;
  readonly voiceCloudUnavailable: string;
}

export const COMMON_ZH: CommonCopy = {
  themeLabels: {
    'cotton-paper': '棉纸 · 暖灯',
    'celadon-mist': '青瓷 · 晴昼',
    'midnight-study': '夜读 · 炭纸',
    'ink-slate': '墨岩 · 深蓝',
    system: '跟随系统',
  },
  downloadOriginalByKind: {
    markdown: '下载 Markdown 文件',
    text: '下载文本文件',
    code: '下载源码文件',
    html: '下载 HTML 文件',
    pdf: '下载 PDF 文件',
    docx: '下载 Word 文档',
    pptx: '下载 PPT 文件',
    xlsx: '下载 Excel 文件',
    csv: '下载 CSV 文件',
    image: '下载图片文件',
    video: '下载视频文件',
    audio: '下载音频文件',
    other: '下载原文件',
  },
  downloadFormat: {
    markdown: '下载 Markdown 文件',
    html: '下载 HTML 文件',
    pdf: '下载 PDF 文件',
    csv: '下载 CSV 文件',
    original: '下载原文件',
  },
  downloadOriginalFilesName: '原文件',
  downloadAllOriginalZip: '打包下载原文件（ZIP）',
  downloadAllAsZipTemplate: '打包下载为 {name}（ZIP）',
  deskDocumentLabel: 'Ailora · 案头文档',
  deskDocumentLanguage: 'zh-CN',
  zipFilename: 'Ailora 交付成果.zip',
  justNow: '刚刚',
  minutesShortTemplate: '{n} 分钟',
  hoursShortTemplate: '{n} 小时',
  daysShortTemplate: '{n} 天',
  waitingLongOne: '已等待 1 天',
  waitingLongTemplate: '已等待 {days} 天',
  capabilityUseCases: {
    worker_web_fetch: '读取网页',
    worker_web_search: '网页搜索',
    interaction_web_read: '读取网页',
    worker_shell_exec: '运行任务命令',
    worker_shell_job: '后台任务命令',
    worker_package_install: '安装项目依赖',
    worker_test_run: '运行项目测试',
    worker_build_run: '构建项目',
    worker_acceptance_check: '项目自检',
    worker_external_agent: '外部助手',
    worker_mcp_call: '调用外部工具',
    browser_action: '浏览器操作',
    browser_payment: '网页支付',
    mcp_tool_call: '调用外部工具',
  },
  capabilityConnectors: {
    http: '访问网页',
    browser: '浏览器操作',
    sandbox: '运行任务命令',
    mcp: '调用外部工具',
    email: '邮件',
    search: '网页搜索',
    github: 'GitHub',
  },
  capabilityPayment: '付款',
  capabilityDelete: '删除内容',
  capabilityMessage: '对外发送',
  capabilityBrowser: '浏览器操作',
  capabilitySearch: '网页搜索',
  capabilityFetch: '读取网页',
  capabilityMcp: '调用外部工具',
  capabilitySandbox: '运行任务命令',
  capabilityFallback: '外部操作',
  runStatusLabels: {
    awaiting_user: '等待中',
    awaiting_approval: '等待中',
    paused: '已暂停',
    interrupted: '已中断',
    failed: '没做成',
    running: '正在做',
    queued: '排队中',
  },
  activeBoardInProgress: '进行中',
  activeWaitingForYou: '等你确认',
  activeStoppedHere: '上次停在这里',
  activeChangePending: '变更待确认',
  activeNoStepSummary: '还在准备第一步。',
  activeStartedTemplate: '已开始 {elapsed}',
  activeWaitingForYouElapsedTemplate: '已等你 {elapsed}',
  activeMoreItemsTemplate: ' · 共 {count} 项',
  activeExpiresInTemplate: '即将过期 {time}',
  activeConfirmationIgnored: '确认已忽略',
  activeConfirmationExpired: '确认已过期',
  attentionDismissLabel: '知道了',
  attentionDismissAria: '知道了：消掉「需要你看一下」提示',
  companionQuietDesk: '眼下清净，暂无足迹记录',
  companionStepsDoneTemplate: '已办 {done}/{total} 步',
  companionWaitingBadge: '等确认',
  companionReminders: '提醒',
  companionMarkAllRead: '全部已读',
  companionReminderDismissAriaTemplate: '知道了：划掉提醒「{title}」',
  companionRequestsEmpty: '案头清净，没有待你过目的请示',
  companionRequestWaitingTemplate: '已等 {elapsed}',
  companionPanelAriaLabel: 'Companion Panel',
  companionThreadAlertsTitle: '其他对话新消息',
  searchPlaceholderAlt1: '搜索「素笺三篇」或最近写的代码…',
  searchPlaceholderAlt2: '找找之前的约定、关注或笔记…',
  prevSourceLabel: '上一条出处',
  nextSourceLabel: '下一条出处',
  closeAriaLabel: '关闭',
  viewAttachmentTemplate: '查看 {title}',
  searchNoClaims: '没有找到相关的记忆片段',
  searchNoMessages: '没有翻到匹配的对话',
  uploadSeqSuffixTemplate: '（{seq}）',
  uploadImageLabel: '图片',
  uploadFileLabel: '文件',
  uploadDateMonth: 'short',
  stoppedReply: '已停下当前回复。',
  addedToCollectionTemplate: '已收进收藏：{title}',
  watchStarterQuotedTemplate: '「{label}」：',
  requestOpenFailed: '这张请示暂时翻不出来。',
  sideThreadClosed: '这条支线已收起，原消息已不在桌面上',
  editAppInChatSuffix: '」修改一下：',
  bulkFailedSuffixTemplate: '（{failed} 项未完成）',
  cronFormat: {
    once: '一次',
    dailyTemplate: '每日 {time}',
    weeklyTemplate: '每{weekday} {time}',
    scheduledTemplate: '定时 {time}',
    weekdayNames: {
      '0': '周日',
      '1': '周一',
      '2': '周二',
      '3': '周三',
      '4': '周四',
      '5': '周五',
      '6': '周六',
      '7': '周日',
    },
    weekdayFallbackTemplate: '周{dow}',
  },
  commitmentCadence: {
    once: '仅一次',
    hourly: '每小时',
    daily: '每日',
    weekly: '每周一',
    everyMinutesTemplate: '每 {step} 分钟',
    everyHoursTemplate: '每 {step} 小时',
    scheduled: '按期',
    weekdayTemplate: '每{weekday}',
    weekdayNames: {
      '0': '周日',
      '1': '周一',
      '2': '周二',
      '3': '周三',
      '4': '周四',
      '5': '周五',
      '6': '周六',
      '7': '周日',
    },
    weekdayFallbackTemplate: '周{dow}',
  },
  commitmentNextRun: {
    paused: '已暂停',
    todayTemplate: '今天 {time}',
    tomorrowTemplate: '明天 {time}',
  },
  errorBoundaryTitle: '页面暂时遇到一点状况',
  errorBoundaryBody: '你的对话和记录都安全保留在本机，刷新一下即可恢复。',
  errorBoundaryReload: '重新加载',
  voiceListeningShort: '听写中',
  voicePolishingShort: '润色中…',
  voicePausedByManualEdit: '已手动编辑，语音暂挂',
  voiceHoldTooltip: '按住说话',
  voiceCloudNotConfigured: '云端语音密钥尚未配置，请先到「设置 → 模型」填写并保存。',
  voiceCloudAuthFailed: '云端语音鉴权未通过，请到「设置 → 模型」核对密钥与应用信息。',
  voiceCloudUnavailable: '云端语音服务暂时不可用，请稍后重试或在「设置 → 模型」切回本地语音。',
};

export const COMMON_EN: CommonCopy = {
  themeLabels: {
    'cotton-paper': 'Cotton Paper',
    'celadon-mist': 'Celadon Mist',
    'midnight-study': 'Midnight Study',
    'ink-slate': 'Ink Slate',
    system: 'System',
  },
  downloadOriginalByKind: {
    markdown: 'Download Markdown',
    text: 'Download text file',
    code: 'Download source file',
    html: 'Download HTML',
    pdf: 'Download PDF',
    docx: 'Download Word document',
    pptx: 'Download PPT',
    xlsx: 'Download Excel',
    csv: 'Download CSV',
    image: 'Download image',
    video: 'Download video',
    audio: 'Download audio',
    other: 'Download original file',
  },
  downloadFormat: {
    markdown: 'Download Markdown',
    html: 'Download HTML',
    pdf: 'Download PDF',
    csv: 'Download CSV',
    original: 'Download original file',
  },
  downloadOriginalFilesName: 'original files',
  downloadAllOriginalZip: 'Download all as original files (ZIP)',
  downloadAllAsZipTemplate: 'Download all as {name} (ZIP)',
  deskDocumentLabel: 'Ailora · Desk document',
  deskDocumentLanguage: 'en',
  zipFilename: 'ailora-deliverables.zip',
  justNow: 'just now',
  minutesShortTemplate: '{n}m',
  hoursShortTemplate: '{n}h',
  daysShortTemplate: '{n}d',
  waitingLongOne: 'Waiting 1 day',
  waitingLongTemplate: 'Waiting {days} days',
  capabilityUseCases: {
    worker_web_fetch: 'Web reading',
    worker_web_search: 'Web search',
    interaction_web_read: 'Web reading',
    worker_shell_exec: 'Task commands',
    worker_shell_job: 'Background task commands',
    worker_package_install: 'Install dependencies',
    worker_test_run: 'Run project tests',
    worker_build_run: 'Build project',
    worker_acceptance_check: 'Project checks',
    worker_external_agent: 'External assistant',
    worker_mcp_call: 'External tool call',
    browser_action: 'Browser action',
    browser_payment: 'Browser payment',
    mcp_tool_call: 'External tool call',
  },
  capabilityConnectors: {
    http: 'Web access',
    browser: 'Browser action',
    sandbox: 'Task commands',
    mcp: 'External tool',
    email: 'Email',
    search: 'Web search',
    github: 'GitHub',
  },
  capabilityPayment: 'Payment',
  capabilityDelete: 'Delete',
  capabilityMessage: 'Sending a message',
  capabilityBrowser: 'Browser action',
  capabilitySearch: 'Web search',
  capabilityFetch: 'Reading a webpage',
  capabilityMcp: 'External tool',
  capabilitySandbox: 'Running a task command',
  capabilityFallback: 'External action',
  runStatusLabels: {
    awaiting_user: 'Waiting',
    awaiting_approval: 'Waiting',
    paused: 'Paused',
    interrupted: 'Interrupted',
    failed: 'Needs a look',
    running: 'Working',
    queued: 'Queued',
  },
  activeBoardInProgress: 'In progress',
  activeWaitingForYou: 'Waiting for you',
  activeStoppedHere: 'Last stopped here',
  activeChangePending: 'Change pending',
  activeNoStepSummary: 'No step summary yet.',
  activeStartedTemplate: 'started {elapsed} ago',
  activeWaitingForYouElapsedTemplate: 'waiting for you {elapsed}',
  activeMoreItemsTemplate: ' · {count} items',
  activeExpiresInTemplate: 'expires in {time}',
  activeConfirmationIgnored: 'confirmation ignored',
  activeConfirmationExpired: 'confirmation expired',
  attentionDismissLabel: 'Got it',
  attentionDismissAria: 'Got it: dismiss the needs-attention prompt',
  companionQuietDesk: 'Quiet desk — nothing recorded yet.',
  companionStepsDoneTemplate: '{done}/{total} steps done',
  companionWaitingBadge: 'Waiting',
  companionReminders: 'Reminders',
  companionMarkAllRead: 'Mark all read',
  companionReminderDismissAriaTemplate: 'Got it: dismiss reminder "{title}"',
  companionRequestsEmpty: 'All quiet — nothing awaits your word.',
  companionRequestWaitingTemplate: 'waiting {elapsed}',
  companionPanelAriaLabel: 'Companion Panel',
  companionThreadAlertsTitle: 'Unread in other threads',
  searchPlaceholderAlt1: 'Search “Sujian” or recent code…',
  searchPlaceholderAlt2: 'Find past commitments, goals, or notes…',
  prevSourceLabel: 'Previous source',
  nextSourceLabel: 'Next source',
  closeAriaLabel: 'Close',
  viewAttachmentTemplate: 'View {title}',
  searchNoClaims: 'No matching memories yet.',
  searchNoMessages: 'No matching messages found.',
  uploadSeqSuffixTemplate: ' ({seq})',
  uploadImageLabel: 'Image',
  uploadFileLabel: 'File',
  uploadDateMonth: 'short',
  stoppedReply: 'Stopped the current reply.',
  addedToCollectionTemplate: 'Added: {title}',
  watchStarterQuotedTemplate: '"{label}": ',
  requestOpenFailed: 'That request could not be opened.',
  sideThreadClosed: 'That side thread has already been closed.',
  editAppInChatSuffix: '": ',
  bulkFailedSuffixTemplate: ' ({failed} failed)',
  cronFormat: {
    once: 'Once',
    dailyTemplate: 'Daily {time}',
    weeklyTemplate: 'Weekly {time}',
    scheduledTemplate: 'Scheduled {time}',
    weekdayNames: {
      '0': 'Sun',
      '1': 'Mon',
      '2': 'Tue',
      '3': 'Wed',
      '4': 'Thu',
      '5': 'Fri',
      '6': 'Sat',
      '7': 'Sun',
    },
    weekdayFallbackTemplate: '{dow}',
  },
  commitmentCadence: {
    once: 'Once',
    hourly: 'Every hour',
    daily: 'Daily',
    weekly: 'Every Mon',
    everyMinutesTemplate: 'Every {step}m',
    everyHoursTemplate: 'Every {step}h',
    scheduled: 'Scheduled',
    weekdayTemplate: 'Every {weekday}',
    weekdayNames: {
      '0': 'Sun',
      '1': 'Mon',
      '2': 'Tue',
      '3': 'Wed',
      '4': 'Thu',
      '5': 'Fri',
      '6': 'Sat',
      '7': 'Sun',
    },
    weekdayFallbackTemplate: '{dow}',
  },
  commitmentNextRun: {
    paused: 'Paused',
    todayTemplate: 'Today {time}',
    tomorrowTemplate: 'Tomorrow {time}',
  },
  errorBoundaryTitle: 'Something went wrong on this page',
  errorBoundaryBody: 'Your conversation and records are safely saved. Reload to continue.',
  errorBoundaryReload: 'Reload',
  voiceListeningShort: 'Listening',
  voicePolishingShort: 'Polishing...',
  voicePausedByManualEdit: 'Manual edit active, dictation paused',
  voiceHoldTooltip: 'Hold to speak',
  voiceCloudNotConfigured:
    'Cloud speech credentials are not configured yet. Add them in Settings -> Models.',
  voiceCloudAuthFailed:
    'Cloud speech authentication failed. Check your credentials in Settings -> Models.',
  voiceCloudUnavailable:
    'The cloud speech service is temporarily unavailable. Retry shortly or switch back to local voice in Settings -> Models.',
};
