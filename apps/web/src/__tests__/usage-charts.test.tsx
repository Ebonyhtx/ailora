import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  UsageChartTooltipContent,
  UsageSection,
  type UsageChartRow,
} from '../components/settings/UsageSection.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { AiloraMotionProvider } from '../lib/motion-runtime.js';
import { MOTION_INTENSITY_STORAGE_KEY } from '../lib/theme.js';
import type { UsageBreakdownPayload, UsageDailyItem } from '../lib/types.js';

const zhCopy = getSettingsCopy('zh-CN');
const enCopy = getSettingsCopy('en-US');

const DEFAULT_DAILY: readonly UsageDailyItem[] = [
  {
    date: '2026-12-20',
    calls: 3,
    input_tokens: 1200,
    output_tokens: 300,
    cache_read_tokens: 400,
    cost_usd: 0.0123,
  },
  {
    date: '2026-12-21',
    calls: 5,
    input_tokens: 2400,
    output_tokens: 600,
    cache_read_tokens: 900,
    cost_usd: 0.0234,
  },
  {
    date: '2026-12-22',
    calls: 2,
    input_tokens: 800,
    output_tokens: 200,
    cache_read_tokens: 150,
    cost_usd: 0.0051,
  },
];

function makeUsage(daily: readonly UsageDailyItem[] = DEFAULT_DAILY): UsageBreakdownPayload {
  const calls = daily.reduce((sum, item) => sum + item.calls, 0);
  const input = daily.reduce((sum, item) => sum + item.input_tokens, 0);
  const output = daily.reduce((sum, item) => sum + item.output_tokens, 0);
  const cache = daily.reduce((sum, item) => sum + item.cache_read_tokens, 0);
  const cost = daily.reduce((sum, item) => sum + item.cost_usd, 0);
  return {
    range: '30d',
    items: [],
    totals: {
      calls,
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cache,
      cache_hit_rate: 0.62,
      cost_usd: cost,
      priced_tokens: input + output,
      unpriced_tokens: 0,
      unpriced_calls: 0,
      pricing_catalog_updated_at: '2026-12-15',
    },
    by_plane: [
      {
        plane: 'interaction',
        calls,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache,
        cost_usd: cost,
      },
    ],
    by_layer: [
      {
        layer: 'main',
        calls: Math.max(1, calls - 2),
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache,
        thinking_tokens: 0,
        cost_usd: cost,
      },
    ],
    daily,
    by_model: [
      {
        plane: 'interaction',
        provider: 'deepseek',
        model: 'deepseek-flash',
        calls,
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cache,
        costUsd: cost,
        priced: true,
        pricingStatus: 'priced',
      },
    ],
  };
}

const CHART_ROW: UsageChartRow = {
  date: '2026-12-22',
  label: '12/22',
  fullLabel: '2026/12/22',
  input: 800,
  output: 200,
  cache: 150,
  cost: 0.0051,
  calls: 2,
};

const originalMatchMedia = window.matchMedia;
const originalMotionAttr = document.documentElement.dataset.motion;
const originalMotionStorage = window.localStorage.getItem(MOTION_INTENSITY_STORAGE_KEY);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.matchMedia = originalMatchMedia;
  if (originalMotionAttr === undefined) {
    delete document.documentElement.dataset.motion;
  } else {
    document.documentElement.dataset.motion = originalMotionAttr;
  }
  if (originalMotionStorage === null) {
    window.localStorage.removeItem(MOTION_INTENSITY_STORAGE_KEY);
  } else {
    window.localStorage.setItem(MOTION_INTENSITY_STORAGE_KEY, originalMotionStorage);
  }
});

describe('usage charts (Recharts + Motion, D3)', () => {
  it('preserves tokens/cost/calls modes, cache legend toggle, and dynamic aria labels', () => {
    const view = render(
      <UsageSection locale="zh-CN" usageRange="30d" usageBreakdown={makeUsage()} />,
    );
    const chart = view.container.querySelector(
      '.usage-recharts-wrap[role="img"][data-metric-mode="tokens"]',
    ) as HTMLElement;
    expect(chart).toBeTruthy();
    expect(chart.getAttribute('aria-label')).toBe(zhCopy.models.usageChartTokensBaseAria);
    expect(chart.getAttribute('data-cache-series')).toBe('false');
    expect(chart.getAttribute('data-chart-motion')).toBe('animated');
    expect(chart.getAttribute('tabindex')).toBe('0');

    const cacheToggle = screen.getByRole('button', { name: zhCopy.models.usageSeriesCache });
    expect(cacheToggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(cacheToggle);
    expect(cacheToggle.getAttribute('aria-pressed')).toBe('true');
    expect(chart.getAttribute('data-cache-series')).toBe('true');
    expect(chart.getAttribute('aria-label')).toBe(zhCopy.models.usageChartTokensAria);

    fireEvent.click(screen.getByRole('button', { name: zhCopy.models.usageModeCost }));
    const costChart = view.container.querySelector(
      '.usage-recharts-wrap[role="img"][data-metric-mode="cost"]',
    ) as HTMLElement;
    expect(costChart).toBeTruthy();
    expect(costChart.getAttribute('aria-label')).toBe(zhCopy.models.usageChartCostAria);
    expect(screen.queryByRole('button', { name: zhCopy.models.usageSeriesCache })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: zhCopy.models.usageModeCalls }));
    const callsChart = view.container.querySelector(
      '.usage-recharts-wrap[role="img"][data-metric-mode="calls"]',
    ) as HTMLElement;
    expect(callsChart).toBeTruthy();
    expect(callsChart.getAttribute('aria-label')).toBe(zhCopy.models.usageChartCallsAria);

    fireEvent.click(screen.getByRole('button', { name: zhCopy.models.usageModeTokens }));
    expect(
      screen
        .getByRole('button', { name: zhCopy.models.usageSeriesCache })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(view.container.querySelectorAll('.usage-legend-btn')).toHaveLength(3);
  });

  it('supports keyboard day exploration and a semantic, toggleable data table', async () => {
    const parentKeyDown = vi.fn();
    const view = render(
      <div onKeyDown={parentKeyDown}>
        <UsageSection locale="zh-CN" usageRange="30d" usageBreakdown={makeUsage()} />
      </div>,
    );
    const chart = view.container.querySelector('.usage-recharts-wrap') as HTMLElement;
    const readout = view.container.querySelector('.usage-chart-readout') as HTMLElement;
    expect(readout.getAttribute('role')).toBe('status');
    expect(readout.getAttribute('aria-live')).toBe('polite');
    expect(readout.getAttribute('aria-atomic')).toBe('true');
    expect(readout.className).toContain('sr-only');
    expect(readout.textContent).toBe('');

    fireEvent.focus(chart);
    await waitFor(() => {
      expect(readout.textContent).toContain('12/22');
    });
    expect(readout.className).not.toContain('sr-only');
    expect(readout.textContent).toContain('2026');
    expect(readout.textContent).toContain(zhCopy.models.usageTooltipEstimate);

    fireEvent.keyDown(chart, { key: 'ArrowLeft' });
    await waitFor(() => {
      expect(readout.textContent).toContain('12/21');
    });
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(readout.textContent).toContain('12/22');
    });
    fireEvent.keyDown(chart, { key: 'Home' });
    await waitFor(() => {
      expect(readout.textContent).toContain('12/20');
    });
    fireEvent.keyDown(chart, { key: 'End' });
    await waitFor(() => {
      expect(readout.textContent).toContain('12/22');
    });

    parentKeyDown.mockClear();
    expect(fireEvent.keyDown(chart, { key: 'Escape' })).toBe(false);
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(readout.textContent).toBe('');
    expect(readout.className).toContain('sr-only');
    expect(fireEvent.keyDown(chart, { key: 'Escape' })).toBe(true);
    expect(parentKeyDown).toHaveBeenCalledTimes(1);

    const toggle = screen.getByRole('button', { name: zhCopy.models.usageShowDataTable });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBeTruthy();
    expect(screen.getByRole('button', { name: zhCopy.models.usageHideDataTable })).toBeTruthy();
    const region = screen.getByRole('region', { name: zhCopy.models.usageDataTableAria });
    expect(region.getAttribute('tabindex')).toBe('0');
    expect(
      within(region).getByRole('columnheader', { name: zhCopy.models.usageTableDate }),
    ).toBeTruthy();
    expect(region.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(region.textContent).toContain('2026');
    expect(region.textContent).toContain('12/20');
    expect(region.textContent).toContain('$0.012');
    expect(region.textContent).toContain('$0.005');

    fireEvent.click(toggle);
    expect(screen.queryByRole('region', { name: zhCopy.models.usageDataTableAria })).toBeNull();
  });

  it('renders single-point, empty, and loading states without broken controls', () => {
    const single = render(
      <UsageSection
        locale="zh-CN"
        usageRange="7d"
        usageBreakdown={makeUsage([DEFAULT_DAILY[0]!])}
      />,
    );
    expect(single.container.querySelector('.usage-recharts-wrap')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: zhCopy.models.usageShowDataTable }));
    expect(single.container.querySelectorAll('.usage-data-table tbody tr')).toHaveLength(1);
    single.unmount();

    const empty = render(
      <UsageSection locale="zh-CN" usageRange="7d" usageBreakdown={makeUsage([])} />,
    );
    expect(empty.container.querySelector('.usage-recharts-wrap')).toBeNull();
    expect(empty.container.textContent).toContain(zhCopy.usageEmptyTitle);
    expect(empty.container.querySelector('.usage-data-toggle')).toBeNull();
    empty.unmount();

    const loading = render(<UsageSection locale="zh-CN" usageRange="7d" loading />);
    expect(loading.container.querySelector('[data-desk-skeleton="usage"]')).toBeTruthy();
    expect(loading.container.querySelector('.usage-recharts-wrap')).toBeNull();
  });

  it('adapts tooltip rows to metric mode and hides when inactive', () => {
    const tokens = render(
      <UsageChartTooltipContent
        active
        payload={[{ payload: CHART_ROW }]}
        metricMode="tokens"
        copy={zhCopy.models}
        locale="zh-CN"
      />,
    );
    const tooltip = tokens.container.querySelector('.usage-recharts-tooltip');
    expect(tooltip?.getAttribute('aria-hidden')).toBe('true');
    expect(tokens.container.querySelector('[role="status"]')).toBeNull();
    expect(tokens.container.textContent).toContain('2026');
    expect(tokens.container.textContent).toContain('12/22');
    expect(tokens.container.textContent).toContain(zhCopy.models.priceMetricInput);
    expect(tokens.container.textContent).toContain(zhCopy.models.usageTooltipCache);
    expect(tokens.container.textContent).toContain(zhCopy.models.usageTooltipEstimate);
    tokens.unmount();

    const cost = render(
      <UsageChartTooltipContent
        active
        payload={[{ payload: CHART_ROW }]}
        metricMode="cost"
        copy={zhCopy.models}
        locale="zh-CN"
      />,
    );
    expect(cost.container.textContent).toContain(zhCopy.models.usageTooltipEstimate);
    expect(cost.container.textContent).toContain(zhCopy.models.usageModeCalls);
    cost.unmount();

    const inactive = render(
      <UsageChartTooltipContent
        active={false}
        payload={[{ payload: CHART_ROW }]}
        metricMode="calls"
        copy={zhCopy.models}
        locale="zh-CN"
      />,
    );
    expect(inactive.container.firstChild).toBeNull();
  });

  it('stays static under motion off and prefers-reduced-motion while keeping keyboard access', () => {
    const off = render(
      <AiloraMotionProvider intensity="off">
        <UsageSection locale="zh-CN" usageRange="30d" usageBreakdown={makeUsage()} />
      </AiloraMotionProvider>,
    );
    const offChart = off.container.querySelector('.usage-recharts-wrap') as HTMLElement;
    expect(offChart.getAttribute('data-chart-motion')).toBe('static');
    fireEvent.focus(offChart);
    expect(off.container.querySelector('.usage-chart-readout')?.textContent).toContain('12/22');
    off.unmount();

    delete document.documentElement.dataset.motion;
    window.localStorage.removeItem(MOTION_INTENSITY_STORAGE_KEY);
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    const reduced = render(
      <UsageSection locale="zh-CN" usageRange="30d" usageBreakdown={makeUsage()} />,
    );
    expect(
      reduced.container.querySelector('.usage-recharts-wrap')?.getAttribute('data-chart-motion'),
    ).toBe('static');
  });

  it('renders English controls/table with no Chinese fallback and keeps CSS/motion contracts', () => {
    const view = render(
      <UsageSection locale="en-US" usageRange="30d" usageBreakdown={makeUsage()} />,
    );
    const chart = view.container.querySelector('.usage-recharts-wrap') as HTMLElement;
    expect(chart.getAttribute('aria-label')).toBe(enCopy.models.usageChartTokensBaseAria);
    fireEvent.click(screen.getByRole('button', { name: enCopy.models.usageShowDataTable }));
    expect(screen.getByRole('region', { name: enCopy.models.usageDataTableAria })).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
    expect(view.container.textContent).toContain('12/22');

    const settingsCss = readFileSync(
      resolve(process.cwd(), 'src/styles/desk-settings.css'),
      'utf8',
    );
    const systemCss = readFileSync(resolve(process.cwd(), 'src/styles/desk-system.css'), 'utf8');
    const source = readFileSync(
      resolve(process.cwd(), 'src/components/settings/UsageSection.tsx'),
      'utf8',
    );
    expect(settingsCss).toContain('.usage-legend-btn::after');
    expect(settingsCss).toContain('inset: -11px -2px');
    expect(settingsCss).not.toContain('.usage-chart-wrap');
    expect(systemCss).toContain('.usage-data-toggle');
    expect(systemCss).toContain('min-height: 44px');
    expect(systemCss).toContain('overflow: auto');
    expect(systemCss).not.toContain('transition: all');
    expect(source).toContain('var(--ailora-chart-input)');
    expect(source).toContain('var(--ailora-chart-output)');
    expect(source).toContain('var(--ailora-chart-cache)');
    expect(source).not.toContain('#486575');
    expect((source.match(/isAnimationActive={false}/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(source).toContain('strokeDasharray="5 4"');
    expect(source).toContain('allowEscapeViewBox={{ x: false, y: false }}');
    expect(source).toContain("pointerEvents: 'none'");
    expect(systemCss).toContain('height: 212px;');
    expect(systemCss).toContain('min-width: 420px;');

    const stickyHeader =
      systemCss.match(/\.usage-data-table thead th:first-child\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(stickyHeader).toContain('left: 0');
    expect(stickyHeader).toContain('z-index: 2');
    const tooltipBlock = systemCss.match(/\.usage-recharts-tooltip\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(tooltipBlock).toContain('pointer-events: none');
    const toggleBlock = systemCss.match(/\.usage-data-toggle\s*\{([^}]*)\}/)?.[1] ?? '';
    const toggleTransition = toggleBlock.match(/transition:([^;]*);/)?.[1] ?? '';
    expect(toggleTransition).toContain('transform');
    expect(toggleTransition).not.toContain('border-color');
    expect(toggleTransition).not.toContain('color ');
  });
});
