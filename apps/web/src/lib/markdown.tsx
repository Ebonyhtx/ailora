import { memo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

export const REMARK_PLUGINS = [remarkGfm];

const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\uFF00-\uFFEF\u4e00-\u9fff]/;

function safeMarkdownUrl(url: string): string {
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'mailto:'
    ) {
      return trimmed;
    }
    return '';
  } catch {
    return '';
  }
}

function splitBareCjkTrailingUrl(rawUrl: string): {
  readonly url: string;
  readonly trailing: string;
} {
  const idx = rawUrl.search(CJK_OR_FULLWIDTH_RE);
  if (idx <= 0) return { url: rawUrl, trailing: '' };
  return { url: rawUrl.slice(0, idx), trailing: rawUrl.slice(idx) };
}

const LITERARY_MD_COMPONENTS: Components = {
  h1: ({ children }) => <h1 className="ailora-md-h1">{children}</h1>,
  h2: ({ children }) => <h2 className="ailora-md-h2">{children}</h2>,
  h3: ({ children }) => <h3 className="ailora-md-h3">{children}</h3>,
  h4: ({ children }) => <h3 className="ailora-md-h3">{children}</h3>,
  p: ({ children }) => <p className="ailora-md-p">{children}</p>,
  hr: () => <hr className="ailora-md-hr" />,
  blockquote: ({ children }) => <blockquote className="ailora-md-quote">{children}</blockquote>,
  ul: ({ children }) => <ul className="ailora-md-list">{children}</ul>,
  ol: ({ children }) => <ol className="ailora-md-olist">{children}</ol>,
  table: ({ children }) => (
    <div className="ailora-md-table-wrap">
      <table className="ailora-md-table">{children}</table>
    </div>
  ),
  pre: ({ children }) => <div className="ailora-md-code-block">{children}</div>,
  code: ({ className, children }) => {
    const match = /language-([^\s]+)/.exec(className ?? '');
    const isBlock = Boolean(match) || String(children).includes('\n');
    if (isBlock) {
      const langTag = match?.[1] ?? '';
      return (
        <>
          {langTag ? <div className="ailora-md-code-lang">{langTag}</div> : null}
          <pre className="ailora-md-pre">
            <code>{children}</code>
          </pre>
        </>
      );
    }
    return <code className="ailora-md-code">{children}</code>;
  },
  a: ({ href, children }) => {
    const rawHref = typeof href === 'string' ? href : '';
    const isBareAutolink =
      typeof children === 'string' &&
      rawHref.length > 0 &&
      (children === rawHref || decodeURIComponentSafe(rawHref) === children);
    if (isBareAutolink && CJK_OR_FULLWIDTH_RE.test(children)) {
      const { url, trailing } = splitBareCjkTrailingUrl(children);
      const safe = safeMarkdownUrl(url);
      if (safe) {
        return (
          <>
            <a href={safe} target="_blank" rel="noopener noreferrer">
              {url}
            </a>
            {trailing}
          </>
        );
      }
      return <>{children}</>;
    }
    const safe = safeMarkdownUrl(rawHref);
    if (!safe) {
      return <>{children}</>;
    }
    return (
      <a href={safe} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
  input: ({ type, checked }) => {
    if (type !== 'checkbox') return null;
    const isChecked = Boolean(checked);
    return (
      <span
        aria-hidden="true"
        className="mr-1.5 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-xs align-middle"
        style={{
          borderColor: isChecked ? 'var(--ailora-accent-seal)' : 'var(--ailora-border-strong)',
          background: isChecked ? 'var(--ailora-accent-seal)' : 'transparent',
          color: 'var(--ailora-accent-seal-ink)',
        }}
      >
        {isChecked ? '✓' : ''}
      </span>
    );
  },
};

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const LiteraryMarkdown = memo(function LiteraryMarkdown({
  markdown,
}: {
  readonly markdown: string;
}) {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  return (
    <div className="ailora-md">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={safeMarkdownUrl}
        skipHtml
        components={LITERARY_MD_COMPONENTS}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
});

/**
 * Pure React literary Markdown renderer backed by `react-markdown` + `remark-gfm` (ADR-0114).
 * Zero raw HTML execution (`skipHtml`), strict `http:`/`https:`/`mailto:` URL allowlist,
 * and CJK-safe bare autolink boundary splitting.
 */
export function renderLiteraryMarkdown(markdown: string): ReactNode {
  return <LiteraryMarkdown markdown={markdown} />;
}
