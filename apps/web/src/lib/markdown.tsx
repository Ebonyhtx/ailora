import type { ReactNode } from 'react';

function trimTrailingUrlPunctuation(rawUrl: string): {
  readonly url: string;
  readonly trailing: string;
} {
  let url = rawUrl;
  let trailing = '';
  while (url.length > 0) {
    const ch = url.slice(-1);
    if (/[.,;:!?'"`）］】》」』、，。；：！？]/.test(ch)) {
      trailing = ch + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (ch === ')' || ch === ']') {
      const openChar = ch === ')' ? '(' : '[';
      let openCount = 0;
      let closeCount = 0;
      for (const c of url) {
        if (c === openChar) openCount += 1;
        else if (c === ch) closeCount += 1;
      }
      if (closeCount > openCount) {
        trailing = ch + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, trailing };
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenPattern =
    /(\*\*[^*]+\*\*|\*[^*]+\*|(?<!\w)_[^_\n]+_(?!\w)|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<>"'`\u3000-\u303F\uFF00-\uFFEF\u4e00-\u9fff]+)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenPattern.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (
      (token.startsWith('*') && token.endsWith('*')) ||
      (token.startsWith('_') && token.endsWith('_'))
    ) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code key={key} className="ailora-md-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token);
      if (linkMatch) {
        nodes.push(
          <a key={key} href={linkMatch[2]} target="_blank" rel="noopener noreferrer">
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (/^https?:\/\//i.test(token)) {
      const { url, trailing } = trimTrailingUrlPunctuation(token);
      if (url.length > 'https://'.length) {
        nodes.push(
          <a key={key} href={url} target="_blank" rel="noopener noreferrer">
            {url}
          </a>,
        );
        if (trailing) {
          nodes.push(trailing);
        }
      } else {
        nodes.push(token);
      }
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes.length > 0 ? nodes : [text];
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/**
 * Pure React literary Markdown renderer (XSS-free: zero innerHTML) for serif dialogue bubbles & reading sheets.
 */
export function renderLiteraryMarkdown(markdown: string): ReactNode {
  const normalized = markdown.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '');
  const lines = normalized.split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    if (line.trim() === '') {
      i++;
      continue;
    }

    if (line.trimStart().startsWith('```')) {
      const langTag = line.trimStart().slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trimStart().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <div key={`b-${blockIdx++}`} className="ailora-md-code-block">
          {langTag ? <div className="ailora-md-code-lang">{langTag}</div> : null}
          <pre className="ailora-md-pre">
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>,
      );
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={`b-${blockIdx++}`} className="ailora-md-hr" />);
      i++;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      const level = headingMatch[1]?.length ?? 1;
      const body = renderInline(headingMatch[2] ?? '', `h-${blockIdx}`);
      if (level === 1) {
        blocks.push(
          <h1 key={`b-${blockIdx++}`} className="ailora-md-h1">
            {body}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2 key={`b-${blockIdx++}`} className="ailora-md-h2">
            {body}
          </h2>,
        );
      } else {
        blocks.push(
          <h3 key={`b-${blockIdx++}`} className="ailora-md-h3">
            {body}
          </h3>,
        );
      }
      i++;
      continue;
    }

    // GFM pipe tables: header line + separator line
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1] ?? '')) {
      const headers = splitTableCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim() !== '') {
        rows.push(splitTableCells(lines[i] ?? ''));
        i++;
      }
      const curBlock = blockIdx++;
      blocks.push(
        <div key={`b-${curBlock}`} className="ailora-md-table-wrap">
          <table className="ailora-md-table">
            <thead>
              <tr>
                {headers.map((h, hi) => (
                  <th key={`th-${hi}`}>{renderInline(h, `th-${curBlock}-${hi}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={`tr-${ri}`}>
                  {headers.map((_, ci) => (
                    <td key={`td-${ci}`}>
                      {renderInline(r[ci] ?? '', `td-${curBlock}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(
        <blockquote key={`b-${blockIdx++}`} className="ailora-md-quote">
          {renderInline(quoteLines.join('\n'), `q-${blockIdx}`)}
        </blockquote>,
      );
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? '')) {
        const content = (lines[i] ?? '').replace(/^\s*[-*]\s+/, '');
        const taskMatch = /^\[(x|X| )\]\s+([\s\S]+)$/.exec(content);
        if (taskMatch) {
          const checked = taskMatch[1]?.toLowerCase() === 'x';
          items.push(
            <li key={`li-${i}`} className="list-none -ml-4 flex items-start gap-2">
              <span
                aria-hidden="true"
                className="mt-1.5 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[9px]"
                style={{
                  borderColor: checked
                    ? 'var(--ailora-accent-seal)'
                    : 'var(--ailora-border-strong)',
                  background: checked ? 'var(--ailora-accent-seal)' : 'transparent',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
              >
                {checked ? '✓' : ''}
              </span>
              <span className={checked ? 'line-through opacity-65' : ''}>
                {renderInline(taskMatch[2] ?? '', `ul-${blockIdx}-${i}`)}
              </span>
            </li>,
          );
        } else {
          items.push(<li key={`li-${i}`}>{renderInline(content, `ul-${blockIdx}-${i}`)}</li>);
        }
        i++;
      }
      blocks.push(
        <ul key={`b-${blockIdx++}`} className="ailora-md-list">
          {items}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        const content = (lines[i] ?? '').replace(/^\s*\d+\.\s+/, '');
        items.push(<li key={`li-${i}`}>{renderInline(content, `ol-${blockIdx}-${i}`)}</li>);
        i++;
      }
      blocks.push(
        <ol key={`b-${blockIdx++}`} className="ailora-md-olist">
          {items}
        </ol>,
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() !== '' &&
      !/^\s*(#{1,4}\s|[-*]\s|\d+\.\s|>\s?|```|(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i] ?? '') &&
      !(
        (lines[i] ?? '').includes('|') &&
        i + 1 < lines.length &&
        TABLE_SEP_RE.test(lines[i + 1] ?? '')
      )
    ) {
      paraLines.push(lines[i] ?? '');
      i++;
    }
    blocks.push(
      <p key={`b-${blockIdx++}`} className="ailora-md-p">
        {renderInline(paraLines.join('\n'), `p-${blockIdx}`)}
      </p>,
    );
  }

  return <div className="ailora-md">{blocks}</div>;
}
