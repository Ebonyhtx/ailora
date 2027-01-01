/**
 * Chat stream, request details, onboarding, checkpoint and elicitation copy domain.
 * ZH is the source of truth for keys; EN is typed as ChatCopy so missing or extra keys fail typecheck.
 */
export interface ChatCopy {
  /** Which side of server-provided zh/en label pairs belongs to this copy bundle. */
  readonly dataLabelLocale: 'zh' | 'en';
  readonly yes: string;
  readonly no: string;
  readonly listSeparator: string;
  readonly semicolonSeparator: string;
  readonly answerKeyValueSeparator: string;
  readonly answerKeyLabels: Readonly<Record<string, string>>;
  readonly answerValueLabels: Readonly<Record<string, string>>;

  // Shared stream / delivery cards
  readonly fileOpen: string;
  readonly openItemAriaPrefix: string;
  readonly openImageAriaPrefix: string;
  readonly openApp: string;
  readonly boardSummaryFallback: string;
  readonly boardBadgeApp: string;
  readonly bundlePreviewLoading: string;
  readonly bundlePreviewUnavailable: string;
  readonly bundleFallbackNotice: string;
  readonly themePrompt: string;
  readonly chooseOnePrompt: string;
  readonly audioNoteFallback: string;
  readonly deliveryMore: string;
  readonly companionArtworkAlt: string;
  readonly galleryStateAlt: string;
  readonly galleryImageAlt: string;
  readonly quickHintShort: string;
  readonly somethingElse: string;
  readonly customOptionPlaceholderShort: string;
  readonly confirmedFallback: string;
  readonly answerPlaceholder: string;
  readonly customOptionPlaceholder: string;
  readonly checkpointUnavailable: string;
  readonly pluginCardUnavailable: string;
  readonly downloadDeliverables: string;
  readonly urgentApprovalTemplate: string;
  readonly hiddenQueueTemplate: string;
  readonly downloadError: string;
  readonly downloadPreparing: string;
  readonly allDeliverables: string;
  readonly deliverablesCountTemplate: string;
  readonly lightboxAlt: string;

  // Declarative light interaction blocks (ADR-0080)
  readonly declarativeComparisonPromptSingle: string;
  readonly declarativeComparisonPromptMulti: string;
  readonly declarativeChoiceRequired: string;
  readonly declarativeChoiceAtMost: string;
  readonly declarativeSubmitChoice: string;
  readonly declarativeUpdateChoice: string;
  readonly declarativeSubmitSlider: string;
  readonly declarativeUpdateSlider: string;
  readonly declarativeSubmitRating: string;
  readonly declarativeUpdateRating: string;
  readonly declarativeSaving: string;
  readonly declarativeSaved: string;
  readonly declarativeSaveFailed: string;
  readonly declarativeUnavailable: string;
  readonly declarativeRatingOption: string;
  readonly declarativeSliderValueAria: string;

  // Slips
  readonly eyebrowBrowser: string;
  readonly labelPage: string;
  readonly labelState: string;
  readonly labelAddress: string;
  readonly eyebrowManuscript: string;
  readonly proposalSlipFallbackTitle: string;
  readonly proposalSeeChange: string;
  readonly proposalWriteIn: string;
  readonly proposalSlipKeep: string;
  readonly eyebrowScheduledTask: string;
  readonly routineSlipFallbackTitle: string;
  readonly routineSlipFallbackPrompt: string;
  readonly routineSlipExecutorPrefix: string;
  readonly decisionAllowAuto: string;
  readonly decisionAskFirst: string;
  readonly trustEyebrow: string;
  readonly trustTitleTemplate: string;
  readonly trustScopeHeading: string;
  readonly trustProjectScope: string;
  readonly trustWhatStillAsks: string;
  readonly trustHandOver: string;
  readonly trustAskEveryTime: string;
  readonly trustSeeDetails: string;
  readonly trustWithdrawHint: string;
  readonly approvalOfferToggle: string;
  readonly approvalOfferOnce: string;
  readonly approvalOfferSendOnce: string;
  readonly eyebrowPlugins: string;
  readonly pluginActionFallbackTitle: string;
  readonly labelPlugin: string;
  readonly labelSource: string;
  readonly labelComponent: string;
  readonly labelScope: string;
  readonly toolsLabel: string;
  readonly sitesLabel: string;
  readonly toolsPrefix: string;
  readonly sitesPrefix: string;
  readonly warningsPrefix: string;
  readonly pluginWorking: string;
  readonly pluginHookIsolationTitle: string;
  readonly pluginHookHostDisabledTag: string;
  readonly pluginSuggestedPermissionsTitle: string;
  readonly pluginSuggestedSandboxShell: string;
  readonly pluginSuggestedEgressPrefix: string;
  readonly pluginScopeSandboxShell: string;
  readonly pluginComponentTypeLabels: Readonly<Record<string, string>>;
  readonly pluginComponentStatusLabels: Readonly<Record<string, string>>;
  readonly elicitationPolicyLabels: Readonly<Record<string, string>>;
  readonly elicitationPolicyFallback: string;
  readonly riskLabelPrefix: string;
  readonly riskTierLabels: Readonly<Record<string, string>>;
  readonly riskTierFallback: string;
  readonly approveComponent: string;
  readonly revokeApproval: string;
  readonly pluginInstall: string;
  readonly pluginRemove: string;
  readonly pluginEnable: string;
  readonly pluginDisable: string;
  readonly pluginConfirm: string;
  readonly checkpointWord: string;
  readonly eyebrowApproval: string;
  readonly eyebrowTheme: string;
  readonly eyebrowReminder: string;
  readonly eyebrowNote: string;
  readonly noteFallbackTitle: string;
  readonly approvalRiskHigh: string;
  readonly approvalRiskMedium: string;
  readonly approvalRiskLow: string;
  readonly approvalEmailSourcePrefix: string;
  readonly approvalEmailSourceTask: string;
  readonly approvalEmailSourceRoutine: string;
  readonly approvalEmailSourceOther: string;
  readonly approvalEmailTaintWarning: string;
  readonly highRiskReasonFallback: string;
  readonly expiredSuffix: string;
  readonly approvalExpiredBodySlip: string;
  readonly labelAction: string;
  readonly labelDestinationSlip: string;
  readonly labelRisk: string;
  readonly labelWhy: string;
  readonly approvalReissueEnded: string;
  readonly reissuing: string;
  readonly reissue: string;
  readonly ignore: string;
  readonly eyebrowExternalTool: string;
  readonly elicitationTitleFallback: string;
  readonly labelServer: string;
  readonly labelLink: string;
  readonly sendingResponding: string;
  readonly approveAndContinue: string;
  readonly decline: string;
  readonly scopeGrantAlways: string;
  readonly packageGrantAlways: string;
  readonly confirmAndPay: string;
  readonly labelValidUntil: string;
  readonly changeSomething: string;
  readonly allowSimilarHere: string;
  readonly stopHere: string;

  // Request detail dialog
  readonly actionFailed: string;
  readonly timelinePendingWithExpiry: string;
  readonly timelineSent: string;
  readonly timelineDecided: string;
  readonly timelineExpired: string;
  readonly scopeOnce: string;
  readonly scopeRun: string;
  readonly scopeAlways: string;
  readonly riskImportant: string;
  readonly riskModerate: string;
  readonly riskLight: string;
  readonly openingRecordShort: string;
  readonly openingRecord: string;
  readonly pluginRequestSection: string;
  readonly respondInDialogue: string;
  readonly checkpointSectionLabel: string;
  readonly answerYouWrote: string;
  readonly answerYouChose: string;
  readonly noAnswerLeft: string;
  readonly seeOtherOptions: string;
  readonly whatYouLeft: string;
  readonly noReadableAnswer: string;
  readonly whatThisAllowed: string;
  readonly viaPrefix: string;
  readonly toPrefix: string;
  readonly seeExactAction: string;
  readonly ignoredNote: string;
  readonly approvalExpiredBodyDetail: string;
  readonly elicitationSectionLabel: string;
  readonly elicitationSettled: string;
  readonly proposalTitleSoul: string;
  readonly proposalTitleUser: string;
  readonly proposalTitleSelf: string;
  readonly proposedChangesAria: string;
  readonly approveChange: string;
  readonly proposalDetailKeep: string;
  readonly linkedTask: string;
  readonly backToDialogue: string;
  readonly settledNote: string;
  readonly workspaceDestination: string;
  readonly storedCredential: string;
  readonly connectorLabels: Readonly<Record<string, string>>;
  readonly connectorExternalTool: string;
  readonly connectorFallbackTool: string;

  // Checkpoints
  readonly evidenceUnavailable: string;
  readonly spendAmountUnstated: string;
  readonly labelTarget: string;
  readonly labelThisTime: string;
  readonly labelFromPage: string;
  readonly spendPageSourceSuffix: string;
  readonly mergedPaymentTitle: string;
  readonly labelDestination: string;
  readonly mergedPaymentRiskValue: string;
  readonly changeRequestLabel: string;
  readonly changeRequestPlaceholder: string;
  readonly hideComment: string;
  readonly submittingChanges: string;
  readonly applyChange: string;
  readonly stopConfirmAria: string;
  readonly stopConfirmPrompt: string;
  readonly stopping: string;
  readonly stopConfirmBtn: string;
  readonly keepGoing: string;
  readonly yesContinue: string;
  readonly checkpointHint: string;
  readonly checkpointStandardsExpand: string;
  readonly checkpointStandardsCollapse: string;
  readonly checkpointKindSpend: string;
  readonly checkpointKindLook: string;
  readonly checkpointKindDirection: string;
  readonly checkpointKindPlan: string;
  readonly checkpointKindDelivery: string;
  readonly checkpointKindDefault: string;
  readonly checkpointStatusWaiting: string;
  readonly checkpointStatusApproved: string;
  readonly checkpointStatusChanges: string;
  readonly checkpointStatusStopped: string;
  readonly checkpointStatusCancelled: string;
  readonly waitedPrefix: string;
  readonly decisionCommentLabel: string;
  readonly checkpointDetailHint: string;
  readonly checkpointCardKindSpend: string;
  readonly checkpointCardKindLook: string;
  readonly checkpointCardKindDirection: string;
  readonly checkpointCardKindPlan: string;
  readonly checkpointCardKindDelivery: string;
  readonly checkpointCardKindDefault: string;
  readonly checkpointEyebrow: string;
  readonly paymentReconfirmNotice: string;

  // Elicitation fields
  readonly elicitationRequired: string;
  readonly elicitationMustBeText: string;
  readonly elicitationTooShort: string;
  readonly elicitationTooLong: string;
  readonly elicitationInvalidChoice: string;
  readonly elicitationInvalidChoicePlural: string;
  readonly elicitationMustBeEmail: string;
  readonly elicitationMustBeUrl: string;
  readonly elicitationMustBeNumber: string;
  readonly elicitationMustBeInteger: string;
  readonly elicitationBelowMin: string;
  readonly elicitationAboveMax: string;
  readonly elicitationMustBeBoolean: string;
  readonly elicitationMustBeList: string;
  readonly elicitationMinItems: string;
  readonly elicitationMaxItems: string;
  readonly elicitationSelectPlaceholder: string;
  readonly elicitationSeparateItems: string;

  // Onboarding
  readonly devicePhone: string;
  readonly deviceDesktop: string;
  readonly pairLinkInvalid: string;
  readonly pairLinkFilled: string;
  readonly saveFailed: string;
  readonly brandSub: string;
  readonly eyebrowPairingReady: string;
  readonly eyebrowFirstStep: string;
  readonly eyebrowAddDevice: string;
  readonly titlePairingPrefill: string;
  readonly titleWelcome: string;
  readonly titleConnectDevice: string;
  readonly leadPairingPrefill: string;
  readonly leadAddDevice: string;
  readonly stepNameDevice: string;
  readonly stepPickModel: string;
  readonly fieldCompanionName: string;
  readonly fieldDeviceName: string;
  readonly startTogether: string;
  readonly trustLocal: string;
  readonly trustAddDevices: string;
  readonly trustKeysEncrypted: string;
  readonly pairExistingLink: string;
  readonly fieldDeviceNamePair: string;
  readonly pairLoaded: string;
  readonly secretFilled: string;
  readonly pasteLinkLabel: string;
  readonly fillBtn: string;
  readonly manualDivider: string;
  readonly pairingIdLabel: string;
  readonly oneTimeSecretLabel: string;
  readonly hideSecret: string;
  readonly showSecret: string;
  readonly secretPlaceholder: string;
  readonly useLinkPairDetails: string;
  readonly confirmPairing: string;
  readonly backToWelcome: string;
  readonly eyebrowSecondStep: string;
  readonly modelTitle: string;
  readonly modelProvidersAria: string;
  readonly modelNameLabel: string;
  readonly endpointUrlLabel: string;
  readonly localKeyHint: string;
  readonly saveEnterDesk: string;
  readonly saveAnyway: string;
  readonly testingConnection: string;
  readonly connectionOk: (latencyMs?: number) => string;
  readonly connectionFailed: string;
  readonly skipForNow: string;
  readonly modelPresetLabels: Readonly<Record<string, string>>;
  readonly quizPrevious: string;
  readonly quizSkip: string;
  readonly quizNext: string;
  readonly gatheringThoughts: string;
  readonly slashPaletteAria: string;
  readonly mentionPaletteAria: string;
  readonly slashAppTitle: string;
  readonly slashAppDesc: string;
  readonly slashAppInsert: string;
  readonly slashSumTitle: string;
  readonly slashSumDesc: string;
  readonly slashSumInsert: string;
  readonly slashRemindTitle: string;
  readonly slashRemindDesc: string;
  readonly slashRemindInsert: string;
  readonly slashFindTitle: string;
  readonly slashFindDesc: string;
  readonly slashFindInsert: string;
  readonly slashPauseTitle: string;
  readonly slashPauseDesc: string;
  readonly slashPauseInsert: string;
  readonly slashResumeTitle: string;
  readonly slashResumeDesc: string;
  readonly slashResumeInsert: string;
  readonly slashRedoTitle: string;
  readonly slashRedoDesc: string;
  readonly slashRedoInsert: string;
  readonly slashSteerTitle: string;
  readonly slashSteerDesc: string;
  readonly slashSteerInsert: string;
  readonly retryTurnBtn: string;
  // ADR-0103: Chat-first conversational setup slip cards
  readonly setupEmailEyebrow: string;
  readonly setupEmailDefaultTitle: string;
  readonly setupEmailProviderAria: string;
  readonly setupEmailProviderResend: string;
  readonly setupEmailProviderAgentmail: string;
  readonly setupEmailProviderSmtp: string;
  readonly setupEmailAddressLabel: string;
  readonly setupEmailAddressPlaceholder: string;
  readonly setupEmailDisplayNameLabel: string;
  readonly setupEmailDisplayNamePlaceholder: string;
  readonly setupEmailOwnersLabel: string;
  readonly setupEmailOwnersPlaceholder: string;
  readonly setupEmailOwnersHint: string;
  readonly setupEmailInboundToggle: string;
  readonly setupEmailApiKeyLabel: string;
  readonly setupEmailApiKeyPlaceholder: string;
  readonly setupEmailSmtpPassLabel: string;
  readonly setupEmailSmtpPassPlaceholder: string;
  readonly setupEmailWebhookSecretLabel: string;
  readonly setupEmailWebhookSecretPlaceholder: string;
  readonly setupEmailSmtpHostLabel: string;
  readonly setupEmailSmtpPortLabel: string;
  readonly setupEmailSmtpUserLabel: string;
  readonly setupEmailSmtpSecureToggle: string;
  readonly setupEmailSecretNote: string;
  readonly setupEmailVaultLockedHint: string;
  readonly setupEmailSaveBtn: string;
  readonly setupEmailSavingBtn: string;
  readonly setupEmailSavedTitle: string;
  readonly setupEmailWebhookUrlLabel: string;
  readonly setupEmailWebhookHint: string;
  readonly setupEmailWebhookSecretSaveBtn: string;
  readonly setupEmailWebhookSecretSavingBtn: string;
  readonly setupEmailWebhookSecretSavedHint: string;
  readonly setupEmailCopyBtn: string;
  readonly setupEmailCopiedBtn: string;
  readonly setupEmailTestBtn: string;
  readonly setupEmailTestingBtn: string;
  readonly setupEmailTestOk: string;
  readonly setupEmailTestFail: string;
  readonly setupDoneBtn: string;
  readonly setupDismissBtn: string;
  readonly setupExternalAgentEyebrow: string;
  readonly setupExternalAgentDefaultTitle: string;
  readonly setupExternalAgentLoading: string;
  readonly setupExternalAgentLoadError: string;
  readonly setupExternalAgentDisabled: string;
  readonly setupExternalAgentRescanBtn: string;
  readonly setupExternalAgentShowAllBtn: string;
  readonly setupExternalAgentHideAllBtn: string;
  readonly setupExternalAgentOnlineHint: string;
}

export function formatChatCopy(
  template: string,
  values: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const value = values[key];
    return value === undefined ? match : String(value);
  });
}

export function pickLocalizedLabel(
  copy: ChatCopy,
  zh: string | undefined,
  en: string | undefined,
): string | undefined {
  const byLocale = { zh, en } as const;
  return byLocale[copy.dataLabelLocale];
}

export function formatElicitationPolicy(policy: string, copy: ChatCopy): string {
  const template = copy.elicitationPolicyLabels[policy] ?? copy.elicitationPolicyFallback;
  return formatChatCopy(template, { policy });
}

export function formatRiskTier(tier: string, copy: ChatCopy): string {
  const label = copy.riskTierLabels[tier] ?? copy.riskTierFallback;
  return formatChatCopy(label, { tier });
}

export const CHAT_ZH: ChatCopy = {
  dataLabelLocale: 'zh',
  yes: '是',
  no: '否',
  listSeparator: '、',
  semicolonSeparator: '；',
  answerKeyValueSeparator: '：',
  answerKeyLabels: {
    new_name: '名字',
    name: '名字',
    nickname: '称呼',
    topic: '主题',
    genre: '类型',
    purpose: '用途',
    length: '篇幅',
    theme: '笺色',
    title: '题目',
    prompt: '想说的话',
    decision: '选择',
    scope: '范围',
  },
  answerValueLabels: {
    ask_first: '只创建，每次先问我',
    allow_auto: '允许并创建',
    cancel: '取消',
    approve: '同意',
    reject: '不同意',
    allow: '允许',
    deny: '婉拒',
    once: '仅这一次',
    run: '仅这件事',
    always: '长期允许',
    auto: '每次自动办理',
    configured: '已完成配置',
    dismissed: '已取消配置',
  },

  fileOpen: '查看',
  openItemAriaPrefix: '打开 ',
  openImageAriaPrefix: '查看 ',
  openApp: '打开应用',
  boardSummaryFallback: '可交互应用，点击打开使用。',
  boardBadgeApp: '应用',
  bundlePreviewLoading: '正在准备应用预览…',
  bundlePreviewUnavailable: '应用预览暂时无法加载。',
  bundleFallbackNotice: '兼容预览：此模式下应用存储仅在本次预览有效，刷新后会清空。',
  themePrompt: '挑一张素笺底色',
  chooseOnePrompt: '选一个方向',
  audioNoteFallback: '语音片段',
  deliveryMore: '还有 {count} 份 · 查看全部',
  companionArtworkAlt: '伙伴画作',
  galleryStateAlt: '画面 {index}',
  galleryImageAlt: '图片 {index}',
  quickHintShort: '点一下就好。',
  somethingElse: '其他…',
  customOptionPlaceholderShort: '按你的意思写一句…',
  confirmedFallback: '已确认',
  answerPlaceholder: '写在这里…',
  customOptionPlaceholder: '写一句你的想法…',
  checkpointUnavailable: '现在暂时无法回应这张确认。',
  pluginCardUnavailable: '现在暂时无法回应这张卡片。',
  downloadDeliverables: '下载成果',
  urgentApprovalTemplate: '一个确认即将过期（{time}）· 先处理',
  hiddenQueueTemplate: '还有 {count} 个等你确认',
  downloadError: '下载没有完成，请再试一次。',
  downloadPreparing: '正在准备下载…',
  allDeliverables: '全部成果',
  deliverablesCountTemplate: '共 {count} 份',
  lightboxAlt: '预览',

  declarativeComparisonPromptSingle: '选一项你更倾向的',
  declarativeComparisonPromptMulti: '可多选，最多 {max} 项',
  declarativeChoiceRequired: '请先选一项。',
  declarativeChoiceAtMost: '最多选 {max} 项。',
  declarativeSubmitChoice: '记下选择',
  declarativeUpdateChoice: '更新选择',
  declarativeSubmitSlider: '记下数值',
  declarativeUpdateSlider: '更新数值',
  declarativeSubmitRating: '记下评分',
  declarativeUpdateRating: '更新评分',
  declarativeSaving: '正在记下…',
  declarativeSaved: '已记下',
  declarativeSaveFailed: '没能记下，请再试一次。',
  declarativeUnavailable: '这个互动暂时无法使用。',
  declarativeRatingOption: '评 {value} 分（满分 {max}）',
  declarativeSliderValueAria: '{value}{unit}',

  eyebrowBrowser: '浏览',
  labelPage: '页面',
  labelState: '状态',
  labelAddress: '地址',
  eyebrowManuscript: '手稿',
  proposalSlipFallbackTitle: '手稿里的一处小改动',
  proposalSeeChange: '看看改动',
  proposalWriteIn: '写进去吧',
  proposalSlipKeep: '先不改',
  eyebrowScheduledTask: '约定',
  routineSlipFallbackTitle: '一件定时的事',
  routineSlipFallbackPrompt: '要允许它按时自己办，还是每次先问你？',
  routineSlipExecutorPrefix: '执行方式：',
  decisionAllowAuto: '允许并创建',
  decisionAskFirst: '只创建，每次先问我',
  trustEyebrow: '托付',
  trustTitleTemplate: '要不要把「{task}」这件事交给 Ailora 自己照看？',
  trustScopeHeading: 'Ailora 可以自己做的范围',
  trustProjectScope: '在这个项目里读写文件、跑测试、提交改动',
  trustWhatStillAsks: '其余的事仍会先问你：付款、删除、换权限、发给别人',
  trustHandOver: '就这样托付',
  trustAskEveryTime: '还是每次问我',
  trustSeeDetails: '具体会允许什么？',
  trustWithdrawHint: '随时可在 设置 → 权限与凭据 收回',
  approvalOfferToggle: '以后这类不用再问我？',
  approvalOfferOnce: '只做这一次',
  approvalOfferSendOnce: '只发这一次',
  eyebrowPlugins: '插件',
  pluginActionFallbackTitle: '插件操作',
  labelPlugin: '插件',
  labelSource: '来源',
  labelComponent: '组件',
  labelScope: '范围',
  toolsLabel: '工具',
  sitesLabel: '站点',
  toolsPrefix: '工具：',
  sitesPrefix: '站点：',
  warningsPrefix: '提示：',
  pluginWorking: '正在处理…',
  pluginHookIsolationTitle: '安全隔离提醒：本机命令钩子已禁用',
  pluginHookHostDisabledTag: '主机命令已禁用',
  pluginSuggestedPermissionsTitle: '建议随安装一并授予',
  pluginSuggestedSandboxShell: '允许在隔离沙箱中运行此技能的脚本',
  pluginSuggestedEgressPrefix: '允许访问这些外部站点：',
  pluginScopeSandboxShell: '隔离沙箱脚本执行',
  pluginComponentTypeLabels: {
    skill: '技能',
    mcp: 'MCP',
    agent: '代理',
    hook: '钩子',
    unsupported: '不支持的内容',
  },
  pluginComponentStatusLabels: {
    ready: '可用',
    needs_approval: '待审批',
    disabled: '已禁用',
    invalid: '无效',
    unsupported: '不支持',
    quarantined: '已隔离',
    unavailable: '暂不可用',
    error: '出错',
    pending: '待审批',
    approved: '已批准',
    revoked: '已撤销',
    not_required: '无需审批',
  },
  elicitationPolicyLabels: {
    deny: '补充信息：拒绝',
    approval_gated: '补充信息：需要审批',
  },
  elicitationPolicyFallback: '补充信息：需要审批',
  riskLabelPrefix: '风险：',
  riskTierLabels: {
    high: '高',
    medium: '适中',
    low: '轻',
  },
  riskTierFallback: '适中',
  approveComponent: '批准授权',
  revokeApproval: '撤销授权',
  pluginInstall: '确认安装',
  pluginRemove: '确认移除',
  pluginEnable: '确认启用',
  pluginDisable: '确认禁用',
  pluginConfirm: '确认',
  checkpointWord: '请你确认',
  eyebrowApproval: '请示',
  eyebrowTheme: '笺色',
  eyebrowReminder: '提醒',
  eyebrowNote: '小笺',
  noteFallbackTitle: '小小一张笺',
  approvalRiskHigh: '高',
  approvalRiskMedium: '适中',
  approvalRiskLow: '轻',
  approvalEmailSourcePrefix: '内容来自：',
  approvalEmailSourceTask: '这个任务里整理好的文本',
  approvalEmailSourceRoutine: '这个例行任务里整理好的内容',
  approvalEmailSourceOther: '整理好的文本',
  approvalEmailTaintWarning: '这个地址来自外部内容，只能这次确认，不能长期授权。',
  highRiskReasonFallback: '这是高风险操作，需要你在场逐次确认。',
  expiredSuffix: ' · 已过期',
  approvalExpiredBodySlip: '这张确认已经过期。可以重新发起（新的 15 分钟有效期），或者忽略它。',
  labelAction: '动作',
  labelDestinationSlip: '去处',
  labelRisk: '风险',
  labelWhy: '缘由',
  approvalReissueEnded: '这件事已经结束，不能再重新发起。',
  reissuing: '正在重新发起…',
  reissue: '重新发起',
  ignore: '忽略',
  eyebrowExternalTool: '外部工具',
  elicitationTitleFallback: '外部工具请求补充信息',
  labelServer: '服务',
  labelLink: '链接',
  sendingResponding: '正在回应…',
  approveAndContinue: '批准并继续',
  decline: '拒绝',
  scopeGrantAlways: '以后同范围都准许',
  packageGrantAlways: '以后同包名都准许',
  confirmAndPay: '确认并支付',
  labelValidUntil: '有效期至',
  changeSomething: '改一下',
  allowSimilarHere: '本次任务内同类操作都准许',
  stopHere: '先停下',

  actionFailed: '操作没有完成，请稍后再试。',
  timelinePendingWithExpiry: '{sent} 递出 · {until} 前都可以回应',
  timelineSent: '{sent} 递出',
  timelineDecided: '{sent} 递出 · {decided} 有了着落',
  timelineExpired: '{sent} 递出 · {expires} 过了期限',
  scopeOnce: '仅这一次',
  scopeRun: '这件事',
  scopeAlways: '长期许可',
  riskImportant: '要紧',
  riskModerate: '适中',
  riskLight: '轻',
  openingRecordShort: '正在翻看…',
  openingRecord: '正在翻看这张请示…',
  pluginRequestSection: '插件确认',
  respondInDialogue: '请回到对话里回应。',
  checkpointSectionLabel: '人工确认',
  answerYouWrote: '你写的是',
  answerYouChose: '你选的是',
  noAnswerLeft: '这里没有留下回答',
  seeOtherOptions: '看看当时还有哪些可选',
  whatYouLeft: '你留下的回答',
  noReadableAnswer: '这里没有留下可读的回答',
  whatThisAllowed: '这张请示允许的事',
  viaPrefix: '经由 ',
  toPrefix: '去向 ',
  seeExactAction: '看看具体要做什么',
  ignoredNote: '已忽略，没有授权或消耗任何额度。',
  approvalExpiredBodyDetail: '这张确认已经过期。可以重新发起（新的 15 分钟有效期），或者忽略它。',
  elicitationSectionLabel: '外部工具请求补充信息',
  elicitationSettled: '这条补充信息请求已有结果。',
  proposalTitleSoul: '关于「心性」的修改',
  proposalTitleUser: '关于「关于你」的修改',
  proposalTitleSelf: '关于「自述」的修改',
  proposedChangesAria: '改动预览',
  approveChange: '同意修改',
  proposalDetailKeep: '暂不改动',
  linkedTask: '关联的事情',
  backToDialogue: '回到对话里回应',
  settledNote: '已经落定，案上的卡片收回，记录留在这里。',
  workspaceDestination: '这次任务的工作区',
  storedCredential: '已存凭据',
  connectorLabels: {
    http: '网页',
    email: '邮件',
    browser: '浏览器',
    fs: '本地文件',
    file: '本地文件',
    sandbox: '命令',
    search: '搜索',
    github: 'GitHub',
    mcp: '外部工具',
  },
  connectorExternalTool: '外部工具',
  connectorFallbackTool: '一个工具',

  evidenceUnavailable: '证据已失效，无法预览',
  spendAmountUnstated: '未写明确切金额',
  labelTarget: '目标',
  labelThisTime: '本次金额',
  labelFromPage: '页面所示',
  spendPageSourceSuffix: '（来自页面文本，仅供参考）',
  mergedPaymentTitle: '同时需要确认支付',
  labelDestination: '去向',
  mergedPaymentRiskValue: '高 · 仅本次 · 15 分钟内有效',
  changeRequestLabel: '修改意见',
  changeRequestPlaceholder: '想怎么改？不写也会按更高质量再调整。',
  hideComment: '收起',
  submittingChanges: '正在提交…',
  applyChange: '按这个改',
  stopConfirmAria: '确认先停下',
  stopConfirmPrompt: '确定先停下吗？这件事会停在这里。',
  stopping: '正在停下…',
  stopConfirmBtn: '确定停下',
  keepGoing: '再想想',
  yesContinue: '可以，继续',
  checkpointHint: '点一下就好。你的决定会直接告诉正在等的事。',
  checkpointStandardsExpand: '看看完整标准',
  checkpointStandardsCollapse: '收起完整标准',
  checkpointKindSpend: '花费',
  checkpointKindLook: '审美',
  checkpointKindDirection: '方向',
  checkpointKindPlan: '方案',
  checkpointKindDelivery: '交付',
  checkpointKindDefault: '确认',
  checkpointStatusWaiting: '等你确认',
  checkpointStatusApproved: '已同意',
  checkpointStatusChanges: '已提修改',
  checkpointStatusStopped: '已停下',
  checkpointStatusCancelled: '已取消',
  waitedPrefix: '已等 ',
  decisionCommentLabel: '你的意见',
  checkpointDetailHint: '可在对话卡片或足迹详情里回应。',
  checkpointCardKindSpend: '花费确认',
  checkpointCardKindLook: '请你确认风格',
  checkpointCardKindDirection: '请你确认方向',
  checkpointCardKindPlan: '请你确认方案',
  checkpointCardKindDelivery: '请你确认交付',
  checkpointCardKindDefault: '请你确认',
  checkpointEyebrow: '{kind}',
  paymentReconfirmNotice:
    '支付确认已过期，请重新确认本次支付：同一目标、金额与币种，15 分钟内有效；花费检查点仍然有效。',

  elicitationRequired: '请填写「{label}」',
  elicitationMustBeText: '「{label}」需要填写文字',
  elicitationTooShort: '「{label}」太短了（至少 {min} 字）',
  elicitationTooLong: '「{label}」太长了（最多 {max} 字）',
  elicitationInvalidChoice: '请选择有效的「{label}」',
  elicitationInvalidChoicePlural: '请选择有效的「{label}」',
  elicitationMustBeEmail: '「{label}」需要是邮箱地址',
  elicitationMustBeUrl: '「{label}」需要是网址',
  elicitationMustBeNumber: '「{label}」需要填写数字',
  elicitationMustBeInteger: '「{label}」需要是整数',
  elicitationBelowMin: '「{label}」不能小于 {min}',
  elicitationAboveMax: '「{label}」不能大于 {max}',
  elicitationMustBeBoolean: '「{label}」需要选择是或否',
  elicitationMustBeList: '「{label}」需要是列表',
  elicitationMinItems: '「{label}」至少选择 {min} 项',
  elicitationMaxItems: '「{label}」最多选择 {max} 项',
  elicitationSelectPlaceholder: '请选择',
  elicitationSeparateItems: '多项请用逗号分隔',

  devicePhone: '手机随身',
  deviceDesktop: '桌前电脑',
  pairLinkInvalid: '没有识别到完整的配对链接，请确认链接里同时带有配对编号和一次性口令。',
  pairLinkFilled: '已从链接读入配对编号与口令，点下方「确认接入」即可。',
  saveFailed: '保存失败',
  brandSub: '只属于你的案头伙伴',
  eyebrowPairingReady: '配对链接已识别',
  eyebrowFirstStep: '初次开启 · 第 1 步 / 共 2 步',
  eyebrowAddDevice: '接入新设备',
  titlePairingPrefill: '把这台设备接到桌前',
  titleWelcome: '你好，我安安静静在这里了。',
  titleConnectDevice: '接入一台新设备',
  leadPairingPrefill: '配对信息已经随链接带好，给这台设备起个名字，点一下就能坐回桌前。',
  leadAddDevice:
    '先在已有 Ailora 的设备上打开「设置 → 设备与备份 → 配对一台新设备」，再扫描二维码或把配对链接粘贴到下面。',
  stepNameDevice: '起名与设备',
  stepPickModel: '选择模型',
  fieldCompanionName: '你想怎么称呼我？',
  fieldDeviceName: '给这台设备起个名字',
  startTogether: '开始同桌',
  trustLocal: '本地优先 · 无遥测上报',
  trustAddDevices: '之后可在设置里添加手机或电脑',
  trustKeysEncrypted: '密钥加密保存',
  pairExistingLink: '已有 Ailora 在别的设备上？用配对链接或配对码接入',
  fieldDeviceNamePair: '这台设备叫什么',
  pairLoaded: '已从链接读取配对编号与口令',
  secretFilled: '一次性口令已自动填入',
  pasteLinkLabel: '粘贴另一台设备生成的配对链接（最省事）',
  fillBtn: '识别填入',
  manualDivider: '或手动填写配对编号与口令',
  pairingIdLabel: '配对编号',
  oneTimeSecretLabel: '一次性口令',
  hideSecret: '隐藏',
  showSecret: '显示',
  secretPlaceholder: '粘贴一次性口令',
  useLinkPairDetails: '改用链接里的配对信息',
  confirmPairing: '确认接入',
  backToWelcome: '返回首次开启',
  eyebrowSecondStep: '初次开启 · 第 2 步 / 共 2 步',
  modelTitle: '挑一个趁手的大模型',
  modelProvidersAria: '模型服务',
  modelNameLabel: '模型名称',
  endpointUrlLabel: '接口地址',
  localKeyHint: '密钥加密保存在本机，解锁钥匙放在用户配置目录，不放在数据目录里。',
  saveEnterDesk: '填好了，走进桌前',
  saveAnyway: '仍然保存并进入',
  testingConnection: '正在核验连接…',
  connectionOk: (latencyMs) =>
    latencyMs ? `连接顺畅（${latencyMs} ms），正在进入…` : '连接顺畅，正在进入…',
  connectionFailed: '没连上这个模型，请检查密钥、模型名称或接口地址。',
  skipForNow: '稍后再配，先看看',
  modelPresetLabels: {
    deepseek: 'DeepSeek',
    bigmodel: '智谱 GLM',
    kimi: 'Kimi',
    openai: 'OpenAI',
    anthropic: 'Claude',
    google: 'Gemini',
    openrouter: 'OpenRouter',
    ollama: 'Ollama 本地',
    custom: '自定义提供商',
  },
  quizPrevious: '上一题',
  quizSkip: '跳过',
  quizNext: '下一题',
  gatheringThoughts: '理一理头绪…',
  slashPaletteAria: '快捷指令',
  mentionPaletteAria: '引用内容',
  slashAppTitle: '新建一个应用',
  slashAppDesc: '做一个单页交互小工具',
  slashAppInsert: '帮我做一个单页交互应用：',
  slashSumTitle: '总结刚才的对话',
  slashSumDesc: '整理要点与接下来的待办',
  slashSumInsert: '帮我总结刚才对话的重点和待办。',
  slashRemindTitle: '定一个提醒',
  slashRemindDesc: '按时间提醒你做事',
  slashRemindInsert: '帮我定一个提醒：',
  slashFindTitle: '翻找收藏文档',
  slashFindDesc: '快速检索笔记或代码',
  slashFindInsert: '帮我找一下收藏里关于 ',
  slashPauseTitle: '暂停当前任务',
  slashPauseDesc: '先停一下，稍后可继续',
  slashPauseInsert: '/pause',
  slashResumeTitle: '继续暂停的任务',
  slashResumeDesc: '接着上次停下的地方继续',
  slashResumeInsert: '/resume',
  slashRedoTitle: '重做未完成的任务',
  slashRedoDesc: '从头再做一次，可附新要求',
  slashRedoInsert: '/redo ',
  slashSteerTitle: '补充方向或要求',
  slashSteerDesc: '给正在做的任务递一句新交代',
  slashSteerInsert: '/steer ',
  retryTurnBtn: '再试一次',
  setupEmailEyebrow: '对话内配置',
  setupEmailDefaultTitle: '配置专属邮箱',
  setupEmailProviderAria: '邮箱服务类型',
  setupEmailProviderResend: 'Resend',
  setupEmailProviderAgentmail: 'AgentMail',
  setupEmailProviderSmtp: 'SMTP',
  setupEmailAddressLabel: '专属邮箱地址',
  setupEmailAddressPlaceholder: 'assistant@yourdomain.com',
  setupEmailDisplayNameLabel: '发件人名称（可选）',
  setupEmailDisplayNamePlaceholder: 'Ailora',
  setupEmailOwnersLabel: '绑定的个人邮箱（可选，逗号分隔）',
  setupEmailOwnersPlaceholder: 'me@example.com',
  setupEmailOwnersHint: '来自绑定邮箱且通过发件校验的来信，会自动在「信箱」生成独立支线处理。',
  setupEmailInboundToggle: '开启收信并自动分拣至信箱',
  setupEmailApiKeyLabel: '服务 API 密钥',
  setupEmailApiKeyPlaceholder: '粘贴 API Key（仅加密保存于本机）',
  setupEmailSmtpPassLabel: 'SMTP 授权码 / 密码',
  setupEmailSmtpPassPlaceholder: '粘贴授权码（仅加密保存于本机）',
  setupEmailWebhookSecretLabel: '收信 Webhook 签名密钥（可选）',
  setupEmailWebhookSecretPlaceholder: '配置完回调地址后可补填签名密钥',
  setupEmailSmtpHostLabel: 'SMTP 主机',
  setupEmailSmtpPortLabel: '端口',
  setupEmailSmtpUserLabel: '登录账号',
  setupEmailSmtpSecureToggle: '使用 TLS 加密连接',
  setupEmailSecretNote: '密钥直接加密写入本机安全存储，不会进入对话上下文或历史记录。',
  setupEmailVaultLockedHint: '本机保险箱当前未解锁，请先解锁后再保存密钥。',
  setupEmailSaveBtn: '保存并配置',
  setupEmailSavingBtn: '正在保存…',
  setupEmailSavedTitle: '专属邮箱已保存',
  setupEmailWebhookUrlLabel: '收信回调地址（粘贴到邮箱服务商）',
  setupEmailWebhookHint: '将此回调地址填入服务商的 Webhook 设置，即可在「信箱」接收来信。',
  setupEmailWebhookSecretSaveBtn: '保存签名密钥',
  setupEmailWebhookSecretSavingBtn: '正在保存…',
  setupEmailWebhookSecretSavedHint: '收信签名密钥已加密保存。',
  setupEmailCopyBtn: '复制',
  setupEmailCopiedBtn: '已复制',
  setupEmailTestBtn: '测试连通',
  setupEmailTestingBtn: '测试中…',
  setupEmailTestOk: '连通正常，可以正常收发邮件。',
  setupEmailTestFail: '连通测试未通过，请核对地址与密钥。',
  setupDoneBtn: '完成并收起',
  setupDismissBtn: '暂不配置',
  setupExternalAgentEyebrow: '对话内配置',
  setupExternalAgentDefaultTitle: '接入本机代码代理',
  setupExternalAgentLoading: '正在检查本机代码代理状态…',
  setupExternalAgentLoadError: '暂时无法读取本机代理状态，请点重新检测重试。',
  setupExternalAgentDisabled: '当前服务未开启外部代理接入，可稍后在安全连接下启用。',
  setupExternalAgentRescanBtn: '重新检测',
  setupExternalAgentShowAllBtn: '查看全部代码代理',
  setupExternalAgentHideAllBtn: '收起其他代理',
  setupExternalAgentOnlineHint: '本机代理已在线，随时可以在对话里点名调用。',
};

export const CHAT_EN: ChatCopy = {
  dataLabelLocale: 'en',
  yes: 'Yes',
  no: 'No',
  listSeparator: ', ',
  semicolonSeparator: '; ',
  answerKeyValueSeparator: ': ',
  answerKeyLabels: {
    new_name: 'new name',
    name: 'name',
    nickname: 'nickname',
    topic: 'topic',
    genre: 'genre',
    purpose: 'purpose',
    length: 'length',
    theme: 'theme',
    title: 'title',
    prompt: 'prompt',
    decision: 'decision',
    scope: 'scope',
  },
  answerValueLabels: {
    ask_first: 'Create, ask me first',
    allow_auto: 'Allow and create',
    cancel: 'Cancel',
    approve: 'Approve',
    reject: 'Decline',
    allow: 'Allow',
    deny: 'Decline',
    once: 'This once',
    run: 'This task',
    always: 'Always allow',
    auto: 'Auto-run each time',
    configured: 'Configured',
    dismissed: 'Dismissed',
  },

  fileOpen: 'Open',
  openItemAriaPrefix: 'Open ',
  openImageAriaPrefix: 'Open ',
  openApp: 'Open app',
  boardSummaryFallback: 'Interactive app · click to open and use.',
  boardBadgeApp: 'App',
  bundlePreviewLoading: 'Preparing app preview…',
  bundlePreviewUnavailable: 'App preview is unavailable right now.',
  bundleFallbackNotice:
    'Compatibility preview: app storage only lasts for this view and clears on refresh.',
  themePrompt: 'Paper tone',
  chooseOnePrompt: 'Choose one',
  audioNoteFallback: 'Audio note',
  deliveryMore: '{count} more · View all',
  companionArtworkAlt: 'companion artwork',
  galleryStateAlt: 'state {index}',
  galleryImageAlt: 'image {index}',
  quickHintShort: 'One tap is enough.',
  somethingElse: 'Something else…',
  customOptionPlaceholderShort: 'Write what you prefer…',
  confirmedFallback: 'Confirmed',
  answerPlaceholder: 'Write your answer…',
  customOptionPlaceholder: 'Specify custom option…',
  checkpointUnavailable: 'This decision is unavailable right now.',
  pluginCardUnavailable: 'This decision is unavailable right now.',
  downloadDeliverables: 'Download deliverables',
  urgentApprovalTemplate: 'One confirmation expires soon ({time}) · Handle it first',
  hiddenQueueTemplate: '{count} more waiting for you',
  downloadError: 'That download did not complete. Please try again.',
  downloadPreparing: 'Preparing your download…',
  allDeliverables: 'All deliverables',
  deliverablesCountTemplate: '{count} items',
  lightboxAlt: 'preview',

  declarativeComparisonPromptSingle: 'Choose one you prefer',
  declarativeComparisonPromptMulti: 'Choose up to {max}',
  declarativeChoiceRequired: 'Choose an option first.',
  declarativeChoiceAtMost: 'Choose up to {max}.',
  declarativeSubmitChoice: 'Save choice',
  declarativeUpdateChoice: 'Update choice',
  declarativeSubmitSlider: 'Save value',
  declarativeUpdateSlider: 'Update value',
  declarativeSubmitRating: 'Save rating',
  declarativeUpdateRating: 'Update rating',
  declarativeSaving: 'Saving…',
  declarativeSaved: 'Saved',
  declarativeSaveFailed: 'Could not save. Please try again.',
  declarativeUnavailable: 'This interaction is unavailable right now.',
  declarativeRatingOption: 'Rate {value} out of {max}',
  declarativeSliderValueAria: '{value}{unit}',

  eyebrowBrowser: 'Browser',
  labelPage: 'Page',
  labelState: 'State',
  labelAddress: 'Address',
  eyebrowManuscript: 'Manuscript',
  proposalSlipFallbackTitle: 'A small change to your manuscripts',
  proposalSeeChange: 'See the change',
  proposalWriteIn: 'Write it in',
  proposalSlipKeep: 'Keep as is',
  eyebrowScheduledTask: 'Scheduled task',
  routineSlipFallbackTitle: 'A scheduled task',
  routineSlipFallbackPrompt: 'Allow this task to run quietly on schedule, or ask first?',
  routineSlipExecutorPrefix: 'Execution backend: ',
  decisionAllowAuto: 'Allow and create',
  decisionAskFirst: 'Create, ask me first',
  trustEyebrow: 'Hand it over',
  trustTitleTemplate: 'Let Ailora take care of "{task}"?',
  trustScopeHeading: 'What Ailora can do on its own',
  trustProjectScope: 'Read, edit, test, and commit inside this project',
  trustWhatStillAsks:
    'Anything else still asks first: payments, deletion, permissions, or sending to someone new',
  trustHandOver: 'Hand it over',
  trustAskEveryTime: 'Ask me every time',
  trustSeeDetails: 'See exactly what this allows',
  trustWithdrawHint: 'You can withdraw this anytime in Settings → Permissions & Credentials',
  approvalOfferToggle: 'Ask me again next time?',
  approvalOfferOnce: 'Just this once',
  approvalOfferSendOnce: 'Send just this once',
  eyebrowPlugins: 'Plugins',
  pluginActionFallbackTitle: 'Plugin action',
  labelPlugin: 'Plugin',
  labelSource: 'Source',
  labelComponent: 'Component',
  labelScope: 'Scope',
  toolsLabel: 'Tools',
  sitesLabel: 'Sites',
  toolsPrefix: 'Tools: ',
  sitesPrefix: 'Sites: ',
  warningsPrefix: 'Warnings: ',
  pluginWorking: 'Working...',
  pluginHookIsolationTitle: 'Safety notice: host command hooks disabled',
  pluginHookHostDisabledTag: 'Host commands disabled',
  pluginSuggestedPermissionsTitle: 'Suggested permissions to grant on install',
  pluginSuggestedSandboxShell: 'Allow running scripts from this skill in the isolated sandbox',
  pluginSuggestedEgressPrefix: 'Allow outbound access to these sites: ',
  pluginScopeSandboxShell: 'Isolated sandbox script execution',
  pluginComponentTypeLabels: {
    skill: 'Skill',
    mcp: 'MCP',
    agent: 'Agent',
    hook: 'Hook',
    unsupported: 'Unsupported',
  },
  pluginComponentStatusLabels: {
    ready: 'Ready',
    needs_approval: 'Needs approval',
    disabled: 'Disabled',
    invalid: 'Invalid',
    unsupported: 'Unsupported',
    quarantined: 'Quarantined',
    unavailable: 'Unavailable',
    error: 'Error',
    pending: 'Pending',
    approved: 'Approved',
    revoked: 'Revoked',
    not_required: 'No approval needed',
  },
  elicitationPolicyLabels: {
    deny: 'elicitation: {policy}',
    approval_gated: 'elicitation: {policy}',
  },
  elicitationPolicyFallback: 'elicitation: {policy}',
  riskLabelPrefix: 'risk: ',
  riskTierLabels: {
    high: 'high',
    medium: 'medium',
    low: 'low',
  },
  riskTierFallback: '{tier}',
  approveComponent: 'Approve component',
  revokeApproval: 'Revoke approval',
  pluginInstall: 'Install',
  pluginRemove: 'Remove',
  pluginEnable: 'Enable',
  pluginDisable: 'Disable',
  pluginConfirm: 'Confirm',
  checkpointWord: 'Checkpoint',
  eyebrowApproval: 'Confirmation',
  eyebrowTheme: 'Paper tone',
  eyebrowReminder: 'Reminder',
  eyebrowNote: 'A small note',
  noteFallbackTitle: 'A small note',
  approvalRiskHigh: 'High',
  approvalRiskMedium: 'Moderate',
  approvalRiskLow: 'Light',
  approvalEmailSourcePrefix: 'Content from: ',
  approvalEmailSourceTask: 'text prepared in this task',
  approvalEmailSourceRoutine: 'content prepared in this scheduled task',
  approvalEmailSourceOther: 'prepared text',
  approvalEmailTaintWarning:
    'This address came from external content, so it can only be confirmed this time and cannot be trusted long-term.',
  highRiskReasonFallback: 'This is high risk and needs your confirmation in person.',
  expiredSuffix: ' · Expired',
  approvalExpiredBodySlip:
    'This confirmation has expired. Reissue it for a fresh 15-minute window, or ignore it.',
  labelAction: 'Action',
  labelDestinationSlip: 'Target',
  labelRisk: 'Risk',
  labelWhy: 'Why',
  approvalReissueEnded: 'This task has ended, so this confirmation cannot be reissued.',
  reissuing: 'Reissuing…',
  reissue: 'Reissue',
  ignore: 'Ignore',
  eyebrowExternalTool: 'External tool',
  elicitationTitleFallback: 'Additional information requested',
  labelServer: 'Server',
  labelLink: 'Link',
  sendingResponding: 'Sending…',
  approveAndContinue: 'Approve and continue',
  decline: 'Decline',
  scopeGrantAlways: 'Always allow scope',
  packageGrantAlways: 'Always allow package',
  confirmAndPay: 'Confirm and pay',
  labelValidUntil: 'Valid until',
  changeSomething: 'Change something',
  allowSimilarHere: 'Allow similar here',
  stopHere: 'Stop here',

  actionFailed: 'That action did not complete. Please try again.',
  timelinePendingWithExpiry: 'Sent {sent} · you can answer until {until}',
  timelineSent: 'Sent {sent}',
  timelineDecided: 'Sent {sent} · settled {decided}',
  timelineExpired: 'Sent {sent} · expired {expires}',
  scopeOnce: 'This once',
  scopeRun: 'This task',
  scopeAlways: 'Ongoing',
  riskImportant: 'Important',
  riskModerate: 'Moderate',
  riskLight: 'Light',
  openingRecordShort: 'Opening…',
  openingRecord: 'Opening the record…',
  pluginRequestSection: 'Plugin request',
  respondInDialogue: 'Respond in the dialogue.',
  checkpointSectionLabel: 'Human checkpoint',
  answerYouWrote: 'You wrote',
  answerYouChose: 'You chose',
  noAnswerLeft: 'No answer was left here.',
  seeOtherOptions: 'See the other options',
  whatYouLeft: 'What you left',
  noReadableAnswer: 'No readable answer was recorded.',
  whatThisAllowed: 'What this allowed',
  viaPrefix: 'via ',
  toPrefix: 'to ',
  seeExactAction: 'See the exact action',
  ignoredNote: 'Ignored — no permission was granted or consumed.',
  approvalExpiredBodyDetail:
    'This confirmation has expired. Reissue it for a fresh 15 minutes, or ignore it.',
  elicitationSectionLabel: 'External tool request',
  elicitationSettled: 'This request has been settled.',
  proposalTitleSoul: 'A note on nature',
  proposalTitleUser: 'A note about you',
  proposalTitleSelf: 'A note on self',
  proposedChangesAria: 'Proposed changes',
  approveChange: 'Approve change',
  proposalDetailKeep: 'Keep as is',
  linkedTask: 'Linked task',
  backToDialogue: 'Back to dialogue',
  settledNote: 'Settled — the slip left the dialogue and the record stays here.',
  workspaceDestination: 'its own workspace',
  storedCredential: 'a stored credential',
  connectorLabels: {
    http: 'web',
    email: 'email',
    browser: 'browser',
    fs: 'local files',
    file: 'local files',
    sandbox: 'command',
    search: 'search',
    github: 'GitHub',
    mcp: 'external tool',
  },
  connectorExternalTool: 'external tool',
  connectorFallbackTool: 'a tool',

  evidenceUnavailable: 'Evidence is no longer available to preview.',
  spendAmountUnstated: 'Amount not stated',
  labelTarget: 'Target',
  labelThisTime: 'This time',
  labelFromPage: 'From page',
  spendPageSourceSuffix: ' · copied from the page, for reference only',
  mergedPaymentTitle: 'Payment confirmation needed as well',
  labelDestination: 'Destination',
  mergedPaymentRiskValue: 'High · this once only · valid 15 minutes',
  changeRequestLabel: 'Change request',
  changeRequestPlaceholder: 'What should change? Leave blank to ask for a higher-quality pass.',
  hideComment: 'Hide',
  submittingChanges: 'Sending…',
  applyChange: 'Ask for this change',
  stopConfirmAria: 'Confirm stop',
  stopConfirmPrompt: 'Stop here? This task will stop and wait no longer.',
  stopping: 'Stopping…',
  stopConfirmBtn: 'Stop it',
  keepGoing: 'Keep going',
  yesContinue: 'Yes, continue',
  checkpointHint: 'One tap is enough. Your decision goes straight to the waiting task.',
  checkpointStandardsExpand: 'See full standards',
  checkpointStandardsCollapse: 'Hide full standards',
  checkpointKindSpend: 'Spend',
  checkpointKindLook: 'Look',
  checkpointKindDirection: 'Direction',
  checkpointKindPlan: 'Plan',
  checkpointKindDelivery: 'Delivery',
  checkpointKindDefault: 'Checkpoint',
  checkpointStatusWaiting: 'Waiting for you',
  checkpointStatusApproved: 'Approved',
  checkpointStatusChanges: 'Changes requested',
  checkpointStatusStopped: 'Stopped',
  checkpointStatusCancelled: 'Cancelled',
  waitedPrefix: 'waited ',
  decisionCommentLabel: 'Your note',
  checkpointDetailHint: 'Open the dialogue or footprint to decide.',
  checkpointCardKindSpend: 'Spend checkpoint',
  checkpointCardKindLook: 'Look checkpoint',
  checkpointCardKindDirection: 'Direction checkpoint',
  checkpointCardKindPlan: 'Plan checkpoint',
  checkpointCardKindDelivery: 'Delivery checkpoint',
  checkpointCardKindDefault: 'Checkpoint',
  checkpointEyebrow: '{kind}',
  paymentReconfirmNotice:
    'The payment confirmation expired. Confirm this payment again for the same target, amount and currency; the spend checkpoint stays approved.',

  elicitationRequired: '{label} is required',
  elicitationMustBeText: '{label} must be text',
  elicitationTooShort: '{label} is too short',
  elicitationTooLong: '{label} is too long',
  elicitationInvalidChoice: 'Choose a valid {label}',
  elicitationInvalidChoicePlural: 'Choose valid {label}',
  elicitationMustBeEmail: '{label} must be an email',
  elicitationMustBeUrl: '{label} must be a URL',
  elicitationMustBeNumber: '{label} must be a number',
  elicitationMustBeInteger: '{label} must be a whole number',
  elicitationBelowMin: '{label} is below the minimum',
  elicitationAboveMax: '{label} is above the maximum',
  elicitationMustBeBoolean: '{label} must be yes or no',
  elicitationMustBeList: '{label} must be a list',
  elicitationMinItems: 'Choose at least {min} for {label}',
  elicitationMaxItems: 'Choose at most {max} for {label}',
  elicitationSelectPlaceholder: 'Choose one',
  elicitationSeparateItems: 'Separate items with commas',

  devicePhone: 'Phone',
  deviceDesktop: 'Desk computer',
  pairLinkInvalid:
    'That does not look like a complete pairing link. Make sure it includes both the pairing ID and secret.',
  pairLinkFilled: 'Pairing details filled in. Tap “Confirm Pairing” below.',
  saveFailed: 'Save failed',
  brandSub: 'Private desk companion',
  eyebrowPairingReady: 'PAIRING LINK READY',
  eyebrowFirstStep: 'FIRST MEETING · STEP 1 OF 2',
  eyebrowAddDevice: 'ADD A DEVICE',
  titlePairingPrefill: 'Bring this device to your desk',
  titleWelcome: 'Hello, I am here whenever you are ready.',
  titleConnectDevice: 'Connect another device',
  leadPairingPrefill: 'The pairing details came with your link. Just name this device and step in.',
  leadAddDevice:
    'Open Settings → Devices & Backup → Pairing on the device where Ailora already lives, then scan or paste the pairing link here.',
  stepNameDevice: 'Name & device',
  stepPickModel: 'Pick a model',
  fieldCompanionName: 'What would you like to call me?',
  fieldDeviceName: 'Name this device',
  startTogether: 'Sit down together',
  trustLocal: 'Local-first · no telemetry',
  trustAddDevices: 'Add phones later in Settings',
  trustKeysEncrypted: 'Keys stay encrypted',
  pairExistingLink: 'Already have Ailora on another device? Pair with a link or code',
  fieldDeviceNamePair: 'Name this device',
  pairLoaded: 'Pairing details loaded from the link',
  secretFilled: 'Secret filled automatically',
  pasteLinkLabel: 'Paste the pairing link from the other device',
  fillBtn: 'Fill',
  manualDivider: 'Or enter the pairing code manually',
  pairingIdLabel: 'Pairing ID',
  oneTimeSecretLabel: 'One-time secret',
  hideSecret: 'Hide',
  showSecret: 'Show',
  secretPlaceholder: 'Paste one-time secret',
  useLinkPairDetails: 'Use the pair details from the link',
  confirmPairing: 'Confirm Pairing',
  backToWelcome: 'Back to first-time welcome',
  eyebrowSecondStep: 'FIRST MEETING · STEP 2 OF 2',
  modelTitle: 'Choose a model to talk with',
  modelProvidersAria: 'Model providers',
  modelNameLabel: 'Model name',
  endpointUrlLabel: 'Endpoint URL',
  localKeyHint:
    'The key is encrypted on this device; its unlock key stays in your user config folder, not in the data folder.',
  saveEnterDesk: 'Save & Enter Desk',
  saveAnyway: 'Save anyway',
  testingConnection: 'Checking connection…',
  connectionOk: (latencyMs) =>
    latencyMs ? `Connected (${latencyMs} ms), entering…` : 'Connected, entering…',
  connectionFailed: 'Could not reach this model. Check your key, model name, or endpoint URL.',
  skipForNow: 'Skip for now',
  modelPresetLabels: {
    deepseek: 'DeepSeek',
    bigmodel: 'Zhipu GLM',
    kimi: 'Kimi',
    openai: 'OpenAI',
    anthropic: 'Claude',
    google: 'Gemini',
    openrouter: 'OpenRouter',
    ollama: 'Ollama Local',
    custom: 'Custom provider',
  },
  quizPrevious: 'Previous',
  quizSkip: 'Skip',
  quizNext: 'Next',
  gatheringThoughts: 'Gathering thoughts…',
  slashPaletteAria: 'Quick commands',
  mentionPaletteAria: 'Mention context',
  slashAppTitle: 'New app',
  slashAppDesc: 'Build a single-page interactive app',
  slashAppInsert: 'Build a single-page interactive app: ',
  slashSumTitle: 'Summarize',
  slashSumDesc: 'Distill key points and next steps',
  slashSumInsert: 'Summarize the key points and next steps.',
  slashRemindTitle: 'Set reminder',
  slashRemindDesc: 'Schedule a gentle reminder',
  slashRemindInsert: 'Remind me to: ',
  slashFindTitle: 'Search collection',
  slashFindDesc: 'Find saved notes, apps, or code',
  slashFindInsert: 'Search my collection for ',
  slashPauseTitle: 'Pause current task',
  slashPauseDesc: 'Pause the active run so you can resume later',
  slashPauseInsert: '/pause',
  slashResumeTitle: 'Resume paused task',
  slashResumeDesc: 'Pick up where the task left off',
  slashResumeInsert: '/resume',
  slashRedoTitle: 'Redo unfinished task',
  slashRedoDesc: 'Start the task again with optional new guidance',
  slashRedoInsert: '/redo ',
  slashSteerTitle: 'Steer running task',
  slashSteerDesc: 'Send updated direction to the active task',
  slashSteerInsert: '/steer ',
  retryTurnBtn: 'Try again',
  setupEmailEyebrow: 'In-chat setup',
  setupEmailDefaultTitle: 'Set up dedicated mailbox',
  setupEmailProviderAria: 'Email provider',
  setupEmailProviderResend: 'Resend',
  setupEmailProviderAgentmail: 'AgentMail',
  setupEmailProviderSmtp: 'SMTP',
  setupEmailAddressLabel: 'Mailbox address',
  setupEmailAddressPlaceholder: 'assistant@yourdomain.com',
  setupEmailDisplayNameLabel: 'Display name (optional)',
  setupEmailDisplayNamePlaceholder: 'Ailora',
  setupEmailOwnersLabel: 'Bound owner emails (optional, comma-separated)',
  setupEmailOwnersPlaceholder: 'me@example.com',
  setupEmailOwnersHint:
    'Verified mail from bound owner addresses routes into isolated Mailbox branch threads.',
  setupEmailInboundToggle: 'Enable inbound reception into Mailbox',
  setupEmailApiKeyLabel: 'Provider API key',
  setupEmailApiKeyPlaceholder: 'Paste API key (encrypted locally only)',
  setupEmailSmtpPassLabel: 'SMTP app password',
  setupEmailSmtpPassPlaceholder: 'Paste app password (encrypted locally only)',
  setupEmailWebhookSecretLabel: 'Inbound webhook signing secret (optional)',
  setupEmailWebhookSecretPlaceholder: 'Optional signing secret for inbound webhooks',
  setupEmailSmtpHostLabel: 'SMTP host',
  setupEmailSmtpPortLabel: 'Port',
  setupEmailSmtpUserLabel: 'Username',
  setupEmailSmtpSecureToggle: 'Use TLS encryption',
  setupEmailSecretNote:
    'Secrets are encrypted directly on this device and never enter chat context or transcripts.',
  setupEmailVaultLockedHint: 'Local credential storage is locked. Unlock it before saving secrets.',
  setupEmailSaveBtn: 'Save mailbox',
  setupEmailSavingBtn: 'Saving...',
  setupEmailSavedTitle: 'Dedicated mailbox saved',
  setupEmailWebhookUrlLabel: 'Inbound webhook URL (paste into provider)',
  setupEmailWebhookHint:
    'Add this webhook URL in your provider dashboard to receive incoming mail in Mailbox.',
  setupEmailWebhookSecretSaveBtn: 'Save signing secret',
  setupEmailWebhookSecretSavingBtn: 'Saving...',
  setupEmailWebhookSecretSavedHint: 'Inbound signing secret saved securely.',
  setupEmailCopyBtn: 'Copy',
  setupEmailCopiedBtn: 'Copied',
  setupEmailTestBtn: 'Test connection',
  setupEmailTestingBtn: 'Testing...',
  setupEmailTestOk: 'Connection verified and ready.',
  setupEmailTestFail: 'Connection test failed. Check the address and key.',
  setupDoneBtn: 'Done',
  setupDismissBtn: 'Not now',
  setupExternalAgentEyebrow: 'In-chat setup',
  setupExternalAgentDefaultTitle: 'Connect host coding agents',
  setupExternalAgentLoading: 'Checking host coding CLIs...',
  setupExternalAgentLoadError: 'Could not check host coding CLIs right now. Try re-scanning.',
  setupExternalAgentDisabled: 'External agent runner is disabled on this host.',
  setupExternalAgentRescanBtn: 'Re-scan',
  setupExternalAgentShowAllBtn: 'Show all coding CLIs',
  setupExternalAgentHideAllBtn: 'Hide other CLIs',
  setupExternalAgentOnlineHint: 'Host agents are online and ready to call in chat.',
};
