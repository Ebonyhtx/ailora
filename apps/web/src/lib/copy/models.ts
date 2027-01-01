/**
 * Settings model/usage/memory-rhythm copy domain.
 * ZH is the source of truth for keys; EN is typed as ModelsCopy so missing or extra keys fail typecheck.
 */
export interface ModelsCopy {
  // Model providers section
  readonly providersHeading: string;
  readonly configLoadErrorTitle: string;
  readonly configLoadErrorDesc: string;
  readonly saving: string;
  readonly saved: string;
  readonly providersDescription: string;
  readonly addProvider: string;
  readonly emptyProvidersTitle: string;
  readonly emptyProvidersDesc: string;
  readonly choosePreset: string;
  readonly addCustomProvider: string;
  readonly customProviderName: string;
  readonly providerStatusDisabled: string;
  readonly providerStatusKeySaved: string;
  readonly providerStatusNeedsKey: string;
  readonly providerNameAria: string;
  readonly enableProviderAria: string;
  readonly deleteProviderAria: string;
  readonly apiProtocol: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly apiKeyPlaceholder: string;
  readonly sealKey: string;
  readonly keySealedNote: string;
  readonly replaceKey: string;
  readonly modelsLabel: string;
  readonly testProvider: string;
  readonly testOk: string;
  readonly testConnected: string;
  readonly test: string;
  readonly addModel: string;
  readonly emptyModelsHint: string;
  readonly priceCustom: string;
  readonly priceOfficial: string;
  readonly priceLocalFree: string;
  readonly priceUnknown: string;
  readonly capabilityImage: string;
  readonly capabilityVideo: string;
  readonly capabilityAudio: string;
  readonly capabilityPdf: string;
  readonly capabilityThinking: string;
  readonly toggleModelAriaPrefix: string;
  readonly editModelAria: string;
  readonly removeModelAria: string;
  readonly tierSectionTitle: string;
  readonly tierSectionDesc: string;
  readonly tierMainTitle: string;
  readonly tierMainDesc: string;
  readonly tierMainEmpty: string;
  readonly tierSubagentTitle: string;
  readonly tierSubagentDesc: string;
  readonly tierSubagentFollowMain: string;
  readonly thinkingIntensitySuffix: string;
  readonly reasoningDefaultModel: string;
  readonly reasoningFollowMain: string;
  readonly reasoningFollowInherited: string;
  readonly standardOutput: string;
  readonly subagentTemplateDisclosureTitle: string;
  readonly subagentTemplateDisclosureDesc: string;
  readonly subagentTemplateCustomizedTemplate: string;
  readonly subagentTemplateFollowParent: string;
  readonly subagentTemplates: Readonly<{
    readonly research: { readonly label: string; readonly desc: string };
    readonly worker: { readonly label: string; readonly desc: string };
    readonly browser: { readonly label: string; readonly desc: string };
    readonly email: { readonly label: string; readonly desc: string };
  }>;

  // Protocol choices and provider template groups
  readonly protocolOptionOpenAiChat: string;
  readonly protocolOptionOpenAiResponses: string;
  readonly protocolOptionAnthropicMessages: string;
  readonly protocolOptionGoogleGemini: string;
  readonly templateGroupOfficial: string;
  readonly templateGroupCloud: string;
  readonly templateGroupRelay: string;
  readonly templateGroupLocal: string;

  // Reasoning effort labels
  readonly reasoningOffPrefix: string;
  readonly reasoningMinimal: string;
  readonly reasoningLow: string;
  readonly reasoningMedium: string;
  readonly reasoningHigh: string;
  readonly reasoningXhigh: string;
  readonly reasoningMax: string;
  readonly reasoningEnabled: string;

  // Model edit modal
  readonly reasoningLevelsCountPrefix: string;
  readonly reasoningLevelsCountSuffix: string;
  readonly advancedSummaryFallback: string;
  readonly editModalTitleEdit: string;
  readonly editModalTitleAdd: string;
  readonly close: string;
  readonly sectionBasicsEyebrow: string;
  readonly sectionBasicsTitle: string;
  readonly smartConfig: string;
  readonly statusMatchedSmart: string;
  readonly statusMatchedManual: string;
  readonly statusUnmatchedSmart: string;
  readonly statusUnmatchedManual: string;
  readonly modelId: string;
  readonly modelIdSuggestions: string;
  readonly modelIdHint: string;
  readonly contextWindow: string;
  readonly maxOutputTokens: string;
  readonly advancedConfiguration: string;
  readonly inputModalities: string;
  readonly textModality: string;
  readonly capabilities: string;
  readonly structuredOutput: string;
  readonly nativeWebSearch: string;
  readonly midConversationSystem: string;
  readonly reasoningLevels: string;
  readonly reasoningDefaultPrefix: string;
  readonly noReasoningLevels: string;
  readonly addReasoningLevel: string;
  readonly reasoningParamMapping: string;
  readonly resetForm: string;

  // Pricing fields
  readonly pricingTitle: string;
  readonly pricingEyebrow: string;
  readonly pricingUnit: string;
  readonly pricingBadgeCustomOverride: string;
  readonly pricingBadgeAwaitingModelId: string;
  readonly pricingBadgeLocalFree: string;
  readonly pricingBadgeOfficialReference: string;
  readonly pricingBadgeNotCatalogued: string;
  readonly priceMetricInput: string;
  readonly priceMetricOutput: string;
  readonly priceMetricCacheRead: string;
  readonly priceMetricCacheWrite: string;
  readonly pricingStaleSuffix: string;
  readonly pricingNoteEnterModelId: string;
  readonly pricingNoteLocalFree: string;
  readonly pricingNoteNotCatalogued: string;
  readonly customRates: string;
  readonly pricingHintFollowOfficial: string;
  readonly pricingHintKeepUnpriced: string;
  readonly customInputPriceAria: string;
  readonly customOutputPriceAria: string;
  readonly customCacheReadPriceAria: string;
  readonly customCacheWritePriceAria: string;
  readonly pricingNoteOverridePriced: string;
  readonly pricingNoteOverrideUnpriced: string;
  readonly pricePerMillionUnit: string;

  // Model provider picker
  readonly pickerAria: string;
  readonly pickerHeading: string;
  readonly pickerSearchPlaceholder: string;
  readonly pickerSearchAria: string;
  readonly pickerCustomDesc: string;
  readonly pickerCustomModelFallback: string;

  // Context status (read-only)
  readonly contextStatusEyebrow: string;
  readonly contextStatusTitle: string;
  readonly contextStatusDesc: string;
  readonly contextStatusLevel: string;
  readonly contextStatusLevels: {
    readonly relaxed: string;
    readonly normal: string;
    readonly crowded: string;
  };
  readonly contextStatusThreadMain: string;
  readonly contextStatusThreadBranch: string;
  readonly contextStatusRefreshAria: string;
  readonly contextStatusUsageTemplate: string;
  readonly contextStatusHighWaterHintTemplate: string;
  readonly contextStatusBarAriaTemplate: string;
  readonly contextStatusParts: {
    readonly system: string;
    readonly tools: string;
    readonly memory: string;
    readonly history: string;
    readonly attachments: string;
    readonly remaining: string;
  };
  readonly contextStatusLastCompacted: string;
  readonly contextStatusNever: string;
  readonly contextStatusEpisodes: string;
  readonly contextStatusPinned: string;
  readonly contextStatusUnavailable: string;
  readonly contextStatusLoading: string;

  // Memory rhythm section
  readonly familiarOnTitle: string;
  readonly familiarOnBody: string;
  readonly familiarOnConfirm: string;
  readonly familiarOffTitle: string;
  readonly familiarOffBody: string;
  readonly familiarOffConfirm: string;
  readonly memoryPauseOnTitle: string;
  readonly memoryPauseOnBody: string;
  readonly memoryPauseOnConfirm: string;
  readonly memoryResumeTitle: string;
  readonly memoryResumeBody: string;
  readonly memoryResumeConfirm: string;
  readonly memoryCardEyebrow: string;
  readonly memoryCardTitle: string;
  readonly familiarRowTitle: string;
  readonly familiarRowDesc: string;
  readonly familiarSwitchAria: string;
  readonly memoryPauseRowDesc: string;
  readonly proactiveCardEyebrow: string;
  readonly proactiveCardTitle: string;
  readonly proactiveRemindersTitle: string;
  readonly proactiveRemindersDesc: string;
  readonly proactiveOnTitle: string;
  readonly proactiveOnBody: string;
  readonly proactiveOnConfirm: string;
  readonly proactiveOffTitle: string;
  readonly proactiveOffBody: string;
  readonly proactiveOffConfirm: string;
  readonly heartbeatOnTitle: string;
  readonly heartbeatOnBody: string;
  readonly heartbeatOnConfirm: string;
  readonly heartbeatOffTitle: string;
  readonly heartbeatOffBody: string;
  readonly heartbeatOffConfirm: string;

  // Usage section
  readonly usageTitle: string;
  readonly usageUpdatedPrefix: string;
  readonly usageRangeAria: string;
  readonly usageRangeToday: string;
  readonly usageRange7d: string;
  readonly usageRange30d: string;
  readonly usageRangeAll: string;
  readonly usageMetricTurns: string;
  readonly usageMetricTokens: string;
  readonly usageMetricCache: string;
  readonly usageMetricCost: string;
  readonly usageModeTokens: string;
  readonly usageModeCost: string;
  readonly usageModeCalls: string;
  readonly usageTenThousandSuffix: string;
  readonly usageUnpricedCallsSingular: string;
  readonly usageUnpricedCallsPlural: string;
  readonly usageDailyTrend: string;
  readonly usageSeriesAria: string;
  readonly usageSeriesInput: string;
  readonly usageSeriesOutput: string;
  readonly usageSeriesCache: string;
  readonly usageChartTokensBaseAria: string;
  readonly usageChartTokensAria: string;
  readonly usageChartCostAria: string;
  readonly usageChartCallsAria: string;
  readonly usageShowDataTable: string;
  readonly usageHideDataTable: string;
  readonly usageDataTableAria: string;
  readonly usageTableDate: string;
  readonly usageTableInput: string;
  readonly usageTableOutput: string;
  readonly usageTableCache: string;
  readonly usageTableCalls: string;
  readonly usageTableCost: string;
  readonly usageChartKeyboardHint: string;
  readonly usageTooltipCache: string;
  readonly usageTooltipEstimate: string;
  readonly usageBreakdownTitle: string;
  readonly usageLayerMain: string;
  readonly usageLayerWorker: string;
  readonly usageLayerHistorical: string;
  readonly usageLayerSteward: string;
  readonly usageCallsSuffix: string;
  readonly usageByModel: string;
  readonly usagePriceNotListed: string;
  readonly usageFootnote: string;

  // Local voice input card (inside Models tab)
  readonly voiceTitle: string;
  readonly voiceDesc: string;
  readonly voiceStatusReady: string;
  readonly voiceStatusRunning: string;
  readonly voiceStatusDownloading: string;
  readonly voiceStatusModelsMissing: string;
  readonly voiceStatusRuntimeMissing: string;
  readonly voiceStatusDisabled: string;
  readonly voiceStatusError: string;
  readonly voiceStatusCloudUnconfigured: string;
  readonly voiceProviderLabel: string;
  readonly voiceProviderLocal: string;
  readonly voiceProviderVolcengine: string;
  readonly voiceProviderDashscope: string;
  readonly voiceCloudMissingKeyNotice: string;
  readonly voiceCloudMissingKeyNoticeExpanded: string;
  readonly voiceCloudOpenConfigBtn: string;
  readonly voiceCloudPrivacyNote: string;
  readonly voiceCloudSectionTitle: string;
  readonly voiceVolcAppIdLabel: string;
  readonly voiceVolcAppIdPlaceholder: string;
  readonly voiceVolcResourceIdLabel: string;
  readonly voiceVolcResourceIdPlaceholder: string;
  readonly voiceVolcTokenLabel: string;
  readonly voiceVolcTokenPlaceholder: string;
  readonly voiceDashModelLabel: string;
  readonly voiceDashModelQwen3: string;
  readonly voiceDashModelFunAsr: string;
  readonly voiceDashWorkspaceLabel: string;
  readonly voiceDashWorkspacePlaceholder: string;
  readonly voiceDashApiKeyLabel: string;
  readonly voiceDashApiKeyPlaceholder: string;
  readonly voiceSecretConfiguredPlaceholder: string;
  readonly voiceSecretConfiguredBadge: string;
  readonly voiceSaveCloudBtn: string;
  readonly voiceClearCloudSecretBtn: string;
  readonly voiceInputModeLabel: string;
  readonly voiceInputModeToggle: string;
  readonly voiceInputModeHold: string;
  readonly voiceEnableLabel: string;
  readonly voiceEnableDesc: string;
  readonly voiceMirrorLabel: string;
  readonly voiceMirrorModelscope: string;
  readonly voiceMirrorHuggingface: string;
  readonly voiceDownloadBtn: string;
  readonly voiceRedownloadBtn: string;
  readonly voiceCancelDownloadBtn: string;
  readonly voiceDownloadProgressTemplate: string;
  readonly voiceBundleInstalled: string;
  readonly voiceBundleMissing: string;
  readonly voiceBundleRoleVad: string;
  readonly voiceBundleRoleDraft: string;
  readonly voiceBundleRoleFinal: string;
  readonly voiceBundleSizeTemplate: string;
  readonly voicePostCorrectLabel: string;
  readonly voicePostCorrectDesc: string;
  readonly voiceIdleUnloadLabel: string;
  readonly voiceIdleUnloadDesc: string;
  readonly voiceIdleMinutesTemplate: string;
  readonly voiceUnloadNowBtn: string;
  readonly voiceHotwordsLabel: string;
  readonly voiceHotwordsDesc: string;
  readonly voiceHotwordsPlaceholder: string;
  readonly voiceSaveHotwordsBtn: string;
  readonly voiceAutoContextHotwordsLabel: string;
  readonly voiceAutoContextHotwordsDesc: string;
  readonly voiceBuiltinHotwordsLabel: string;
  readonly voiceBuiltinHotwordsDescTemplate: string;
  readonly voiceHotwordsRequiresPolishNote: string;
  readonly voiceSavedToast: string;
  readonly voiceDownloadStartedToast: string;
  readonly voiceDownloadCancelledToast: string;
  readonly voiceUnloadedToast: string;
  readonly voiceRuntimeHelp: string;
  readonly voiceRuntimeMissingPython: string;
  readonly voiceRuntimeMissingSherpa: string;
  readonly voiceAdvancedLabel: string;
  readonly voiceModelsReadySummary: (count: number) => string;
}

export const MODELS_ZH: ModelsCopy = {
  // Model providers section
  providersHeading: '模型提供方与密钥',
  configLoadErrorTitle: '模型配置暂时无法读取',
  configLoadErrorDesc:
    '保存的模型配置已损坏，未能载入。你可以从备份恢复，或重新添加提供方并保存，以覆盖损坏的配置。',
  saving: '保存中…',
  saved: '已自动保存',
  providersDescription:
    '改动自动保存；填好密钥与模型名后，规格、思考方式与官方参考价会自动匹配，点开模型可改自定义价格。',
  addProvider: '添加提供方',
  emptyProvidersTitle: '还没有配置模型提供商',
  emptyProvidersDesc:
    '挑一个常用官方或云平台，或直接添加自定义提供商，填入密钥就能开启对话与创作。',
  choosePreset: '挑选常用平台',
  addCustomProvider: '添加自定义提供商',
  customProviderName: '自定义提供商',
  providerStatusDisabled: '已停用',
  providerStatusKeySaved: '密钥已保存',
  providerStatusNeedsKey: '待填密钥',
  providerNameAria: '提供商名称',
  enableProviderAria: '启用提供商',
  deleteProviderAria: '删除提供商',
  apiProtocol: '接口协议',
  baseUrl: '接口地址 (Base URL)',
  apiKey: 'API Key',
  apiKeyPlaceholder: '粘贴 API Key（保存后加密封存，不再显示明文）',
  sealKey: '存入密钥',
  keySealedNote: '已加密保存（不可查看明文）',
  replaceKey: '更换密钥',
  modelsLabel: '已配模型',
  testProvider: '测试连通',
  testOk: '连通正常',
  testConnected: '连通正常',
  test: '测试连通',
  addModel: '添加模型',
  emptyModelsHint: '点击右上方“添加模型”，填入模型 ID 即可自动匹配规格。',
  priceCustom: '自定义',
  priceOfficial: '官方参考',
  priceLocalFree: '本地运行 · 免费',
  priceUnknown: '暂未收录参考价',
  capabilityImage: '图片',
  capabilityVideo: '视频',
  capabilityAudio: '音频',
  capabilityPdf: 'PDF',
  capabilityThinking: '思考',
  toggleModelAriaPrefix: '开关 ',
  editModelAria: '编辑模型',
  removeModelAria: '删除模型',
  tierSectionTitle: '主智能体与子智能体模型',
  tierSectionDesc:
    '分别设定主智能体与子智能体的模型和思考强度；后台记忆整理与巡视默认跟随主智能体。',
  tierMainTitle: '主智能体',
  tierMainDesc: '平时主对话、工具协同，以及后台记忆整理与日常巡视',
  tierMainEmpty: '自动挑选',
  tierSubagentTitle: '子智能体',
  tierSubagentDesc: '后台并行调研、工程执行、网页浏览与邮件任务；默认跟随主智能体',
  tierSubagentFollowMain: '跟随主智能体',
  thinkingIntensitySuffix: '思考强度',
  reasoningDefaultModel: '跟随模型默认',
  reasoningFollowMain: '跟随主智能体',
  reasoningFollowInherited: '跟随上级设置',
  standardOutput: '常规直出',
  subagentTemplateDisclosureTitle: '按子智能体类型微调（可选）',
  subagentTemplateDisclosureDesc: '未单独指定的类型会自动继承上方子智能体（或主智能体）设置。',
  subagentTemplateCustomizedTemplate: '已单独指定 {count} 项',
  subagentTemplateFollowParent: '跟随子智能体默认',
  subagentTemplates: {
    research: { label: '调研', desc: '只读资料检索与网页查证' },
    worker: { label: '工程执行', desc: '代码编写、命令运行与交付物生成' },
    browser: { label: '网页浏览', desc: '云端或本机浏览器页面操作' },
    email: { label: '邮件收发', desc: '撰写与发送外发邮件' },
  },

  // Protocol choices and provider template groups
  protocolOptionOpenAiChat: 'OpenAI Chat 接口 (/v1/chat/completions)',
  protocolOptionOpenAiResponses: 'OpenAI Responses 官方接口 (/v1/responses)',
  protocolOptionAnthropicMessages: 'Anthropic Messages 接口 (/v1/messages)',
  protocolOptionGoogleGemini: 'Google Gemini 原生接口',
  templateGroupOfficial: '官方直连',
  templateGroupCloud: '主流云平台',
  templateGroupRelay: '聚合平台',
  templateGroupLocal: '本地运行',

  // Reasoning effort labels
  reasoningOffPrefix: '关闭思考 (',
  reasoningMinimal: '极简 (minimal)',
  reasoningLow: '轻度 (low)',
  reasoningMedium: '适中 (medium)',
  reasoningHigh: '深度 (high)',
  reasoningXhigh: '极高 (xhigh)',
  reasoningMax: '极致 (max)',
  reasoningEnabled: '开启思考 (enabled)',

  // Model edit modal
  reasoningLevelsCountPrefix: '推理 ',
  reasoningLevelsCountSuffix: ' 档',
  advancedSummaryFallback: '输入类型、模型能力与推理参数',
  editModalTitleEdit: '编辑模型配置',
  editModalTitleAdd: '添加模型配置',
  close: '关闭',
  sectionBasicsEyebrow: '基础',
  sectionBasicsTitle: '模型与上下文',
  smartConfig: '智能配置',
  statusMatchedSmart: '已识别推荐规格 · 已自动补全参数',
  statusMatchedManual: '已识别推荐规格 · 已保留手动调整',
  statusUnmatchedSmart: '未收录该型号 · 使用通用默认规格，可在下方自由调整',
  statusUnmatchedManual: '未收录该型号 · 已保留手动设置，可点重置表单恢复默认',
  modelId: '模型 ID',
  modelIdSuggestions: '模型 ID 建议',
  modelIdHint: '输入片段可筛出少量匹配，也可以直接填写任意模型 ID。',
  contextWindow: '上下文窗口',
  maxOutputTokens: '最大输出 Token',
  advancedConfiguration: '高级配置',
  inputModalities: '输入类型',
  textModality: '文本',
  capabilities: '模型能力',
  structuredOutput: '结构化输出',
  nativeWebSearch: '原生联网搜索',
  midConversationSystem: '对话中系统消息',
  reasoningLevels: '推理等级（从低到高）',
  reasoningDefaultPrefix: '默认选中：',
  noReasoningLevels: '无独立推理档位（常规模型）',
  addReasoningLevel: '添加推理等级',
  reasoningParamMapping: '推理参数映射',
  resetForm: '重置表单',

  // Pricing fields
  pricingTitle: '价格估算',
  pricingEyebrow: '计费',
  pricingUnit: 'USD / 1M tokens',
  pricingBadgeCustomOverride: '自定义覆盖',
  pricingBadgeAwaitingModelId: '待填写模型 ID',
  pricingBadgeLocalFree: '本地 · 免费',
  pricingBadgeOfficialReference: '官方参考',
  pricingBadgeNotCatalogued: '未收录',
  priceMetricInput: '输入',
  priceMetricOutput: '输出',
  priceMetricCacheRead: '缓存读取',
  priceMetricCacheWrite: '缓存写入',
  pricingStaleSuffix: ' · 最近已知价格',
  pricingNoteEnterModelId: '填入模型 ID 后会自动匹配内置公开参考价。',
  pricingNoteLocalFree: '本地运行模型，不产生云端调用费用。',
  pricingNoteNotCatalogued: '内置清单尚未收录该型号；不填自定义价时，用量会标为未定价。',
  customRates: '自定义价格（可选）',
  pricingHintFollowOfficial: '留空沿用官方参考价',
  pricingHintKeepUnpriced: '留空则保持未定价',
  customInputPriceAria: '自定义输入价格',
  customOutputPriceAria: '自定义输出价格',
  customCacheReadPriceAria: '自定义缓存读取价格',
  customCacheWritePriceAria: '自定义缓存写入价格',
  pricingNoteOverridePriced: '填写后，用量估算按自定义价格计算；未填项目继续沿用参考价。',
  pricingNoteOverrideUnpriced: '填写后，用量估算按自定义价格计算；未填写的项目仍会标为未定价。',
  pricePerMillionUnit: '$ / 1M',

  // Model provider picker
  pickerAria: '选择模型提供方',
  pickerHeading: '添加模型提供方',
  pickerSearchPlaceholder: '搜索平台或模型名称…',
  pickerSearchAria: '搜索提供方',
  pickerCustomDesc: '自由填写 OpenAI、Anthropic 或 Gemini 兼容地址与密钥',
  pickerCustomModelFallback: '自由填入模型',

  // Context status (read-only)
  contextStatusEyebrow: '上下文',
  contextStatusTitle: '当前会话上下文',
  contextStatusDesc: '实时显示主界面当前所在会话（主线或支线）的上下文占用与组装结构。',
  contextStatusLevel: '当前状态',
  contextStatusLevels: { relaxed: '宽松', normal: '正常', crowded: '拥挤' },
  contextStatusThreadMain: '主线',
  contextStatusThreadBranch: '支线',
  contextStatusRefreshAria: '刷新上下文状态',
  contextStatusUsageTemplate: '{used} / {window} tokens · {percent}%',
  contextStatusHighWaterHintTemplate: '自动整理线 {percent}%',
  contextStatusBarAriaTemplate: '当前上下文已用 {percent}%（{used} / {window} tokens）',
  contextStatusParts: {
    system: '系统与人设',
    tools: '工具与插件',
    memory: '记忆与摘要',
    history: '对话历史',
    attachments: '附件与输入',
    remaining: '剩余可用',
  },
  contextStatusLastCompacted: '最近整理',
  contextStatusNever: '尚未整理',
  contextStatusEpisodes: '已整理片段',
  contextStatusPinned: '置顶引用',
  contextStatusUnavailable: '暂时读不到上下文状态。',
  contextStatusLoading: '正在读取上下文状态…',

  // Memory rhythm section
  familiarOnTitle: '让她慢慢熟悉你？',
  familiarOnBody:
    '相处里了解到的你，会直接写进「关于你」「心性」和「自述」，不再每次都递卡片确认。「记忆」照常更新。',
  familiarOnConfirm: '确认开启',
  familiarOffTitle: '先停下「慢慢熟悉你」？',
  familiarOffBody:
    '关闭后，改动「关于你」「心性」或「自述」前会先递卡片等你点头。已经写下的内容都会原样留着。',
  familiarOffConfirm: '确认关闭',
  memoryPauseOnTitle: '暂缓记下新的日常细节？',
  memoryPauseOnBody: '开启后，新的日常细节先不记录；已经记住的事与手稿都会原样留着。',
  memoryPauseOnConfirm: '确认开启',
  memoryResumeTitle: '恢复记下新的日常细节？',
  memoryResumeBody: '恢复后，会在相处中重新记下新的日常细节；删除对话，仍然不会抹掉已经记住的事。',
  memoryResumeConfirm: '确认恢复',
  memoryCardEyebrow: '相处',
  memoryCardTitle: '记忆与出处',
  familiarRowTitle: '让 Ailora 慢慢熟悉你',
  familiarRowDesc: '相处里了解到的你，会直接写进手稿，不必次次先问。',
  familiarSwitchAria: '让 Ailora 慢慢熟悉你',
  memoryPauseRowDesc: '先不记下新的日常细节；删除对话不会抹掉已经记住的事。',
  proactiveCardEyebrow: '主动',
  proactiveCardTitle: '主动提醒与主动联系',
  proactiveRemindersTitle: '主动提醒',
  proactiveRemindersDesc:
    '需要你知道的进展、定时任务结果和到期提示，可以主动递到对话里；关闭后这些普通提醒不再推送，主动联系也不再做普通巡视与回望。',
  proactiveOnTitle: '开启「主动提醒」？',
  proactiveOnBody:
    '开启后，需要你知道的进展、提醒和到期提示可以主动递到对话里。审批和等你确认的卡片本来就会照常出现。',
  proactiveOnConfirm: '确认开启',
  proactiveOffTitle: '关闭「主动提醒」？',
  proactiveOffBody:
    '关闭后，普通的主动提醒、定时任务结果和到期提示不再主动递到对话里；主动联系也不会再做普通的定时巡视与回望，只保留审批和等你确认卡片的兜底提醒。你亲口设的提醒、审批和等你确认的卡片仍会照常出现。',
  proactiveOffConfirm: '确认关闭',
  heartbeatOnTitle: '开启「主动联系」？',
  heartbeatOnBody:
    '开启且「主动提醒」也开启时，每天早、中、晚三个时段会安静看一眼，聊完安静十五分钟后也会回望一次；发现值得说的事才会递到对话里。',
  heartbeatOnConfirm: '确认开启',
  heartbeatOffTitle: '关闭「主动联系」？',
  heartbeatOffBody: '关闭后，不再定时巡视或回望；审批和等你确认的卡片仍会照常提醒。',
  heartbeatOffConfirm: '确认关闭',

  // Usage section
  usageTitle: '用量概览',
  usageUpdatedPrefix: '按官方公开价估算 · 更新于 ',
  usageRangeAria: '统计范围',
  usageRangeToday: '今日',
  usageRange7d: '近 7 天',
  usageRange30d: '近 30 天',
  usageRangeAll: '全部',
  usageMetricTurns: '总对话与调用',
  usageMetricTokens: '累计读写量',
  usageMetricCache: '缓存命中率',
  usageMetricCost: '估算费用',
  usageModeTokens: '用量',
  usageModeCost: '费用',
  usageModeCalls: '次数',
  usageTenThousandSuffix: '万',
  usageUnpricedCallsSingular: ' 次调用未收录价格',
  usageUnpricedCallsPlural: ' 次调用未收录价格',
  usageDailyTrend: '每日用量走势',
  usageSeriesAria: '数据系列',
  usageSeriesInput: '输入',
  usageSeriesOutput: '输出',
  usageSeriesCache: '缓存命中',
  usageChartTokensBaseAria: '每日输入与输出用量走势图',
  usageChartTokensAria: '每日输入、输出与缓存用量走势图',
  usageChartCostAria: '每日估算费用柱状图',
  usageChartCallsAria: '每日调用次数柱状图',
  usageShowDataTable: '查看数据表',
  usageHideDataTable: '收起数据表',
  usageDataTableAria: '每日用量数据表',
  usageTableDate: '日期',
  usageTableInput: '输入',
  usageTableOutput: '输出',
  usageTableCache: '缓存命中',
  usageTableCalls: '调用次数',
  usageTableCost: '估算费用',
  usageChartKeyboardHint: '聚焦图表后，用 ← → 键逐日查看',
  usageTooltipCache: '缓存',
  usageTooltipEstimate: '估算',
  usageBreakdownTitle: '各处耗费分布',
  usageLayerMain: '主对话',
  usageLayerWorker: '子代理',
  usageLayerHistorical: '历史记录',
  usageLayerSteward: '后台管家',
  usageCallsSuffix: ' 次',
  usageByModel: '按模型明细',
  usagePriceNotListed: '未收录价格',
  usageFootnote: '部分调用使用了未收录官方价格的模型，这部分未计入估算金额。',

  // Voice input card (inside Models tab)
  voiceTitle: '语音输入',
  voiceDesc: '默认本机语音转文字，音频不离开本机；也可按需切换云端实时识别。',
  voiceStatusReady: '已就绪',
  voiceStatusRunning: '运行中',
  voiceStatusDownloading: '下载中',
  voiceStatusModelsMissing: '待下载模型',
  voiceStatusRuntimeMissing: '缺少本地运行环境',
  voiceStatusDisabled: '已关闭',
  voiceStatusError: '需要处理',
  voiceStatusCloudUnconfigured: '待配置密钥',
  voiceProviderLabel: '识别引擎',
  voiceProviderLocal: '本地语音（默认 · 音频不离机）',
  voiceProviderVolcengine: '火山引擎 Seed-ASR 2.0（云端实时）',
  voiceProviderDashscope: '阿里云百炼实时语音（云端实时）',
  voiceCloudMissingKeyNotice:
    '当前已选云端实时识别，但尚未填写密钥。请展开下方设置区域填入并保存后再开始听写。',
  voiceCloudMissingKeyNoticeExpanded: '当前已选云端实时识别，请在下方填入并保存密钥后再开始听写。',
  voiceCloudOpenConfigBtn: '展开填写密钥',
  voiceCloudPrivacyNote:
    '音频仅在内存中实时流式传输至所选云端语音服务，不写入磁盘；密钥已加密保存。',
  voiceCloudSectionTitle: '云端语音凭据',
  voiceVolcAppIdLabel: 'App ID',
  voiceVolcAppIdPlaceholder: '填写火山引擎语音应用的 App ID',
  voiceVolcResourceIdLabel: 'Resource ID',
  voiceVolcResourceIdPlaceholder: '默认 volc.seedasr.sauc.duration',
  voiceVolcTokenLabel: 'Access Token',
  voiceVolcTokenPlaceholder: '填入服务密钥',
  voiceDashModelLabel: '实时识别模型',
  voiceDashModelQwen3: 'Qwen3-ASR-Flash-Realtime（推荐）',
  voiceDashModelFunAsr: 'Fun-ASR-Realtime',
  voiceDashWorkspaceLabel: '业务空间 ID（可选）',
  voiceDashWorkspacePlaceholder: '留空使用默认空间',
  voiceDashApiKeyLabel: 'API Key',
  voiceDashApiKeyPlaceholder: '填入服务密钥',
  voiceSecretConfiguredPlaceholder: '已加密保存，输入可更新',
  voiceSecretConfiguredBadge: '密钥已加密保存',
  voiceSaveCloudBtn: '保存云端配置',
  voiceClearCloudSecretBtn: '清除已存密钥',
  voiceInputModeLabel: '麦克风触发方式',
  voiceInputModeToggle: '点击开始 / 再次点击结束',
  voiceInputModeHold: '按住说话 / 松开结束',
  voiceEnableLabel: '启用语音听写',
  voiceEnableDesc: '在输入框右侧点击麦克风，边说边出字，说完自动补标点。',
  voiceMirrorLabel: '模型下载源',
  voiceMirrorModelscope: '国内镜像 (hf-mirror)',
  voiceMirrorHuggingface: 'HuggingFace 官方',
  voiceDownloadBtn: '下载本地语音模型',
  voiceRedownloadBtn: '重新校验并下载',
  voiceCancelDownloadBtn: '取消下载',
  voiceDownloadProgressTemplate: '正在下载 {bundle} · {percent}%',
  voiceBundleInstalled: '已就绪',
  voiceBundleMissing: '未下载',
  voiceBundleRoleVad: '智能断句',
  voiceBundleRoleDraft: '实时草稿',
  voiceBundleRoleFinal: '精准终稿',
  voiceBundleSizeTemplate: '{role} · {size} MB',
  voicePostCorrectLabel: '大模型轻度润色',
  voicePostCorrectDesc: '复用已配置的模型修正同音字与标点，绝不扩写改意。',
  voiceIdleUnloadLabel: '闲置自动释放内存',
  voiceIdleUnloadDesc: '一段时间未听写时自动卸载本地模型，让内存回到零占用。',
  voiceIdleMinutesTemplate: '{minutes} 分钟',
  voiceUnloadNowBtn: '立即释放内存',
  voiceHotwordsLabel: '专有词与人名热词表',
  voiceHotwordsDesc:
    '只需补充私人称呼、生僻人名或项目代号（逗号或换行分隔）；内置常用词与会话记忆词会自动生效。',
  voiceHotwordsPlaceholder: '例如：小萝, 季度评审, 张三',
  voiceSaveHotwordsBtn: '保存热词表',
  voiceAutoContextHotwordsLabel: '自动结合当前会话与记忆词',
  voiceAutoContextHotwordsDesc:
    '听写时自动读取伙伴昵称、当前对话和普通记忆中的专有名词与项目名，免去手动维护。',
  voiceBuiltinHotwordsLabel: '内置常用科技与 AI 词表',
  voiceBuiltinHotwordsDescTemplate:
    '默认包含 {count} 个高频中英混读词（如 GitHub、Docker、TypeScript、Cloudflare、MCP 等）。',
  voiceHotwordsRequiresPolishNote: '热词校正仅在开启上方「大模型轻度润色」时生效。',
  voiceSavedToast: '语音输入设置已保存。',
  voiceDownloadStartedToast: '已开始下载本地语音模型。',
  voiceDownloadCancelledToast: '已取消下载。',
  voiceUnloadedToast: '已释放本地语音模型占用的内存。',
  voiceRuntimeHelp:
    '请先在本机安装 Python 3 与 sherpa-onnx（pip install sherpa-onnx），完成后刷新即可下载本地语音模型并启用。',
  voiceRuntimeMissingPython:
    '未检测到可用的本地 Python 3 环境，请先安装 Python 3 与 sherpa-onnx（pip install sherpa-onnx）并刷新，再下载本地语音模型；也可在上方切换云端实时识别。',
  voiceRuntimeMissingSherpa:
    '已检测到 Python，但尚未安装 sherpa-onnx。请先执行 pip install sherpa-onnx 并刷新，再下载本地语音模型；也可在上方切换云端实时识别。',
  voiceAdvancedLabel: '识别偏好、密钥与热词',
  voiceModelsReadySummary: (count: number) => `${count} 个本地语音模型已就绪`,
};

export const MODELS_EN: ModelsCopy = {
  // Model providers section
  providersHeading: 'Model Providers',
  configLoadErrorTitle: 'Model configuration could not be loaded',
  configLoadErrorDesc:
    'The saved model configuration appears to be corrupt. Restore a backup, or add a provider and save to replace it.',
  saving: 'Saving...',
  saved: 'Saved',
  providersDescription:
    'Changes save automatically; specs, thinking modes and the official reference price match as you type. Open a model to override its price.',
  addProvider: 'Add Provider',
  emptyProvidersTitle: 'No model providers configured yet',
  emptyProvidersDesc:
    'Choose a popular preset or add any OpenAI / Anthropic / Gemini compatible custom provider.',
  choosePreset: 'Choose a Preset',
  addCustomProvider: 'Add Custom Provider',
  customProviderName: 'Custom Provider',
  providerStatusDisabled: 'Disabled',
  providerStatusKeySaved: 'Key saved',
  providerStatusNeedsKey: 'Needs key',
  providerNameAria: 'Provider Name',
  enableProviderAria: 'Enable provider',
  deleteProviderAria: 'Delete provider',
  apiProtocol: 'API Protocol',
  baseUrl: 'Base URL',
  apiKey: 'API Key',
  apiKeyPlaceholder: 'Paste API key (sealed on save, never shown again)',
  sealKey: 'Seal Key',
  keySealedNote: 'Encrypted in Vault (cannot reveal plaintext)',
  replaceKey: 'Replace Key',
  modelsLabel: 'Models',
  testProvider: 'Test Provider',
  testOk: 'OK',
  testConnected: 'Connected',
  test: 'Test',
  addModel: 'Add Model',
  emptyModelsHint: 'Click "Add Model" on the top right and enter a model ID.',
  priceCustom: 'Custom',
  priceOfficial: 'Official',
  priceLocalFree: 'Local · free',
  priceUnknown: 'No built-in reference price',
  capabilityImage: 'Image',
  capabilityVideo: 'Video',
  capabilityAudio: 'Audio',
  capabilityPdf: 'PDF',
  capabilityThinking: 'Thinking',
  toggleModelAriaPrefix: 'Toggle ',
  editModelAria: 'Edit model',
  removeModelAria: 'Remove model',
  tierSectionTitle: 'Main & Subagent Models',
  tierSectionDesc:
    'Pick the model and thinking intensity for the Main Agent and subagents. Background upkeep follows the Main Agent by default.',
  tierMainTitle: 'Main Agent',
  tierMainDesc: 'Main conversation, tool coordination, and background upkeep',
  tierMainEmpty: 'Auto select best match',
  tierSubagentTitle: 'Subagents',
  tierSubagentDesc:
    'Background research, coding, browsing, and email tasks; follows Main Agent by default',
  tierSubagentFollowMain: 'Follow Main Agent',
  thinkingIntensitySuffix: ' Thinking Intensity',
  reasoningDefaultModel: 'Model Default',
  reasoningFollowMain: 'Follow Main Agent',
  reasoningFollowInherited: 'Follow inherited',
  standardOutput: 'Standard output',
  subagentTemplateDisclosureTitle: 'Per-type subagent overrides (optional)',
  subagentTemplateDisclosureDesc:
    'Types left unset inherit the Subagents (or Main Agent) setting above.',
  subagentTemplateCustomizedTemplate: '{count} customized',
  subagentTemplateFollowParent: 'Follow Subagents default',
  subagentTemplates: {
    research: { label: 'Research', desc: 'Read-only lookup and web verification' },
    worker: { label: 'Worker', desc: 'Coding, workspace tools, and deliverables' },
    browser: { label: 'Browser', desc: 'Cloud or connected browser tasks' },
    email: { label: 'Email', desc: 'Drafting and sending outbound emails' },
  },

  // Protocol choices and provider template groups
  protocolOptionOpenAiChat: 'OpenAI Chat (/v1/chat/completions)',
  protocolOptionOpenAiResponses: 'OpenAI Responses (/v1/responses)',
  protocolOptionAnthropicMessages: 'Anthropic Messages (/v1/messages)',
  protocolOptionGoogleGemini: 'Google Gemini (generateContent)',
  templateGroupOfficial: 'Official Labs',
  templateGroupCloud: 'Cloud Platforms',
  templateGroupRelay: 'Gateways',
  templateGroupLocal: 'Local Runtimes',

  // Reasoning effort labels
  reasoningOffPrefix: 'Off (',
  reasoningMinimal: 'Minimal',
  reasoningLow: 'Low',
  reasoningMedium: 'Balanced (medium)',
  reasoningHigh: 'Deep (high)',
  reasoningXhigh: 'Ultra (xhigh)',
  reasoningMax: 'Max',
  reasoningEnabled: 'Enabled',

  // Model edit modal
  reasoningLevelsCountPrefix: '',
  reasoningLevelsCountSuffix: ' reasoning levels',
  advancedSummaryFallback: 'Modalities, capabilities & reasoning',
  editModalTitleEdit: 'Edit Model Configuration',
  editModalTitleAdd: 'Add Model',
  close: 'Close',
  sectionBasicsEyebrow: 'Basics',
  sectionBasicsTitle: 'Model & context limits',
  smartConfig: 'Smart Config',
  statusMatchedSmart: 'Recognized specification · recommendations filled in automatically',
  statusMatchedManual: 'Recognized specification · manual edits preserved',
  statusUnmatchedSmart: 'Not in catalog · using family defaults; you can adjust below',
  statusUnmatchedManual: 'Not in catalog · manual settings kept; use Reset Form for defaults',
  modelId: 'Model ID',
  modelIdSuggestions: 'Model ID suggestions',
  modelIdHint: 'Type a fragment to filter a few matches, or enter any model ID directly.',
  contextWindow: 'Context Window',
  maxOutputTokens: 'Max Output Tokens',
  advancedConfiguration: 'Advanced Configuration',
  inputModalities: 'Input Modalities',
  textModality: 'Text',
  capabilities: 'Capabilities',
  structuredOutput: 'Structured Output',
  nativeWebSearch: 'Native Web Search',
  midConversationSystem: 'Mid-chat System Msg',
  reasoningLevels: 'Reasoning Levels (Low to High)',
  reasoningDefaultPrefix: 'Default: ',
  noReasoningLevels: 'No reasoning levels (non-thinking model)',
  addReasoningLevel: 'Add reasoning level',
  reasoningParamMapping: 'Reasoning Parameter Mapping',
  resetForm: 'Reset Form',

  // Pricing fields
  pricingTitle: 'Price estimate',
  pricingEyebrow: 'Pricing',
  pricingUnit: 'USD / 1M tokens',
  pricingBadgeCustomOverride: 'Custom override',
  pricingBadgeAwaitingModelId: 'Awaiting model ID',
  pricingBadgeLocalFree: 'Local · free',
  pricingBadgeOfficialReference: 'Official reference',
  pricingBadgeNotCatalogued: 'Not catalogued',
  priceMetricInput: 'Input',
  priceMetricOutput: 'Output',
  priceMetricCacheRead: 'Cache read',
  priceMetricCacheWrite: 'Cache write',
  pricingStaleSuffix: ' · latest known price',
  pricingNoteEnterModelId: 'Enter a model ID to match the built-in public reference price.',
  pricingNoteLocalFree: 'Runs locally — no provider token billing.',
  pricingNoteNotCatalogued:
    'Not in the built-in list yet. Leave overrides blank and usage stays unpriced.',
  customRates: 'Custom rates (optional)',
  pricingHintFollowOfficial: 'Blank follows official reference',
  pricingHintKeepUnpriced: 'Leave blank to keep unpriced',
  customInputPriceAria: 'Custom input price per million tokens',
  customOutputPriceAria: 'Custom output price per million tokens',
  customCacheReadPriceAria: 'Custom cache read price per million tokens',
  customCacheWritePriceAria: 'Custom cache write price per million tokens',
  pricingNoteOverridePriced: 'Entered rates override the built-in reference for usage estimates.',
  pricingNoteOverrideUnpriced:
    'Entered rates are used for usage estimates; blank items stay unpriced.',
  pricePerMillionUnit: '$ / 1M',

  // Model provider picker
  pickerAria: 'Choose a Model Provider',
  pickerHeading: 'Add Model Provider',
  pickerSearchPlaceholder: 'Search presets or model names...',
  pickerSearchAria: 'Search providers',
  pickerCustomDesc: 'Any OpenAI, Anthropic, or Gemini compatible Base URL & key',
  pickerCustomModelFallback: 'Custom Model',

  // Context status (read-only)
  contextStatusEyebrow: 'Context',
  contextStatusTitle: 'Active conversation context',
  contextStatusDesc:
    'Live token usage and assembly breakdown for the conversation currently open on your Desk.',
  contextStatusLevel: 'Current state',
  contextStatusLevels: { relaxed: 'Relaxed', normal: 'Normal', crowded: 'Crowded' },
  contextStatusThreadMain: 'Main',
  contextStatusThreadBranch: 'Branch',
  contextStatusRefreshAria: 'Refresh context status',
  contextStatusUsageTemplate: '{used} / {window} tokens · {percent}%',
  contextStatusHighWaterHintTemplate: 'Auto-compact at {percent}%',
  contextStatusBarAriaTemplate: 'Context usage {percent}% ({used} of {window} tokens)',
  contextStatusParts: {
    system: 'System & persona',
    tools: 'Tools & plugins',
    memory: 'Memory & summaries',
    history: 'Conversation history',
    attachments: 'Attachments & draft',
    remaining: 'Remaining space',
  },
  contextStatusLastCompacted: 'Last compacted',
  contextStatusNever: 'Not yet compacted',
  contextStatusEpisodes: 'Episodes',
  contextStatusPinned: 'Pinned references',
  contextStatusUnavailable: 'Context status is unavailable right now.',
  contextStatusLoading: 'Loading context status...',

  // Memory rhythm section
  familiarOnTitle: 'Let Ailora know you over time?',
  familiarOnBody:
    'What she learns about you will be written straight into “About You”, “Temperament”, and “Self”, without a card each time.',
  familiarOnConfirm: 'Turn on',
  familiarOffTitle: 'Pause getting to know you?',
  familiarOffBody:
    'Changes to “About You”, “Temperament”, or “Self” will ask with a card first. What is already written stays as it is.',
  familiarOffConfirm: 'Turn off',
  memoryPauseOnTitle: 'Pause recording new details?',
  memoryPauseOnBody:
    'New daily details stay unrecorded for now. Existing memories and notes remain untouched.',
  memoryPauseOnConfirm: 'Turn on',
  memoryResumeTitle: 'Resume recording new details?',
  memoryResumeBody:
    'Ailora will note new daily details again. Deleting a conversation still never erases what she remembers.',
  memoryResumeConfirm: 'Resume',
  memoryCardEyebrow: 'Company',
  memoryCardTitle: 'Memory & receipts',
  familiarRowTitle: 'Know you over time',
  familiarRowDesc: 'What she learns can settle quietly into your notes without asking each time.',
  familiarSwitchAria: 'Let Ailora get to know you',
  memoryPauseRowDesc:
    'Stop recording new daily details. Deleting a chat never erases saved memories.',
  proactiveCardEyebrow: 'Proactive',
  proactiveCardTitle: 'Reminders & check-ins',
  proactiveRemindersTitle: 'Proactive reminders',
  proactiveRemindersDesc:
    'Updates, scheduled results, and expiry notices that need you can be pushed into the conversation; off stops these routine pushes and pauses ordinary proactive check-ins and reflections.',
  proactiveOnTitle: 'Turn on proactive reminders?',
  proactiveOnBody:
    'Updates, reminders, and expiry notices that need you can be brought into the conversation. Approval and confirmation cards appear either way.',
  proactiveOnConfirm: 'Turn on',
  proactiveOffTitle: 'Turn off proactive reminders?',
  proactiveOffBody:
    'Routine reminders, scheduled results, and expiry notices will no longer be pushed into the conversation; proactive check-ins also stop ordinary scheduled check-ins and reflections, keeping only fallback checks for approvals and confirmation cards. Reminders you asked for, approvals, and confirmation cards still appear.',
  proactiveOffConfirm: 'Turn off',
  heartbeatOnTitle: 'Turn on proactive check-ins?',
  heartbeatOnBody:
    'When this and Proactive reminders are both on, Ailora quietly looks in each morning, midday, and evening, and once fifteen minutes after a conversation settles; she speaks only when something worth raising turns up.',
  heartbeatOnConfirm: 'Turn on',
  heartbeatOffTitle: 'Turn off proactive check-ins?',
  heartbeatOffBody:
    'Scheduled check-ins and quiet reflections stop. Approvals and confirmation cards still appear as usual.',
  heartbeatOffConfirm: 'Turn off',

  // Usage section
  usageTitle: 'Usage Overview',
  usageUpdatedPrefix: 'Estimated from official list prices · updated ',
  usageRangeAria: 'Usage range',
  usageRangeToday: 'Today',
  usageRange7d: '7d',
  usageRange30d: '30d',
  usageRangeAll: 'All',
  usageMetricTurns: 'Turns / Calls',
  usageMetricTokens: 'Total Tokens',
  usageMetricCache: 'Cache Reuse',
  usageMetricCost: 'Estimated Cost',
  usageModeTokens: 'Tokens',
  usageModeCost: 'Cost',
  usageModeCalls: 'Calls',
  usageTenThousandSuffix: '',
  usageUnpricedCallsSingular: ' call not in price list',
  usageUnpricedCallsPlural: ' calls not in price list',
  usageDailyTrend: 'Daily Trend',
  usageSeriesAria: 'Series',
  usageSeriesInput: 'Input',
  usageSeriesOutput: 'Output',
  usageSeriesCache: 'Cache Hit',
  usageChartTokensBaseAria: 'Daily input and output token trend',
  usageChartTokensAria: 'Daily input, output and cache token trend',
  usageChartCostAria: 'Daily estimated cost bar chart',
  usageChartCallsAria: 'Daily call count bar chart',
  usageShowDataTable: 'View data table',
  usageHideDataTable: 'Hide data table',
  usageDataTableAria: 'Daily usage data table',
  usageTableDate: 'Date',
  usageTableInput: 'Input',
  usageTableOutput: 'Output',
  usageTableCache: 'Cache hit',
  usageTableCalls: 'Calls',
  usageTableCost: 'Est. cost',
  usageChartKeyboardHint: 'Focus the chart and use ← → to step through days',
  usageTooltipCache: 'Cache',
  usageTooltipEstimate: 'Estimate',
  usageBreakdownTitle: 'Breakdown by Role',
  usageLayerMain: 'Main',
  usageLayerWorker: 'Subagents',
  usageLayerHistorical: 'Historical',
  usageLayerSteward: 'Steward',
  usageCallsSuffix: ' calls',
  usageByModel: 'By Model',
  usagePriceNotListed: 'Price not listed',
  usageFootnote:
    'Some calls use models outside the built-in official price list; those calls are excluded from the estimate.',

  // Voice input card (inside Models tab)
  voiceTitle: 'Voice Input',
  voiceDesc:
    'Local speech-to-text by default with audio staying on this host; optional cloud realtime recognition is available.',
  voiceStatusReady: 'Ready',
  voiceStatusRunning: 'Active',
  voiceStatusDownloading: 'Downloading',
  voiceStatusModelsMissing: 'Models needed',
  voiceStatusRuntimeMissing: 'Runtime missing',
  voiceStatusDisabled: 'Disabled',
  voiceStatusError: 'Attention needed',
  voiceStatusCloudUnconfigured: 'Credentials needed',
  voiceProviderLabel: 'Recognition engine',
  voiceProviderLocal: 'Local voice (Default - stays on device)',
  voiceProviderVolcengine: 'Volcengine Seed-ASR 2.0 (Cloud realtime)',
  voiceProviderDashscope: 'Alibaba Cloud Bailian Realtime ASR (Cloud)',
  voiceCloudMissingKeyNotice:
    'Cloud realtime recognition is selected, but credentials are missing. Open the section below to enter and save them before dictating.',
  voiceCloudMissingKeyNoticeExpanded:
    'Cloud realtime recognition is selected. Enter and save your credentials below before dictating.',
  voiceCloudOpenConfigBtn: 'Open credential settings',
  voiceCloudPrivacyNote:
    'Audio streams in memory only to the selected cloud speech service and is never saved to disk; credentials are stored encrypted.',
  voiceCloudSectionTitle: 'Cloud speech credentials',
  voiceVolcAppIdLabel: 'App ID',
  voiceVolcAppIdPlaceholder: 'Enter your Volcengine speech App ID',
  voiceVolcResourceIdLabel: 'Resource ID',
  voiceVolcResourceIdPlaceholder: 'Default: volc.seedasr.sauc.duration',
  voiceVolcTokenLabel: 'Access Token',
  voiceVolcTokenPlaceholder: 'Enter service key',
  voiceDashModelLabel: 'Realtime model',
  voiceDashModelQwen3: 'Qwen3-ASR-Flash-Realtime (Recommended)',
  voiceDashModelFunAsr: 'Fun-ASR-Realtime',
  voiceDashWorkspaceLabel: 'Workspace ID (optional)',
  voiceDashWorkspacePlaceholder: 'Leave blank for default workspace',
  voiceDashApiKeyLabel: 'API Key',
  voiceDashApiKeyPlaceholder: 'Enter service key',
  voiceSecretConfiguredPlaceholder: 'Saved - enter new to update',
  voiceSecretConfiguredBadge: 'Encrypted key saved',
  voiceSaveCloudBtn: 'Save cloud config',
  voiceClearCloudSecretBtn: 'Clear saved key',
  voiceInputModeLabel: 'Microphone trigger',
  voiceInputModeToggle: 'Click to start / click to stop',
  voiceInputModeHold: 'Hold to speak / release to stop',
  voiceEnableLabel: 'Enable voice dictation',
  voiceEnableDesc:
    'Click the microphone in the composer for live streaming drafts and punctuated final text.',
  voiceMirrorLabel: 'Model download source',
  voiceMirrorModelscope: 'China Mirror (hf-mirror)',
  voiceMirrorHuggingface: 'HuggingFace Official',
  voiceDownloadBtn: 'Download local voice models',
  voiceRedownloadBtn: 'Re-verify & download',
  voiceCancelDownloadBtn: 'Cancel download',
  voiceDownloadProgressTemplate: 'Downloading {bundle} · {percent}%',
  voiceBundleInstalled: 'Installed',
  voiceBundleMissing: 'Not downloaded',
  voiceBundleRoleVad: 'Speech detection',
  voiceBundleRoleDraft: 'Live draft',
  voiceBundleRoleFinal: 'Final transcript',
  voiceBundleSizeTemplate: '{role} · {size} MB',
  voicePostCorrectLabel: 'Light model proofreading',
  voicePostCorrectDesc:
    'Uses your configured model to fix homophones and punctuation without rewriting or expanding.',
  voiceIdleUnloadLabel: 'Auto-unload when idle',
  voiceIdleUnloadDesc:
    'Unloads local voice models after inactivity so idle memory returns to zero.',
  voiceIdleMinutesTemplate: '{minutes} min',
  voiceUnloadNowBtn: 'Unload memory now',
  voiceHotwordsLabel: 'Custom glossary & names',
  voiceHotwordsDesc:
    'Add personal names, nicknames, or project code words (comma or newline separated); built-in and conversation glossaries apply automatically.',
  voiceHotwordsPlaceholder: 'e.g. Ailora, quarterly review, Alex',
  voiceSaveHotwordsBtn: 'Save glossary',
  voiceAutoContextHotwordsLabel: 'Auto-extract names from chat & memory',
  voiceAutoContextHotwordsDesc:
    'Automatically pulls your companion name, recent conversation terms, and normal memory nouns during dictation.',
  voiceBuiltinHotwordsLabel: 'Built-in tech & AI glossary',
  voiceBuiltinHotwordsDescTemplate:
    'Includes {count} common bilingual terms (such as GitHub, Docker, TypeScript, Cloudflare, and MCP).',
  voiceHotwordsRequiresPolishNote:
    'Glossary correction applies only while Light model proofreading above is enabled.',
  voiceSavedToast: 'Voice input settings saved.',
  voiceDownloadStartedToast: 'Started downloading local voice models.',
  voiceDownloadCancelledToast: 'Download cancelled.',
  voiceUnloadedToast: 'Released local voice model memory.',
  voiceRuntimeHelp:
    'Install Python 3 and sherpa-onnx (pip install sherpa-onnx) on this host, then refresh before downloading local voice models.',
  voiceRuntimeMissingPython:
    'Local Python 3 is not installed on this host. Install Python 3 and sherpa-onnx (pip install sherpa-onnx), then refresh before downloading local voice models, or switch to a cloud recognition engine above.',
  voiceRuntimeMissingSherpa:
    'Python was found, but sherpa-onnx is missing. Run pip install sherpa-onnx and refresh before downloading local voice models, or switch to a cloud recognition engine above.',
  voiceAdvancedLabel: 'Preferences, credentials & glossary',
  voiceModelsReadySummary: (count: number) => `${count} local voice models ready`,
};
