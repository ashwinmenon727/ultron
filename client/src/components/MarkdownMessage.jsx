import React from 'react';

function isSafeHttpUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function renderInline(text, keyPrefix) {
  const tokens = [];
  const pattern = /(\[([^\]]+)\]\(([^)\s]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*|~~([^~]+)~~)/g;
  let lastIndex = 0;
  let match;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index));
    }
    const key = `${keyPrefix}-${idx++}`;
    if (match[2] !== undefined && match[3] !== undefined) {
      if (isSafeHttpUrl(match[3])) {
        tokens.push(
          <a key={key} href={match[3]} target="_blank" rel="noreferrer noopener" className="md-link">
            {match[2]}
          </a>
        );
      } else {
        tokens.push(match[2]);
      }
    } else if (match[4] !== undefined) {
      tokens.push(<code key={key} className="md-inline-code">{match[4]}</code>);
    } else if (match[5] !== undefined || match[6] !== undefined) {
      tokens.push(<strong key={key}>{renderInline(match[5] ?? match[6], `${key}-b`)}</strong>);
    } else if (match[7] !== undefined) {
      tokens.push(<em key={key}>{renderInline(match[7], `${key}-i`)}</em>);
    } else if (match[8] !== undefined) {
      tokens.push(<del key={key}>{match[8]}</del>);
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex));
  }
  return tokens;
}

function isTableLine(line) {
  const t = line.trim();
  return t.includes('|') && (t.startsWith('|') || t.split('|').length >= 3);
}

function isSeparatorLine(line) {
  const parts = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  return parts.length >= 2 && parts.every(p => /^:?-{2,}:?$/.test(p));
}

function splitCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
}

/**
 * Lightweight XSS-safe Markdown renderer for ULTRON display messages.
 * Preserves full Markdown formatting on screen independently from speech sanitization.
 */
export default function MarkdownMessage({ text }) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code blocks
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2].trim();
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre key={`b-${blocks.length}`} className="md-code-block" data-lang={lang || undefined}>
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const Tag = `h${Math.min(level + 2, 6)}`;
      blocks.push(
        <Tag key={`b-${blocks.length}`} className={`md-heading md-h${level}`}>
          {renderInline(headingMatch[2], `h-${blocks.length}`)}
        </Tag>
      );
      i += 1;
      continue;
    }

    // Blockquotes
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>+\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={`b-${blocks.length}`} className="md-quote">
          {renderInline(quoteLines.join(' '), `q-${blocks.length}`)}
        </blockquote>
      );
      continue;
    }

    // Tables
    if (isTableLine(trimmed) && i + 1 < lines.length && isSeparatorLine(lines[i + 1])) {
      const headers = splitCells(trimmed);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableLine(lines[i].trim())) {
        rows.push(splitCells(lines[i]));
        i += 1;
      }
      const key = `t-${blocks.length}`;
      blocks.push(
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, hi) => <th key={`${key}-h-${hi}`}>{renderInline(h, `${key}-th-${hi}`)}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={`${key}-r-${ri}`}>
                  {headers.map((_, ci) => (
                    <td key={`${key}-c-${ri}-${ci}`}>{renderInline(row[ci] || '', `${key}-td-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Bullet lists
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      const key = `ul-${blocks.length}`;
      blocks.push(
        <ul key={key} className="md-list">
          {items.map((it, idx) => <li key={`${key}-${idx}`}>{renderInline(it, `${key}-${idx}`)}</li>)}
        </ul>
      );
      continue;
    }

    // Ordered lists
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].trim().replace(/^\d+[.)]\s+/, ''));
        i += 1;
      }
      const key = `ol-${blocks.length}`;
      blocks.push(
        <ol key={key} className="md-list md-ordered">
          {items.map((it, idx) => <li key={`${key}-${idx}`}>{renderInline(it, `${key}-${idx}`)}</li>)}
        </ol>
      );
      continue;
    }

    // Paragraph lines
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(`{3,}|~{3,}|#{1,4}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/.test(lines[i].trim()) &&
      !(isTableLine(lines[i].trim()) && i + 1 < lines.length && isSeparatorLine(lines[i + 1]))
    ) {
      para.push(lines[i].trim());
      i += 1;
    }
    const key = `p-${blocks.length}`;
    blocks.push(<p key={key} className="md-para">{renderInline(para.join(' '), key)}</p>);
  }

  return <div className="md-content">{blocks}</div>;
}
