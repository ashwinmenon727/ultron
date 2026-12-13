import { Router } from 'express';
import { z } from 'zod';
import {
  AllowlistDomainSchema,
  BrowserApprovalDecisionSchema,
  BrowserError,
  CreateBrowserTaskSchema,
  CreateSessionSchema,
  OpenClawDispatchSchema
} from '../browser/schemas.js';
import { verifyOpenClawSignature } from '../browser/security.js';
import { OllamaError } from '../ai/ollamaClient.js';

function handleBrowserError(error, res, next) {
  if (error instanceof BrowserError) {
    return res.status(error.statusCode).json({
      ok: false,
      error: error.message,
      code: error.code,
      details: error.details
    });
  }
  if (error instanceof OllamaError) {
    return res.status(error.statusCode).json({
      ok: false,
      error: error.message,
      code: error.code
    });
  }
  if (error instanceof z.ZodError) {
    return res.status(400).json({
      ok: false,
      error: error.issues[0]?.message || 'Invalid browser API input.',
      issues: error.issues
    });
  }
  return next(error);
}

export function createBrowserRouter({ browserManager }) {
  const router = Router();

  router.get('/status', async (_req, res, next) => {
    try {
      const [sessions, allowlist, tasks] = await Promise.all([
        browserManager.listSessions(),
        browserManager.getAllowlist(),
        browserManager.listTasks({ limit: 10 })
      ]);
      res.json({
        ok: true,
        activeSessions: sessions.filter(s => s.status === 'ACTIVE').length,
        maxAutoDownloadBytes: browserManager.maxAutoDownloadBytes,
        allowlist,
        sessions,
        tasks
      });
    } catch (error) {
      handleBrowserError(error, res, next);
    }
  });

  // ---- Domain Allowlist ----

  router.get('/allowlist', async (_req, res, next) => {
    try {
      const allowlist = await browserManager.getAllowlist();
      res.json({ ok: true, allowlist });
    } catch (error) {
      handleBrowserError(error, res, next);
    }
  });

  router.post('/allowlist', async (req, res, next) => {
    try {
      const parsed = AllowlistDomainSchema.parse(req.body);
      const entry = await browserManager.addAllowlistDomain(parsed.domain);
      res.status(201).json({ ok: true, entry });
    } catch (error) {
      handleBrowserError(error, res, next);
    }
  });

  router.delete('/allowlist/:domain', async (req, res, next) => {
    try {
      const removed = await browserManager.removeAllowlistDomain(req.params.domain);
      if (!removed) {
        return res.status(404).json({ ok: false, error: 'Domain not found on allowlist.' });
      }
      return res.json({ ok: true, removed: true });
    } catch (error) {
      return handleBrowserError(error, res, next);
    }
  });

  // ---- Sessions ----

  router.get('/sessions', async (_req, res, next) => {
    try {
      const sessions = await browserManager.listSessions();
      res.json({ ok: true, sessions });
    } catch (error) {
      handleBrowserError(error, res, next);
    }
  });

  router.post('/sessions', async (req, res, next) => {
    try {
      const parsed = CreateSessionSchema.parse(req.body || {});
      const session = await browserManager.createSession(parsed);
      res.status(201).json({ ok: true, session });
    } catch (error) {
      handleBrowserError(error, res, next);
    }
  });

  router.delete('/sessions/:id', async (req, res, next) => {
    try {
      const session = await browserManager.closeSession(req.params.id);
      if (!session) {
        return res.status(404).json({ ok: false, error: 'Browser session not found.' });
      }
      return res.json({ ok: true, session });
    } catch (error) {
      return handleBrowserError(error, res, next);
    }
  });

  // ---- Tasks & Actions ----

  router.get('/tasks', async (req, res, next) => {
    try {
      const tasks = await browserManager.listTasks({ limit: req.query.limit });
      res.json({ ok: true, tasks });
    } catch (error) {
      handleBrowserError(error, res, next);
    }
  });

  router.post('/tasks', async (req, res, next) => {
    try {
      const parsed = CreateBrowserTaskSchema.parse(req.body);
      const task = await browserManager.createTask(parsed);
      res.status(201).json({ ok: true, task });
    } catch (error) {
      handleBrowserError(error, res, next);
    }
  });

  router.get('/tasks/:id', async (req, res, next) => {
    try {
      const task = await browserManager.getTask(req.params.id);
      if (!task) {
        return res.status(404).json({ ok: false, error: 'Browser task not found.' });
      }
      return res.json({ ok: true, task });
    } catch (error) {
      return handleBrowserError(error, res, next);
    }
  });

  router.post('/tasks/:id/approvals/:approvalId', async (req, res, next) => {
    try {
      const parsed = BrowserApprovalDecisionSchema.parse(req.body);
      const task = await browserManager.decideApproval({
        taskId: req.params.id,
        approvalId: req.params.approvalId,
        decision: parsed.decision,
        note: parsed.note
      });
      if (!task) {
        return res.status(404).json({ ok: false, error: 'Approval request not found for this task.' });
      }
      return res.json({ ok: true, task });
    } catch (error) {
      return handleBrowserError(error, res, next);
    }
  });

  router.post('/tasks/:id/resume', async (req, res, next) => {
    try {
      const task = await browserManager.resumeAfterCaptcha(req.params.id);
      if (!task) {
        return res.status(404).json({ ok: false, error: 'Browser task not found.' });
      }
      return res.json({ ok: true, task });
    } catch (error) {
      return handleBrowserError(error, res, next);
    }
  });

  router.post('/tasks/:id/cancel', async (req, res, next) => {
    try {
      const task = await browserManager.cancelTask(req.params.id);
      if (!task) {
        return res.status(404).json({ ok: false, error: 'Browser task not found.' });
      }
      return res.json({ ok: true, task });
    } catch (error) {
      return handleBrowserError(error, res, next);
    }
  });

  // ---- Secure HMAC-Authenticated OpenClaw Control Dispatch ----

  router.post('/openclaw/dispatch', async (req, res, next) => {
    try {
      verifyOpenClawSignature({
        rawBody: req.rawBody || JSON.stringify(req.body || {}),
        signatureHeader: req.get('x-openclaw-signature'),
        timestampHeader: req.get('x-openclaw-timestamp')
      });

      const parsed = OpenClawDispatchSchema.parse(req.body);
      const task = await browserManager.createTask({
        instruction: parsed.instruction,
        targetUrl: parsed.targetUrl,
        sessionId: parsed.sessionId,
        customActions: parsed.actions || null,
        useOllama: !parsed.actions,
        autoRun: true
      });
      res.status(201).json({ ok: true, task });
    } catch (error) {
      handleBrowserError(error, res, next);
    }
  });

  // ---- Screenshots ----

  router.get('/screenshots/:filename', async (req, res, next) => {
    try {
      const filePath = await browserManager.resolveScreenshotFile(req.params.filename);
      res.sendFile(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return res.status(404).json({ ok: false, error: 'Screenshot not found.' });
      }
      return handleBrowserError(error, res, next);
    }
  });

  return router;
}
