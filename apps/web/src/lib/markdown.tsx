import type { ReactNode } from 'react';

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenPattern =
    /(\*\*[^*]+\*\*|\*[^*]+\*|(?<!\w)_[^_\n]+_(?!\w)|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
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
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes.length > 0 ? nodes : [text];
}

/**
 * Pure React literary Markdown renderer (XSS-free: zero innerHTML) for serif dialogue bubbles.
 */
export function renderLiteraryMarkdown(markdown: string): ReactNode {
  const normalized = markdown.replace(/\r\n?/g, '\n');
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
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trimStart().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <pre key={`b-${blockIdx++}`} className="ailora-md-pre">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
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
        items.push(<li key={`li-${i}`}>{renderInline(content, `ul-${blockIdx}-${i}`)}</li>);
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
      !/^\s*(#{1,4}\s|[-*]\s|\d+\.\s|>\s?|```)/.test(lines[i] ?? '')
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
