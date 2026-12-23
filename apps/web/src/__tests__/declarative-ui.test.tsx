import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeclarativeAnswerRecord, DeclarativeUiComponent } from '@ailora/protocol';
import { DeclarativeBlockCard } from '../components/DeclarativeBlockCard.js';
import { ChatStream } from '../components/ChatStream.js';
import { getCopy } from '../lib/i18n.js';
import type { MessageRecord } from '../lib/types.js';

const readWebFile = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');
const zhCopy = getCopy('zh-CN');
const enCopy = getCopy('en-US');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const comparisonBlock: Extract<DeclarativeUiComponent, { type: 'comparison_table' }> = {
  type: 'comparison_table',
  schema_version: '1.1',
  id: 'plan_compare',
  title: '方案对比',
  columns: [
    { id: 'a', label: '甲' },
    { id: 'b', label: '乙' },
  ],
  rows: [{ id: 'price', label: '价格', cells: ['10', '20'] }],
  selection_mode: 'single',
};

const sliderBlock: Extract<DeclarativeUiComponent, { type: 'slider' }> = {
  type: 'slider',
  schema_version: '1.1',
  id: 'budget',
  title: '预算',
  min: 0,
  max: 100,
  step: 5,
  default_value: 40,
  unit: '%',
};

const ratingBlock: Extract<DeclarativeUiComponent, { type: 'rating' }> = {
  type: 'rating',
  schema_version: '1.1',
  id: 'mood',
  title: '感受',
  max: 5,
};

function answerRecord(input: DeclarativeAnswerRecord): DeclarativeAnswerRecord {
  return input;
}

describe('declarative light interaction components (ADR-0080)', () => {
  it('renders and submits a comparison table as a typed single-choice payload', async () => {
    const onSubmit = vi.fn(async (payload) =>
      answerRecord({
        ...payload,
        block_id: 'plan_compare',
        submitted_at: '2026-12-23T10:00:00.000Z',
        submitted_by_device_id: 'dev_1',
        receipt_id: 'drc_12345678-1234-1234-1234-123456789abc',
      }),
    );
    const view = render(
      <DeclarativeBlockCard
        block={comparisonBlock}
        copy={zhCopy.chat}
        locale="zh-CN"
        onSubmit={onSubmit}
      />,
    );
    expect(screen.getByText('方案对比')).toBeTruthy();
    expect(screen.getByRole('table').textContent).toContain('价格');
    expect(screen.getByRole('table').textContent).toContain('20');
    expect(screen.getByRole('radio', { name: '甲' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: '乙' })).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: '乙' }));
    fireEvent.click(screen.getByRole('button', { name: '记下选择' }));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({
        schema_version: '1.1',
        type: 'comparison_table',
        selected_column_ids: ['b'],
      });
    });
    expect(screen.getByRole('status').textContent).toBe('已记下');
    expect(screen.getByRole('button', { name: '更新选择' })).toBeTruthy();
    expect(view.container.querySelector('.declarative-block')).toBeTruthy();
  });

  it('enforces multi-selection bounds and reports a typed error before submission', async () => {
    const multiBlock: Extract<DeclarativeUiComponent, { type: 'comparison_table' }> = {
      ...comparisonBlock,
      selection_mode: 'multi',
      max_selections: 1,
    };
    const onSubmit = vi.fn();
    render(
      <DeclarativeBlockCard
        block={multiBlock}
        copy={zhCopy.chat}
        locale="zh-CN"
        onSubmit={onSubmit}
      />,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: '甲' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '乙' }));
    expect(screen.getByRole('alert').textContent).toBe('最多选 1 项。');
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: '甲' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '乙' }));
    fireEvent.click(screen.getByRole('button', { name: '记下选择' }));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({
        schema_version: '1.1',
        type: 'comparison_table',
        selected_column_ids: ['b'],
      });
    });
  });

  it('submits slider and rating values with accessible controls and saved state', async () => {
    const sliderSubmit = vi.fn(async (payload) =>
      answerRecord({
        ...payload,
        block_id: 'budget',
        submitted_at: '2026-12-23T10:00:00.000Z',
        submitted_by_device_id: 'dev_1',
        receipt_id: 'drc_22345678-1234-1234-1234-123456789abc',
      }),
    );
    render(
      <DeclarativeBlockCard
        block={sliderBlock}
        copy={zhCopy.chat}
        locale="zh-CN"
        onSubmit={sliderSubmit}
      />,
    );
    const slider = screen.getByRole('slider', { name: '预算' });
    expect(slider.getAttribute('aria-valuetext')).toContain('40');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    fireEvent.click(screen.getByRole('button', { name: '记下数值' }));
    await waitFor(() => {
      expect(sliderSubmit).toHaveBeenCalledWith({
        schema_version: '1.1',
        type: 'slider',
        value: 45,
      });
    });
    expect(screen.getByRole('status').textContent).toBe('已记下');
    expect(screen.getByRole('button', { name: '更新数值' })).toBeTruthy();

    const ratingSubmit = vi.fn(async (payload) =>
      answerRecord({
        ...payload,
        block_id: 'mood',
        submitted_at: '2026-12-23T10:00:00.000Z',
        submitted_by_device_id: 'dev_1',
        receipt_id: 'drc_32345678-1234-1234-1234-123456789abc',
      }),
    );
    render(
      <DeclarativeBlockCard
        block={ratingBlock}
        copy={zhCopy.chat}
        locale="zh-CN"
        onSubmit={ratingSubmit}
      />,
    );
    fireEvent.click(screen.getByRole('radio', { name: '评 4 分（满分 5）' }));
    fireEvent.click(screen.getByRole('button', { name: '记下评分' }));
    await waitFor(() => {
      expect(ratingSubmit).toHaveBeenCalledWith({
        schema_version: '1.1',
        type: 'rating',
        value: 4,
      });
    });
    expect(screen.getAllByRole('status').at(-1)?.textContent).toBe('已记下');
    expect(screen.getByRole('button', { name: '更新评分' })).toBeTruthy();
  });

  it('keeps unsaved edits when the parent re-renders with the same persisted answer', () => {
    const persisted = answerRecord({
      schema_version: '1.1',
      type: 'slider',
      block_id: 'budget',
      value: 40,
      submitted_at: '2026-12-23T10:00:00.000Z',
      submitted_by_device_id: 'dev_1',
      receipt_id: 'drc_62345678-1234-1234-1234-123456789abc',
    });
    const view = render(
      <DeclarativeBlockCard
        block={sliderBlock}
        existingAnswer={persisted}
        copy={zhCopy.chat}
        locale="zh-CN"
        onSubmit={vi.fn()}
      />,
    );
    const slider = screen.getByRole('slider', { name: '预算' });
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider.getAttribute('aria-valuetext')).toContain('45');
    view.rerender(
      <DeclarativeBlockCard
        block={sliderBlock}
        existingAnswer={{ ...persisted }}
        copy={zhCopy.chat}
        locale="zh-CN"
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByRole('slider', { name: '预算' }).getAttribute('aria-valuetext')).toContain(
      '45',
    );
    expect(screen.getByRole('button', { name: '记下数值' })).toBeTruthy();
  });

  it('uses English copy and disables submission without a handler', () => {
    render(<DeclarativeBlockCard block={ratingBlock} copy={enCopy.chat} locale="en-US" />);
    expect(
      (screen.getByRole('button', { name: 'Save rating' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByRole('status').textContent).toBe(
      'This interaction is unavailable right now.',
    );
    expect(screen.getByRole('radio', { name: 'Rate 3 out of 5' })).toBeTruthy();
  });

  it('isolates radio groups when multiple cards share the same block id', () => {
    render(
      <div>
        <DeclarativeBlockCard block={ratingBlock} copy={zhCopy.chat} locale="zh-CN" />
        <DeclarativeBlockCard block={ratingBlock} copy={zhCopy.chat} locale="zh-CN" />
      </div>,
    );
    const radios = screen.getAllByRole('radio', { name: '评 4 分（满分 5）' });
    expect(radios).toHaveLength(2);
    fireEvent.click(radios[0]!);
    fireEvent.click(radios[1]!);
    expect((radios[0] as HTMLInputElement).checked).toBe(true);
    expect((radios[1] as HTMLInputElement).checked).toBe(true);
  });

  it('formats fine slider values and exposes rating group semantics', () => {
    const fineSlider: Extract<DeclarativeUiComponent, { type: 'slider' }> = {
      ...sliderBlock,
      id: 'fine_budget',
      min: 0,
      max: 0.00000123,
      step: 0.000000123,
      default_value: 0.000000246,
      unit: '元',
    };
    const view = render(
      <DeclarativeBlockCard block={fineSlider} copy={zhCopy.chat} locale="zh-CN" />,
    );
    expect(screen.getByRole('slider', { name: '预算' }).getAttribute('aria-valuetext')).toContain(
      '0.000000246',
    );
    view.unmount();
    render(
      <DeclarativeBlockCard
        block={{ ...ratingBlock, min_label: '低', max_label: '高' }}
        copy={zhCopy.chat}
        locale="zh-CN"
      />,
    );
    const group = screen.getByRole('radiogroup', { name: '感受' });
    const describedBy = group.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain('低');
  });

  it('fails closed on malformed blocks and renders XSS-like text literally in ChatStream', () => {
    const message: MessageRecord = {
      id: 'msg_xss',
      thread_id: 'thread_main',
      role: 'ailora',
      content_json: JSON.stringify({
        text: '',
        blocks: [
          {
            type: 'rating',
            schema_version: '1.0',
            id: 'old_rating',
            title: '旧版本',
            max: 5,
          },
          {
            type: 'comparison_table',
            schema_version: '1.1',
            id: 'literal_table',
            title: '<img src=x onerror=alert(1)>',
            columns: [
              { id: 'a', label: '甲' },
              { id: 'b', label: '乙' },
            ],
            rows: [
              {
                id: 'row',
                label: '<b>价格</b>',
                cells: ['<script>alert(1)</script>', '20'],
              },
            ],
          },
        ],
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: '2026-12-23T10:00:00.000Z',
    };
    const view = render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={zhCopy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月二十三日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
      />,
    );
    expect(view.container.querySelectorAll('.declarative-block')).toHaveLength(1);
    expect(view.container.querySelector('script')).toBeNull();
    expect(view.container.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(screen.getByText('<script>alert(1)</script>')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '记下评分' })).toBeNull();
  });

  it('hydrates a persisted typed answer and calls the submission callback with message and block ids', async () => {
    const record = answerRecord({
      schema_version: '1.1',
      type: 'comparison_table',
      block_id: 'plan_compare',
      selected_column_ids: ['a'],
      submitted_at: '2026-12-23T10:00:00.000Z',
      submitted_by_device_id: 'dev_1',
      receipt_id: 'drc_42345678-1234-1234-1234-123456789abc',
    });
    const message: MessageRecord = {
      id: 'msg_answer',
      thread_id: 'thread_main',
      role: 'ailora',
      content_json: JSON.stringify({
        text: '',
        blocks: [comparisonBlock],
        block_answers: { plan_compare: record },
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: '2026-12-23T10:00:00.000Z',
    };
    const onSubmit = vi.fn(async (payload) =>
      answerRecord({
        ...payload,
        block_id: 'plan_compare',
        submitted_at: '2026-12-23T10:05:00.000Z',
        submitted_by_device_id: 'dev_1',
        receipt_id: 'drc_52345678-1234-1234-1234-123456789abc',
      }),
    );
    render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={zhCopy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月二十三日"
        onResolveChoice={() => undefined}
        onSubmitDeclarativeAnswer={onSubmit}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
      />,
    );
    expect((screen.getByRole('radio', { name: '甲' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('已记下');
    fireEvent.click(screen.getByRole('radio', { name: '乙' }));
    fireEvent.click(screen.getByRole('button', { name: '记下选择' }));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith('msg_answer', 'plan_compare', {
        schema_version: '1.1',
        type: 'comparison_table',
        selected_column_ids: ['b'],
      });
    });
  });

  it('ignores persisted answers that violate the stored block bounds', () => {
    const invalidRecord = answerRecord({
      schema_version: '1.1',
      type: 'rating',
      block_id: 'mood',
      value: 9,
      submitted_at: '2026-12-23T10:00:00.000Z',
      submitted_by_device_id: 'dev_1',
      receipt_id: 'drc_72345678-1234-1234-1234-123456789abc',
    });
    const message: MessageRecord = {
      id: 'msg_invalid_answer',
      thread_id: 'thread_main',
      role: 'ailora',
      content_json: JSON.stringify({
        text: '',
        blocks: [ratingBlock],
        block_answers: { mood: invalidRecord },
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: '2026-12-23T10:00:00.000Z',
    };
    render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={zhCopy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月二十三日"
        onResolveChoice={() => undefined}
        onSubmitDeclarativeAnswer={vi.fn()}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
      />,
    );
    expect(
      (screen.getByRole('radio', { name: '评 5 分（满分 5）' }) as HTMLInputElement).checked,
    ).toBe(false);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps declarative styles token-based, touch-safe and 44px aligned', () => {
    const css = readWebFile('src/styles/desk-controls.css');
    expect(css).toContain('.declarative-block');
    expect(css).toContain('min-height: 44px');
    expect(css).toContain('minmax(44px, 1fr)');
    expect(css).toContain('touch-action: none');
    expect(css).toContain('var(--ailora-accent-seal)');
    expect(css).not.toMatch(/declarative-[^{]*\{[^}]*transition:\s*all/i);
  });
});
