import type { FocusMode, PresenceState } from '@ailora/protocol';
import type { LocaleCode } from './types.js';

export interface CopyBundle {
  readonly appTitle: string;
  readonly skipToComposer: string;
  readonly navDialogue: string;
  readonly navBranchPopover: string;
  readonly navNewBranchPlaceholder: string;
  readonly navCreateBranch: string;
  readonly navNotes: string;
  readonly navHome: string;
  readonly navAddBoardWhisper: string;
  readonly navSpreadToggle: string;
  readonly navSearch: string;
  readonly navSettings: string;
  readonly navDrawerOpen: string;
  readonly drawerTitle: string;
  readonly portraitEditWhisper: string;
  readonly composerPlaceholder: string;
  readonly composerSend: string;
  readonly composerStop: string;
  readonly composerSparkTip: string;
  readonly voiceLocalBadge: string;
  readonly voiceLocalUnsupported: string;
  readonly memoryHonesty: string;
  readonly chapterSeal: string;
  readonly pendingSync: string;
  readonly folioTracksTab: string;
  readonly folioRequestsTab: string;
  readonly folioIdentityTab: string;
  readonly folioTodosTitle: string;
  readonly folioRunsTitle: string;
  readonly folioRequestsTitle: string;
  readonly folioIdentitySave: string;
  readonly spreadCiteBtn: string;
  readonly closeLabel: string;
  readonly backLabel: string;
  readonly approveOnce: string;
  readonly approveRun: string;
  readonly denyBtn: string;
  readonly unpinBoard: string;
  readonly searchPlaceholder: string;
  readonly searchClaimsHeading: string;
  readonly searchMessagesHeading: string;
  readonly pairingHeading: string;
  readonly pairingLead: string;
  readonly pairingBootstrapBtn: string;
  readonly pairingRedeemBtn: string;
  readonly presenceLabels: Record<PresenceState, string>;
  readonly focusLabels: Record<FocusMode, string>;
}

const ZH: CopyBundle = {
  appTitle: 'Ailora · 素笺案头',
  skipToComposer: '跳至输入框',
  navDialogue: '对话',
  navBranchPopover: '旁聊分支',
  navNewBranchPlaceholder: '起一个旁聊题目…',
  navCreateBranch: '开启旁聊',
  navNotes: '惦记',
  navHome: 'Ailora 的家',
  navAddBoardWhisper: '帮我加一个画板，用来 ',
  navSpreadToggle: '开卷对照',
  navSearch: '翻找',
  navSettings: '设置',
  navDrawerOpen: '书案目录',
  drawerTitle: '书案目录',
  portraitEditWhisper: '把虚拟形象改成 ',
  composerPlaceholder: '写点什么，或 /spark 记下心头灵光…',
  composerSend: '寄出',
  composerStop: '停笔',
  composerSparkTip: '收进「惦记」',
  voiceLocalBadge: '端侧语音 · 不上传云端',
  voiceLocalUnsupported: '当前浏览器未开启本地语音识别；你的声音绝不会上传云端。',
  memoryHonesty: '删掉一段对话，不会抹掉我记住的事',
  chapterSeal: '笺',
  pendingSync: '待同步',
  folioTracksTab: '足迹',
  folioRequestsTab: 'Ailora 的请求',
  folioIdentityTab: '身份',
  folioTodosTitle: 'Ailora 要做的事',
  folioRunsTitle: '行迹记录',
  folioRequestsTitle: '请示与审批簿',
  folioIdentitySave: '保存手稿',
  spreadCiteBtn: '引用到对话',
  closeLabel: '收合',
  backLabel: '返回',
  approveOnce: '准行这一次',
  approveRun: '本次任务内准行',
  denyBtn: '暂不放行',
  unpinBoard: '收进 Ailora 的家',
  searchPlaceholder: '在记忆与信笺里翻找… (Ctrl/Cmd + K)',
  searchClaimsHeading: '记住的事（附原话溯源）',
  searchMessagesHeading: '过往对谈',
  pairingHeading: '初次同桌 · 设备配对',
  pairingLead: '你的对话与记忆留在自己的主脑服务器中；这里只通过单次配对建立安全会话。',
  pairingBootstrapBtn: '初次启用 · 一键完成本机配对',
  pairingRedeemBtn: '凭邀请码配对接入',
  presenceLabels: {
    idle: '在侧静候',
    listening: '听你写下',
    working: '在台面下办妥',
    wait: '等你拿主意',
    quiet: '夜深轻声',
    done: '已办妥',
  },
  focusLabels: {
    deep_focus: '深专注',
    work: '工作',
    life: '日常',
    quiet: '安静',
  },
};

const EN: CopyBundle = {
  appTitle: 'Ailora · Cotton Desk',
  skipToComposer: 'Skip to composer',
  navDialogue: 'Dialogue',
  navBranchPopover: 'Side Threads',
  navNewBranchPlaceholder: 'Start a side thread…',
  navCreateBranch: 'Create',
  navNotes: 'Sparks',
  navHome: "Ailora's Home",
  navAddBoardWhisper: 'Help me create a board for ',
  navSpreadToggle: 'Open Spread',
  navSearch: 'Search',
  navSettings: 'Settings',
  navDrawerOpen: 'Desk Index',
  drawerTitle: 'Desk Index',
  portraitEditWhisper: 'Change companion persona look to ',
  composerPlaceholder: 'Write a note, or /spark to keep a thought…',
  composerSend: 'Send',
  composerStop: 'Stop',
  composerSparkTip: 'Save to Sparks',
  voiceLocalBadge: 'On-device voice · Never uploaded',
  voiceLocalUnsupported:
    'Local browser speech recognition is unavailable here; audio is never uploaded.',
  memoryHonesty: 'Deleting a conversation never erases what I remember about you.',
  chapterSeal: '笺',
  pendingSync: 'Syncing',
  folioTracksTab: 'Footprints',
  folioRequestsTab: 'Requests',
  folioIdentityTab: 'Identity',
  folioTodosTitle: "Ailora's Tasks",
  folioRunsTitle: 'Recent Activity',
  folioRequestsTitle: 'Approval Ledger',
  folioIdentitySave: 'Save Document',
  spreadCiteBtn: 'Cite into Chat',
  closeLabel: 'Close',
  backLabel: 'Back',
  approveOnce: 'Allow Once',
  approveRun: 'Allow This Task',
  denyBtn: 'Decline',
  unpinBoard: "Move to Ailora's Home",
  searchPlaceholder: 'Search memories and threads… (Ctrl/Cmd + K)',
  searchClaimsHeading: 'Remembered Facts (with Quotes)',
  searchMessagesHeading: 'Past Conversations',
  pairingHeading: 'Pair This Desk',
  pairingLead:
    'Your memories stay on your own server. Pair this browser once with an HttpOnly session.',
  pairingBootstrapBtn: 'First Run · Pair This Browser',
  pairingRedeemBtn: 'Redeem Invite Code',
  presenceLabels: {
    idle: 'Quietly Present',
    listening: 'Listening',
    working: 'Working Beneath',
    wait: 'Awaiting Your Nod',
    quiet: 'Quiet Hours',
    done: 'Completed',
  },
  focusLabels: {
    deep_focus: 'Deep Focus',
    work: 'Work',
    life: 'Daily',
    quiet: 'Quiet',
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
