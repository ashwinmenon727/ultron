import { Router } from 'express';
import { PROFILE_CATEGORIES, MEMORY_CATEGORIES } from '../memory/storeInterface.js';
import { MemoryError } from '../memory/sqliteStore.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwrapProfilePayload(body) {
  if (isPlainObject(body) && Object.keys(body).length === 1 && 'data' in body) {
    return body.data;
  }
  return body;
}

function handleMemoryError(error, res, next) {
  if (error instanceof MemoryError) {
    return res.status(error.statusCode).json({
      ok: false,
      error: error.message,
      code: error.code
    });
  }
  return next(error);
}

export function createMemoryRouter({ memoryStore, recordActivity }) {
  const router = Router();

  // ---- Personal Profile Memory ----

  router.get('/profile', async (_req, res, next) => {
    try {
      const profile = await memoryStore.getProfile();
      res.json({ ok: true, categories: PROFILE_CATEGORIES, profile });
    } catch (error) {
      handleMemoryError(error, res, next);
    }
  });

  router.get('/profile/:category', async (req, res, next) => {
    try {
      const entry = await memoryStore.getProfileCategory(req.params.category);
      res.json({
        ok: true,
        category: req.params.category,
        data: entry ? entry.data : null,
        createdAt: entry ? entry.createdAt : null,
        updatedAt: entry ? entry.updatedAt : null
      });
    } catch (error) {
      handleMemoryError(error, res, next);
    }
  });

  router.put('/profile/:category', async (req, res, next) => {
    try {
      const data = unwrapProfilePayload(req.body);
      const entry = await memoryStore.setProfileCategory(req.params.category, data);
      recordActivity?.('memory', `Profile section "${req.params.category}" updated.`);
      res.json({ ok: true, ...entry });
    } catch (error) {
      handleMemoryError(error, res, next);
    }
  });

  router.patch('/profile/:category', async (req, res, next) => {
    try {
      const patch = unwrapProfilePayload(req.body);
      const entry = await memoryStore.patchProfileCategory(req.params.category, patch);
      recordActivity?.('memory', `Profile section "${req.params.category}" updated.`);
      res.json({ ok: true, ...entry });
    } catch (error) {
      handleMemoryError(error, res, next);
    }
  });

  router.delete('/profile/:category', async (req, res, next) => {
    try {
      const deleted = await memoryStore.deleteProfileCategory(req.params.category);
      if (deleted) {
        recordActivity?.('memory', `Profile section "${req.params.category}" cleared.`);
      }
      res.json({ ok: true, category: req.params.category, deleted });
    } catch (error) {
      handleMemoryError(error, res, next);
    }
  });

  // ---- Conversation Sessions & Search ----

  router.get('/sessions', async (req, res, next) => {
    try {
      const sessions = await memoryStore.listSessions({
        limit: req.query.limit,
        offset: req.query.offset
      });
      res.json({ ok: true, sessions });
    } catch (error) {
      handleMemoryError(error, res, next);
    }
  });

  router.post('/sessions', async (req, res, next) => {
    try {
      if (req.body !== undefined && !isPlainObject(req.body)) {
        return res.status(400).json({ ok: false, error: 'Request body must be a JSON object.' });
      }
      const session = await memoryStore.createSession({
        id: req.body?.id,
        title: req.body?.title
      });
      recordActivity?.('memory', `Conversation session "${session.title}" created.`);
      return res.status(201).json({ ok: true, session });
    } catch (error) {
      return handleMemoryError(error, res, next);
    }
  });

  router.get('/sessions/search', async (req, res, next) => {
    try {
      const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!query) {
        return res.status(400).json({ ok: false, error: 'Query parameter "q" is required.' });
      }
      const results = await memoryStore.searchConversations(query, {
        sessionId: typeof req.query.sessionId === 'string' ? req.query.sessionId : null,
        limit: req.query.limit
      });
      return res.json({ ok: true, query, results });
    } catch (error) {
      return handleMemoryError(error, res, next);
    }
  });

  router.get('/sessions/:id', async (req, res, next) => {
    try {
      const session = await memoryStore.getSession(req.params.id);
      if (!session) {
        return res.status(404).json({ ok: false, error: 'Conversation session not found.' });
      }
      return res.json({ ok: true, session });
    } catch (error) {
      return handleMemoryError(error, res, next);
    }
  });

  router.delete('/sessions/:id', async (req, res, next) => {
    try {
      const deleted = await memoryStore.deleteSession(req.params.id);
      if (!deleted) {
        return res.status(404).json({ ok: false, error: 'Conversation session not found.' });
      }
      recordActivity?.('memory', `Conversation session deleted.`);
      return res.json({ ok: true, deleted: true });
    } catch (error) {
      return handleMemoryError(error, res, next);
    }
  });

  // ---- Long-Term Memories ----

  router.get('/memories', async (req, res, next) => {
    try {
      const memories = await memoryStore.listMemories({
        category: typeof req.query.category === 'string' && req.query.category ? req.query.category : null,
        query: typeof req.query.q === 'string' ? req.query.q : null,
        limit: req.query.limit,
        offset: req.query.offset
      });
      res.json({ ok: true, categories: MEMORY_CATEGORIES, memories });
    } catch (error) {
      handleMemoryError(error, res, next);
    }
  });

  router.get('/memories/:id', async (req, res, next) => {
    try {
      const memory = await memoryStore.getMemory(req.params.id);
      if (!memory) {
        return res.status(404).json({ ok: false, error: 'Memory not found.' });
      }
      return res.json({ ok: true, memory });
    } catch (error) {
      return handleMemoryError(error, res, next);
    }
  });

  router.post('/memories', async (req, res, next) => {
    try {
      if (!isPlainObject(req.body)) {
        return res.status(400).json({ ok: false, error: 'Request body must be a JSON object.' });
      }
      const result = await memoryStore.addMemory({
        content: req.body.content,
        category: req.body.category,
        sourceSessionId: req.body.sourceSessionId,
        importance: req.body.importance,
        metadata: req.body.metadata
      });

      if (result.duplicate) {
        return res.status(409).json({
          ok: false,
          duplicate: true,
          error: 'A matching memory already exists.',
          existing: result.memory
        });
      }

      recordActivity?.('memory', `Long-term memory stored (${result.memory.category}).`);
      return res.status(201).json({ ok: true, memory: result.memory });
    } catch (error) {
      return handleMemoryError(error, res, next);
    }
  });

  router.patch('/memories/:id', async (req, res, next) => {
    try {
      if (!isPlainObject(req.body)) {
        return res.status(400).json({ ok: false, error: 'Request body must be a JSON object.' });
      }
      const result = await memoryStore.updateMemory(req.params.id, {
        content: req.body.content,
        category: req.body.category,
        importance: req.body.importance,
        metadata: req.body.metadata
      });

      if (!result) {
        return res.status(404).json({ ok: false, error: 'Memory not found.' });
      }

      if (result.duplicate) {
        return res.status(409).json({
          ok: false,
          duplicate: true,
          error: 'Updated content duplicates an existing memory.',
          existing: result.existing
        });
      }

      recordActivity?.('memory', `Long-term memory updated.`);
      return res.json({ ok: true, memory: result.memory });
    } catch (error) {
      return handleMemoryError(error, res, next);
    }
  });

  router.delete('/memories/:id', async (req, res, next) => {
    try {
      const deleted = await memoryStore.deleteMemory(req.params.id);
      if (!deleted) {
        return res.status(404).json({ ok: false, error: 'Memory not found.' });
      }
      recordActivity?.('memory', `Long-term memory deleted.`);
      return res.json({ ok: true, deleted: true });
    } catch (error) {
      return handleMemoryError(error, res, next);
    }
  });

  // ---- Backup, Restore & Full Wipe ----

  router.get('/backup', async (_req, res, next) => {
    try {
      const backup = await memoryStore.exportBackup();
      res.json({ ok: true, backup });
    } catch (error) {
      handleMemoryError(error, res, next);
    }
  });

  router.post('/restore', async (req, res, next) => {
    try {
      if (!isPlainObject(req.body)) {
        return res.status(400).json({ ok: false, error: 'Request body must be a JSON object.' });
      }
      const snapshot = isPlainObject(req.body.backup) ? req.body.backup : req.body;
      const mode = req.body.mode || 'replace';
      const result = await memoryStore.restoreBackup(snapshot, { mode });
      recordActivity?.('memory', `Memory store restored (${result.mode}).`);
      return res.json({ ok: true, ...result });
    } catch (error) {
      return handleMemoryError(error, res, next);
    }
  });

  router.delete('/', async (_req, res, next) => {
    try {
      await memoryStore.clearAll();
      recordActivity?.('memory', 'All personal memory data cleared.');
      res.json({ ok: true, cleared: true });
    } catch (error) {
      handleMemoryError(error, res, next);
    }
  });

  return router;
}
