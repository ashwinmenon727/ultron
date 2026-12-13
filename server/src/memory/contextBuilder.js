import { ULTRON_SYSTEM_PROMPT } from '../ai/prompts.js';

function formatProfileData(data) {
  if (Array.isArray(data)) {
    return data
      .map(item => (typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item)))
      .join('; ');
  }
  if (typeof data === 'object' && data !== null) {
    return Object.entries(data)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => {
        const formattedValue = typeof value === 'object' ? JSON.stringify(value) : String(value);
        return `${key}: ${formattedValue}`;
      })
      .join(' | ');
  }
  return String(data);
}

export function buildMemoryContextBlock(retrieved) {
  const profileEntries = Object.entries(retrieved?.profile || {});
  const memories = retrieved?.memories || [];
  const conversations = retrieved?.conversations || [];

  const lines = [
    '[PERSISTENT MEMORY CONTEXT — AUTHORITATIVE LOCAL USER DATA]',
    'Rules for using this context:',
    '- Use ONLY the facts in this memory block and the current conversation when answering personal questions about the user.',
    '- If the requested personal detail is not present below or in the current conversation, clearly say that you do not have that stored in memory. Never guess or invent personal details.'
  ];

  if (profileEntries.length === 0 && memories.length === 0 && conversations.length === 0) {
    lines.push('');
    lines.push('No stored personal profile, long-term memories, or matching prior conversations were found.');
    lines.push('[END PERSISTENT MEMORY CONTEXT]');
    return lines.join('\n');
  }

  if (profileEntries.length > 0) {
    lines.push('');
    lines.push('### Personal Profile');
    for (const [category, entry] of profileEntries) {
      lines.push(`- ${category}: ${formatProfileData(entry.data)}`);
    }
  }

  if (memories.length > 0) {
    lines.push('');
    lines.push('### Long-Term Memories');
    for (const mem of memories) {
      lines.push(`- [${mem.category}] ${mem.content} (recorded ${mem.updatedAt})`);
    }
  }

  if (conversations.length > 0) {
    lines.push('');
    lines.push('### Relevant Prior Conversations');
    for (const msg of conversations) {
      lines.push(`- (${msg.sessionTitle} | ${msg.role} | ${msg.createdAt}): ${msg.content}`);
    }
  }

  lines.push('[END PERSISTENT MEMORY CONTEXT]');
  return lines.join('\n');
}

export function buildSystemPromptWithMemory(retrieved) {
  return `${ULTRON_SYSTEM_PROMPT}\n\n${buildMemoryContextBlock(retrieved)}`;
}
