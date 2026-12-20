/**
 * Watch/commitment workspace copy domain.
 * ZH is the source of truth for keys; EN is typed as WatchCopy so missing or extra keys fail typecheck.
 */
export interface WatchCopy {
  readonly categoryHints: Readonly<Record<string, string>>;
  readonly stateLabelField: 'label_zh' | 'label_en';
  readonly stateReasonField: 'reason_zh' | 'reason_en';
  readonly statusDone: string;
  readonly statusArchived: string;
  readonly statusTracking: string;
  readonly statusRunning: string;
  readonly statusWaitingApproval: string;
  readonly statusWaitingUser: string;
  readonly statusScheduled: string;
  readonly statusPaused: string;
  readonly statusCompleted: string;
  readonly statusEnabled: string;
  readonly statusInterruptedLast: string;
  readonly statusStopped: string;
  readonly statusIncomplete: string;
  readonly routineLastCompleted: string;
  readonly routineLastRunning: string;
  readonly routineLastManual: string;
  readonly routineLastSkipped: string;
  readonly routineLastInterrupted: string;
  readonly stateSourceRun: string;
  readonly stateSourceRoutine: string;
  readonly stateSourceOutput: string;
  readonly stateSourceAttention: string;
  readonly stateSourceHandoff: string;
  readonly stateSourceGoal: string;
  readonly trackingHeading: string;
  readonly emptyCompleted: string;
  readonly reopenGoalAria: (title: string) => string;
  readonly markGoalDoneAria: (title: string) => string;
  readonly trackerBadge: string;
  readonly attentionNeedsActionShort: string;
  readonly attentionNewInfoShort: string;
  readonly attentionNeedsAction: string;
  readonly attentionNewInfo: string;
  readonly subgoalsCount: (count: number) => string;
  readonly moreOptionsAria: string;
  readonly addSubgoal: string;
  readonly resumeWatching: string;
  readonly markDone: string;
  readonly archiveGoal: string;
  readonly unarchiveGoal: string;
  readonly reopenTracking: string;
  readonly subgoalPlaceholder: string;
  readonly nextRunPrefix: (label: string) => string;
  readonly ongoingNotes: string;
  readonly currentStateHeading: string;
  readonly stateSourcePrefix: string;
  readonly stateRefreshNote: string;
  readonly planSubgoalsSeed: (title: string) => string;
  readonly planSubgoalsBtn: string;
  readonly addRoutineSeed: (title: string) => string;
  readonly addRoutineBtn: string;
  readonly subgoalsHeading: string;
  readonly subgoalsOneLevelNote: string;
  readonly addSubgoalPlaceholder: string;
  readonly openRoutineAria: (title: string) => string;
  readonly noRoutinesHint: string;
  readonly routineTitlePlaceholder: string;
  readonly reminderTimeAria: string;
  readonly addDailyRoutineAria: string;
  readonly recentActivityHeading: string;
  readonly recentActivityEmpty: string;
  readonly timelineEventLabel: string;
  readonly timelineBoardLabel: string;
  readonly timelineDeliverableLabel: string;
  readonly triggerManual: string;
  readonly triggerScheduled: string;
  readonly openRunAria: (heading: string) => string;
  readonly routineNameQuoted: (title: string) => string;
  readonly routineListSeparator: string;
  readonly overviewTab: string;
  readonly filesTab: string;
  readonly goalTabsAria: string;
  readonly currentRevLabel: (rev: number) => string;
  readonly revLabel: (rev: number) => string;
  readonly currentBadge: string;
  readonly revisionsHeading: string;
  readonly filesHeading: string;
  readonly emptyRevisions: string;
  readonly emptyFiles: string;
  readonly viewRevBtn: string;
  readonly rollbackToRevBtn: string;
  readonly rollbackDone: string;
  readonly viewFileBtn: string;
  readonly downloadFileAria: (path: string) => string;
  readonly saveToCollectionBtn: string;
  readonly savingToCollection: string;
  readonly savedToCollection: string;
  readonly previewLoading: string;
  readonly previewBinary: string;
  readonly previewTruncated: string;
  readonly previewChooseHint: string;
  readonly conflictHeading: (from: number, to: number, count: number) => string;
  readonly conflictAttemptedLabel: string;
  readonly conflictLoading: string;
  readonly conflictLoadFailed: string;
  readonly conflictDiffEmpty: string;
  readonly diffChangeAdded: string;
  readonly diffChangeRemoved: string;
  readonly diffChangeModified: string;
  readonly askGoalTitle: string;
  readonly askGoalHint: string;
}

export const WATCH_ZH: WatchCopy = {
  categoryHints: {
    health: '睡眠、饮水与散步节奏',
    reading: '书籍摘录、学习进度与笔记',
    work: '重点项目、代码仓与里程碑',
    schedule: '重要日期、早晚报与周期巡检',
    life: '家人朋友纪念日与生活琐事',
    finance: '账单续费、订阅与清单',
    other: '任何你想长久挂在心上的事',
  },
  stateLabelField: 'label_zh',
  stateReasonField: 'reason_zh',
  statusDone: '已完成',
  statusArchived: '已归档',
  statusTracking: '追踪中',
  statusRunning: '执行中',
  statusWaitingApproval: '等你点头',
  statusWaitingUser: '等你点个头',
  statusScheduled: '已排期',
  statusPaused: '已暂停',
  statusCompleted: '已完成',
  statusEnabled: '已启用',
  statusInterruptedLast: '上次中断',
  statusStopped: '已停止',
  statusIncomplete: '未完成',
  routineLastCompleted: '上次已完成',
  routineLastRunning: '上次执行中',
  routineLastManual: '上次手动运行',
  routineLastSkipped: '上次已略过',
  routineLastInterrupted: '上次未完成',
  stateSourceRun: '运行',
  stateSourceRoutine: '约定',
  stateSourceOutput: '产出',
  stateSourceAttention: '提醒',
  stateSourceHandoff: '结果',
  stateSourceGoal: '目标',
  trackingHeading: '追踪',
  emptyCompleted: '还没有已完成或归档的关注事项。',
  reopenGoalAria: (title) => `恢复关注 ${title}`,
  markGoalDoneAria: (title) => `完成 ${title}`,
  trackerBadge: '追踪项',
  attentionNeedsActionShort: '需要你行动',
  attentionNewInfoShort: '有新信息',
  attentionNeedsAction: '需要你行动',
  attentionNewInfo: '有新信息',
  subgoalsCount: (count) => `${count} 项子目标`,
  moreOptionsAria: '更多操作',
  addSubgoal: '新增子目标',
  resumeWatching: '恢复追踪',
  markDone: '标为已完成',
  archiveGoal: '归档',
  unarchiveGoal: '取消归档',
  reopenTracking: '恢复追踪',
  subgoalPlaceholder: '写一句子目标…',
  nextRunPrefix: (label) => `下次 ${label}`,
  ongoingNotes: '关注札记',
  currentStateHeading: '当前状态',
  stateSourcePrefix: '来源：',
  stateRefreshNote: '状态在打开这一页时汇总，不是实时刷新；下一次约定到点后会自动更新。',
  planSubgoalsSeed: (title) => `帮我给「${title}」拆几个可以逐项推进的子目标：`,
  planSubgoalsBtn: '一起拆子目标',
  addRoutineSeed: (title) => `帮我给「${title}」加一个定时约定：`,
  addRoutineBtn: '一起定约定',
  subgoalsHeading: '子目标',
  subgoalsOneLevelNote: '子目标只有一层，需要新增时请挂到上一级目标下。',
  addSubgoalPlaceholder: '添一项子目标…',
  openRoutineAria: (title) => `查看约定 ${title}`,
  noRoutinesHint: '还没有挂上的约定。',
  routineTitlePlaceholder: '添一个每日约定…',
  reminderTimeAria: '提醒时间',
  addDailyRoutineAria: '添加定时约定',
  recentActivityHeading: '最近动态',
  recentActivityEmpty: '还没有动态，第一次运行后会记在这里。',
  timelineEventLabel: '动态',
  timelineBoardLabel: '应用',
  timelineDeliverableLabel: '成果',
  triggerManual: '手动触发',
  triggerScheduled: '按时触发',
  openRunAria: (heading) => `查看运行 ${heading}`,
  routineNameQuoted: (title) => `「${title}」`,
  routineListSeparator: '、',
  overviewTab: '概览',
  filesTab: '文件区',
  goalTabsAria: '关注详情分区',
  currentRevLabel: (rev) => `当前第 ${rev} 版`,
  revLabel: (rev) => `第 ${rev} 版`,
  currentBadge: '当前版本',
  revisionsHeading: '版本记录',
  filesHeading: '文件',
  emptyRevisions: '还没有保存过版本。',
  emptyFiles: '这个版本还没有文件。',
  viewRevBtn: '查看此版',
  rollbackToRevBtn: '回滚到此版',
  rollbackDone: '已回滚到所选版本。',
  viewFileBtn: '查看',
  downloadFileAria: (path) => `下载 ${path}`,
  saveToCollectionBtn: '存到收藏',
  savingToCollection: '保存中…',
  savedToCollection: '已存入收藏。',
  previewLoading: '正在读取文件…',
  previewBinary: '此文件不是文本，请下载查看。',
  previewTruncated: '仅显示前一部分内容。',
  previewChooseHint: '点选一个文件查看内容。',
  conflictHeading: (from, to, count) =>
    `上次保存遇到冲突（第 ${from} 版 → 第 ${to} 版，差异 ${count} 项）`,
  conflictAttemptedLabel: '尝试写入：',
  conflictLoading: '正在读取差异…',
  conflictLoadFailed: '暂时读不到差异。',
  conflictDiffEmpty: '两版之间没有文件差异。',
  diffChangeAdded: '新增',
  diffChangeRemoved: '删除',
  diffChangeModified: '修改',
  askGoalTitle: '围绕此关注追问',
  askGoalHint: '在这项关注自己的工作区里继续问，不会打断主线对话。',
};

export const WATCH_EN: WatchCopy = {
  categoryHints: {
    health: 'Sleep, hydration, daily rhythm',
    reading: 'Reading notes & study milestones',
    work: 'Key projects, repos & milestones',
    schedule: 'Important dates & recurring checks',
    life: 'People you care about & life notes',
    finance: 'Bills, renewals & checklists',
    other: 'Anything else worth keeping in mind',
  },
  stateLabelField: 'label_en',
  stateReasonField: 'reason_en',
  statusDone: 'Done',
  statusArchived: 'Archived',
  statusTracking: 'Tracking',
  statusRunning: 'Running',
  statusWaitingApproval: 'Waiting',
  statusWaitingUser: 'Waiting',
  statusScheduled: 'Scheduled',
  statusPaused: 'Paused',
  statusCompleted: 'Completed',
  statusEnabled: 'Enabled',
  statusInterruptedLast: 'Interrupted',
  statusStopped: 'Stopped',
  statusIncomplete: 'Interrupted',
  routineLastCompleted: 'Last completed',
  routineLastRunning: 'Last running',
  routineLastManual: 'Last manual',
  routineLastSkipped: 'Last skipped',
  routineLastInterrupted: 'Last interrupted',
  stateSourceRun: 'run',
  stateSourceRoutine: 'routine',
  stateSourceOutput: 'output',
  stateSourceAttention: 'reminder',
  stateSourceHandoff: 'result',
  stateSourceGoal: 'goal',
  trackingHeading: 'Tracking',
  emptyCompleted: 'No completed or archived items yet.',
  reopenGoalAria: (title) => `Reopen ${title}`,
  markGoalDoneAria: (title) => `Mark ${title} done`,
  trackerBadge: 'Tracker',
  attentionNeedsActionShort: 'Needs you',
  attentionNewInfoShort: 'New update',
  attentionNeedsAction: 'Needs your action',
  attentionNewInfo: 'New information',
  subgoalsCount: (count) => `${count} sub-goals`,
  moreOptionsAria: 'More options',
  addSubgoal: 'Add sub-goal',
  resumeWatching: 'Reopen',
  markDone: 'Mark done',
  archiveGoal: 'Archive',
  unarchiveGoal: 'Unarchive',
  reopenTracking: 'Reopen',
  subgoalPlaceholder: 'Sub-goal title…',
  nextRunPrefix: (label) => `Next ${label}`,
  ongoingNotes: 'Ongoing Notes',
  currentStateHeading: 'Current state',
  stateSourcePrefix: 'Source: ',
  stateRefreshNote:
    'Summarized when this panel is opened — not real-time polling. It refreshes on the next scheduled run.',
  planSubgoalsSeed: (title) => `Help me break "${title}" into a few concrete sub-goals: `,
  planSubgoalsBtn: 'Plan sub-goals in chat',
  addRoutineSeed: (title) => `Help me add a scheduled routine to "${title}": `,
  addRoutineBtn: 'Add routine in chat',
  subgoalsHeading: 'Sub-goals',
  subgoalsOneLevelNote: 'Sub-goals support one level; add new items under the top-level goal.',
  addSubgoalPlaceholder: 'Add a sub-goal…',
  openRoutineAria: (title) => `Open routine ${title}`,
  noRoutinesHint: 'No routines attached yet.',
  routineTitlePlaceholder: 'Daily check routine…',
  reminderTimeAria: 'Reminder time',
  addDailyRoutineAria: 'Add daily routine',
  recentActivityHeading: 'Recent activity',
  recentActivityEmpty: 'Nothing yet — the first run will appear here.',
  timelineEventLabel: 'Update',
  timelineBoardLabel: 'App',
  timelineDeliverableLabel: 'Deliverable',
  triggerManual: 'manual',
  triggerScheduled: 'scheduled',
  openRunAria: (heading) => `Open run ${heading}`,
  routineNameQuoted: (title) => `“${title}”`,
  routineListSeparator: ', ',
  overviewTab: 'Overview',
  filesTab: 'Files',
  goalTabsAria: 'Watch detail sections',
  currentRevLabel: (rev) => `Current revision ${rev}`,
  revLabel: (rev) => `Revision ${rev}`,
  currentBadge: 'Current',
  revisionsHeading: 'Revisions',
  filesHeading: 'Files',
  emptyRevisions: 'No saved revisions yet.',
  emptyFiles: 'No files in this revision.',
  viewRevBtn: 'View',
  rollbackToRevBtn: 'Roll back',
  rollbackDone: 'Rolled back to the selected revision.',
  viewFileBtn: 'View',
  downloadFileAria: (path) => `Download ${path}`,
  saveToCollectionBtn: 'Save to Library',
  savingToCollection: 'Saving…',
  savedToCollection: 'Saved to Library.',
  previewLoading: 'Loading file…',
  previewBinary: 'This file is not text. Download it to view.',
  previewTruncated: 'Showing the beginning of this file.',
  previewChooseHint: 'Select a file to preview.',
  conflictHeading: (from, to, count) =>
    `Last save conflicted (rev ${from} -> rev ${to}, ${count} changes)`,
  conflictAttemptedLabel: 'Attempted: ',
  conflictLoading: 'Loading diff…',
  conflictLoadFailed: 'Could not load diff.',
  conflictDiffEmpty: 'No file differences between revisions.',
  diffChangeAdded: 'Added',
  diffChangeRemoved: 'Removed',
  diffChangeModified: 'Modified',
  askGoalTitle: 'Ask about this Watch item',
  askGoalHint:
    "Continue in this Watch item's own workspace without interrupting the main conversation.",
};
