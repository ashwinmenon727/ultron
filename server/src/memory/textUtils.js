const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'doing', 'done', 'for', 'from', 'get',
  'got', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'him',
  'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'know',
  'me', 'might', 'my', 'myself', 'no', 'not', 'now', 'of', 'on', 'or', 'our',
  'ours', 'out', 'please', 'remember', 'she', 'should', 'so', 'some', 'tell',
  'that', 'the', 'their', 'theirs', 'them', 'then', 'there', 'these', 'they',
  'this', 'those', 'to', 'too', 'up', 'us', 'very', 'was', 'we', 'were',
  'what', 'when', 'where', 'which', 'who', 'whom', 'why', 'will', 'with',
  'would', 'you', 'your', 'yours'
]);

const PERSONAL_CUE_RE = /\b(my|mine|me|i|myself|about me|who am i|profile|skills?|education|internship|internships|projects?|career|job|goals?|preferences?|favorite|prefer|remember)\b/i;

export function normalizeText(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.,!?;:]+$/g, '');
}

export function tokenizeKeywords(text) {
  const cleaned = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_+#.:-]+/g, ' ');
  const tokens = cleaned
    .split(/\s+/)
    .map(token => token.replace(/^[:.-]+|[:.-]+$/g, ''))
    .filter(token => token.length >= 2 && !STOPWORDS.has(token));
  return [...new Set(tokens)];
}

export function areNearDuplicateMemories(contentA, contentB) {
  const normA = normalizeText(contentA);
  const normB = normalizeText(contentB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const tokensA = new Set(tokenizeKeywords(normA));
  const tokensB = new Set(tokenizeKeywords(normB));
  if (tokensA.size < 3 || tokensB.size < 3) return false;

  let intersection = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) intersection += 1;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union > 0 && intersection / union >= 0.88;
}

export function hasPersonalQueryCue(query) {
  return PERSONAL_CUE_RE.test(String(query || ''));
}

export function scoreTextRelevance(query, candidateText) {
  const normCandidate = normalizeText(candidateText);
  const normQuery = normalizeText(query);
  if (!normCandidate || !normQuery) return 0;

  const queryKeywords = tokenizeKeywords(normQuery);
  if (queryKeywords.length === 0) {
    return hasPersonalQueryCue(normQuery) ? 0.25 : 0;
  }

  const candidateKeywords = new Set(tokenizeKeywords(normCandidate));
  let hits = 0;
  for (const keyword of queryKeywords) {
    if (candidateKeywords.has(keyword)) {
      hits += 2;
    } else if (normCandidate.includes(keyword)) {
      hits += 1;
    }
  }

  return hits / (queryKeywords.length * 2);
}

export function escapeSqlLike(term) {
  return String(term || '').replace(/[\\%_]/g, '\\$&');
}
