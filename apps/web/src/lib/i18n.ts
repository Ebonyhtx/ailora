import type { PresenceState } from '@ailora/protocol';
import type { LocaleCode } from './types.js';

export interface CopyBundle {
  readonly skipToComposer: string;
  readonly ribbonDialogue: string;
  readonly ribbonWatch: string;
  readonly ribbonCollection: string;
  readonly ribbonAddApp: string;
  readonly navSearch: string;
  readonly navSettings: string;
  readonly navDockSplit: string;
  readonly navExpandFull: string;
  readonly branchMain: string;
  readonly branchHeading: string;
  readonly branchNewPlaceholder: string;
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
  readonly companionCommitments: string;
  readonly companionShowAllCommitments: string;
  readonly companionCollapseCommitments: string;
  readonly todayLabel: string;
  readonly yesterdayLabel: string;
  readonly docTitles: {
    readonly 'IDENTITY.md': string;
    readonly 'SOUL.md': string;
    readonly 'MEMORY.md': string;
  };
  readonly docNotes: {
    readonly 'IDENTITY.md': string;
    readonly 'SOUL.md': string;
    readonly 'MEMORY.md': string;
  };
  readonly docSaved: string;
  readonly docSaving: string;
  readonly docSaveBtn: string;
  readonly requestStatus: {
    readonly pending: string;
    readonly approved: string;
    readonly denied: string;
    readonly expired: string;
  };
  readonly whisperEditPortrait: string;
  readonly whisperCreateApp: string;
  readonly composerPlaceholder: string;
  readonly composerSend: string;
  readonly composerStop: string;
  readonly composerAttach: string;
  readonly composerVoice: string;
  readonly voiceUnsupported: string;
  readonly memoryHonesty: string;
  readonly chapterSeal: string;
  readonly pendingSync: string;
  readonly closeLabel: string;
  readonly backLabel: string;
  readonly approveOnce: string;
  readonly approveRun: string;
  readonly denyBtn: string;
  readonly citeToChat: string;
  readonly pinToRibbon: string;
  readonly moveToCollection: string;
  readonly watchTitle: string;
  readonly watchCompletedTitle: string;
  readonly watchAddPlaceholder: string;
  readonly collectionTitle: string;
  readonly collectionUpload: string;
  readonly collectionDeviceFiles: string;
  readonly searchPlaceholder: string;
  readonly searchClaimsHeading: string;
  readonly searchMessagesHeading: string;
  readonly presenceLabels: Record<PresenceState, string>;
}

const ZH: CopyBundle = {
  skipToComposer: '跳至输入框',
  ribbonDialogue: '对话',
  ribbonWatch: '关注',
  ribbonCollection: '收藏',
  ribbonAddApp: '新建应用',
  navSearch: '翻找',
  navSettings: '设置',
  navDockSplit: '并排对照',
  navExpandFull: '展开全屏',
  branchMain: '主线',
  branchHeading: '对话切换',
  branchNewPlaceholder: '开启一条支线…',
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
  companionCommitments: '约定',
  companionShowAllCommitments: '查看所有约定',
  companionCollapseCommitments: '收起约定',
  todayLabel: '今天',
  yesterdayLabel: '昨天',
  docTitles: {
    'IDENTITY.md': '自述',
    'SOUL.md': '心性',
    'MEMORY.md': '记忆',
  },
  docNotes: {
    'IDENTITY.md':
      '关于这份手稿。它记着你替我取的称呼、性情与模样。每次开口前我都会先翻看一眼，我们一起改过的细节都会安安静静留在这里。',
    'SOUL.md':
      '关于这份手稿。它写着我与你相处时的分寸、脾气与原则。它不是死板的设定，会随着日子慢慢长出新的默契，你随时都能提笔修改。',
    'MEMORY.md':
      '关于这份手稿。这里收着关于你、关于你的生活里真正值得长久记住的事。夜间整理时我会替你顺理一遍；凡是你想添上的，或者想划去的，随时直说便是。',
  },
  docSaved: '已留存',
  docSaving: '正在写下…',
  docSaveBtn: '保存',
  requestStatus: {
    pending: '待定',
    approved: '已同意',
    denied: '已拒绝',
    expired: '已过期',
  },
  whisperEditPortrait: '请把虚拟形象改成 ',
  whisperCreateApp: '我要创建一个应用关于 ',
  composerPlaceholder: '写点什么，或顺手交代一件事…',
  composerSend: '寄出',
  composerStop: '停笔',
  composerAttach: '放入收藏',
  composerVoice: '语音输入',
  voiceUnsupported: '当前浏览器暂不支持本地语音识别。',
  memoryHonesty: '删掉一段对话，不会抹掉我记住的事',
  chapterSeal: '笺',
  pendingSync: '同步中',
  closeLabel: '收合',
  backLabel: '返回',
  approveOnce: '这一次准行',
  approveRun: '本轮内准行',
  denyBtn: '先不了',
  citeToChat: '带去对话',
  pinToRibbon: '放到书签栏',
  moveToCollection: '移回收藏',
  watchTitle: '关注',
  watchCompletedTitle: '已完成',
  watchAddPlaceholder: '加一件希望我留心盯着的事…',
  collectionTitle: '收藏',
  collectionUpload: '上传文件',
  collectionDeviceFiles: '设备文件',
  searchPlaceholder: '在记忆与旧信里翻找…',
  searchClaimsHeading: '记住的事',
  searchMessagesHeading: '过往对谈',
  presenceLabels: {
    idle: '在侧静候',
    listening: '正细听你说',
    working: '正在静心处理',
    wait: '等你点个头',
    quiet: '夜深轻声',
    done: '刚办妥了',
  },
};

const EN: CopyBundle = {
  skipToComposer: 'Skip to composer',
  ribbonDialogue: 'Dialogue',
  ribbonWatch: 'Watch',
  ribbonCollection: 'Library',
  ribbonAddApp: 'Create App',
  navSearch: 'Search',
  navSettings: 'Settings',
  navDockSplit: 'Dock Side-by-Side',
  navExpandFull: 'Expand Fullscreen',
  branchMain: 'Main',
  branchHeading: 'Threads',
  branchNewPlaceholder: 'Start a side branch…',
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
  companionCommitments: 'Routines',
  companionShowAllCommitments: 'View all routines',
  companionCollapseCommitments: 'Collapse',
  todayLabel: 'Today',
  yesterdayLabel: 'Yesterday',
  docTitles: {
    'IDENTITY.md': 'Self',
    'SOUL.md': 'Soul',
    'MEMORY.md': 'Memory',
  },
  docNotes: {
    'IDENTITY.md':
      'About this note. It holds the name, presence, and look we chose together, refreshed gently whenever things evolve.',
    'SOUL.md':
      'About this note. It captures temperament, tone, and principles for how we work and stay present together.',
    'MEMORY.md':
      'About this note. Durable facts, preferences, and ongoing commitments kept tidy across quiet nightly passes.',
  },
  docSaved: 'Saved',
  docSaving: 'Saving…',
  docSaveBtn: 'Save',
  requestStatus: {
    pending: 'Pending',
    approved: 'Approved',
    denied: 'Declined',
    expired: 'Expired',
  },
  whisperEditPortrait: 'Change look to ',
  whisperCreateApp: 'Create an app about ',
  composerPlaceholder: 'Write something, or leave a gentle note…',
  composerSend: 'Send',
  composerStop: 'Stop',
  composerAttach: 'Add to Collection',
  composerVoice: 'Voice Input',
  voiceUnsupported: 'Speech input is not enabled in this browser.',
  memoryHonesty: 'Deleting a conversation never erases what I remember.',
  chapterSeal: '笺',
  pendingSync: 'Syncing',
  closeLabel: 'Close',
  backLabel: 'Back',
  approveOnce: 'Allow Once',
  approveRun: 'Allow This Task',
  denyBtn: 'Not Now',
  citeToChat: 'Discuss in Chat',
  pinToRibbon: 'Pin to Ribbon',
  moveToCollection: 'Move to Collection',
  watchTitle: 'Watch',
  watchCompletedTitle: 'Completed',
  watchAddPlaceholder: 'Add something to keep an eye on…',
  collectionTitle: 'Collection',
  collectionUpload: 'Upload',
  collectionDeviceFiles: 'Device Files',
  searchPlaceholder: 'Search memories and past letters…',
  searchClaimsHeading: 'Remembered Facts',
  searchMessagesHeading: 'Past Conversations',
  presenceLabels: {
    idle: 'Quietly Present',
    listening: 'Listening Closely',
    working: 'Working Quietly',
    wait: 'Awaiting Your Nod',
    quiet: 'Quiet Hours',
    done: 'Done',
  },
};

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
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length < 5) return cronExpr;
  const [min = '*', hour = '*', dom = '*', , dow = '*'] = parts;
  const hh = hour.padStart(2, '0');
  const mm = min.padStart(2, '0');
  if (dom === '*' && dow === '*') {
    return locale === 'en-US' ? `Daily ${hh}:${mm}` : `每日 ${hh}:${mm}`;
  }
  if (dow !== '*' && dom === '*') {
    const namesZh: Record<string, string> = {
      '0': '周日',
      '1': '周一',
      '2': '周二',
      '3': '周三',
      '4': '周四',
      '5': '周五',
      '6': '周六',
      '7': '周日',
    };
    const w = namesZh[dow] ?? `周${dow}`;
    return locale === 'en-US' ? `Weekly ${hh}:${mm}` : `每${w} ${hh}:${mm}`;
  }
  return locale === 'en-US' ? `Scheduled ${hh}:${mm}` : `定时 ${hh}:${mm}`;
}
