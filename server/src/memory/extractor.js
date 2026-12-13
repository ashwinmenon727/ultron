const QUESTION_START_RE = /^(what|who|where|when|why|how|which|do|does|did|can|could|would|should|will|is|are|was|were|have|has|had|tell me)\b/i;

const EXTRACTION_RULES = [
  {
    pattern: /^(?:please\s+)?(?:remember|note)\s+(?:that\s+)?(.+)$/i,
    category: 'fact',
    importance: 4,
    transform: match => match[1].trim()
  },
  {
    pattern: /\b(?:my name is|call me)\s+([a-zA-Z0-9 .'-]{2,60})/i,
    category: 'profile',
    importance: 5
  },
  {
    pattern: /\b(?:i live in|i am based in|i'm based in)\s+([^.!?\n]{2,80})/i,
    category: 'profile',
    importance: 4
  },
  {
    pattern: /\bmy favorite\s+[^.!?\n]{2,80}/i,
    category: 'preference',
    importance: 3
  },
  {
    pattern: /\b(?:i prefer|i really prefer|i like|i love|i dislike|i hate)\s+[^.!?\n]{2,140}/i,
    category: 'preference',
    importance: 3
  },
  {
    pattern: /\b(?:my career goal|my goal|i want to become|i'm targeting|i am targeting|i am looking for|i'm looking for)\s+[^.!?\n]{2,160}/i,
    category: 'goal',
    importance: 4
  },
  {
    pattern: /\b(?:i interned at|my internship|i work at|i work as|i am a|i'm a)\s+[^.!?\n]{2,140}/i,
    category: 'experience',
    importance: 4
  },
  {
    pattern: /\b(?:i am studying|i'm studying|i graduated from|my degree|my major)\s+[^.!?\n]{2,140}/i,
    category: 'education',
    importance: 4
  },
  {
    pattern: /\b(?:i am building|i'm building|i am working on|i'm working on|my project|my capstone)\s+[^.!?\n]{2,160}/i,
    category: 'project',
    importance: 4
  },
  {
    pattern: /\b(?:i use|i specialize in|my primary stack|my tech stack|my skills? (?:include|are))\s+[^.!?\n]{2,160}/i,
    category: 'skill',
    importance: 3
  }
];

function splitIntoClauses(message) {
  return String(message || '')
    .split(/(?<=[.!?\n])\s+|\n+/)
    .map(part => part.trim())
    .filter(Boolean);
}

export function extractCandidateMemories(message) {
  const clauses = splitIntoClauses(message);
  const candidates = [];
  const seen = new Set();

  for (const clause of clauses) {
    if (clause.endsWith('?') || QUESTION_START_RE.test(clause)) {
      continue;
    }

    for (const rule of EXTRACTION_RULES) {
      const match = clause.match(rule.pattern);
      if (!match) continue;

      const rawText = rule.transform ? rule.transform(match) : clause;
      const content = rawText.replace(/[.!?\s]+$/, '').trim();

      if (content.length < 6 || content.length > 400) continue;

      const key = content.toLowerCase();
      if (seen.has(key)) break;
      seen.add(key);

      candidates.push({
        content,
        category: rule.category,
        importance: rule.importance
      });
      break;
    }

    if (candidates.length >= 5) break;
  }

  return candidates;
}

export async function captureMemoriesFromTurn(store, { message, sessionId }) {
  const candidates = extractCandidateMemories(message);
  const saved = [];
  const duplicates = [];

  for (const candidate of candidates) {
    const result = await store.addMemory({
      content: candidate.content,
      category: candidate.category,
      importance: candidate.importance,
      sourceSessionId: sessionId || null,
      metadata: { source: 'conversation-auto' }
    });

    if (result.created) {
      saved.push(result.memory);
    } else if (result.duplicate) {
      duplicates.push(result.memory);
    }
  }

  return { saved, duplicates };
}
