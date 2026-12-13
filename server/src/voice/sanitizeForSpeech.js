const CODE_BLOCK_NOTICE = 'I have included a code snippet on screen.';

function stripDecorativeSymbols(text) {
  return String(text || '')
    .replace(/[\u2192\u2794]/g, ' to ')
    .replace(/[\u2022\u25AA\u25B8\u25E6\u2713\u2714\u2715\u2716\u2605\u2606\u2500-\u257F]/g, ' ')
    .replace(/[\p{Extended_Pictographic}\u2600-\u27BF\uFE0F\u200D]/gu, ' ');
}

function simplifyBareUrlForSpeech(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.replace(/^www\./i, '');
    return host || 'the link';
  } catch {
    return 'the link';
  }
}

export function stripInlineMarkdown(text) {
  let out = String(text || '');
  // Images and links -> keep human-readable label only
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => (alt ? alt.trim() : ''));
  out = out.replace(/\[([^\]]+)\]\(([^)]*)\)/g, (_, label) => label.trim());
  // Bare URLs -> spoken hostname instead of reading punctuation character by character
  out = out.replace(/https?:\/\/[^\s<>)"']+/gi, match => simplifyBareUrlForSpeech(match));
  // Inline code backticks -> keep command/identifier text naturally
  out = out.replace(/`+([^`]+)`+/g, '$1');
  // Bold / italic / strikethrough markers
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  out = out.replace(/___([^_]+)___/g, '$1');
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1');
  out = out.replace(/__([^_]+)__/g, '$1');
  out = out.replace(/~~([^~]+)~~/g, '$1');
  out = out.replace(/\*([^*\n]+)\*/g, '$1');
  out = out.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, '$1$2');
  // Strip any leftover unmatched Markdown tokens
  out = out.replace(/[`*_~]+/g, ' ');
  return stripDecorativeSymbols(out).replace(/\s+/g, ' ').trim();
}

function joinNaturalList(items) {
  const clean = items.map(s => s.replace(/[.;:,\s]+$/, '').trim()).filter(Boolean);
  if (clean.length === 0) return '';
  if (clean.length === 1) return clean[0];
  if (clean.length === 2) return `${clean[0]} and ${clean[1]}`;
  return `${clean.slice(0, -1).join(', ')}, and ${clean[clean.length - 1]}`;
}

function isShortPhrase(text, maxWords = 8) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= maxWords && !/[.!?](?:\s+|$)/.test(text);
}

function formatIntroPlusBullets(intro, items) {
  const cleanIntro = (intro || '').replace(/[:\s]+$/, '').trim();
  const joined = joinNaturalList(items);
  if (!joined) return cleanIntro ? `${cleanIntro}.` : '';
  if (!cleanIntro) return `${joined}.`;
  if (/\b(are|were|is|include|includes|including|contain|contains|have|has|require|requires|need|needs)\b$/i.test(cleanIntro)) {
    return `${cleanIntro} ${joined}.`;
  }
  return `${cleanIntro} include ${joined}.`;
}

function isTableRow(line) {
  const trimmed = line.trim();
  return trimmed.includes('|') && (trimmed.startsWith('|') || trimmed.split('|').length >= 3);
}

function isTableSeparator(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const parts = trimmed.split('|').map(p => p.trim());
  return parts.length >= 2 && parts.every(p => /^:?-{2,}:?$/.test(p));
}

function parseTableCells(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(c => stripInlineMarkdown(c))
    .filter((c, i, arr) => !(arr.length === 1 && c === ''));
}

function tableLinesToSpeech(tableLines) {
  const rows = [];
  let headers = [];
  for (let i = 0; i < tableLines.length; i += 1) {
    const line = tableLines[i];
    if (isTableSeparator(line)) continue;
    const cells = parseTableCells(line);
    if (cells.length === 0) continue;
    if (headers.length === 0 && i + 1 < tableLines.length && isTableSeparator(tableLines[i + 1])) {
      headers = cells;
    } else {
      rows.push(cells);
    }
  }

  if (headers.length === 0 && rows.length > 0) {
    headers = rows.shift();
  }
  if (rows.length === 0) {
    return headers.length > 0 ? `${joinNaturalList(headers)}.` : '';
  }
  if (rows.length > 3 || headers.length > 4) {
    const colList = joinNaturalList(headers);
    return colList
      ? `Here is a summary table with columns ${colList} across ${rows.length} rows.`
      : `Here is a summary table with ${rows.length} rows.`;
  }

  return rows.map(row => {
    const pairs = headers.map((h, idx) => {
      const val = row[idx] || '';
      if (!val) return '';
      return h ? `${h} is ${val}` : val;
    }).filter(Boolean);
    return `${pairs.join(', ')}.`;
  }).join(' ');
}

function ensureSentenceEnding(text) {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function normalizePunctuation(text) {
  return String(text || '')
    .replace(/\u2026|\.{2,}/g, '.')
    .replace(/!{2,}/g, '!')
    .replace(/\?{2,}/g, '?')
    .replace(/\s*[-–—]{2,}\s*/g, ', ')
    .replace(/\s+([.!?,;:])/g, '$1')
    .replace(/([!?;:,])(?=[A-Za-z0-9])/g, '$1 ')
    .replace(/\.(?=[A-Z])/g, '. ')
    .replace(/,{2,}/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Converts Markdown-formatted assistant text into clean, natural conversational speech
 * suitable for offline Piper TTS while leaving display text untouched.
 */
export function sanitizeForSpeech(markdownText) {
  if (!markdownText || typeof markdownText !== 'string') return '';

  let src = markdownText.replace(/\r\n/g, '\n');

  // Replace fenced code blocks before line-by-line Markdown parsing
  const fencedPlaceholder = '\n__ULTRON_CODE_BLOCK__\n';
  src = src.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g, fencedPlaceholder);
  // Also catch unclosed trailing fence cleanly
  src = src.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*$/g, fencedPlaceholder);

  const lines = src.split('\n');
  const segments = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed === '__ULTRON_CODE_BLOCK__') {
      if (segments[segments.length - 1] !== CODE_BLOCK_NOTICE) {
        segments.push(CODE_BLOCK_NOTICE);
      }
      i += 1;
      continue;
    }

    // Horizontal rules
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      i += 1;
      continue;
    }

    // Setext headings (Title\n=== or Title\n---)
    if (i + 1 < lines.length && /^(?:={2,}|-{2,})$/.test(lines[i + 1].trim())) {
      const headingText = stripInlineMarkdown(trimmed);
      if (headingText) segments.push(ensureSentenceEnding(headingText));
      i += 2;
      continue;
    }

    // Markdown tables
    if (isTableRow(trimmed)) {
      const tableLines = [];
      while (i < lines.length && isTableRow(lines[i].trim())) {
        tableLines.push(lines[i]);
        i += 1;
      }
      const spokenTable = tableLinesToSpeech(tableLines);
      if (spokenTable) segments.push(spokenTable);
      continue;
    }

    // Check heading / short bold lead-in followed by optional short bold sub-label & bullets
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    const boldLeadMatch = trimmed.match(/^\*\*([^*]+)\*\*:?$/) || trimmed.match(/^([^:\n]{2,60}):$/);

    if (headingMatch || boldLeadMatch) {
      const introRaw = headingMatch ? headingMatch[1] : boldLeadMatch[1];
      const introClean = stripInlineMarkdown(introRaw);

      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;

      // Skip folding if next line is an explicit Markdown heading (# ...), which starts its own section
      if (j < lines.length && /^#{1,6}\s+/.test(lines[j].trim())) {
        if (introClean) segments.push(ensureSentenceEnding(introClean));
        i += 1;
        continue;
      }

      // Optional sub-label like "**Problem-solving skills**" right before "- Python\n- SQL"
      const extraLeadItems = [];
      while (
        j < lines.length &&
        /^\*\*([^*]+)\*\*:?$/.test(lines[j].trim()) &&
        extraLeadItems.length < 2
      ) {
        const subRaw = lines[j].trim().replace(/^\*\*|\*\*:?$/g, '');
        const nextCheckIdx = j + 1;
        let k = nextCheckIdx;
        while (k < lines.length && !lines[k].trim()) k += 1;
        if (k < lines.length && /^\s*(?:[-*+•▪▸◦])\s+/.test(lines[k])) {
          const subClean = stripInlineMarkdown(subRaw);
          if (subClean && isShortPhrase(subClean, 6)) {
            extraLeadItems.push(subClean);
            j = k;
            continue;
          }
        }
        break;
      }

      if (j < lines.length && /^\s*(?:[-*+•▪▸◦])\s+/.test(lines[j])) {
        const bulletItems = [...extraLeadItems];
        while (j < lines.length) {
          const lineT = lines[j].trim();
          if (!lineT) {
            let nextNonBlank = j + 1;
            while (nextNonBlank < lines.length && !lines[nextNonBlank].trim()) nextNonBlank += 1;
            if (nextNonBlank < lines.length && /^\s*(?:[-*+•▪▸◦])\s+/.test(lines[nextNonBlank])) {
              j = nextNonBlank;
              continue;
            }
            break;
          }
          const bMatch = lineT.match(/^(?:[-*+•▪▸◦])\s+(.+)$/);
          if (!bMatch) break;
          const itemClean = stripInlineMarkdown(bMatch[1]);
          if (itemClean) bulletItems.push(itemClean);
          j += 1;
        }

        if (bulletItems.length > 0 && bulletItems.length <= 8 && bulletItems.every(it => isShortPhrase(it, 8))) {
          segments.push(formatIntroPlusBullets(introClean, bulletItems));
          i = j;
          continue;
        }
        if (introClean) segments.push(ensureSentenceEnding(introClean));
        for (const item of bulletItems) segments.push(ensureSentenceEnding(item));
        i = j;
        continue;
      }

      if (introClean) {
        segments.push(ensureSentenceEnding(introClean));
      }
      i += 1;
      continue;
    }

    // Standalone bullet list
    if (/^\s*(?:[-*+•▪▸◦])\s+/.test(trimmed)) {
      const items = [];
      let j = i;
      while (j < lines.length) {
        const lt = lines[j].trim();
        if (!lt) break;
        const m = lt.match(/^(?:[-*+•▪▸◦])\s+(.+)$/);
        if (!m) break;
        const clean = stripInlineMarkdown(m[1]);
        if (clean) items.push(clean);
        j += 1;
      }
      if (items.length >= 2 && items.length <= 8 && items.every(it => isShortPhrase(it, 8))) {
        segments.push(`${joinNaturalList(items)}.`);
      } else {
        for (const it of items) segments.push(ensureSentenceEnding(it));
      }
      i = j;
      continue;
    }

    // Numbered list: preserve spoken sequence cleanly without "dot"
    if (/^\s*\d+[.)]\s+/.test(trimmed)) {
      let j = i;
      while (j < lines.length) {
        const lt = lines[j].trim();
        if (!lt) break;
        const m = lt.match(/^(\d+)[.)]\s+(.+)$/);
        if (!m) break;
        const clean = stripInlineMarkdown(m[2]);
        if (clean) {
          segments.push(ensureSentenceEnding(`${m[1]}: ${clean}`));
        }
        j += 1;
      }
      i = j;
      continue;
    }

    // Blockquotes
    if (/^\s*>/.test(trimmed)) {
      const clean = stripInlineMarkdown(trimmed.replace(/^>+\s*/g, ''));
      if (clean) segments.push(ensureSentenceEnding(clean));
      i += 1;
      continue;
    }

    // Regular prose line(s) — merge wrapped lines inside a paragraph
    const paraLines = [];
    while (i < lines.length) {
      const lt = lines[i].trim();
      if (
        !lt ||
        lt === '__ULTRON_CODE_BLOCK__' ||
        /^#{1,6}\s+/.test(lt) ||
        /^(?:[-*+•▪▸◦]|\d+[.)]|>)\s+/.test(lt) ||
        isTableRow(lt)
      ) {
        break;
      }
      paraLines.push(stripInlineMarkdown(lt));
      i += 1;
    }
    const paraText = paraLines.filter(Boolean).join(' ');
    if (paraText) segments.push(ensureSentenceEnding(paraText));
  }

  return normalizePunctuation(segments.join(' '));
}

/**
 * Splits already-sanitized plain speech text into bounded natural sentences
 * for low-latency Piper synthesis and crisp barge-in interruption.
 */
export function splitSpeechSentences(cleanSpeechText, maxChunkChars = 220) {
  const normalized = normalizePunctuation(cleanSpeechText);
  if (!normalized) return [];

  const rawSentences = normalized
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'])/)
    .map(s => s.trim())
    .filter(Boolean);

  const chunks = [];
  for (const s of rawSentences) {
    if (s.length <= maxChunkChars) {
      chunks.push(s);
    } else {
      // Split long sentences on comma/semicolon cleanly without exceeding budget
      const parts = s.split(/(?<=[,;:])\s+/);
      let cur = '';
      for (const p of parts) {
        if (cur && (cur.length + 1 + p.length) > maxChunkChars) {
          chunks.push(cur);
          cur = p;
        } else {
          cur = cur ? `${cur} ${p}` : p;
        }
      }
      if (cur) chunks.push(cur);
    }
  }
  return chunks;
}
