import type {
  BackupScope,
  DeviceRecord,
  FontScale,
  LocaleCode,
  MotionIntensity,
} from '../types.js';

/**
 * Settings-page copy domain (Appearance, Security & Credentials, Plugins, Devices & Backup, shell).
 * ZH is the source of truth for keys; EN is typed as SettingsCopy so missing or extra keys fail typecheck.
 */
export interface SettingsCopy {
  readonly shell: {
    readonly seal: string;
    readonly searchPlaceholder: string;
    readonly searchAriaLabel: string;
    readonly contentAriaLabel: string;
    readonly tabs: Readonly<
      Record<
        'appearance' | 'models' | 'memory' | 'security' | 'usage' | 'plugins' | 'devices',
        { readonly label: string; readonly caption: string }
      >
    >;
  };

  readonly appearance: {
    readonly eyebrowPaper: string;
    readonly eyebrowInterface: string;
    readonly languageTitle: string;
    readonly localeLabels: Readonly<Record<LocaleCode, string>>;
    readonly eyebrowDisplay: string;
    readonly fontSizeTitle: string;
    readonly fontSizeAria: string;
    readonly fontScales: Readonly<Record<FontScale, string>>;
    readonly fontSample: string;
    readonly motionTitle: string;
    readonly motionDesc: string;
    readonly motionAria: string;
    readonly motionLevels: Readonly<Record<MotionIntensity, string>>;
    readonly receiptEntryTitle: string;
    readonly receiptEntryDesc: string;
    readonly liveAvatarDesc: string;
    readonly restoreDefaultPortraitToast: string;
    readonly defaultPortraitBtn: string;
    readonly companionSkinTitle: string;
    readonly companionSkinDesc: string;
    readonly companionSkinAria: string;
    readonly companionSkins: Readonly<{
      readonly classic: string;
      readonly bun: string;
      readonly glasses: string;
      readonly long: string;
      readonly winter: string;
    }>;
    readonly replaySplashTitle: string;
    readonly replaySplashDesc: string;
    readonly replaySplashBtn: string;
    readonly replaySplashAgain: string;
    readonly replaySplashClose: string;
  };

  readonly security: {
    readonly destinationLabelKey: 'destination_label_zh' | 'destination_label_en';
    readonly expiresTemplate: string;
    readonly usedOfMaxLeftTemplate: string;
    readonly remainingTemplate: string;
    readonly unlimited: string;
    readonly nameRequired: string;
    readonly secretRequired: string;
    readonly invalidWebsite: string;
    readonly savedSafely: string;
    readonly updated: string;
    readonly capabilityRevokedToast: string;
    readonly defaultsRestoredToast: string;
    readonly removedToast: string;
    readonly defaultPolicyTitle: string;
    readonly webReadingTitle: string;
    readonly webReadingDescOn: string;
    readonly webReadingDescOff: string;
    readonly webReadingFootnote: string;
    readonly allowedCapabilitiesTitle: string;
    readonly allowedCapabilitiesCountTemplate: string;
    readonly allowedCapabilitiesDesc: string;
    readonly allowedCapabilitiesEmpty: string;
    readonly permissionActivityTitle: string;
    readonly permissionActivityEmpty: string;
    readonly revokeGrantConfirmTitle: string;
    readonly revokeGrantConfirmBody: string;
    readonly revokeGrantConfirmConfirm: string;
    readonly revokeGrantConfirmCancel: string;
    readonly revokeBtn: string;
    readonly restoreDefaultPermissionsBtn: string;
    readonly safeStorageTitle: string;
    readonly safeStorageDesc: string;
    readonly addBtn: string;
    readonly safeStorageEmpty: string;
    readonly deleteCredentialAria: string;
    readonly backToSafeStorage: string;
    readonly newCredentialTitle: string;
    readonly editCredentialTitle: string;
    readonly websiteOriginLabel: string;
    readonly websiteUrlAria: string;
    readonly websiteMatchesTemplate: string;
    readonly websiteInvalid: string;
    readonly nameLabel: string;
    readonly namePlaceholder: string;
    readonly nameAria: string;
    readonly accountOptionalLabel: string;
    readonly accountPlaceholder: string;
    readonly accountAria: string;
    readonly secretLabelCreate: string;
    readonly secretLabelEdit: string;
    readonly secretPlaceholderCreate: string;
    readonly secretPlaceholderEdit: string;
    readonly secretAria: string;
    readonly hideSecretAria: string;
    readonly showSecretAria: string;
    readonly notesOptionalLabel: string;
    readonly notesPlaceholder: string;
    readonly notesAria: string;
    readonly deleteBtn: string;
    readonly cancelBtn: string;
    readonly savingBtn: string;
    readonly saveBtn: string;
    readonly resetConfirmTitle: string;
    readonly resetConfirmBody: string;
    readonly resetConfirmConfirm: string;
    readonly emailTitle: string;
    readonly emailDesc: string;
    readonly emailEmpty: string;
    readonly addEmailBtn: string;
    readonly backToEmailAccounts: string;
    readonly newEmailTitle: string;
    readonly editEmailTitle: string;
    readonly emailAddressLabel: string;
    readonly emailAddressPlaceholder: string;
    readonly emailAddressAria: string;
    readonly emailDisplayNameLabel: string;
    readonly emailDisplayNamePlaceholder: string;
    readonly emailDisplayNameAria: string;
    readonly emailAuthCodeLabelCreate: string;
    readonly emailAuthCodeLabelEdit: string;
    readonly emailAuthCodePlaceholderCreate: string;
    readonly emailAuthCodePlaceholderEdit: string;
    readonly emailAuthCodeAria: string;
    readonly emailAdvancedTitle: string;
    readonly emailAdvancedHint: string;
    readonly emailHostLabel: string;
    readonly emailHostAria: string;
    readonly emailPortLabel: string;
    readonly emailPortAria: string;
    readonly emailSecureLabel: string;
    readonly emailPresetNote: string;
    readonly emailTestBtn: string;
    readonly emailTestingBtn: string;
    readonly emailTestOk: string;
    readonly emailReauthRequired: string;
    readonly emailTestAuthFailed: string;
    readonly emailTestEncryptionFailed: string;
    readonly emailTestRejected: string;
    readonly emailTestMissingSecret: string;
    readonly emailTestInvalidSettings: string;
    readonly emailTestUnavailable: string;
    readonly emailTestFailed: string;
    readonly emailRequired: string;
    readonly emailInvalid: string;
    readonly emailAuthRequired: string;
    readonly emailHostRequired: string;
    readonly emailPortInvalid: string;
    readonly emailCredentialMissing: string;
    readonly emailEditBtn: string;
    readonly emailEditAria: string;
    readonly emailDeleteAria: string;
    readonly emailDeleteConfirmTitle: string;
    readonly emailDeleteConfirmBody: string;
    readonly emailDeleteConfirmConfirm: string;
    readonly emailDeleteConfirmCancel: string;
    readonly emailSavedToast: string;
    readonly emailUpdatedToast: string;
    readonly emailRemovedToast: string;
    readonly emailVaultLocked: string;
    readonly webConfirmOnTitle: string;
    readonly webConfirmOffTitle: string;
    readonly webConfirmOnBody: string;
    readonly webConfirmOffBody: string;
    readonly webConfirmOnConfirm: string;
    readonly webConfirmOffConfirm: string;
  };

  readonly plugins: {
    readonly status: Readonly<Record<string, string>>;
    readonly sources: Readonly<Record<string, string>>;
    readonly componentTypeSkill: string;
    readonly componentTypeExternalTool: string;
    readonly componentTypeUnsupported: string;
    readonly invalidHttpsUrl: string;
    readonly invalidSha256: string;
    readonly chooseArchiveFirst: string;
    readonly enterFolderFirst: string;
    readonly previewCancelled: string;
    readonly pluginInstalled: string;
    readonly importCancelled: string;
    readonly approveBtn: string;
    readonly revokeBtn: string;
    readonly disableBtn: string;
    readonly enableBtn: string;
    readonly toolsPrefix: string;
    readonly allowedSitesPrefix: string;
    readonly usageTemplate: string;
    readonly lastUsedTemplate: string;
    readonly quarantinePrefix: string;
    readonly trialStatusPrefix: string;
    readonly trialStatusLabels: Readonly<{
      not_run: string;
      pending: string;
      passed: string;
      failed: string;
      unavailable: string;
    }>;
    readonly trialBudgetNote: string;
    readonly dryRunBtn: string;
    readonly dryRunDesc: string;
    readonly dryRunSampleLabelTemplate: string;
    readonly dryRunSamplePlaceholder: string;
    readonly dryRunExpectedLabel: string;
    readonly dryRunExpectedPlaceholder: string;
    readonly dryRunSampleAriaTemplate: string;
    readonly dryRunExpectedAriaTemplate: string;
    readonly dryRunAddSampleBtn: string;
    readonly dryRunRemoveSampleBtn: string;
    readonly dryRunSubmitBtn: string;
    readonly dryRunRunningBtn: string;
    readonly dryRunInvalidSample: string;
    readonly dryRunPassedToast: string;
    readonly dryRunFailedToast: string;
    readonly dryRunUnavailableToast: string;
    readonly consecutiveFailuresTemplate: string;
    readonly quarantineConsecutiveFailures: string;
    readonly rollbackBtn: string;
    readonly restoreBtn: string;
    readonly rollbackComponentTitleTemplate: string;
    readonly rollbackComponentBody: string;
    readonly confirmRollbackBtn: string;
    readonly componentRolledBackToast: string;
    readonly restoreComponentTitleTemplate: string;
    readonly restoreComponentBody: string;
    readonly confirmRestoreBtn: string;
    readonly componentRestoredToast: string;
    readonly elicitationRequestsLabel: string;
    readonly unsupportedLabel: string;
    readonly stdioElicitationUnsupported: string;
    readonly elicitationPolicyAria: string;
    readonly elicitationPolicyLabel: string;
    readonly elicitationAskFirst: string;
    readonly elicitationDeny: string;
    readonly riskLabel: string;
    readonly defaultRiskAria: string;
    readonly defaultRiskLabel: string;
    readonly riskLow: string;
    readonly riskMedium: string;
    readonly riskHigh: string;
    readonly backToPlugins: string;
    readonly pluginDetailsTitle: string;
    readonly builtinReadOnlyNote: string;
    readonly noComponentsYet: string;
    readonly removePluginBtn: string;
    readonly pluginFallbackName: string;
    readonly enablePluginTitleTemplate: string;
    readonly disablePluginTitleTemplate: string;
    readonly enablePluginBody: string;
    readonly disablePluginBody: string;
    readonly confirmEnableBtn: string;
    readonly confirmDisableBtn: string;
    readonly pluginEnabledToast: string;
    readonly pluginDisabledToast: string;
    readonly removePluginTitle: string;
    readonly removePluginBody: string;
    readonly confirmRemoveBtn: string;
    readonly pluginRemovedToast: string;
    readonly approveComponentTitleTemplate: string;
    readonly revokeComponentTitleTemplate: string;
    readonly disableComponentTitleTemplate: string;
    readonly enableComponentTitleTemplate: string;
    readonly approveComponentBody: string;
    readonly revokeComponentBody: string;
    readonly disableComponentBody: string;
    readonly enableComponentBody: string;
    readonly confirmApproveBtn: string;
    readonly confirmRevokeBtn: string;
    readonly componentApprovedToast: string;
    readonly componentRevokedToast: string;
    readonly componentDisabledToast: string;
    readonly componentEnabledToast: string;
    readonly changeToolSettingsTitle: string;
    readonly changeToolSettingsBody: string;
    readonly confirmSaveBtn: string;
    readonly policySavedToast: string;
    readonly pluginsTitle: string;
    readonly pluginsDesc: string;
    readonly auditHealthyToast: string;
    readonly auditAttentionToast: string;
    readonly auditBtn: string;
    readonly closeBtn: string;
    readonly addPluginBtn: string;
    readonly auditSummaryTemplate: string;
    readonly quarantinedPrefix: string;
    readonly invalidPrefix: string;
    readonly unavailablePrefix: string;
    readonly confirmImportPrefix: string;
    readonly noComponentsInPackage: string;
    readonly cancelBtn: string;
    readonly installingBtn: string;
    readonly installPluginBtn: string;
    readonly sourceLabel: string;
    readonly pluginSourceAria: string;
    readonly sourceUrl: string;
    readonly sourceUpload: string;
    readonly sourceDirectory: string;
    readonly pinnedShaLabel: string;
    readonly pinnedShaPlaceholder: string;
    readonly pluginShaAria: string;
    readonly archiveUrlLabel: string;
    readonly pluginArchiveUrlAria: string;
    readonly pluginArchiveLabel: string;
    readonly pluginArchiveFileAria: string;
    readonly folderPathLabel: string;
    readonly folderPathPlaceholder: string;
    readonly pluginFolderPathAria: string;
    readonly importFootnote: string;
    readonly checkingBtn: string;
    readonly validatePreviewBtn: string;
    readonly pluginsEmpty: string;
    readonly componentCountTemplate: string;
    readonly removePluginAria: string;
    readonly builtinTitle: string;
    readonly builtinDesc: string;
    readonly readOnlyComponentCountTemplate: string;
    readonly reviewAuditFindings: string;
  };

  readonly devices: {
    readonly pairingEyebrow: string;
    readonly pairingDesc: string;
    readonly pairNewDeviceBtn: string;
    readonly pairingQrAlt: string;
    readonly inviteExpired: string;
    readonly inviteValidUntilTemplate: string;
    readonly scanOrOpenTitle: string;
    readonly pairingStep1: string;
    readonly pairingStep2: string;
    readonly pairingStep3: string;
    readonly pairingLinkAria: string;
    readonly copiedBtn: string;
    readonly copyLinkBtn: string;
    readonly hidePairingDetails: string;
    readonly showPairingDetails: string;
    readonly pairingIdLabel: string;
    readonly copyPairingIdAria: string;
    readonly oneTimeSecretLabel: string;
    readonly secretHiddenHint: string;
    readonly copyOneTimeSecretAria: string;
    readonly noInviteEmpty: string;
    readonly connectedEyebrow: string;
    readonly connectedDevicesTitle: string;
    readonly connectedDevicesTitleCountTemplate: string;
    readonly connectedDevicesDesc: string;
    readonly refreshBtn: string;
    readonly noActiveDevices: string;
    readonly thisDeviceBadge: string;
    readonly platforms: Readonly<Record<DeviceRecord['platform'], string>>;
    readonly lastActivePrefix: string;
    readonly pairedPrefix: string;
    readonly removeThisDevicePrompt: string;
    readonly removeConfirmBtn: string;
    readonly cancelBtn: string;
    readonly removeBtn: string;
    readonly signedInHereNote: string;
    readonly deviceRemovedToast: string;
    readonly removedDevicesHistoryOneTemplate: string;
    readonly removedDevicesHistoryManyTemplate: string;
    readonly backupScopes: Readonly<Record<BackupScope, string>>;
    readonly backupItemCountTemplate: string;
    readonly backupDownloadedToast: string;
    readonly backupEncryptedDownloadedToast: string;
    readonly backupEncryptToggle: string;
    readonly backupPassphraseLabel: string;
    readonly backupPassphraseConfirmLabel: string;
    readonly backupPassphraseHint: string;
    readonly backupPassphraseMinError: string;
    readonly backupPassphraseMismatchError: string;
    readonly backupPassphraseWarning: string;
    readonly backupShowPassphrase: string;
    readonly backupHidePassphrase: string;
    readonly restorePassphrasePrompt: string;
    readonly restorePassphraseLabel: string;
    readonly restorePassphraseRequiredError: string;
    readonly restoreVerifyBtn: string;
    readonly restoreVerifyingBtn: string;
    readonly restoreCountLabels: Readonly<Record<string, string>>;
    readonly restoreCountFallback: string;
    readonly restorePrecheckPrefix: string;
    readonly restoreMetadataOnly: string;
    readonly restoreConfirmBtn: string;
    readonly restoreDoneToast: string;
    readonly restoreLegacyDoneToast: string;
    readonly resetTitle: string;
    readonly resetDesc: string;
    readonly resetCancelBtn: string;
    readonly resetPrepareBtn: string;
    readonly resetCheckingPreview: string;
    readonly resetWillClearTitle: string;
    readonly resetKeepModelsLabel: string;
    readonly resetKeepVaultLabel: string;
    readonly resetBackupFirstBtn: string;
    readonly resetConfirmPlaceholder: string;
    readonly resettingBtn: string;
    readonly resetConfirmBtn: string;
    readonly runnerEyebrow: string;
    readonly runnerTitle: string;
    readonly runnerDesc: string;
    readonly runnerDisabled: string;
    readonly runnerEmpty: string;
    readonly runnerGenerateBtn: string;
    readonly runnerGeneratingBtn: string;
    readonly runnerPairingCodeLabel: string;
    readonly runnerCopyCodeAria: string;
    readonly runnerCopyCodeBtn: string;
    readonly runnerCodeExpiresTemplate: string;
    readonly runnerPairingSteps: string;
    readonly runnerOnline: string;
    readonly runnerOffline: string;
    readonly runnerProfilesTemplate: string;
    readonly runnerWorkspacesTemplate: string;
    readonly runnerLastSeenPrefix: string;
    readonly runnerRemovePrompt: string;
    readonly runnerRemoveConfirmBtn: string;
    readonly runnerRemoveBtn: string;
    readonly runnerRemovedToast: string;
  };
}

export function formatSettingsCopy(
  template: string,
  values: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{(\w+)\}/g, (match: string, key: string) => {
    const value = values[key];
    return value === undefined ? match : String(value);
  });
}

export const SETTINGS_ZH: SettingsCopy = {
  shell: {
    seal: '笺',
    searchPlaceholder: '搜索设置项…',
    searchAriaLabel: '搜索设置项',
    contentAriaLabel: '设置内容',
    tabs: {
      appearance: { label: '外观', caption: '纸墨、字号与语言' },
      models: { label: '模型', caption: '提供方与三档分工' },
      memory: { label: '分寸', caption: '记忆、安静与关照' },
      security: { label: '权限与凭据', caption: '联网、授权与凭据' },
      usage: { label: '用量', caption: '用量与花费' },
      plugins: { label: '插件', caption: '技能与外部工具' },
      devices: { label: '设备与备份', caption: '配对、备份与重置' },
    },
  },
  appearance: {
    eyebrowPaper: '纸墨',
    eyebrowInterface: '界面',
    languageTitle: '界面语言',
    localeLabels: { 'zh-CN': '中文', 'en-US': 'English' },
    eyebrowDisplay: '显示',
    fontSizeTitle: '界面与阅读字号',
    fontSizeAria: '界面与阅读字号',
    fontScales: {
      small: '小号',
      compact: '紧凑',
      comfortable: '舒展',
      large: '宽大',
      xlarge: '特大',
    },
    fontSample: '案头灯下，字迹舒展。',
    motionTitle: '动效强度',
    motionDesc: '调整声波丝带、卡片与转场的动势；系统开启「减少动态效果」时自动收敛。',
    motionAria: '动效强度',
    motionLevels: {
      full: '饱满',
      soft: '柔和',
      off: '关闭',
    },
    receiptEntryTitle: '显示回复出处入口',
    receiptEntryDesc: '在「性格」页和消息操作中显示「出处」，查看回复引用的原话与来源。',
    liveAvatarDesc: '肖像随对话神态轻轻回应，不抢话也不打扰。',
    restoreDefaultPortraitToast: '已恢复默认肖像。',
    defaultPortraitBtn: '恢复默认',
    companionSkinTitle: '形象画风',
    companionSkinDesc: '经典款保留全套微动视频；其余四幅为素墨版画静像，即时保存在当前设备。',
    companionSkinAria: '选择伴侣形象画风',
    companionSkins: {
      classic: '花簪动态',
      bun: '挽髻簪花',
      glasses: '圆框书镜',
      long: '披发红花',
      winter: '素围流苏',
    },
    replaySplashTitle: '开场墨韵动画',
    replaySplashDesc: '无需重置设备，随时重温从素墨小像化作 Ailora 字标的开场。',
    replaySplashBtn: '重看开场',
    replaySplashAgain: '再看一遍',
    replaySplashClose: '收起',
  },
  security: {
    destinationLabelKey: 'destination_label_zh',
    expiresTemplate: '到期 {date}',
    usedOfMaxLeftTemplate: '已用 {used}/{max} 次 · 剩余 {remaining} 次',
    remainingTemplate: '剩余 {remaining} 次',
    unlimited: '不限次数',
    nameRequired: '请填写名称。',
    secretRequired: '请填写密码或令牌。',
    invalidWebsite: '网站站点需为有效的 http(s) 网址或域名。',
    savedSafely: '已安全存入。',
    updated: '已更新。',
    capabilityRevokedToast: '已收回。',
    defaultsRestoredToast: '已恢复默认权限。',
    removedToast: '已移除。',
    defaultPolicyTitle: '默认策略',
    webReadingTitle: '自动读网页',
    webReadingDescOn: '开启后，Ailora 可直接读取和检索公开网页。',
    webReadingDescOff: '关闭后，Ailora 不会自行打开链接或搜索资料。',
    webReadingFootnote: '对外发消息、永久删除与付款，永远会先请你确认。',
    allowedCapabilitiesTitle: 'Ailora 自己会做的事',
    allowedCapabilitiesCountTemplate: '{count} 项',
    allowedCapabilitiesDesc:
      '没有外部影响的本地准备和检查，我会直接做好，不拿它来打扰你；需要你判断审美或方向的，我还是会停下来给你看。只有下面这些长期托付可以直接进行，随时可以逐项收回。',
    allowedCapabilitiesEmpty:
      '还没有长期托付。遇到需要你点头的事，我会先问；你也可以选「以后这类不用再问我」。',
    permissionActivityTitle: '最近自己做过的事',
    permissionActivityEmpty: '还没有记录。',
    revokeGrantConfirmTitle: '不再让 Ailora 自己做这件事？',
    revokeGrantConfirmBody: '已经做完的事会留在足迹里；之后遇到同类操作会重新问你。',
    revokeGrantConfirmConfirm: '收回',
    revokeGrantConfirmCancel: '先留着',
    revokeBtn: '收回',
    restoreDefaultPermissionsBtn: '恢复默认权限',
    safeStorageTitle: '安全存储',
    safeStorageDesc: '保存网站账号与密码，加密留存；对话模型看不到明文。',
    addBtn: '添加',
    safeStorageEmpty: '还没有保存的账号。点「添加」收进来。',
    deleteCredentialAria: '删除凭据',
    backToSafeStorage: '返回安全存储',
    newCredentialTitle: '添加凭据',
    editCredentialTitle: '编辑凭据',
    websiteOriginLabel: '网站站点（可选，用于同源匹配）',
    websiteUrlAria: '网站地址',
    websiteMatchesTemplate: '仅匹配完全相同的 {origin}',
    websiteInvalid: '请填写有效的 http(s) 网址或域名，不支持通配符。',
    nameLabel: '名称 *',
    namePlaceholder: '如 GitHub、个人邮箱',
    nameAria: '凭据名称',
    accountOptionalLabel: '账号（可选）',
    accountPlaceholder: '用户名或邮箱',
    accountAria: '账号或用户名',
    secretLabelCreate: '密码或令牌 *',
    secretLabelEdit: '新密码或令牌（留空保持不变）',
    secretPlaceholderCreate: '填写密码或访问令牌',
    secretPlaceholderEdit: '留空保持原密码',
    secretAria: '密码或令牌',
    hideSecretAria: '隐藏密码',
    showSecretAria: '显示密码',
    notesOptionalLabel: '备注（可选）',
    notesPlaceholder: '用途说明或补充提示',
    notesAria: '备注',
    deleteBtn: '删除',
    cancelBtn: '取消',
    savingBtn: '保存中…',
    saveBtn: '保存',
    resetConfirmTitle: '恢复默认权限？',
    resetConfirmBody:
      '所有长期托付和临时许可都会收回，默认网页策略与外部工具策略恢复默认，下次需要时会重新询问；已经完成的文件和邮件不会删除，对外发送、永久删除与付款仍会每次先确认。',
    resetConfirmConfirm: '确认恢复',
    emailTitle: '发件邮箱',
    emailDesc: '用这里的邮箱发出整理好的内容；授权码只加密留在本机，模型看不到。',
    emailEmpty: '还没有发件邮箱。加上之后，我才能替你把整理好的内容发出去。',
    addEmailBtn: '添加发件邮箱',
    backToEmailAccounts: '返回发件邮箱',
    newEmailTitle: '添加发件邮箱',
    editEmailTitle: '编辑发件邮箱',
    emailAddressLabel: '邮箱地址 *',
    emailAddressPlaceholder: 'name@example.com',
    emailAddressAria: '邮箱地址',
    emailDisplayNameLabel: '显示名（可选）',
    emailDisplayNamePlaceholder: '如 周报小组',
    emailDisplayNameAria: '显示名',
    emailAuthCodeLabelCreate: '授权码或密码 *',
    emailAuthCodeLabelEdit: '新授权码或密码（留空保持不变）',
    emailAuthCodePlaceholderCreate: '邮箱服务提供的授权码或密码',
    emailAuthCodePlaceholderEdit: '留空保持原授权码',
    emailAuthCodeAria: '授权码或密码',
    emailAdvancedTitle: '高级设置',
    emailAdvancedHint: '一般不用改；填写邮箱地址后会自动带出常用邮箱服务的默认值，也可自行调整。',
    emailHostLabel: '发信服务器',
    emailHostAria: '发信服务器',
    emailPortLabel: '端口',
    emailPortAria: '端口',
    emailSecureLabel: '使用加密连接',
    emailPresetNote: '已按邮箱服务自动填好，可在高级设置里修改。',
    emailTestBtn: '试一试连接',
    emailTestingBtn: '正在连接…',
    emailReauthRequired: '修改邮箱地址或发信服务器时，请重新填写授权码或密码。',
    emailTestOk: '连接成功，可以发信了。',
    emailTestAuthFailed: '没有登录成功，请检查邮箱地址和授权码。',
    emailTestEncryptionFailed: '加密连接没有建立，请检查端口和加密设置。',
    emailTestRejected: '邮箱服务没有接受这个地址，请检查后重试。',
    emailTestMissingSecret: '还没有可用的授权码，请填写后再试。',
    emailTestInvalidSettings: '邮箱地址、发信服务器或端口需要检查一下。',
    emailTestUnavailable: '这台设备暂时连不上邮箱服务，请稍后再试。',
    emailTestFailed: '暂时连接不上，请检查邮箱地址、授权码和高级设置。',
    emailRequired: '请填写邮箱地址。',
    emailInvalid: '请填写有效的邮箱地址。',
    emailAuthRequired: '请填写授权码或密码。',
    emailHostRequired: '请填写发信服务器。',
    emailPortInvalid: '端口需要是 1 到 65535 之间的数字。',
    emailCredentialMissing: '授权码还没有保存，请重新填写后再发信。',
    emailEditBtn: '编辑',
    emailEditAria: '编辑发件邮箱',
    emailDeleteAria: '删除发件邮箱',
    emailDeleteConfirmTitle: '删除这个发件邮箱？',
    emailDeleteConfirmBody: '删除后，之后自动发信会重新问你，授权码也会从保险箱里清理。',
    emailDeleteConfirmConfirm: '删除',
    emailDeleteConfirmCancel: '先留着',
    emailSavedToast: '发件邮箱已保存。',
    emailUpdatedToast: '发件邮箱已更新。',
    emailRemovedToast: '发件邮箱已删除。',
    emailVaultLocked: '保险箱还没有解锁，暂时无法保存授权码。',
    webConfirmOnTitle: '开启自动读网页？',
    webConfirmOffTitle: '关闭自动读网页？',
    webConfirmOnBody: '开启后，Ailora 可直接读取和检索公开网页；发信、删除与付款仍会先请你确认。',
    webConfirmOffBody:
      '关闭后，Ailora 不会自行打开链接或搜索资料；你贴进对话里的内容仍可照常整理。',
    webConfirmOnConfirm: '确认开启',
    webConfirmOffConfirm: '确认关闭',
  },
  plugins: {
    status: {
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
    sources: {
      builtin: '系统内置',
      url: '网址安装',
      upload: '压缩包上传',
      directory: '本地目录',
      conversation: '对话创建',
      'legacy-mcp': '旧版 MCP 迁移',
      'legacy-skill': '旧版技能迁移',
      legacy: '兼容接口',
    },
    componentTypeSkill: '技能',
    componentTypeExternalTool: '外部工具',
    componentTypeUnsupported: '不支持的内容',
    invalidHttpsUrl: '请填写 HTTPS 地址。',
    invalidSha256: '需要填好固定的 sha256（64 位小写十六进制）。',
    chooseArchiveFirst: '请先选择压缩包。',
    enterFolderFirst: '请填写目录路径。',
    previewCancelled: '已取消。',
    pluginInstalled: '插件已安装；需要的组件请逐项批准后使用。',
    importCancelled: '已取消导入。',
    approveBtn: '批准',
    revokeBtn: '撤销',
    disableBtn: '禁用',
    enableBtn: '启用',
    toolsPrefix: '工具：',
    allowedSitesPrefix: '允许站点：',
    usageTemplate: '使用 {used} 次（成功 {ok} · 失败 {failed}）',
    lastUsedTemplate: ' · 最近使用 {date}',
    quarantinePrefix: '隔离原因：',
    trialStatusPrefix: '试跑状态：',
    trialStatusLabels: {
      not_run: '未试跑',
      pending: '试跑中',
      passed: '通过',
      failed: '未通过',
      unavailable: '暂不可用',
    },
    trialBudgetNote: '最多花费 $0.25；试跑只作参考，不会自动启用组件。',
    dryRunBtn: '试跑',
    dryRunDesc:
      '在隔离环境中用 1 到 3 个样本试跑；组件本身不联网、不读取账号密码，也不会自动启用组件。',
    dryRunSampleLabelTemplate: '样本 {index}',
    dryRunSamplePlaceholder: '输入样本文本',
    dryRunExpectedLabel: '期望结果（可选）',
    dryRunExpectedPlaceholder: '期望结果（可选）',
    dryRunSampleAriaTemplate: '试跑样本 {index}',
    dryRunExpectedAriaTemplate: '样本 {index} 期望结果',
    dryRunAddSampleBtn: '添加样本',
    dryRunRemoveSampleBtn: '移除样本',
    dryRunSubmitBtn: '开始试跑',
    dryRunRunningBtn: '正在试跑…',
    dryRunInvalidSample: '请至少填写一个样本。',
    dryRunPassedToast: '试跑通过。',
    dryRunFailedToast: '试跑未通过，详情已记录。',
    dryRunUnavailableToast: '试跑未完成：并非所有样本都能执行，详情已记录。',
    consecutiveFailuresTemplate: '连续失败 {count} 次',
    quarantineConsecutiveFailures: '连续失败 3 次，已自动隔离',
    rollbackBtn: '恢复上一版本',
    restoreBtn: '恢复',
    rollbackComponentTitleTemplate: '把插件恢复到「{name}」上一次批准时的版本？',
    rollbackComponentBody:
      '会按当时的整包快照一起恢复插件（其他组件也会回到那个版本），已有审批保留；当前整包会留在本地历史里。',
    confirmRollbackBtn: '确认恢复上一版本',
    componentRolledBackToast: '已恢复上一版本。',
    restoreComponentTitleTemplate: '恢复组件「{name}」？',
    restoreComponentBody: '会解除自动隔离、清零连续失败次数，并从下一个新任务开始允许使用。',
    confirmRestoreBtn: '确认恢复',
    componentRestoredToast: '组件已恢复。',
    elicitationRequestsLabel: '补充信息请求',
    unsupportedLabel: '不支持',
    stdioElicitationUnsupported: '本地 stdio 传输不支持补充信息请求，始终按拒绝处理。',
    elicitationPolicyAria: '补充信息策略',
    elicitationPolicyLabel: '补充信息策略',
    elicitationAskFirst: '需要审批',
    elicitationDeny: '拒绝',
    riskLabel: '风险',
    defaultRiskAria: '默认风险等级',
    defaultRiskLabel: '默认风险等级',
    riskLow: '轻',
    riskMedium: '适中',
    riskHigh: '高',
    backToPlugins: '返回插件列表',
    pluginDetailsTitle: '插件详情',
    builtinReadOnlyNote: '系统内置插件只读保留，始终可用。',
    noComponentsYet: '这个插件里还没有组件。',
    removePluginBtn: '移除插件',
    pluginFallbackName: '',
    enablePluginTitleTemplate: '启用「{name}」？',
    disablePluginTitleTemplate: '禁用「{name}」？',
    enablePluginBody: '它已批准的工作手册与外部工具会从下一个新任务开始可用。',
    disablePluginBody: '正在进行的调用会被立刻拦住；已有审批会保留。',
    confirmEnableBtn: '确认启用',
    confirmDisableBtn: '确认禁用',
    pluginEnabledToast: '插件已启用。',
    pluginDisabledToast: '插件已禁用。',
    removePluginTitle: '移除这个插件？',
    removePluginBody: '它的组件、审批记录与本地插件数据都会被移除，且无法恢复。',
    confirmRemoveBtn: '确认移除',
    pluginRemovedToast: '插件已移除。',
    approveComponentTitleTemplate: '批准组件「{name}」？',
    revokeComponentTitleTemplate: '撤销组件「{name}」的授权？',
    disableComponentTitleTemplate: '禁用组件「{name}」？',
    enableComponentTitleTemplate: '启用组件「{name}」？',
    approveComponentBody: '从下一个新任务开始，该组件可以在所列工具与站点范围内运行。',
    revokeComponentBody: '授权会被移除，下一个新任务起不再运行。',
    disableComponentBody: '该组件的调用会立刻被拦住；已有审批会保留。',
    enableComponentBody: '该组件会从下一个新任务开始可用。',
    confirmApproveBtn: '确认批准',
    confirmRevokeBtn: '确认撤销',
    componentApprovedToast: '组件已批准。',
    componentRevokedToast: '已撤销组件授权。',
    componentDisabledToast: '组件已禁用。',
    componentEnabledToast: '组件已启用。',
    changeToolSettingsTitle: '更改外部工具设置？',
    changeToolSettingsBody:
      '更改此设置会改变组件摘要并重置已有批准，下一个任务运行前需要重新批准。',
    confirmSaveBtn: '确认保存',
    policySavedToast: '策略已保存。',
    pluginsTitle: '插件',
    pluginsDesc:
      '技能与外部工具统一收在这里。新增或更新内容从下一个新任务开始生效；禁用或移除外部工具会立刻拦住正在进行的调用。',
    auditHealthyToast: '插件检查完成，没有发现异常。',
    auditAttentionToast: '检查发现需要留意的插件。',
    auditBtn: '检查',
    closeBtn: '收起',
    addPluginBtn: '添加插件',
    auditSummaryTemplate: '{plugins} 个插件、{components} 个组件',
    quarantinedPrefix: '已隔离：',
    invalidPrefix: '无效：',
    unavailablePrefix: '不可用：',
    confirmImportPrefix: '确认导入：',
    noComponentsInPackage: '这个包里没有识别到组件。',
    cancelBtn: '取消',
    installingBtn: '正在安装…',
    installPluginBtn: '确认安装',
    sourceLabel: '安装来源',
    pluginSourceAria: '安装来源',
    sourceUrl: 'HTTPS 地址',
    sourceUpload: '上传压缩包',
    sourceDirectory: '本地目录',
    pinnedShaLabel: '固定 sha256 *',
    pinnedShaPlaceholder: '64 位小写十六进制',
    pluginShaAria: '插件 sha256',
    archiveUrlLabel: '压缩包地址 *',
    pluginArchiveUrlAria: '插件压缩包地址',
    pluginArchiveLabel: '插件压缩包（.zip）*',
    pluginArchiveFileAria: '插件压缩包文件',
    folderPathLabel: '目录路径 *',
    folderPathPlaceholder: '本机上的文件夹路径',
    pluginFolderPathAria: '插件目录路径',
    importFootnote: '预览确认前不会安装。外部工具组件安装后仍需逐项批准；密钥不会在对话里出现。',
    checkingBtn: '正在校验…',
    validatePreviewBtn: '校验并预览',
    pluginsEmpty: '还没有额外插件。可以通过网址、压缩包或本地目录添加。',
    componentCountTemplate: '{count} 个组件',
    removePluginAria: '移除插件',
    builtinTitle: '系统内置',
    builtinDesc: '随 Ailora 一同提供的只读技能。',
    readOnlyComponentCountTemplate: '{count} 个只读组件',
    reviewAuditFindings: '请查看上方的检查结果。',
  },
  devices: {
    pairingEyebrow: '多端同桌',
    pairingDesc: '把手机或另一台电脑也接到同一张桌前，扫码或打开链接就能一起使用。',
    pairNewDeviceBtn: '配对一台新设备',
    pairingQrAlt: '设备配对二维码',
    inviteExpired: '已过期 · 请重新生成',
    inviteValidUntilTemplate: '{time} 前有效',
    scanOrOpenTitle: '用新设备扫一扫，或直接打开链接',
    pairingStep1: '在新手机或新电脑上扫描二维码，或复制链接在浏览器里打开。',
    pairingStep2: '页面会自动读入配对编号与一次性口令，只需确认设备名称即可接入。',
    pairingStep3: '链接仅可使用一次；过期后重新点「配对一台新设备」即可。',
    pairingLinkAria: '配对链接',
    copiedBtn: '已复制',
    copyLinkBtn: '复制链接',
    hidePairingDetails: '收起配对编号与口令',
    showPairingDetails: '查看配对编号与口令',
    pairingIdLabel: '配对编号',
    copyPairingIdAria: '复制配对编号',
    oneTimeSecretLabel: '一次性口令',
    secretHiddenHint: '已隐藏 · 点右侧复制',
    copyOneTimeSecretAria: '复制一次性口令',
    noInviteEmpty:
      '当前没有待使用的配对链接。点右上角「配对一台新设备」，会生成二维码和链接，用新手机或新电脑扫一扫就能加入。',
    connectedEyebrow: '已连接',
    connectedDevicesTitle: '已连接的设备',
    connectedDevicesTitleCountTemplate: '已连接的设备（{count}）',
    connectedDevicesDesc:
      '每台设备各自登录。移除后该设备会立刻退出；对话与记忆仍安全留在这张桌前。',
    refreshBtn: '刷新',
    noActiveDevices: '还没有已连接的设备。',
    thisDeviceBadge: '当前设备',
    platforms: {
      web: '浏览器',
      pwa: '已安装的网页应用',
      ios: 'iPhone / iPad',
      android: 'Android',
      desktop: '桌面端',
      cli: '命令行',
    },
    lastActivePrefix: '最近活跃 ',
    pairedPrefix: '接入于 ',
    removeThisDevicePrompt: '移除这台设备？',
    removeConfirmBtn: '确认移除',
    cancelBtn: '取消',
    removeBtn: '移除',
    signedInHereNote: '正在这里使用',
    deviceRemovedToast: '已移除该设备。',
    removedDevicesHistoryOneTemplate: '历史中保留 {count} 台已移除设备。',
    removedDevicesHistoryManyTemplate: '历史中保留 {count} 台已移除设备。',
    backupScopes: {
      conversations: '对话与分支记录',
      memories: '自述、心性与记忆',
      library_files: '收藏文档与附件原件',
      boards_apps: '自定义应用',
      routines: '关注约定与计划',
      plugins: '插件与工作手册',
      settings: '主题与使用分寸偏好',
    },
    backupItemCountTemplate: '{count} 项',
    backupDownloadedToast: '备份压缩包已生成并下载。',
    backupEncryptedDownloadedToast: '加密备份已生成并下载。',
    backupEncryptToggle: '用口令加密这份备份',
    backupPassphraseLabel: '设置备份口令',
    backupPassphraseConfirmLabel: '再次输入口令',
    backupPassphraseHint: '至少 8 个字符；恢复这份备份时需要输入同一口令。',
    backupPassphraseMinError: '口令至少需要 8 个字符。',
    backupPassphraseMismatchError: '两次输入的口令不一致。',
    backupPassphraseWarning: '请妥善记下口令；如果遗忘，无法找回或解开这份备份。',
    backupShowPassphrase: '显示口令',
    backupHidePassphrase: '隐藏口令',
    restorePassphrasePrompt: '这是一份加密备份，请先输入导出时设置的口令进行预检：',
    restorePassphraseLabel: '输入解密口令',
    restorePassphraseRequiredError: '请输入备份口令。',
    restoreVerifyBtn: '验证并预检',
    restoreVerifyingBtn: '正在解密预检…',
    restoreCountLabels: {
      threads: '对话主题',
      messages: '对话消息',
      thread_summaries: '对话摘要',
      thread_episodes: '上下文片段',
      thread_pinned_facts: '置顶要点',
      goals: '关注事项',
      claims: '已确认记忆',
      identity_docs: '手稿文档',
      library_items: '收藏条目',
      library_item_revisions: '收藏改动记录',
      library_binary_files: '附件原件',
      boards: '自定义应用',
      app_kv_goal: '关注应用状态',
      app_kv_board: '应用本地状态',
      legacy_board_state_keys_skipped: '已跳过的旧版应用键值',
      autonomy_grants_runner_workspace_skipped: '已跳过的旧运行器目录授权',
      goal_workspaces: '关注文件区',
      goal_workspace_revisions: '文件区改动记录',
      goal_files: '文件区文档',
      goal_workspace_readme: '文件区说明',
      routines: '定期约定',
      autonomy_grants: '长期托付权限',
      email_accounts: '发件邮箱配置',
      plugins: '插件',
      plugin_files: '插件文件',
      runner_devices_cleared: '已清理的旧运行器设备',
      runner_pairing_codes_cleared: '已清理的旧配对码',
      runner_workspace_grants_cleared: '已清理的旧工作区授权',
    },
    restoreCountFallback: '其他数据项',
    restorePrecheckPrefix: '预检完成，确认恢复：',
    restoreMetadataOnly: '仅偏好设置',
    restoreConfirmBtn: '确认写入并恢复',
    restoreDoneToast: '备份已恢复生效。',
    restoreLegacyDoneToast: '备份已恢复完成。',
    resetTitle: '重置为初见状态',
    resetDesc:
      '清空对话、文件、任务、记忆、手稿、应用、回收站与未决请示，回到初次打开的样子。默认连私密凭据一起清除；不可撤销，请先备份。',
    resetCancelBtn: '取消',
    resetPrepareBtn: '准备重置…',
    resetCheckingPreview: '正在清点将被擦除的内容…',
    resetWillClearTitle: '将被清除',
    resetKeepModelsLabel: '保留已配置好的模型与密钥',
    resetKeepVaultLabel: '保留私密凭据与账号密码',
    resetBackupFirstBtn: '先导出一份备份',
    resetConfirmPlaceholder: '输入 RESET 确认清空',
    resettingBtn: '正在重置…',
    resetConfirmBtn: '彻底重置',
    runnerEyebrow: '外部代理',
    runnerTitle: '外部代理（本地运行器）',
    runnerDesc:
      '把本机已登录的外部代理经只主动联网的 ailora-runner 接入 Ailora。运行器不开放入站端口，配对令牌只保存在本机。',
    runnerDisabled: '当前未启用外部运行器。服务端以 AILORA_RUNNER_ENABLED=true 启动后才能配对。',
    runnerEmpty: '还没有接入的本地运行器。点「生成配对码」开始接入。',
    runnerGenerateBtn: '生成配对码',
    runnerGeneratingBtn: '正在生成…',
    runnerPairingCodeLabel: '一次性配对码',
    runnerCopyCodeAria: '复制配对码',
    runnerCopyCodeBtn: '复制配对码',
    runnerCodeExpiresTemplate: '{time} 前有效',
    runnerPairingSteps:
      '把配对码填入运行器配置的 pairing_code，再在运行器的电脑上执行 ailora-runner --config <配置文件>。配对码只能使用一次；过期后请重新生成。',
    runnerOnline: '在线',
    runnerOffline: '离线',
    runnerProfilesTemplate: '{count} 个代理配置',
    runnerWorkspacesTemplate: '{count} 个工作区可授权',
    runnerLastSeenPrefix: '最近在线 ',
    runnerRemovePrompt: '移除这台运行器？',
    runnerRemoveConfirmBtn: '确认移除',
    runnerRemoveBtn: '移除',
    runnerRemovedToast: '已移除该运行器，正在运行的任务会立即停止。',
  },
};

export const SETTINGS_EN: SettingsCopy = {
  shell: {
    seal: '笺',
    searchPlaceholder: 'Search settings…',
    searchAriaLabel: 'Search settings',
    contentAriaLabel: 'Settings content',
    tabs: {
      appearance: { label: 'Appearance', caption: 'Paper, type & language' },
      models: { label: 'Models', caption: 'Providers & three tiers' },
      memory: { label: 'Rhythm', caption: 'Memory, quiet & care' },
      security: { label: 'Access & Security', caption: 'Web, approvals & secrets' },
      usage: { label: 'Usage', caption: 'Tokens & estimated cost' },
      plugins: { label: 'Plugins', caption: 'Skills & external tools' },
      devices: { label: 'Devices & Backup', caption: 'Pairing, backup & reset' },
    },
  },
  appearance: {
    eyebrowPaper: 'Paper & Ink',
    eyebrowInterface: 'Interface',
    languageTitle: 'Language',
    localeLabels: { 'zh-CN': '中文', 'en-US': 'English' },
    eyebrowDisplay: 'Display',
    fontSizeTitle: 'Text size for interface & reading',
    fontSizeAria: 'Text size',
    fontScales: {
      small: 'Small',
      compact: 'Compact',
      comfortable: 'Comfort',
      large: 'Large',
      xlarge: 'XL',
    },
    fontSample: 'Ailora · calm words at your desk',
    motionTitle: 'Motion level',
    motionDesc:
      'Adjust the movement of the sound ribbon, cards, and page transitions; system Reduce Motion always wins.',
    motionAria: 'Motion level',
    motionLevels: {
      full: 'Full',
      soft: 'Soft',
      off: 'Off',
    },
    receiptEntryTitle: 'Show reply source entry',
    receiptEntryDesc:
      'Show a Receipt entry on the personality panel and message actions to review the quoted words and sources behind a reply.',
    liveAvatarDesc: 'Her portrait answers conversation with a soft, fading expression.',
    restoreDefaultPortraitToast: 'Default portrait restored.',
    defaultPortraitBtn: 'Default',
    companionSkinTitle: 'Portrait style',
    companionSkinDesc:
      'Classic keeps every animated loop; the four ink woodblocks switch instantly on this device.',
    companionSkinAria: 'Choose companion portrait style',
    companionSkins: {
      classic: 'Animated',
      bun: 'Bun',
      glasses: 'Glasses',
      long: 'Long hair',
      winter: 'Scarf',
    },
    replaySplashTitle: 'Opening ink reveal',
    replaySplashDesc: 'Replay the portrait-to-wordmark opening anytime without resetting.',
    replaySplashBtn: 'Replay',
    replaySplashAgain: 'Play again',
    replaySplashClose: 'Close',
  },
  security: {
    destinationLabelKey: 'destination_label_en',
    expiresTemplate: 'expires {date}',
    usedOfMaxLeftTemplate: '{used}/{max} used · {remaining} left',
    remainingTemplate: '{remaining} left',
    unlimited: 'Unlimited',
    nameRequired: 'Please enter a name.',
    secretRequired: 'Please enter the password or token.',
    invalidWebsite: 'Website must be a valid http(s) URL or hostname.',
    savedSafely: 'Saved safely.',
    updated: 'Updated.',
    capabilityRevokedToast: 'Withdrawn.',
    defaultsRestoredToast: 'Default permissions restored.',
    removedToast: 'Removed.',
    defaultPolicyTitle: 'Default policy',
    webReadingTitle: 'Automatic web reading',
    webReadingDescOn: 'Ailora may read and search public pages on her own.',
    webReadingDescOff: 'Ailora will not open links or search the web on her own.',
    webReadingFootnote:
      'Outbound messages, permanent deletes, and payments always ask for your confirmation.',
    allowedCapabilitiesTitle: "Ailora's own tasks",
    allowedCapabilitiesCountTemplate: '{count}',
    allowedCapabilitiesDesc:
      'Quiet local prep and checks with no outside effect are handled directly without bothering you; anything that needs your eye for style or direction still pauses for you. Only the long-term handovers below run on their own, and you can withdraw any of them.',
    allowedCapabilitiesEmpty:
      'Nothing handed over yet. When something needs your nod, I will ask first. You can also choose "don\'t ask me again for this".',
    permissionActivityTitle: 'Recently handled on its own',
    permissionActivityEmpty: 'Nothing recorded yet.',
    revokeGrantConfirmTitle: 'Stop letting Ailora do this on its own?',
    revokeGrantConfirmBody: 'Finished work stays in Footprints; similar actions will ask again.',
    revokeGrantConfirmConfirm: 'Withdraw',
    revokeGrantConfirmCancel: 'Keep it',
    revokeBtn: 'Withdraw',
    restoreDefaultPermissionsBtn: 'Restore default permissions',
    safeStorageTitle: 'Safe storage',
    safeStorageDesc: 'Keep site accounts and passwords encrypted; models never see the plaintext.',
    addBtn: 'Add',
    safeStorageEmpty: 'Nothing saved yet. Add a site account to keep it here.',
    deleteCredentialAria: 'Delete credential',
    backToSafeStorage: 'Back',
    newCredentialTitle: 'New credential',
    editCredentialTitle: 'Edit credential',
    websiteOriginLabel: 'Website origin (optional)',
    websiteUrlAria: 'Website URL',
    websiteMatchesTemplate: 'Matches exactly {origin}',
    websiteInvalid: 'Enter an http(s) URL or hostname; wildcards are not allowed.',
    nameLabel: 'Name *',
    namePlaceholder: 'e.g. GitHub, Cloud Console',
    nameAria: 'Credential name',
    accountOptionalLabel: 'Account (optional)',
    accountPlaceholder: 'Username or email',
    accountAria: 'Username',
    secretLabelCreate: 'Password or token *',
    secretLabelEdit: 'New password or token (blank keeps current)',
    secretPlaceholderCreate: 'Enter password or token',
    secretPlaceholderEdit: 'Leave blank to keep current',
    secretAria: 'Password or token',
    hideSecretAria: 'Hide secret',
    showSecretAria: 'Show secret',
    notesOptionalLabel: 'Notes (optional)',
    notesPlaceholder: 'Usage reminder or hint',
    notesAria: 'Notes',
    deleteBtn: 'Delete',
    cancelBtn: 'Cancel',
    savingBtn: 'Saving…',
    saveBtn: 'Save',
    resetConfirmTitle: 'Restore default permissions?',
    resetConfirmBody:
      'All long-term handovers and temporary permissions are withdrawn, and the default web and external-tool policies return to defaults; Ailora will ask again next time. Finished files and emails are kept. Outbound sends, permanent deletes, and payments still ask every time.',
    resetConfirmConfirm: 'Restore defaults',
    emailTitle: 'Sender email',
    emailDesc:
      'Use this address to send prepared content; the authorization code stays encrypted on this device and models never see it.',
    emailEmpty: 'No sender email yet. Add one, and Ailora can send prepared content for you.',
    addEmailBtn: 'Add sender email',
    backToEmailAccounts: 'Back to sender email',
    newEmailTitle: 'Add sender email',
    editEmailTitle: 'Edit sender email',
    emailAddressLabel: 'Email address *',
    emailAddressPlaceholder: 'name@example.com',
    emailAddressAria: 'Email address',
    emailDisplayNameLabel: 'Display name (optional)',
    emailDisplayNamePlaceholder: 'e.g. Weekly notes',
    emailDisplayNameAria: 'Display name',
    emailAuthCodeLabelCreate: 'Authorization code or password *',
    emailAuthCodeLabelEdit: 'New authorization code or password (leave blank to keep current)',
    emailAuthCodePlaceholderCreate: 'Authorization code or password from your email provider',
    emailAuthCodePlaceholderEdit: 'Leave blank to keep the current code',
    emailAuthCodeAria: 'Authorization code or password',
    emailAdvancedTitle: 'Advanced settings',
    emailAdvancedHint:
      'Usually nothing to change; common provider defaults appear after you enter the email address, and you can adjust them.',
    emailHostLabel: 'Outgoing mail server',
    emailHostAria: 'Outgoing mail server',
    emailPortLabel: 'Port',
    emailPortAria: 'Port',
    emailSecureLabel: 'Use an encrypted connection',
    emailPresetNote: 'Filled from your email provider; adjust in advanced settings if needed.',
    emailTestBtn: 'Test connection',
    emailTestingBtn: 'Connecting…',
    emailReauthRequired:
      'Enter the authorization code again when changing the sender address or mail server.',
    emailTestOk: 'Connected. Ready to send.',
    emailTestAuthFailed: 'Sign-in did not work. Check the email address and authorization code.',
    emailTestEncryptionFailed:
      'The encrypted connection could not be established. Check the port and encryption setting.',
    emailTestRejected: 'The mail service did not accept this address. Check it and try again.',
    emailTestMissingSecret: 'No authorization code yet. Fill it in and try again.',
    emailTestInvalidSettings: 'Check the email address, outgoing mail server, and port.',
    emailTestUnavailable: 'This device cannot reach the mail service right now. Try again later.',
    emailTestFailed:
      'Could not connect. Check the email address, authorization code, and advanced settings.',
    emailRequired: 'Enter an email address.',
    emailInvalid: 'Enter a valid email address.',
    emailAuthRequired: 'Enter the authorization code or password.',
    emailHostRequired: 'Enter the outgoing mail server.',
    emailPortInvalid: 'Port must be a number from 1 to 65535.',
    emailCredentialMissing:
      'The authorization code is not saved yet. Fill it in again before sending.',
    emailEditBtn: 'Edit',
    emailEditAria: 'Edit sender email',
    emailDeleteAria: 'Delete sender email',
    emailDeleteConfirmTitle: 'Delete this sender email?',
    emailDeleteConfirmBody:
      'Future automatic sends will ask you again, and the authorization code will be cleared from safe storage.',
    emailDeleteConfirmConfirm: 'Delete',
    emailDeleteConfirmCancel: 'Keep it',
    emailSavedToast: 'Sender email saved.',
    emailUpdatedToast: 'Sender email updated.',
    emailRemovedToast: 'Sender email removed.',
    emailVaultLocked: 'Safe storage is locked, so the authorization code cannot be saved yet.',
    webConfirmOnTitle: 'Turn on automatic web reading?',
    webConfirmOffTitle: 'Turn off automatic web reading?',
    webConfirmOnBody:
      'Ailora can read and search public pages on her own. Messages, deletes, and payments still ask first.',
    webConfirmOffBody:
      'Ailora will stop opening links or searching on her own. Content you paste in chat still works.',
    webConfirmOnConfirm: 'Turn on',
    webConfirmOffConfirm: 'Turn off',
  },
  plugins: {
    status: {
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
    sources: {
      builtin: 'Built-in',
      url: 'From URL',
      upload: 'Uploaded archive',
      directory: 'Local folder',
      conversation: 'Created in chat',
      'legacy-mcp': 'Migrated MCP',
      'legacy-skill': 'Migrated skill',
      legacy: 'Compatibility API',
    },
    componentTypeSkill: 'Skill',
    componentTypeExternalTool: 'External tool',
    componentTypeUnsupported: 'Unsupported',
    invalidHttpsUrl: 'Use an HTTPS URL.',
    invalidSha256: 'A pinned lowercase sha256 (64 hex chars) is required.',
    chooseArchiveFirst: 'Choose an archive first.',
    enterFolderFirst: 'Enter a folder path.',
    previewCancelled: 'Cancelled.',
    pluginInstalled: 'Plugin installed. Approve its components before use.',
    importCancelled: 'Import cancelled.',
    approveBtn: 'Approve',
    revokeBtn: 'Revoke',
    disableBtn: 'Disable',
    enableBtn: 'Enable',
    toolsPrefix: 'Tools: ',
    allowedSitesPrefix: 'Allowed sites: ',
    usageTemplate: 'Used {used} times ({ok} ok · {failed} failed)',
    lastUsedTemplate: ' · Last used {date}',
    quarantinePrefix: 'Quarantine: ',
    trialStatusPrefix: 'Trial status: ',
    trialStatusLabels: {
      not_run: 'Not run',
      pending: 'Running',
      passed: 'Passed',
      failed: 'Failed',
      unavailable: 'Unavailable',
    },
    trialBudgetNote: 'Up to $0.25; a trial is for reference only and never enables the component.',
    dryRunBtn: 'Dry run',
    dryRunDesc:
      'Run 1 to 3 samples in a clean room. It cannot use the network, read stored credentials, or enable the component.',
    dryRunSampleLabelTemplate: 'Sample {index}',
    dryRunSamplePlaceholder: 'Enter sample input',
    dryRunExpectedLabel: 'Expected result (optional)',
    dryRunExpectedPlaceholder: 'Expected result (optional)',
    dryRunSampleAriaTemplate: 'Trial sample {index}',
    dryRunExpectedAriaTemplate: 'Expected result for sample {index}',
    dryRunAddSampleBtn: 'Add sample',
    dryRunRemoveSampleBtn: 'Remove sample',
    dryRunSubmitBtn: 'Start trial',
    dryRunRunningBtn: 'Running trial…',
    dryRunInvalidSample: 'Fill in at least one sample.',
    dryRunPassedToast: 'Trial passed.',
    dryRunFailedToast: 'Trial failed. Details were recorded.',
    dryRunUnavailableToast: 'Trial incomplete: not all samples could run. Details were recorded.',
    consecutiveFailuresTemplate: '{count} consecutive failure(s)',
    quarantineConsecutiveFailures: 'Quarantined automatically after 3 consecutive failures',
    rollbackBtn: 'Restore previous version',
    restoreBtn: 'Restore',
    rollbackComponentTitleTemplate: 'Restore the plugin to when {name} was last approved?',
    rollbackComponentBody:
      "This restores the plugin's full package from that point (other components return to that version too) and keeps existing approvals; the current package stays in local history.",
    confirmRollbackBtn: 'Confirm restore',
    componentRolledBackToast: 'Previous version restored.',
    restoreComponentTitleTemplate: 'Restore {name}?',
    restoreComponentBody:
      'This clears the automatic quarantine and failure count, and allows the component again from the next new task.',
    confirmRestoreBtn: 'Confirm restore',
    componentRestoredToast: 'Component restored.',
    elicitationRequestsLabel: 'Additional info requests',
    unsupportedLabel: 'Unsupported',
    stdioElicitationUnsupported: 'stdio transport cannot request additional info; always declined.',
    elicitationPolicyAria: 'Elicitation policy',
    elicitationPolicyLabel: 'Additional info policy',
    elicitationAskFirst: 'Ask me first',
    elicitationDeny: 'Decline',
    riskLabel: 'Risk',
    defaultRiskAria: 'Default risk tier',
    defaultRiskLabel: 'Default risk tier',
    riskLow: 'Light',
    riskMedium: 'Moderate',
    riskHigh: 'High',
    backToPlugins: 'Back to plugins',
    pluginDetailsTitle: 'Plugin details',
    builtinReadOnlyNote: 'Built-in system plugins are read-only and always available.',
    noComponentsYet: 'This plugin has no components yet.',
    removePluginBtn: 'Remove plugin',
    pluginFallbackName: 'plugin',
    enablePluginTitleTemplate: 'Enable {name}?',
    disablePluginTitleTemplate: 'Disable {name}?',
    enablePluginBody:
      'Its approved skills and external tools become available from the next new task.',
    disablePluginBody:
      'Active calls to its external tools are blocked immediately; existing approvals are kept.',
    confirmEnableBtn: 'Enable',
    confirmDisableBtn: 'Disable',
    pluginEnabledToast: 'Plugin enabled.',
    pluginDisabledToast: 'Plugin disabled.',
    removePluginTitle: 'Remove this plugin?',
    removePluginBody:
      'Its components, approvals and local plugin data will be removed. This cannot be undone.',
    confirmRemoveBtn: 'Remove',
    pluginRemovedToast: 'Plugin removed.',
    approveComponentTitleTemplate: 'Approve {name}?',
    revokeComponentTitleTemplate: 'Revoke approval for {name}?',
    disableComponentTitleTemplate: 'Disable {name}?',
    enableComponentTitleTemplate: 'Enable {name}?',
    approveComponentBody:
      'The component can run within its listed tools and sites starting from the next new task.',
    revokeComponentBody: 'Its approval is removed and calls stop on the next new task.',
    disableComponentBody: 'Calls to this component are blocked immediately; its approval is kept.',
    enableComponentBody: 'The component becomes available starting from the next new task.',
    confirmApproveBtn: 'Approve',
    confirmRevokeBtn: 'Revoke',
    componentApprovedToast: 'Component approved.',
    componentRevokedToast: 'Approval revoked.',
    componentDisabledToast: 'Component disabled.',
    componentEnabledToast: 'Component enabled.',
    changeToolSettingsTitle: 'Change external tool settings?',
    changeToolSettingsBody:
      'Changing this setting changes the component digest and resets its approval; re-approval is required before the next run.',
    confirmSaveBtn: 'Save',
    policySavedToast: 'Policy saved.',
    pluginsTitle: 'Plugins',
    pluginsDesc:
      'One home for skills and external tools. Installed content changes take effect on the next new task; disabling or removing an external tool blocks its calls immediately.',
    auditHealthyToast: 'All plugins look healthy.',
    auditAttentionToast: 'Some plugins need attention.',
    auditBtn: 'Audit',
    closeBtn: 'Close',
    addPluginBtn: 'Add plugin',
    auditSummaryTemplate: '{plugins} plugin(s), {components} component(s)',
    quarantinedPrefix: 'Quarantined: ',
    invalidPrefix: 'Invalid: ',
    unavailablePrefix: 'Unavailable: ',
    confirmImportPrefix: 'Confirm import: ',
    noComponentsInPackage: 'No components were found in this package.',
    cancelBtn: 'Cancel',
    installingBtn: 'Installing…',
    installPluginBtn: 'Install plugin',
    sourceLabel: 'Source',
    pluginSourceAria: 'Plugin source',
    sourceUrl: 'HTTPS URL',
    sourceUpload: 'Upload zip',
    sourceDirectory: 'Local folder',
    pinnedShaLabel: 'Pinned sha256 *',
    pinnedShaPlaceholder: '64 lowercase hex characters',
    pluginShaAria: 'Plugin sha256',
    archiveUrlLabel: 'Archive URL *',
    pluginArchiveUrlAria: 'Plugin archive URL',
    pluginArchiveLabel: 'Plugin archive (.zip) *',
    pluginArchiveFileAria: 'Plugin archive file',
    folderPathLabel: 'Folder path *',
    folderPathPlaceholder: 'Path on this device',
    pluginFolderPathAria: 'Plugin folder path',
    importFootnote:
      'Nothing is installed until you confirm the preview. MCP components still need per-component approval afterwards; secrets never go into chat.',
    checkingBtn: 'Checking…',
    validatePreviewBtn: 'Validate & preview',
    pluginsEmpty: 'No extra plugins yet. Add one by URL, zip upload, or a local folder.',
    componentCountTemplate: '{count} component(s)',
    removePluginAria: 'Remove plugin',
    builtinTitle: 'Built-in',
    builtinDesc: 'Read-only skills shipped with Ailora.',
    readOnlyComponentCountTemplate: '{count} read-only component(s)',
    reviewAuditFindings: 'Review the audit findings above.',
  },
  devices: {
    pairingEyebrow: 'Companionship',
    pairingDesc:
      'Add a phone or another computer to the same desk. Pairing only takes one scan or link.',
    pairNewDeviceBtn: 'Pair New Device',
    pairingQrAlt: 'Device pairing QR code',
    inviteExpired: 'Expired · generate a new one',
    inviteValidUntilTemplate: 'Valid until {time}',
    scanOrOpenTitle: 'Scan with the new device, or open the link',
    pairingStep1: 'On the new phone or computer, scan this code or open the link below.',
    pairingStep2:
      'The page reads the pairing ID and one-time secret automatically — just confirm the device name.',
    pairingStep3: 'Single-use only. If it expires, tap “Pair New Device” again.',
    pairingLinkAria: 'Pairing link',
    copiedBtn: 'Copied',
    copyLinkBtn: 'Copy link',
    hidePairingDetails: 'Hide pairing ID & secret',
    showPairingDetails: 'Show pairing ID & secret',
    pairingIdLabel: 'Pairing ID',
    copyPairingIdAria: 'Copy pairing ID',
    oneTimeSecretLabel: 'One-time secret',
    secretHiddenHint: 'Hidden · tap copy',
    copyOneTimeSecretAria: 'Copy one-time secret',
    noInviteEmpty:
      'No pairing invite active. Tap “Pair New Device” to create a QR code and link for a new phone or computer.',
    connectedEyebrow: 'Connected',
    connectedDevicesTitle: 'Connected devices',
    connectedDevicesTitleCountTemplate: 'Connected devices ({count})',
    connectedDevicesDesc:
      'Each device has its own session. Removing a device signs it out immediately; conversations and memories stay on this desk.',
    refreshBtn: 'Refresh',
    noActiveDevices: 'No active devices yet.',
    thisDeviceBadge: 'This device',
    platforms: {
      web: 'Browser',
      pwa: 'Installed web app',
      ios: 'iPhone / iPad',
      android: 'Android',
      desktop: 'Desktop',
      cli: 'Command line',
    },
    lastActivePrefix: 'Last active ',
    pairedPrefix: 'Paired ',
    removeThisDevicePrompt: 'Remove this device?',
    removeConfirmBtn: 'Remove',
    cancelBtn: 'Cancel',
    removeBtn: 'Remove',
    signedInHereNote: 'Signed in here',
    deviceRemovedToast: 'Device removed.',
    removedDevicesHistoryOneTemplate: '{count} removed device kept in history.',
    removedDevicesHistoryManyTemplate: '{count} removed devices kept in history.',
    backupScopes: {
      conversations: 'Conversations & Branches',
      memories: 'Identity & Memories',
      library_files: 'Collection Files & Media',
      boards_apps: 'Custom Apps',
      routines: 'Routines & Schedules',
      plugins: 'Plugins & Skills',
      settings: 'Themes & Preferences',
    },
    backupItemCountTemplate: '{count} items',
    backupDownloadedToast: 'Backup archive downloaded.',
    backupEncryptedDownloadedToast: 'Encrypted backup downloaded.',
    backupEncryptToggle: 'Encrypt this backup with a passphrase',
    backupPassphraseLabel: 'New backup passphrase',
    backupPassphraseConfirmLabel: 'Confirm passphrase',
    backupPassphraseHint: 'At least 8 characters. You will need this passphrase to restore.',
    backupPassphraseMinError: 'Passphrase must be at least 8 characters.',
    backupPassphraseMismatchError: 'Passphrases do not match.',
    backupPassphraseWarning: 'Keep this passphrase safe. Lost passphrases cannot be recovered.',
    backupShowPassphrase: 'Show passphrase',
    backupHidePassphrase: 'Hide passphrase',
    restorePassphrasePrompt: 'This backup is encrypted. Enter its passphrase to preview:',
    restorePassphraseLabel: 'Backup decryption passphrase',
    restorePassphraseRequiredError: 'Enter the backup passphrase.',
    restoreVerifyBtn: 'Verify & preview',
    restoreVerifyingBtn: 'Decrypting preview...',
    restoreCountLabels: {
      threads: 'Conversations',
      messages: 'Messages',
      thread_summaries: 'Conversation summaries',
      thread_episodes: 'Context episodes',
      thread_pinned_facts: 'Pinned facts',
      goals: 'Watch items',
      claims: 'Confirmed memories',
      identity_docs: 'Identity notes',
      library_items: 'Collection items',
      library_item_revisions: 'Collection revisions',
      library_binary_files: 'Attachments',
      boards: 'Custom apps',
      app_kv_goal: 'Watch app state',
      app_kv_board: 'App saved state',
      legacy_board_state_keys_skipped: 'Skipped legacy app keys',
      autonomy_grants_runner_workspace_skipped: 'Skipped legacy runner workspace grants',
      goal_workspaces: 'Watch file areas',
      goal_workspace_revisions: 'File area revisions',
      goal_files: 'File area documents',
      goal_workspace_readme: 'File area overview',
      routines: 'Scheduled routines',
      autonomy_grants: 'Standing permissions',
      email_accounts: 'Sender email accounts',
      plugins: 'Plugins',
      plugin_files: 'Plugin files',
      runner_devices_cleared: 'Cleared runner devices',
      runner_pairing_codes_cleared: 'Cleared runner pairing codes',
      runner_workspace_grants_cleared: 'Cleared runner workspace grants',
    },
    restoreCountFallback: 'Other items',
    restorePrecheckPrefix: 'Ready to restore: ',
    restoreMetadataOnly: 'Metadata settings only',
    restoreConfirmBtn: 'Confirm Restore',
    restoreDoneToast: 'Workspace restored cleanly.',
    restoreLegacyDoneToast: 'Restored cleanly.',
    resetTitle: 'Reset to Fresh Start',
    resetDesc:
      'Clear chats, files, runs, memories, notes, apps, recycle bin, and pending requests back to a fresh start. Private credentials are cleared too unless kept. This cannot be undone.',
    resetCancelBtn: 'Cancel',
    resetPrepareBtn: 'Reset...',
    resetCheckingPreview: 'Checking what will be cleared…',
    resetWillClearTitle: 'Will be cleared',
    resetKeepModelsLabel: 'Keep model setup & keys',
    resetKeepVaultLabel: 'Keep personal credentials',
    resetBackupFirstBtn: 'Backup first',
    resetConfirmPlaceholder: 'Type RESET to confirm',
    resettingBtn: 'Resetting...',
    resetConfirmBtn: 'Reset Everything',
    runnerEyebrow: 'External agents',
    runnerTitle: 'External agents (local runner)',
    runnerDesc:
      'Connect locally logged-in external agents through the outbound-only ailora-runner. It opens no inbound ports and keeps the device token on this computer.',
    runnerDisabled:
      'External runner support is off. Start the server with AILORA_RUNNER_ENABLED=true before pairing.',
    runnerEmpty: 'No local runner connected yet. Generate a pairing code to start.',
    runnerGenerateBtn: 'Generate pairing code',
    runnerGeneratingBtn: 'Generating...',
    runnerPairingCodeLabel: 'One-time pairing code',
    runnerCopyCodeAria: 'Copy pairing code',
    runnerCopyCodeBtn: 'Copy code',
    runnerCodeExpiresTemplate: 'Valid until {time}',
    runnerPairingSteps:
      'Put the pairing code into pairing_code in the runner config, then run ailora-runner --config <config file> on the runner computer. Each code works once; regenerate it after expiry.',
    runnerOnline: 'Online',
    runnerOffline: 'Offline',
    runnerProfilesTemplate: '{count} agent profiles',
    runnerWorkspacesTemplate: '{count} allowed workspaces',
    runnerLastSeenPrefix: 'Last seen ',
    runnerRemovePrompt: 'Remove this runner?',
    runnerRemoveConfirmBtn: 'Remove',
    runnerRemoveBtn: 'Remove',
    runnerRemovedToast: 'Runner removed; active tasks stop immediately.',
  },
};
