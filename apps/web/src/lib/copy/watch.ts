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
  readonly attentionNothingNeeded: string;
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
  readonly currentStatePrefix: string;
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
  attentionNothingNeeded: '无需关注',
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
  currentStatePrefix: '当前：',
  stateSourcePrefix: '来源：',
  stateRefreshNote: '状态在打开这一页时汇总，不是实时刷新；下一次约定到点后会自动更新。',
  planSubgoalsSeed: (title) => `帮我给「${title}」拆几个可以逐项推进的子目标：`,
  planSubgoalsBtn: '一起拆子目标',
  addRoutineSeed: (title) => `帮我给「${title}」加一个定时约定：`,
  addRoutineBtn: '一起定约定',
  subgoalsHeading: '拆分关注项',
  subgoalsOneLevelNote: '子目标只有一层，需要新增时请挂到上一级目标下。',
  addSubgoalPlaceholder: '添一项子目标…',
  openRoutineAria: (title) => `查看约定 ${title}`,
  noRoutinesHint: '还没有挂上的约定。',
  routineTitlePlaceholder: '添一个每日约定…',
  reminderTimeAria: '提醒时间',
  addDailyRoutineAria: '添加定时约定',
  recentActivityHeading: '最近动态',
  recentActivityEmpty: '还没有运行记录，第一次约定到点后会记在这里。',
  timelineEventLabel: '动态',
  timelineBoardLabel: '应用',
  timelineDeliverableLabel: '成果',
  triggerManual: '手动触发',
  triggerScheduled: '按时触发',
  openRunAria: (heading) => `查看运行 ${heading}`,
  routineNameQuoted: (title) => `「${title}」`,
  routineListSeparator: '、',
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
  attentionNothingNeeded: 'Nothing needed',
  subgoalsCount: (count) => `${count} sub-goals`,
  moreOptionsAria: 'More options',
  addSubgoal: 'Add sub-goal',
  resumeWatching: 'Resume watching',
  markDone: 'Mark done',
  archiveGoal: 'Archive',
  unarchiveGoal: 'Unarchive',
  reopenTracking: 'Reopen',
  subgoalPlaceholder: 'Sub-goal title…',
  nextRunPrefix: (label) => `Next ${label}`,
  ongoingNotes: 'Ongoing Notes',
  currentStateHeading: 'Current state',
  currentStatePrefix: 'Now: ',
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
  recentActivityEmpty: 'No runs yet — the first scheduled run will appear here.',
  timelineEventLabel: 'Update',
  timelineBoardLabel: 'App',
  timelineDeliverableLabel: 'Deliverable',
  triggerManual: 'manual',
  triggerScheduled: 'scheduled',
  openRunAria: (heading) => `Open run ${heading}`,
  routineNameQuoted: (title) => `“${title}”`,
  routineListSeparator: ', ',
};
