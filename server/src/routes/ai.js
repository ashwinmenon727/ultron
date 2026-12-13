import { Router } from 'express';
import { checkOllamaStatus, OllamaError } from '../ai/ollamaClient.js';
import { executeCoreChat } from '../ai/chatService.js';

const MAX_MESSAGE_LENGTH = 4000;
const MAX_HISTORY_TURNS = 20;
const MAX_TOTAL_CHARS = 24000;
const ALLOWED_HISTORY_ROLES = new Set(['user', 'assistant']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateChatPayload(body) {
  if (!isPlainObject(body)) {
    return { error: 'Request body must be a JSON object.' };
  }

  if (typeof body.message !== 'string') {
    return { error: 'Field "message" is required and must be a string.' };
  }

  const message = body.message.trim();
  if (!message) {
    return { error: 'Field "message" must not be empty.' };
  }

  if (message.length > MAX_MESSAGE_LENGTH) {
    return { error: `Field "message" exceeds the maximum length of ${MAX_MESSAGE_LENGTH} characters.` };
  }

  if (body.stream !== undefined && body.stream !== false) {
    return { error: 'Field "stream" must be false if provided; streaming is not enabled.' };
  }

  let sessionId = null;
  if (body.sessionId !== undefined) {
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      return { error: 'Field "sessionId" must be a non-empty string when provided.' };
    }
    sessionId = body.sessionId.trim();
  }

  let hasExplicitHistory = false;
  const history = [];
  let totalChars = message.length;

  if (body.history !== undefined) {
    hasExplicitHistory = true;
    if (!Array.isArray(body.history)) {
      return { error: 'Field "history" must be an array of conversation turns.' };
    }

    if (body.history.length > MAX_HISTORY_TURNS) {
      return { error: `Field "history" exceeds the maximum of ${MAX_HISTORY_TURNS} turns.` };
    }

    for (let i = 0; i < body.history.length; i += 1) {
      const turn = body.history[i];
      if (!isPlainObject(turn)) {
        return { error: `History item at index ${i} must be an object.` };
      }

      if (typeof turn.role !== 'string' || !ALLOWED_HISTORY_ROLES.has(turn.role)) {
        return { error: `History item at index ${i} must have role "user" or "assistant".` };
      }

      if (typeof turn.content !== 'string') {
        return { error: `History item at index ${i} must have a string "content".` };
      }

      const content = turn.content.trim();
      if (!content) {
        return { error: `History item at index ${i} must not have empty "content".` };
      }

      if (content.length > MAX_MESSAGE_LENGTH) {
        return {
          error: `History item at index ${i} exceeds the maximum length of ${MAX_MESSAGE_LENGTH} characters.`
        };
      }

      totalChars += content.length;
      if (totalChars > MAX_TOTAL_CHARS) {
        return { error: `Combined conversation input exceeds ${MAX_TOTAL_CHARS} characters.` };
      }

      history.push({ role: turn.role, content });
    }
  }

  return { message, sessionId, history, hasExplicitHistory };
}

export function createAiRouter({
  recordActivity,
  memoryStore,
  settingsStore = null,
  autonomousDeps = null,
  onSessionUpdated = null
}) {
  const router = Router();

  router.get('/ai/status', async (_req, res, next) => {
    try {
      const status = await checkOllamaStatus();
      res.status(status.ok ? 200 : 503).json(status);
    } catch (error) {
      next(error);
    }
  });

  router.get('/chat/history', async (req, res, next) => {
    try {
      const targetId = typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
        ? req.query.sessionId.trim()
        : 'default';
      if (!memoryStore) {
        return res.json({ ok: true, sessionId: targetId, messages: [] });
      }
      await memoryStore.ensureSession(targetId, targetId === 'default' ? 'Command Center' : undefined);
      const session = await memoryStore.getSession(targetId);
      return res.json({
        ok: true,
        sessionId: targetId,
        messages: (session?.messages || []).map(m => ({
          id: m.id,
          role: m.role,
          content: m.content,
          createdAt: m.createdAt
        }))
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/chat', async (req, res, next) => {
    const validated = validateChatPayload(req.body);
    if (validated.error) {
      return res.status(400).json({ ok: false, error: validated.error });
    }

    const { message, sessionId, history, hasExplicitHistory } = validated;

    try {
      const result = await executeCoreChat({
        message,
        sessionId: sessionId || 'default',
        history,
        hasExplicitHistory,
        memoryStore,
        settingsStore,
        autonomousDeps,
        stream: false,
        recordActivity
      });

      if (onSessionUpdated) {
        void onSessionUpdated(result.sessionId);
      }

      return res.json({
        ok: true,
        success: true,
        reply: result.reply,
        model: result.model,
        provider: 'Ollama',
        mode: 'LOCAL',
        sessionId: result.sessionId,
        memoriesUsed: result.memoriesUsed,
        memoriesSaved: result.memoriesSaved
      });
    } catch (error) {
      if (error?.statusCode === 404) {
        return res.status(404).json({ ok: false, error: error.message });
      }
      if (error instanceof OllamaError) {
        console.error(
          `[ULTRON AI] ${error.code}: ${error.message}`,
          error.cause?.message ? `(${error.cause.message})` : ''
        );
        return res.status(error.statusCode).json({
          ok: false,
          success: false,
          error: error.message,
          code: error.code
        });
      }
      return next(error);
    }
  });

  return router;
}
