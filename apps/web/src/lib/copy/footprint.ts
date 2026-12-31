import type { RunLiveActivity } from '@ailora/protocol';

/**
 * Footprint detail, commitment detail, browser session and editorial document copy domain.
 * ZH is the source of truth for keys; EN is typed as FootprintCopy so missing or extra keys fail typecheck.
 */
export interface FootprintCopy {
  readonly planStatus: {
    readonly pending: string;
    readonly running: string;
    readonly done: string;
    readonly blocked: string;
    readonly failed: string;
    readonly skipped: string;
  };
  readonly planStepFallback: {
    readonly pending: string;
    readonly running: string;
    readonly done: string;
    readonly failed: string;
    readonly blocked: string;
    readonly skipped: string;
  };
  readonly evidenceStatusWaiting: string;
  readonly evidenceStatusWorking: string;
  readonly evidenceStatusNotDone: string;
  readonly evidenceStatusDone: string;
  readonly evidenceApprovedInline: string;
  readonly evidenceEmptyDetail: string;
  readonly actionFailed: string;
  readonly runStatus: {
    readonly completed: string;
    readonly running: string;
    readonly queued: string;
    readonly waiting: string;
    readonly paused: string;
    readonly interrupted: string;
    readonly stopped: string;
    readonly needsAttention: string;
  };
  readonly activeSummary: (displayName: string) => string;
  readonly finishedSummary: string;
  readonly pausedSummary: string;
  readonly interruptedSummary: string;
  readonly failedSummary: string;
  readonly stoppedSummary: string;
  readonly summaryTitle: string;
  readonly summaryEntryLabel: string;
  readonly evidenceCount: (count: number) => string;
  readonly planProgress: (done: number, total: number) => string;
  readonly briefVersion: (version: number) => string;
  readonly briefPendingSuffix: string;
  readonly briefConfirmedSuffix: string;
  readonly executionRecordHeading: string;
  readonly startedLabel: string;
  readonly checkpointsAria: string;
  readonly checkpointsHeading: string;
  readonly checkpointStatus: {
    readonly approved: string;
    readonly changesRequested: string;
    readonly rejected: string;
    readonly cancelled: string;
  };
  readonly expiredApprovalsHeading: string;
  readonly approvalStatusDismissed: string;
  readonly approvalStatusExpired: string;
  readonly reissueApprovalBtn: string;
  readonly ignoreApprovalBtn: string;
  readonly acceptanceCriterionPrefix: string;
  readonly liveActivityLabel: string;
  readonly liveActivityPhase: {
    readonly thinking: string;
    readonly writingGeneric: string;
    readonly writingFile: string;
    readonly writingBrowser: string;
    readonly writingBuild: string;
    readonly writingSearch: string;
    readonly writingFinish: string;
    readonly executingGeneric: string;
    readonly executingFile: string;
    readonly executingRead: string;
    readonly executingBrowser: string;
    readonly executingBuild: string;
    readonly executingSearch: string;
    readonly executingExternal: string;
    readonly executingSubagent: string;
    readonly writingSubagent: string;
    readonly executingFinish: string;
    readonly verifying: string;
    readonly verifyingBrowser: string;
    readonly verifyingExec: string;
  };
  readonly stallGentleHint: string;
  readonly findingLiveness: string;
  readonly findingProgress: string;
  readonly findingCost: string;
  readonly findingAcceptance: string;
  readonly recordsHeading: (count: number) => string;
  readonly noStepRecords: string;
  readonly contextEpisodesExpand: string;
  readonly contextEpisodesCollapse: string;
  readonly contextEpisodesHeading: string;
  readonly contextEpisodesEmpty: string;
  readonly contextEpisodesLoading: string;
  readonly contextEpisodesError: string;
  readonly contextEpisodesCount: (count: number) => string;
  readonly contextEpisodesPinned: (count: number) => string;
  readonly contextEpisodesLevel: {
    readonly relaxed: string;
    readonly normal: string;
    readonly crowded: string;
  };
  readonly contextEpisodesSource: {
    readonly model: string;
    readonly extractive: string;
    readonly legacy_import: string;
  };
  readonly deliverablesHeading: string;
  readonly commitmentStatus: {
    readonly completed: string;
    readonly running: string;
    readonly waiting: string;
    readonly interrupted: string;
  };
  readonly routineActive: string;
  readonly routinePaused: string;
  readonly routineKindAgent: string;
  readonly routineKindOneShot: string;
  readonly routineKindRecurring: string;
  readonly routineEnabledLabel: string;
  readonly routineScheduleNote: string;
  readonly permissionsLabel: string;
  readonly permissionAuto: string;
  readonly permissionAsk: string;
  readonly executionBackendLabel: string;
  readonly executionBackendBuiltin: string;
  readonly executionBackendAcpTag: string;
  readonly executionBackendA2aTag: string;
  readonly executionBackendOfflineSuffix: string;
  readonly executionBackendUnavailableSuffix: string;
  readonly executionBackendOnlineBadge: string;
  readonly executionBackendOfflineBadge: string;
  readonly executionBackendUnavailableBadge: string;
  readonly executionBackendHint: string;
  readonly executionBackendUpdatedToast: string;
  readonly permissionSummaryPrefix: string;
  readonly permissionSummaryAuto: (count: number) => string;
  readonly permissionSummaryAsked: (count: number) => string;
  readonly permissionSummaryGranted: (count: number) => string;
  readonly permissionSummaryDetailsToggle: string;
  readonly runHistoryHeading: string;
  readonly noRunsRecorded: string;
  readonly historyShowFewer: string;
  readonly historyViewMore: (total: number) => string;
  readonly editSeed: (title: string, cadence: string, nextRun: string, original: string) => string;
  readonly editInChatBtn: string;
  readonly runNowBtn: string;
  readonly confirmDeleteBtn: string;
  readonly deleteBtn: string;
  readonly editorSelectionPlaceholder: string;
  readonly pauseBtn: string;
  readonly resumeBtn: string;
  readonly redoBtn: string;
  readonly steerToggleBtn: string;
  readonly steerLabel: string;
  readonly steerPlaceholder: string;
  readonly steerSendBtn: string;
  readonly steerSentToast: string;
  readonly resumeInstructionLabel: string;
  readonly resumeInstructionPlaceholder: string;
  readonly templateLabels: {
    readonly research: string;
    readonly worker: string;
    readonly browser: string;
    readonly email: string;
  };
  readonly templateCustomLabel: (slug: string) => string;
  readonly laneLabels: {
    readonly interactive: string;
    readonly cron: string;
  };
  readonly errorSummaryHeading: string;
  readonly agentMessagesHeading: (count: number) => string;
  readonly agentMessagesAria: string;
  readonly agentMessageRoleMain: string;
  readonly agentMessageRoleSubagent: string;
  readonly agentMessageKind: {
    readonly instruction: string;
    readonly progress: string;
    readonly question: string;
    readonly done: string;
    readonly error: string;
  };
  readonly runControlPausedToast: string;
  readonly runControlResumedToast: string;
  readonly runControlRedoneToast: string;
  readonly runControlNoTarget: string;
  readonly runControlSteerNeedText: string;
}

export const FOOTPRINT_ZH: FootprintCopy = {
  planStatus: {
    pending: '待开始',
    running: '正在做',
    done: '已做好',
    blocked: '等你点头',
    failed: '没做成',
    skipped: '略过',
  },
  planStepFallback: {
    pending: '还没开始这一步。',
    running: '正在做这一步。',
    done: '这一步已经做好了。',
    failed: '这一步没能做成。',
    blocked: '这一步在等你点头。',
    skipped: '这一步略过了。',
  },
  evidenceStatusWaiting: '等你点头',
  evidenceStatusWorking: '正在做',
  evidenceStatusNotDone: '没做成',
  evidenceStatusDone: '已做好',
  evidenceApprovedInline: ' · 已确认',
  evidenceEmptyDetail: '这条记录没有留下更多细节。',
  actionFailed: '操作没有完成，请稍后再试。',
  runStatus: {
    completed: '已完成',
    running: '进行中',
    queued: '准备中',
    waiting: '等你点个头',
    paused: '已暂停',
    interrupted: '上次中断',
    stopped: '已停下',
    needsAttention: '中途受阻',
  },
  activeSummary: (displayName) => `${displayName} 正在台下稳步办理这件事。`,
  finishedSummary: '这件事已经按约定收尾妥当。',
  pausedSummary: '这项任务已暂停，等你随时继续。',
  interruptedSummary: '这项任务上次停在这里，可以继续或重新开始。',
  failedSummary: '这项任务中途受阻，未完成全部步骤。',
  stoppedSummary: '这项任务已经停下。',
  summaryTitle: '摘要',
  summaryEntryLabel: '整体摘要',
  evidenceCount: (count) => `${count} 条记录`,
  planProgress: (done, total) => `已做好 ${done}/${total} 步`,
  briefVersion: (version) => `要求 v${version}`,
  briefPendingSuffix: ' · 变更待确认',
  briefConfirmedSuffix: ' · 已确认',
  executionRecordHeading: '执行记录',
  startedLabel: '已开始',
  checkpointsAria: '人工确认与审批',
  checkpointsHeading: '人工确认与审批',
  checkpointStatus: {
    approved: '已同意',
    changesRequested: '已提修改',
    rejected: '已停下',
    cancelled: '已取消',
  },
  expiredApprovalsHeading: '已过期的审批',
  approvalStatusDismissed: '已忽略',
  approvalStatusExpired: '已过期',
  reissueApprovalBtn: '重新发起',
  ignoreApprovalBtn: '忽略',
  acceptanceCriterionPrefix: '做到怎样：',
  liveActivityLabel: '实时进展',
  liveActivityPhase: {
    thinking: '正在构思',
    writingGeneric: '正在整理操作',
    writingFile: '正在写入文件',
    writingBrowser: '正在准备页面操作',
    writingBuild: '正在准备构建与检查',
    writingSearch: '正在整理查阅请求',
    writingFinish: '正在整理最终交付',
    executingGeneric: '正在执行步骤',
    executingFile: '正在处理文件',
    executingRead: '正在查阅资料与文件',
    executingBrowser: '正在执行浏览器自检',
    executingBuild: '正在运行构建与检查',
    executingSearch: '正在查阅公开资料',
    executingExternal: '正在与外部服务交互',
    writingSubagent: '正在安排协作',
    executingSubagent: '正在与子代理协作',
    executingFinish: '正在收尾并保存成果',
    verifying: '正在检查成品',
    verifyingBrowser: '正在检查页面交互',
    verifyingExec: '正在运行检查',
  },
  stallGentleHint: '这一步思考耗时稍久，你可以点上方「补充方向」调整要求，或点「停笔」先停下来。',
  findingLiveness: '运行暂时没有新进展',
  findingProgress: '出现重复步骤',
  findingCost: '费用接近预算上限',
  findingAcceptance: '需要你复核结果',
  recordsHeading: (count) => `过程记录（${count}）`,
  noStepRecords: '这一步还没有留下详细记录。',
  contextEpisodesExpand: '展开对话上下文片段',
  contextEpisodesCollapse: '收起对话上下文片段',
  contextEpisodesHeading: '对话上下文片段',
  contextEpisodesEmpty: '还没有整理过对话上下文片段。',
  contextEpisodesLoading: '正在读取上下文片段…',
  contextEpisodesError: '暂时读不到上下文片段。',
  contextEpisodesCount: (count) => `已整理 ${count} 段`,
  contextEpisodesPinned: (count) => `置顶引用 ${count} 条`,
  contextEpisodesLevel: { relaxed: '宽松', normal: '正常', crowded: '拥挤' },
  contextEpisodesSource: {
    model: '模型整理',
    extractive: '摘录整理',
    legacy_import: '旧摘要迁移',
  },
  deliverablesHeading: '产出成果',
  commitmentStatus: {
    completed: '已送达',
    running: '执行中',
    waiting: '等你点头',
    interrupted: '未完成',
  },
  routineActive: '已启用',
  routinePaused: '已暂停',
  routineKindAgent: '定期代办',
  routineKindOneShot: '单次提醒',
  routineKindRecurring: '周期提醒',
  routineEnabledLabel: '已启用',
  routineScheduleNote: '按上面的节奏在后台到点执行，不是实时监控；下一次执行时间看上方即可。',
  permissionsLabel: '权限',
  permissionAuto: '按时自动执行',
  permissionAsk: '涉及动作先请示',
  executionBackendLabel: '执行方式',
  executionBackendBuiltin: 'Ailora 内置执行器（默认）',
  executionBackendAcpTag: '本地运行器',
  executionBackendA2aTag: '远程 A2A',
  executionBackendOfflineSuffix: '（离线）',
  executionBackendUnavailableSuffix: '（未连接）',
  executionBackendOnlineBadge: '在线',
  executionBackendOfflineBadge: '离线',
  executionBackendUnavailableBadge: '未连接',
  executionBackendHint: '可在「设置 → 设备与备份 → 外部代理」接入更多代理。',
  executionBackendUpdatedToast: '已更新执行方式。',
  permissionSummaryPrefix: '这件事里：',
  permissionSummaryAuto: (count) => `自己处理 ${count} 项`,
  permissionSummaryAsked: (count) => `问过你 ${count} 次`,
  permissionSummaryGranted: (count) => `你允许过 ${count} 项`,
  permissionSummaryDetailsToggle: '看看细节',
  runHistoryHeading: '运行记录',
  noRunsRecorded: '还没有触发记录。',
  historyShowFewer: '收起记录',
  historyViewMore: (total) => `查看更多（共 ${total} 次）`,
  editSeed: (title, cadence, nextRun, original) =>
    `帮我调整约定「${title}」（${cadence}，下次：${nextRun}）${original ? `，原话：${original}` : ''}：`,
  editInChatBtn: '在聊天中编辑',
  runNowBtn: '立即运行',
  confirmDeleteBtn: '确认删除',
  deleteBtn: '删除',
  editorSelectionPlaceholder: '文字',
  pauseBtn: '暂停',
  resumeBtn: '继续',
  redoBtn: '重做',
  steerToggleBtn: '补充方向',
  steerLabel: '给正在做的任务补充要求',
  steerPlaceholder: '写下想调整的方向或重点…',
  steerSendBtn: '递交要求',
  steerSentToast: '已把新要求递给正在进行的任务。',
  resumeInstructionLabel: '附一句新要求（可选）',
  resumeInstructionPlaceholder: '不填则按原来的安排继续或重做…',
  templateLabels: {
    research: '查阅',
    worker: '执行',
    browser: '浏览',
    email: '邮件',
  },
  templateCustomLabel: (slug) => `自定义 · ${slug}`,
  laneLabels: {
    interactive: '对话协作',
    cron: '定时队列',
  },
  errorSummaryHeading: '出错说明',
  agentMessagesHeading: (count) => `协作往来（${count}）`,
  agentMessagesAria: '主对话与子代理往来记录',
  agentMessageRoleMain: '主对话',
  agentMessageRoleSubagent: '子代理',
  agentMessageKind: {
    instruction: '交代',
    progress: '进展',
    question: '询问',
    done: '完成',
    error: '异常',
  },
  runControlPausedToast: '已暂停任务。',
  runControlResumedToast: '已继续任务。',
  runControlRedoneToast: '已开始重新执行这项任务。',
  runControlNoTarget: '当前对话里没有可操作的任务。',
  runControlSteerNeedText: '请在 /steer 后面写下你想补充的要求。',
};

export const FOOTPRINT_EN: FootprintCopy = {
  planStatus: {
    pending: 'Not started',
    running: 'Working',
    done: 'Done',
    blocked: 'Waiting',
    failed: 'Not done',
    skipped: 'Skipped',
  },
  planStepFallback: {
    pending: 'This step has not started yet.',
    running: 'This step is happening now.',
    done: 'This step is finished.',
    failed: 'This step did not finish.',
    blocked: 'This step is waiting for your word.',
    skipped: 'This step was skipped.',
  },
  evidenceStatusWaiting: 'Waiting for you',
  evidenceStatusWorking: 'Working',
  evidenceStatusNotDone: 'Not done',
  evidenceStatusDone: 'Done',
  evidenceApprovedInline: ' · approved',
  evidenceEmptyDetail: 'No extra note for this record.',
  actionFailed: 'That action did not complete. Please try again.',
  runStatus: {
    completed: 'Completed',
    running: 'Working',
    queued: 'Starting',
    waiting: 'Waiting for you',
    paused: 'Paused',
    interrupted: 'Interrupted',
    stopped: 'Stopped',
    needsAttention: 'Needs attention',
  },
  activeSummary: (displayName) => `${displayName} is working quietly on this task.`,
  finishedSummary: 'Finished calmly.',
  pausedSummary: 'This task is paused until you are ready to resume.',
  interruptedSummary: 'This task stopped here and can be resumed or redone.',
  failedSummary: 'This task ran into trouble before finishing.',
  stoppedSummary: 'This task was stopped.',
  summaryTitle: 'Summary',
  summaryEntryLabel: 'Summary',
  evidenceCount: (count) => `${count} records`,
  planProgress: (done, total) => `${done} / ${total} steps`,
  briefVersion: (version) => `Brief v${version}`,
  briefPendingSuffix: ' · change pending',
  briefConfirmedSuffix: ' · confirmed',
  executionRecordHeading: 'Execution record',
  startedLabel: 'Started',
  checkpointsAria: 'Checkpoints and approvals',
  checkpointsHeading: 'Checkpoints & approvals',
  checkpointStatus: {
    approved: 'Approved',
    changesRequested: 'Changes requested',
    rejected: 'Stopped',
    cancelled: 'Cancelled',
  },
  expiredApprovalsHeading: 'Expired approvals',
  approvalStatusDismissed: 'Ignored',
  approvalStatusExpired: 'Expired',
  reissueApprovalBtn: 'Reissue',
  ignoreApprovalBtn: 'Ignore',
  acceptanceCriterionPrefix: 'Done when: ',
  liveActivityLabel: 'Live progress',
  liveActivityPhase: {
    thinking: 'Thinking',
    writingGeneric: 'Preparing step',
    writingFile: 'Writing file',
    writingBrowser: 'Preparing browser step',
    writingBuild: 'Preparing build & checks',
    writingSearch: 'Preparing search',
    writingFinish: 'Preparing delivery',
    executingGeneric: 'Running step',
    executingFile: 'Updating files',
    executingRead: 'Reading files',
    executingBrowser: 'Running browser check',
    executingBuild: 'Running build & checks',
    executingSearch: 'Checking web sources',
    executingExternal: 'Calling connected service',
    writingSubagent: 'Preparing collaboration',
    executingSubagent: 'Coordinating with subagent',
    executingFinish: 'Saving deliverables',
    verifying: 'Checking deliverable',
    verifyingBrowser: 'Checking interface',
    verifyingExec: 'Running checks',
  },
  stallGentleHint:
    'This step is taking longer than usual. Use Steer above to adjust direction, or Stop to cancel.',
  findingLiveness: 'Run appears stalled',
  findingProgress: 'Repeated steps detected',
  findingCost: 'Cost is near the budget',
  findingAcceptance: 'Needs your review',
  recordsHeading: (count) => `Records (${count})`,
  noStepRecords: 'No detailed records for this step yet.',
  contextEpisodesExpand: 'Show conversation context episodes',
  contextEpisodesCollapse: 'Hide conversation context episodes',
  contextEpisodesHeading: 'Conversation context episodes',
  contextEpisodesEmpty: 'No context episodes have been compacted yet.',
  contextEpisodesLoading: 'Loading context episodes...',
  contextEpisodesError: 'Could not load context episodes.',
  contextEpisodesCount: (count) => `${count} episodes`,
  contextEpisodesPinned: (count) => `${count} pinned references`,
  contextEpisodesLevel: { relaxed: 'Relaxed', normal: 'Normal', crowded: 'Crowded' },
  contextEpisodesSource: {
    model: 'Model summary',
    extractive: 'Extractive summary',
    legacy_import: 'Legacy summary import',
  },
  deliverablesHeading: 'Deliverables',
  commitmentStatus: {
    completed: 'Completed',
    running: 'Running',
    waiting: 'Waiting',
    interrupted: 'Interrupted',
  },
  routineActive: 'Active',
  routinePaused: 'Paused',
  routineKindAgent: 'Agent routine',
  routineKindOneShot: 'Reminder',
  routineKindRecurring: 'Reminder',
  routineEnabledLabel: 'Enabled',
  routineScheduleNote:
    'Runs on schedule in the background — this is not a live watcher; the next check time is shown above.',
  permissionsLabel: 'Permissions',
  permissionAuto: 'Run quietly',
  permissionAsk: 'Ask first',
  executionBackendLabel: 'Execution backend',
  executionBackendBuiltin: 'Ailora built-in worker (default)',
  executionBackendAcpTag: 'Local runner',
  executionBackendA2aTag: 'Remote A2A',
  executionBackendOfflineSuffix: ' (offline)',
  executionBackendUnavailableSuffix: ' (unavailable)',
  executionBackendOnlineBadge: 'Online',
  executionBackendOfflineBadge: 'Offline',
  executionBackendUnavailableBadge: 'Unavailable',
  executionBackendHint: 'Connect more agents in Settings -> Devices & Backup -> External agents.',
  executionBackendUpdatedToast: 'Execution backend updated.',
  permissionSummaryPrefix: 'In this task: ',
  permissionSummaryAuto: (count) => `handled ${count} on its own`,
  permissionSummaryAsked: (count) => `asked you ${count} times`,
  permissionSummaryGranted: (count) => `you allowed ${count}`,
  permissionSummaryDetailsToggle: 'See details',
  runHistoryHeading: 'Run history',
  noRunsRecorded: 'No runs recorded yet.',
  historyShowFewer: 'Show fewer',
  historyViewMore: (total) => `View more (${total})`,
  editSeed: (title, cadence, nextRun, original) =>
    `Adjust my commitment "${title}" (${cadence}, next: ${nextRun})${original ? ` — original request: ${original}` : ''}: `,
  editInChatBtn: 'Edit in chat',
  runNowBtn: 'Run now',
  confirmDeleteBtn: 'Confirm delete',
  deleteBtn: 'Delete',
  editorSelectionPlaceholder: 'Text',
  pauseBtn: 'Pause',
  resumeBtn: 'Resume',
  redoBtn: 'Redo',
  steerToggleBtn: 'Steer',
  steerLabel: 'Send updated direction to this task',
  steerPlaceholder: 'Describe what to adjust or focus on...',
  steerSendBtn: 'Send direction',
  steerSentToast: 'Updated direction sent to the active task.',
  resumeInstructionLabel: 'Optional guidance',
  resumeInstructionPlaceholder: 'Leave empty to continue or redo with the original brief...',
  templateLabels: {
    research: 'Research',
    worker: 'Worker',
    browser: 'Browser',
    email: 'Email',
  },
  templateCustomLabel: (slug) => `Custom · ${slug}`,
  laneLabels: {
    interactive: 'Interactive',
    cron: 'Scheduled',
  },
  errorSummaryHeading: 'Error summary',
  agentMessagesHeading: (count) => `Collaboration trace (${count})`,
  agentMessagesAria: 'Main and subagent messages',
  agentMessageRoleMain: 'Main',
  agentMessageRoleSubagent: 'Subagent',
  agentMessageKind: {
    instruction: 'Instruction',
    progress: 'Progress',
    question: 'Question',
    done: 'Done',
    error: 'Error',
  },
  runControlPausedToast: 'Task paused.',
  runControlResumedToast: 'Task resumed.',
  runControlRedoneToast: 'Started a fresh redo for this task.',
  runControlNoTarget: 'No matching task in this conversation.',
  runControlSteerNeedText: 'Add guidance after /steer to steer the active task.',
};

type LiveActivityToolCategory =
  | 'file'
  | 'read'
  | 'browser'
  | 'build'
  | 'search'
  | 'external'
  | 'subagent'
  | 'finish'
  | 'verify_browser'
  | 'verify_exec';

const LIVE_ACTIVITY_TOOL_CATEGORY: Readonly<Record<string, LiveActivityToolCategory>> = {
  // ADR-0123 Stage 0.1 + 0.2 consolidated tool names
  read: 'read',
  recall: 'read',
  glob: 'read',
  grep: 'read',
  inspect_image: 'read',
  write: 'file',
  edit: 'file',
  apply_patch: 'file',
  memory: 'file',
  publish: 'finish',
  present: 'finish',
  publish_to_collection: 'finish',
  publish_board: 'finish',
  commit_goal_changes: 'file',
  browser: 'browser',
  shell: 'build',
  shell_job: 'build',
  workspace_snapshot: 'build',
  run_tests: 'build',
  run_build: 'build',
  git: 'build',
  web_fetch: 'search',
  web_search: 'search',
  send_email: 'external',
  github: 'external',
  mcp: 'external',
  mcp_call: 'external',
  mcp_list_tools: 'external',
  manage_goals: 'external',
  manage_schedules: 'external',
  manage_plugins: 'external',
  spawn_subagent: 'subagent',
  send_message: 'subagent',
  manage_subagents: 'subagent',
  // Historical read-only fallbacks for persisted legacy DB tool logs
  read_library: 'read',
  read_skill: 'read',
  read_webpage: 'search',
  recall_messages: 'read',
  recall_episodes: 'read',
  recall_run_logs: 'read',
  present_media: 'finish',
  present_question: 'finish',
  present_setup_card: 'finish',
  manage_plugin: 'external',
  manage_watch: 'external',
  manage_commitment: 'external',
  shell_job_start: 'build',
  shell_job_poll: 'build',
  shell_job_write: 'build',
  shell_job_kill: 'build',
  shell_job_list: 'build',
  workspace_checkpoint: 'build',
  workspace_restore: 'build',
  workspace_diff: 'build',
  artifact_read: 'read',
  artifact_glob: 'read',
  artifact_grep: 'read',
  verify_browser: 'verify_browser',
  verify_exec: 'verify_exec',
  verify_job_start: 'verify_exec',
  verify_job_poll: 'verify_exec',
  verify_job_kill: 'verify_exec',
  finish: 'finish',
  submit_verdict: 'finish',
};

function classifyLiveActivityTool(
  toolName: string | undefined,
): LiveActivityToolCategory | undefined {
  if (!toolName) return undefined;
  const key = toolName.trim().toLowerCase();
  if (!key) return undefined;
  if (Object.prototype.hasOwnProperty.call(LIVE_ACTIVITY_TOOL_CATEGORY, key)) {
    return LIVE_ACTIVITY_TOOL_CATEGORY[key];
  }
  if (key.startsWith('mcp:') || key.startsWith('mcp_')) {
    return 'external';
  }
  return undefined;
}

/** Formats elapsed execution milliseconds into compact `m:ss` text (e.g. `0:42`). */
export function formatLiveActivityDuration(elapsedMs: number): string {
  const safeSeconds =
    Number.isFinite(elapsedMs) && elapsedMs > 0 ? Math.floor(elapsedMs / 1000) : 0;
  const minutes = Math.floor(safeSeconds / 60);
  const seconds = safeSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Formats streamed byte counts into calm human-readable units (e.g. `18.4 KB`). */
export function formatLiveActivityBytes(bytes: number): string {
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
  if (safeBytes >= 1024 * 1024) {
    return `${(safeBytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (safeBytes >= 1024) {
    return `${(safeBytes / 1024).toFixed(1)} KB`;
  }
  return `${safeBytes} B`;
}

/**
 * Projects structured `RunLiveActivity` into calm, plain-language Cotton Paper status text.
 * Never outputs raw internal English tool IDs, file paths, or subagent prose.
 */
export function formatRunLiveActivity(activity: RunLiveActivity, copy: FootprintCopy): string {
  const phrases = copy.liveActivityPhase;
  const category = classifyLiveActivityTool(activity.tool_name);
  let label: string;

  if (activity.phase === 'thinking') {
    label = phrases.thinking;
  } else if (activity.phase === 'writing_tool') {
    switch (category) {
      case 'file':
        label = phrases.writingFile;
        break;
      case 'browser':
      case 'verify_browser':
        label = phrases.writingBrowser;
        break;
      case 'build':
      case 'verify_exec':
        label = phrases.writingBuild;
        break;
      case 'search':
        label = phrases.writingSearch;
        break;
      case 'subagent':
        label = phrases.writingSubagent;
        break;
      case 'finish':
        label = phrases.writingFinish;
        break;
      default:
        label = phrases.writingGeneric;
        break;
    }
  } else if (activity.phase === 'verifying') {
    if (category === 'verify_browser' || category === 'browser') {
      label = phrases.verifyingBrowser;
    } else if (category === 'verify_exec' || category === 'build') {
      label = phrases.verifyingExec;
    } else {
      label = phrases.verifying;
    }
  } else {
    switch (category) {
      case 'browser':
      case 'verify_browser':
        label = phrases.executingBrowser;
        break;
      case 'build':
      case 'verify_exec':
        label = phrases.executingBuild;
        break;
      case 'file':
        label = phrases.executingFile;
        break;
      case 'read':
        label = phrases.executingRead;
        break;
      case 'search':
        label = phrases.executingSearch;
        break;
      case 'external':
        label = phrases.executingExternal;
        break;
      case 'subagent':
        label = phrases.executingSubagent;
        break;
      case 'finish':
        label = phrases.executingFinish;
        break;
      default:
        label = phrases.executingGeneric;
        break;
    }
  }

  if (activity.phase === 'writing_tool') {
    if (activity.streamed_bytes > 0) {
      return `${label} · ${formatLiveActivityBytes(activity.streamed_bytes)}`;
    }
    if (activity.elapsed_ms >= 1000) {
      return `${label} · ${formatLiveActivityDuration(activity.elapsed_ms)}`;
    }
    return label;
  }

  if (activity.elapsed_ms >= 1000) {
    return `${label} · ${formatLiveActivityDuration(activity.elapsed_ms)}`;
  }

  if (activity.phase === 'thinking' && activity.streamed_bytes >= 1024) {
    return `${label} · ${formatLiveActivityBytes(activity.streamed_bytes)}`;
  }

  return label;
}
