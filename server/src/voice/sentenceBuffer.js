import { sanitizeForSpeech, splitSpeechSentences } from './sanitizeForSpeech.js';

function hasUnclosedInlineMarkdown(text) {
  // Unclosed code fence (``` or ~~~)
  const fenceMatches = text.match(/(^|\n)(`{3,}|~{3,})/g) || [];
  if (fenceMatches.length % 2 === 1) return true;

  // Unclosed inline backticks (single/double) outside fenced blocks
  const withoutFences = text.replace(/(^|\n)(`{3,}|~{3,})[\s\S]*?\n\2[^\n]*/g, '');
  const backticks = (withoutFences.match(/`/g) || []).length;
  if (backticks % 2 === 1) return true;

  // Unclosed bold markers ** or __
  const doubleStars = (withoutFences.match(/\*\*/g) || []).length;
  if (doubleStars % 2 === 1) return true;
  const doubleUnders = (withoutFences.match(/__/g) || []).length;
  if (doubleUnders % 2 === 1) return true;

  // Single * outside list markers
  const withoutDoubleStars = withoutFences.replace(/\*\*/g, '').replace(/(^|\n)\s*\*\s+/g, '$1');
  if (((withoutDoubleStars.match(/\*/g) || []).length) % 2 === 1) return true;

  // Partial Markdown link [label](url...
  if (/\[[^\]]*$/.test(withoutFences) || /\[[^\]]+\]\([^)]*$/.test(withoutFences)) {
    return true;
  }

  return false;
}

function endsInsideStructuredBlock(text) {
  const lines = text.split('\n');
  const lastLine = (lines[lines.length - 1] || '').trim();
  const prevLine = (lines[lines.length - 2] || '').trim();
  const checkLine = lastLine || prevLine;
  return /^(?:#{1,6}\s+|[-*+•▪▸◦]\s+|\d+[.)]\s+|\*\*[^*]+\*\*:?$|\|)/.test(checkLine);
}

function findSafeParagraphCutoff(buffer) {
  let searchFrom = 0;
  let lastValidEnd = -1;

  while (true) {
    const idx = buffer.indexOf('\n\n', searchFrom);
    if (idx === -1) break;
    const prefix = buffer.slice(0, idx + 2);
    const trailing = buffer.slice(idx + 2).trimStart();

    if (!hasUnclosedInlineMarkdown(prefix)) {
      // Hold heading/lead-in while a list or bold sub-label follows (do not fold across new ### headings)
      const prefixLastLine = (prefix.trim().split('\n').pop() || '').trim();
      const prefixIsIntro = /^(?:#{1,6}\s+|\*\*[^*]+\*\*:?$|[^:\n]{2,60}:$)/.test(prefixLastLine);
      const nextStartsListOrSubIntro = !trailing || /^(?:[-*+•▪▸◦]|\*\*)/.test(trailing);

      if (!(prefixIsIntro && nextStartsListOrSubIntro)) {
        lastValidEnd = idx + 2;
      }
    }
    searchFrom = idx + 2;
  }
  return lastValidEnd;
}

function findSafeSentenceCutoff(buffer) {
  if (hasUnclosedInlineMarkdown(buffer) || endsInsideStructuredBlock(buffer)) {
    return -1;
  }

  // Match sentence terminator followed by whitespace + start of next sentence,
  // avoiding abbreviations, decimals (3.14), and URLs (google.com / https://...)
  const re = /[.!?](?=\s+[A-Z0-9"'])/g;
  let match;
  let lastCut = -1;
  while ((match = re.exec(buffer)) !== null) {
    const pos = match.index;
    const before = buffer.slice(Math.max(0, pos - 30), pos);
    if (/https?:\/\/\S*$/i.test(before)) continue;
    if (buffer[pos] === '.' && /\d$/.test(before) && /^\s*\d/.test(buffer.slice(pos + 1))) continue;
    lastCut = pos + 1;
  }
  return lastCut;
}

/**
 * Accumulates streaming LLM tokens, holds incomplete Markdown syntax and structured
 * lists/headings/tables until complete, sanitizes completed blocks for natural speech,
 * and emits deduplicated speakable sentences to Piper TTS.
 */
export class SentenceBuffer {
  constructor({ sanitizeSpeech = true } = {}) {
    this.sanitizeSpeech = sanitizeSpeech;
    this.buffer = '';
    this.emitted = new Set();
  }

  _emitSlice(rawSlice) {
    if (!rawSlice || !rawSlice.trim()) return [];
    const prepared = this.sanitizeSpeech
      ? splitSpeechSentences(sanitizeForSpeech(rawSlice))
      : splitSpeechSentences(rawSlice);

    const out = [];
    for (const sentence of prepared) {
      const key = sentence.toLowerCase();
      if (!this.emitted.has(key)) {
        this.emitted.add(key);
        out.push(sentence);
      }
    }
    return out;
  }

  push(token) {
    if (!token) return [];
    this.buffer += token;

    if (!this.sanitizeSpeech) {
      const rawSentences = [];
      while (true) {
        const sentenceEnd = this.buffer.search(/[.!?](?:\s+|$)|\n+/);
        if (sentenceEnd === -1) break;
        const match = this.buffer.slice(sentenceEnd).match(/^(?:[.!?]+(?:\s+|$)|\n+)/);
        const endIdx = sentenceEnd + (match ? match[0].length : 1);
        const chunk = this.buffer.slice(0, endIdx).trim();
        this.buffer = this.buffer.slice(endIdx);
        if (chunk) rawSentences.push(chunk);
      }
      return rawSentences;
    }

    const paraCut = findSafeParagraphCutoff(this.buffer);
    if (paraCut !== -1) {
      const slice = this.buffer.slice(0, paraCut);
      this.buffer = this.buffer.slice(paraCut);
      return this._emitSlice(slice);
    }

    const sentenceCut = findSafeSentenceCutoff(this.buffer);
    if (sentenceCut !== -1 && sentenceCut >= 20) {
      const slice = this.buffer.slice(0, sentenceCut);
      this.buffer = this.buffer.slice(sentenceCut).trimStart();
      return this._emitSlice(slice);
    }

    return [];
  }

  flush() {
    const remaining = this.buffer.trim();
    this.buffer = '';
    if (!remaining) return [];
    if (!this.sanitizeSpeech) return [remaining];
    return this._emitSlice(remaining);
  }

  clear() {
    this.buffer = '';
    this.emitted.clear();
  }
}
