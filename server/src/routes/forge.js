import { Router } from 'express';
import { z } from 'zod';
import { ModuleError } from '../modules/schemas.js';
import { OllamaError } from '../ai/ollamaClient.js';

const ApproveProposalSchema = z.object({
  grantedPermissions: z.array(z.string()).nullable().optional(),
  activate: z.boolean().optional().default(true)
});

const PermissionUpdateSchema = z.object({
  permission: z.string().trim().min(1),
  status: z.enum(['GRANTED', 'DENIED'])
});

function handleForgeError(error, res, next) {
  if (error instanceof ModuleError) {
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
      error: error.issues[0]?.message || 'Invalid request payload.',
      issues: error.issues
    });
  }
  return next(error);
}

export function createForgeRouter({ moduleManager, moduleForge }) {
  const router = Router();

  // ---- Dynamic Module Registry & Lifecycle ----

  router.get('/modules', async (_req, res, next) => {
    try {
      const modules = await moduleManager.listModules();
      res.json({ ok: true, modules });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/modules/discover', async (_req, res, next) => {
    try {
      const discovered = await moduleManager.discoverManualModules();
      const modules = await moduleManager.listModules();
      res.json({ ok: true, discovered, modules });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/modules/install', async (req, res, next) => {
    try {
      const mod = await moduleManager.installModule({
        manifest: req.body?.manifest,
        sourceCode: req.body?.sourceCode,
        testCode: req.body?.testCode || '',
        sourceType: req.body?.sourceType || 'MANUAL',
        grantedPermissions: req.body?.grantedPermissions ?? [],
        activate: Boolean(req.body?.activate),
        initialConfig: req.body?.initialConfig || {}
      });
      res.status(201).json({ ok: true, module: mod });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/modules/health', async (_req, res, next) => {
    try {
      const modules = await moduleManager.runAllHealthChecks();
      res.json({ ok: true, modules });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.get('/modules/:id', async (req, res, next) => {
    try {
      const mod = await moduleManager.getModule(req.params.id);
      if (!mod) {
        return res.status(404).json({ ok: false, error: 'Module not found.' });
      }
      return res.json({ ok: true, module: mod });
    } catch (error) {
      return handleForgeError(error, res, next);
    }
  });

  router.post('/modules/:id/activate', async (req, res, next) => {
    try {
      const mod = await moduleManager.activateModule(req.params.id);
      res.json({ ok: true, module: mod });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/modules/:id/deactivate', async (req, res, next) => {
    try {
      const mod = await moduleManager.deactivateModule(req.params.id);
      res.json({ ok: true, module: mod });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/modules/:id/update', async (req, res, next) => {
    try {
      const mod = await moduleManager.updateModule(req.params.id, {
        manifest: req.body?.manifest,
        sourceCode: req.body?.sourceCode,
        testCode: req.body?.testCode || ''
      });
      res.json({ ok: true, module: mod });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/modules/:id/rollback', async (req, res, next) => {
    try {
      const mod = await moduleManager.rollbackModule(req.params.id);
      res.json({ ok: true, module: mod });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.delete('/modules/:id', async (req, res, next) => {
    try {
      const result = await moduleManager.uninstallModule(req.params.id);
      res.json({ ok: true, ...result });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.put('/modules/:id/config', async (req, res, next) => {
    try {
      const mod = await moduleManager.updateModuleConfig(req.params.id, req.body?.config ?? req.body);
      res.json({ ok: true, module: mod });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/modules/:id/permissions', async (req, res, next) => {
    try {
      const parsed = PermissionUpdateSchema.parse(req.body);
      const mod = await moduleManager.setModulePermission(
        req.params.id,
        parsed.permission,
        parsed.status
      );
      res.json({ ok: true, module: mod });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/modules/:id/health', async (req, res, next) => {
    try {
      const mod = await moduleManager.runHealthCheck(req.params.id);
      res.json({ ok: true, module: mod });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/modules/:id/execute', async (req, res, next) => {
    try {
      const result = await moduleManager.executeModule(req.params.id, req.body?.input || {});
      res.json({ ok: true, result });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  // ---- Audit Logs ----

  router.get('/audit', async (req, res, next) => {
    try {
      const logs = await moduleManager.getAuditLogs({
        moduleId: typeof req.query.moduleId === 'string' && req.query.moduleId ? req.query.moduleId : null,
        limit: req.query.limit
      });
      res.json({ ok: true, logs });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  // ---- Ollama Module Forge Pipeline ----

  router.get('/proposals', async (req, res, next) => {
    try {
      const proposals = await moduleForge.listProposals({ limit: req.query.limit });
      res.json({ ok: true, proposals });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/proposals', async (req, res, next) => {
    try {
      const proposal = await moduleForge.createProposal(req.body?.prompt, {
        sandboxMode: req.body?.sandboxMode
      });
      res.status(201).json({ ok: true, proposal });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/proposals/:id/approve', async (req, res, next) => {
    try {
      const parsed = ApproveProposalSchema.parse(req.body || {});
      const result = await moduleForge.decideProposal(req.params.id, {
        decision: 'APPROVED',
        grantedPermissions: parsed.grantedPermissions ?? null,
        activate: parsed.activate
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  router.post('/proposals/:id/reject', async (req, res, next) => {
    try {
      const result = await moduleForge.decideProposal(req.params.id, {
        decision: 'REJECTED'
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      handleForgeError(error, res, next);
    }
  });

  return router;
}
