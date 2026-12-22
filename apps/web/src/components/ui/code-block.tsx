// Adapted from shadcn/ui base-nova (`ui.shadcn.com/r/styles/base-nova/code-block.json`)
// Styled calmly to match Ailora's 4 paper-and-ink themes with optional header, line count, line numbers, and copy button.
import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { cn } from '@/lib/utils.js';

export interface CodeBlockProps {
  readonly code: string;
  readonly language?: string | undefined;
  readonly title?: string | undefined;
  readonly lineCountLabel?: string | undefined;
  readonly copyLabel?: string | undefined;
  readonly copiedLabel?: string | undefined;
  readonly showLineNumbers?: boolean | undefined;
  readonly className?: string | undefined;
}

export function CodeBlock({
  code,
  language,
  title,
  lineCountLabel,
  copyLabel = '⧉',
  copiedLabel = '✓',
  showLineNumbers = true,
  className,
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const lines = code.split('\n');

  const handleCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div
      data-slot="code-block"
      className={cn(
        'relative flex w-full min-w-0 flex-col overflow-hidden rounded-[14px] border border-border/80 bg-[color-mix(in_srgb,var(--ailora-surface-elevated)_76%,var(--ailora-surface-paper))] text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.03)]',
        className,
      )}
    >
      <div
        data-slot="code-block-header"
        className="flex min-h-[38px] items-center justify-between gap-2 border-b border-border/70 bg-[var(--ailora-surface-subtle)]/75 px-3.5 text-[12px] text-muted-foreground"
      >
        <div className="flex min-w-0 items-center gap-2">
          {language ? (
            <span className="font-mono text-[11px] font-medium uppercase tracking-[0.06em] text-foreground/75">
              {language}
            </span>
          ) : null}
          {title ? <span className="truncate font-medium text-foreground">{title}</span> : null}
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {lineCountLabel ? <span className="tabular-nums">{lineCountLabel}</span> : null}
          <button
            type="button"
            onClick={handleCopy}
            aria-label={copied ? copiedLabel : copyLabel}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border-0 bg-transparent px-1.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-background/70 hover:text-foreground"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
      </div>

      <div
        data-slot="code-block-content"
        className="overflow-x-auto py-3.5 font-mono text-[13px] leading-[1.68]"
      >
        {showLineNumbers ? (
          <table className="w-full border-collapse">
            <tbody>
              {lines.map((line, i) => (
                <tr key={i} className="hover:bg-foreground/[0.025]">
                  <td
                    aria-hidden="true"
                    className="w-[1%] select-none pr-4 pl-3.5 text-right align-top text-[11.5px] tabular-nums text-[var(--ailora-text-muted)]/65"
                  >
                    {i + 1}
                  </td>
                  <td className="pr-4 whitespace-pre">{line || ' '}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <pre className="m-0 whitespace-pre px-4">{code}</pre>
        )}
      </div>
    </div>
  );
}
