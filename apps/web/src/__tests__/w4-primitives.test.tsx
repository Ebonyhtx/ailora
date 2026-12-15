import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from '../components/ui/Empty.js';
import { Field, FieldDescription, FieldError, FieldLabel } from '../components/ui/Field.js';
import { Spinner } from '../components/ui/Spinner.js';
import { SurfaceFallback } from '../components/ui/SurfaceFallback.js';
import { cn } from '../lib/utils.js';

describe('W4 shadcn-aligned primitives', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders Spinner as a labelled status when requested and decorative otherwise', () => {
    const { rerender } = render(<Spinner label="加载中" />);
    expect(screen.getByRole('status', { name: '加载中' })).toBeTruthy();
    rerender(<Spinner />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.querySelector('[data-slot="spinner"]')?.getAttribute('aria-hidden')).toBe(
      'true',
    );
  });

  it('joins class names without external cn dependencies', () => {
    expect(cn('a', false, null, undefined, 'b')).toBe('a b');
    expect(cn()).toBe('');
  });

  it('exposes Empty slots and SurfaceFallback status', () => {
    render(
      <Empty role="status" className="settings-empty">
        <EmptyMedia variant="icon">
          <span aria-hidden="true">icon</span>
        </EmptyMedia>
        <EmptyTitle>没有内容</EmptyTitle>
        <EmptyDescription>稍后再看</EmptyDescription>
      </Empty>,
    );
    expect(screen.getByRole('status').className).toContain('ailora-empty');
    expect(screen.getByText('没有内容').getAttribute('data-slot')).toBe('empty-title');
    expect(screen.getByText('稍后再看').getAttribute('data-slot')).toBe('empty-description');
    cleanup();

    render(<SurfaceFallback label="正在展开…" overlay />);
    expect(screen.getByRole('status').textContent).toContain('正在展开…');
    expect(screen.getByRole('status').className).toContain('surface-fallback-overlay');
  });

  it('associates FieldLabel with its input and renders FieldError as alert', () => {
    render(
      <Field invalid>
        <FieldLabel htmlFor="field-demo">显示名称</FieldLabel>
        <input id="field-demo" defaultValue="Ailora" />
        <FieldDescription>本机可见</FieldDescription>
        <FieldError>名称不能为空</FieldError>
      </Field>,
    );
    const input = screen.getByLabelText('显示名称') as HTMLInputElement;
    expect(input.value).toBe('Ailora');
    expect(screen.getByRole('group').getAttribute('data-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('名称不能为空');
  });
});
