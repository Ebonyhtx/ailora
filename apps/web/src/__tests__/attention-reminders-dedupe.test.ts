import { describe, expect, it } from 'vitest';
import { buildReminderEntries } from '../lib/attention-reminders.js';
import type { CapsuleItemRecord, RequestEntry } from '../lib/types.js';

function makeCapsuleItem(overrides: Partial<CapsuleItemRecord> = {}): CapsuleItemRecord {
  return {
    id: 'att_1',
    kind: 'run_alert',
    ref_id: 'run_default',
    title: '任务提醒',
    surface_target: 'capsule',
    expires_at: null,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<RequestEntry> = {}): RequestEntry {
  return {
    id: 'req_1',
    source_kind: 'approval',
    title: '请示操作',
    subtitle: 'email · alice@example.com',
    status: 'pending',
    thread_id: 'thread_main',
    message_id: 'msg_req_1',
    expires_at: null,
    created_at: '2026-12-30T10:00:00.000Z',
    ...overrides,
  };
}

describe('buildReminderEntries run_id deduplication (ADR-0117)', () => {
  it('suppresses capsule and digest reminders whose ref_id matches a pending request run_id while preserving unrelated reminders', () => {
    const result = buildReminderEntries(
      [
        makeCapsuleItem({
          id: 'att_run_pending_approval',
          kind: 'run_alert',
          ref_id: 'run_pending_1',
          title: '有一项任务在等你：发送周报',
        }),
        makeCapsuleItem({
          id: 'att_unrelated_capsule',
          kind: 'run_alert',
          ref_id: 'run_unrelated_1',
          title: '市场调研报告已整理好',
        }),
      ],
      [
        makeCapsuleItem({
          id: 'att_run_pending_checkpoint',
          kind: 'digest',
          ref_id: 'run_pending_2',
          title: '检查点等待确认（不同标题）',
          surface_target: 'digest',
        }),
        makeCapsuleItem({
          id: 'att_unrelated_digest',
          kind: 'digest',
          ref_id: 'run_unrelated_2',
          title: '稍后查看的资料摘要',
          surface_target: 'digest',
        }),
      ],
      [
        makeRequest({
          id: 'apr_pending_1',
          source_kind: 'approval',
          approval_id: 'apr_pending_1',
          run_id: 'run_pending_1',
          title: '发送本周周报给团队',
          status: 'pending',
        }),
        makeRequest({
          id: 'chk_pending_2',
          source_kind: 'checkpoint',
          checkpoint_id: 'chk_pending_2',
          run_id: 'run_pending_2',
          title: '确认最终交付方案',
          status: 'pending',
        }),
      ],
    );

    expect(result.map((item) => item.id)).toEqual([
      'att_unrelated_capsule',
      'att_unrelated_digest',
    ]);
  });

  it('does not suppress reminders matching run_id of non-pending (already decided) requests', () => {
    const result = buildReminderEntries(
      [
        makeCapsuleItem({
          id: 'att_after_approved',
          kind: 'run_alert',
          ref_id: 'run_done_approved',
          title: '任务「方案整理」已完成',
        }),
        makeCapsuleItem({
          id: 'att_after_denied',
          kind: 'run_alert',
          ref_id: 'run_done_denied',
          title: '任务已按要求取消',
        }),
      ],
      [
        makeCapsuleItem({
          id: 'att_after_rejected',
          kind: 'digest',
          ref_id: 'run_done_rejected',
          title: '方案已退回修改',
          surface_target: 'digest',
        }),
      ],
      [
        makeRequest({
          id: 'apr_done',
          approval_id: 'apr_done',
          run_id: 'run_done_approved',
          status: 'approved',
          title: '外发邮件',
        }),
        makeRequest({
          id: 'apr_denied',
          approval_id: 'apr_denied',
          run_id: 'run_done_denied',
          status: 'denied',
          title: '执行删除',
        }),
        makeRequest({
          id: 'chk_rejected',
          source_kind: 'checkpoint',
          checkpoint_id: 'chk_rejected',
          run_id: 'run_done_rejected',
          status: 'rejected',
          title: '确认交付',
        }),
      ],
    );

    expect(result.map((item) => item.id)).toEqual([
      'att_after_approved',
      'att_after_denied',
      'att_after_rejected',
    ]);
  });

  it('handles missing, null, or empty run_id on pending requests safely without false suppression', () => {
    const result = buildReminderEntries(
      [
        makeCapsuleItem({
          id: 'att_valid_1',
          ref_id: 'run_keep_1',
          title: '普通提醒 A',
        }),
        makeCapsuleItem({
          id: 'att_empty_ref_edge',
          ref_id: 'run_keep_2',
          title: '普通提醒 B',
        }),
      ],
      [],
      [
        makeRequest({
          id: 'req_null_run',
          run_id: null,
          status: 'pending',
          title: '空 run_id 请示',
        }),
        makeRequest({
          id: 'req_undef_run',
          status: 'pending',
          title: '未设置 run_id 请示',
        }),
        makeRequest({
          id: 'req_empty_run',
          run_id: '',
          status: 'pending',
          title: '空字符串 run_id 请示',
        }),
      ],
    );

    expect(result.map((item) => item.id)).toEqual(['att_valid_1', 'att_empty_ref_edge']);
  });
});
