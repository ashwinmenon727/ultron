import fsSync from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { config } from './ai/config.js';
import { getCachedStatus } from './ai/ollamaClient.js';
import { createAiRouter } from './routes/ai.js';
import { createMemoryRouter } from './routes/memory.js';
import { createPlansRouter } from './routes/plans.js';
import { createVoiceRouter } from './routes/voice.js';
import { createForgeRouter } from './routes/forge.js';
import { createBrowserRouter } from './routes/browser.js';
import { createOutreachRouter } from './routes/outreach.js';
import { createSystemRouter } from './routes/system.js';
import { listModules, setModuleEnabled } from './modules/registry.js';

export function createApp({
  memoryStore,
  prisma = null,
  planner = null,
  executor = null,
  agentRegistry = null,
  queueDispatcher = null,
  moduleManager = null,
  moduleForge = null,
  browserManager = null,
  outreachDeps = null,
  settingsStore = null,
  taskScheduler = null,
  onSessionUpdated = null
}) {
  const app = express();

  app.use(cors({
    origin: config.clientOrigins
  }));

  // 256kb supports normal chat payloads as well as JSON memory backup restores
  app.use(express.json({
    limit: '256kb',
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    }
  }));

  const startedAt = new Date().toISOString();
  const MAX_ACTIVITY_ITEMS = 100;

  const activity = [
    {
      id: randomUUID(),
      time: new Date().toISOString(),
      type: 'system',
      message: 'ULTRON Intelligence Core initialized.'
    }
  ];

  function recordActivity(type, message) {
    activity.push({
      id: randomUUID(),
      time: new Date().toISOString(),
      type,
      message
    });
    if (activity.length > MAX_ACTIVITY_ITEMS) {
      activity.splice(0, activity.length - MAX_ACTIVITY_ITEMS);
    }
  }

  // HEALTH CHECK
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      name: 'ULTRON',
      version: '0.2.0',
      startedAt
    });
  });

  // OPTIONAL LOCAL API BEARER TOKEN GUARD (auto-enabled by Electron desktop shell or ULTRON_API_TOKEN env)
  const expectedApiToken = (process.env.ULTRON_API_TOKEN || '').trim();
  if (expectedApiToken) {
    app.use('/api', (req, res, next) => {
      if (req.path === '/browser/openclaw/dispatch') {
        return next();
      }
      const authHeader = String(req.get('authorization') || '');
      const supplied = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const supBuf = Buffer.from(supplied, 'utf8');
      const expBuf = Buffer.from(expectedApiToken, 'utf8');
      if (supBuf.length !== expBuf.length || !timingSafeEqual(supBuf, expBuf)) {
        return res.status(401).json({ ok: false, error: 'Unauthorized API access.' });
      }
      return next();
    });
  }

  // DASHBOARD OVERVIEW
  app.get('/api/overview', async (_req, res, next) => {
    try {
      const aiStatus = getCachedStatus();
      const modules = await listModules();

      res.json({
        system: {
          state: aiStatus.ok ? 'ONLINE' : aiStatus.state,
          ai: aiStatus.ok ? 'OLLAMA' : aiStatus.state,
          model: config.ollamaModel,
          mode: 'LOCAL',
          uptimeSeconds: Math.floor(process.uptime())
        },
        modules,
        activity: activity.slice(-12).reverse()
      });
    } catch (error) {
      next(error);
    }
  });

  // MODULE MANAGEMENT
  app.get('/api/modules', async (_req, res, next) => {
    try {
      res.json({ modules: await listModules() });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/modules/:id', async (req, res, next) => {
    try {
      if (typeof req.body?.enabled !== 'boolean') {
        return res.status(400).json({
          error: 'enabled must be a boolean'
        });
      }

      const result = await setModuleEnabled(req.params.id, req.body.enabled);

      if (!result) {
        return res.status(404).json({
          error: 'Module not found'
        });
      }

      if (result.error) {
        return res.status(409).json({
          error: result.error
        });
      }

      recordActivity('module', `${result.name} ${result.enabled ? 'enabled' : 'disabled'}.`);
      return res.json({ module: result });
    } catch (error) {
      return next(error);
    }
  });

  // AI STATUS AND CHAT ROUTES
  app.use('/api', createAiRouter({
    recordActivity,
    memoryStore,
    settingsStore,
    autonomousDeps: {
      prisma,
      planner,
      executor,
      agentRegistry,
      queueDispatcher,
      moduleManager,
      browserManager,
      outreachDeps
    },
    onSessionUpdated
  }));

  // VOICE SERVICE PROXY ROUTES (PHASE 4)
  app.use('/api/voice', createVoiceRouter());

  // MODULE FORGE & RUNTIME REGISTRY ROUTES (PHASE 5)
  if (moduleManager && moduleForge) {
    app.use('/api/forge', createForgeRouter({ moduleManager, moduleForge }));
  }

  // AUTONOMOUS BROWSER OPERATOR ROUTES (PHASE 6)
  if (browserManager) {
    app.use('/api/browser', createBrowserRouter({ browserManager }));
  }

  // JOB APPLICATION & COLD EMAIL AUTOMATION ROUTES (PHASE 7)
  if (outreachDeps) {
    app.use('/api/outreach', createOutreachRouter({
      ...outreachDeps,
      recordActivity
    }));
  }

  // PERSISTENT MEMORY ROUTES
  if (memoryStore) {
    app.use('/api/memory', createMemoryRouter({ memoryStore, recordActivity }));
  }

  // REASONING & TASK PLANNING ROUTES (PHASE 3)
  if (planner && executor && agentRegistry && queueDispatcher) {
    app.use('/api/plans', createPlansRouter({
      planner,
      executor,
      agentRegistry,
      queueDispatcher,
      recordActivity
    }));
  }

  // SYSTEM MONITOR, SCHEDULER, SETTINGS & ENCRYPTED CREDENTIALS (PHASE 8)
  app.use('/api/system', createSystemRouter({
    prisma,
    executor,
    agentRegistry,
    queueDispatcher,
    moduleManager,
    browserManager,
    outreachQueues: outreachDeps?.queueTopology || null,
    settingsStore,
    taskScheduler,
    recordActivity
  }));

  // SERVE BUILT CLIENT FOR DESKTOP & PRODUCTION SHELL (NON-/API ONLY)
  if (config.clientDistDir && fsSync.existsSync(path.join(config.clientDistDir, 'index.html'))) {
    app.use(express.static(config.clientDistDir));
    app.get(/^\/(?!api\/|ws\/).*/, (_req, res) => {
      res.sendFile(path.join(config.clientDistDir, 'index.html'));
    });
  }

  // NOT FOUND
  app.use((_req, res) => {
    res.status(404).json({
      error: 'Endpoint not found.'
    });
  });

  // CENTRALIZED ERROR HANDLER (JSON parse errors, payload limits, unexpected errors)
  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err)) {
      return res.status(400).json({
        ok: false,
        error: 'Malformed JSON in request body.'
      });
    }

    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(400).json({
        ok: false,
        error: 'Request payload exceeds the maximum allowed size.'
      });
    }

    console.error('[ULTRON SERVER ERROR]', err);
    return res.status(500).json({
      ok: false,
      error: 'Internal server error.'
    });
  });

  app.locals.recordActivity = recordActivity;
  return app;
}
