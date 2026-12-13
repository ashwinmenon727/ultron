/**
 * Thin shared adapter into ULTRON's existing intelligence core (Memory + Ollama + Autonomous Router).
 * Both HTTP /api/chat (typed UI) and the WebSocket Voice Gateway call this service
 * so spoken and typed messages share one persistent conversation thread, memory privacy toggle,
 * and autonomous action verification.
 */
import { chatWithOllama, streamChatWithOllama } from './ollamaClient.js';
import { buildSystemPromptWithMemory } from '../memory/contextBuilder.js';
import { captureMemoriesFromTurn } from '../memory/extractor.js';
import { tryExecuteAutonomousDirective } from './commandRouter.js';

const MAX_SESSION_CONTEXT_TURNS = 10;

export async function executeCoreChat({
  message,
  sessionId = 'default',
  history = [],
  hasExplicitHistory = false,
  memoryStore = null,
  settingsStore = null,
  autonomousDeps = null,
  stream = false,
  think = undefined,
  onToken = null,
  signal = null,
  recordActivity = null
}) {
  let activeSessionId = sessionId || 'default';
  let session = null;
  const allowMemoryStorage = settingsStore ? settingsStore.getSettings().allowMemoryStorage !== false : true;

  if (memoryStore) {
    if (sessionId && sessionId !== 'default') {
      session = await memoryStore.getSession(activeSessionId);
      if (!session) {
        const err = new Error('Conversation session not found.');
        err.statusCode = 404;
        throw err;
      }
    } else {
      activeSessionId = 'default';
      await memoryStore.ensureSession(activeSessionId, 'Command Center');
      session = await memoryStore.getSession(activeSessionId);
    }
  }

  const sessionTurns = hasExplicitHistory
    ? history
    : (session?.messages || [])
      .slice(-MAX_SESSION_CONTEXT_TURNS)
      .map(msg => ({ role: msg.role, content: msg.content }));

  const retrieved = memoryStore
    ? await memoryStore.retrieveContext(message, { currentSessionId: activeSessionId })
    : { profile: {}, memories: [], conversations: [] };

  recordActivity?.('user', message.slice(0, 140));

  const actionResult = autonomousDeps
    ? await tryExecuteAutonomousDirective({ message, memoryStore, recordActivity, chatFn: chatWithOllama, ...autonomousDeps })
    : { handled: false };

  let replyText;
  let usedModel = null;

  if (actionResult.handled && actionResult.directReply) {
    replyText = actionResult.directReply;
    usedModel = 'ultron-core-router';
    if (stream && typeof onToken === 'function') {
      onToken(replyText);
    }
  } else {
    let systemPrompt = buildSystemPromptWithMemory(retrieved);
    if (actionResult.handled && actionResult.summary) {
      systemPrompt += `\n\nVERIFIED LOCAL EXECUTION CONTEXT (${actionResult.actionType}):\n${actionResult.summary}\n${JSON.stringify(actionResult.data || {}).slice(0, 2500)}\nNever claim an unverified or unapproved external action succeeded.`;
    }

    const messages = [
      { role: 'system', content: systemPrompt },
      ...sessionTurns,
      { role: 'user', content: message }
    ];

    const effectiveThink = think !== undefined ? think : (actionResult.handled ? false : undefined);
    const result = stream
      ? await streamChatWithOllama(messages, { onToken, signal, think: effectiveThink })
      : await chatWithOllama(messages, effectiveThink !== undefined ? { think: effectiveThink } : {});
    replyText = result.reply;
    usedModel = result.model;
  }

  recordActivity?.('ai', replyText.slice(0, 140));

  let memoriesSaved = [];
  if (memoryStore && allowMemoryStorage) {
    await memoryStore.appendMessage({
      sessionId: activeSessionId,
      role: 'user',
      content: message
    });
    await memoryStore.appendMessage({
      sessionId: activeSessionId,
      role: 'assistant',
      content: replyText,
      model: usedModel || 'ollama'
    });

    const captured = await captureMemoriesFromTurn(memoryStore, {
      message,
      sessionId: activeSessionId
    });
    memoriesSaved = captured.saved;
  }

  return {
    reply: replyText,
    model: usedModel,
    sessionId: activeSessionId,
    memoryStored: allowMemoryStorage,
    actionResult: actionResult.handled ? actionResult : null,
    memoriesUsed: {
      profileCategories: Object.keys(retrieved.profile),
      memories: retrieved.memories.map(m => ({ id: m.id, category: m.category, content: m.content })),
      conversations: retrieved.conversations.map(c => ({
        id: c.id,
        sessionId: c.sessionId,
        role: c.role,
        content: c.content
      }))
    },
    memoriesSaved: memoriesSaved.map(m => ({ id: m.id, category: m.category, content: m.content }))
  };
}
