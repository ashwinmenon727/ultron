import { Router } from 'express';
import { z } from 'zod';
import { checkOllamaStatus } from '../ai/ollamaClient.js';
import { collectSystemMetrics } from '../system/metrics.js';
import { ALLOWED_CREDENTIAL_KEYS } from '../system/settingsStore.js';

const ScheduleCreateSchema = z.object({
  name: z.string().trim().min(2).max(120),
  instruction: z.string().trim().min(3).max(500),
  intervalMinutes: z.number().int().min(1).max(43_200).default(60),
  enabled: z.boolean().optional().default(true),
  startImmediately: z.boolean().optional().default(false)
});

export function createSystemRouter({
  prisma = null,
  executor = null,
  agentRegistry = null,
  queueDispatcher = null,
  moduleManager = null,
  browserManager = null,
  outreachQueues = null,
  settingsStore = null,
  taskScheduler = null,
  recordActivity = null
}) {
  const router = Router();

  router.get('/metrics', async (_req, res, next) => {
    try {
      const metrics = await collectSystemMetrics({
        prisma,
        agentRegistry,
        queueDispatcher,
        moduleManager,
        browserManager,
        outreachQueues
      });
      res.json({ ok: true, metrics });
    } catch (error) {
      next(error);
    }
  });

  router.get('/logs', async (req, res, next) => {
    try {
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 40)));
      if (!prisma) return res.json({ ok: true, logs: [] });

      const [auditLogs, planEvents, browserEvents, moduleLogs] = await Promise.all([
        prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: limit }),
        prisma.taskHistoryEvent.findMany({ orderBy: { createdAt: 'desc' }, take: limit }),
        prisma.browserEvent.findMany({ orderBy: { createdAt: 'desc' }, take: limit }),
        prisma.moduleAuditLog.findMany({ orderBy: { createdAt: 'desc' }, take: limit })
      ]);

      const combined = [
        ...auditLogs.map(l => ({
          id: `audit-${l.id}`,
          source: 'outreach',
          level: l.decision,
          message: l.message,
          time: l.createdAt
        })),
        ...planEvents.map(e => ({
          id: `plan-${e.id}`,
          source: 'planner',
          level: e.eventType,
          message: e.message,
          time: e.createdAt
        })),
        ...browserEvents.map(b => ({
          id: `browser-${b.id}`,
          source: 'browser',
          level: b.eventType,
          message: b.message,
          time: b.createdAt
        })),
        ...moduleLogs.map(m => ({
          id: `module-${m.id}`,
          source: 'modules',
          level: m.eventType,
          message: `${m.moduleId || 'core'}: ${m.message}`,
          time: m.createdAt
        }))
      ]
        .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime())
        .slice(0, limit);

      res.json({ ok: true, logs: combined });
    } catch (error) {
      next(error);
    }
  });

  // SETTINGS & PERMISSIONS
  router.get('/settings', (_req, res) => {
    res.json({
      ok: true,
      settings: settingsStore ? settingsStore.getSettings() : null
    });
  });

  router.patch('/settings', async (req, res, next) => {
    if (!settingsStore) {
      return res.status(503).json({ ok: false, error: 'Settings store unavailable.' });
    }
    try {
      const updated = await settingsStore.updateSettings(req.body || {});
      const aiStatus = await checkOllamaStatus();
      recordActivity?.('settings', `System settings updated (model: ${updated.ollamaModel}).`);
      res.json({ ok: true, settings: updated, aiStatus });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ ok: false, error: 'Invalid settings payload.', details: error.flatten() });
      }
      next(error);
    }
  });

  // ENCRYPTED CREDENTIAL VAULT (write-only secrets; never returns plaintext)
  router.get('/credentials', (_req, res) => {
    if (!settingsStore) {
      return res.status(503).json({ ok: false, error: 'Credential vault unavailable.' });
    }
    res.json({
      ok: true,
      allowedKeys: ALLOWED_CREDENTIAL_KEYS,
      credentials: settingsStore.listCredentialSummaries()
    });
  });

  router.put('/credentials/:key', async (req, res, next) => {
    if (!settingsStore) {
      return res.status(503).json({ ok: false, error: 'Credential vault unavailable.' });
    }
    try {
      const result = await settingsStore.setCredential(req.params.key, req.body?.value);
      recordActivity?.('security', `Encrypted credential "${req.params.key}" stored in vault.`);
      res.json({ ok: true, credential: result });
    } catch (error) {
      if (error.message.includes('Unsupported') || error.message.includes('empty')) {
        return res.status(400).json({ ok: false, error: error.message });
      }
      next(error);
    }
  });

  router.delete('/credentials/:key', async (req, res, next) => {
    if (!settingsStore) {
      return res.status(503).json({ ok: false, error: 'Credential vault unavailable.' });
    }
    try {
      const result = await settingsStore.deleteCredential(req.params.key);
      recordActivity?.('security', `Credential "${req.params.key}" removed from vault.`);
      res.json({ ok: true, ...result });
    } catch (error) {
      if (error.message.includes('Unsupported')) {
        return res.status(400).json({ ok: false, error: error.message });
      }
      next(error);
    }
  });

  // TASK SCHEDULER
  router.get('/schedules', async (_req, res, next) => {
    if (!taskScheduler) return res.json({ ok: true, schedules: [] });
    try {
      res.json({ ok: true, schedules: await taskScheduler.listSchedules() });
    } catch (error) {
      next(error);
    }
  });

  router.post('/schedules', async (req, res, next) => {
    if (!taskScheduler) {
      return res.status(503).json({ ok: false, error: 'Task scheduler unavailable.' });
    }
    const parsed = ScheduleCreateSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: 'Invalid schedule payload.', details: parsed.error.flatten() });
    }
    try {
      const schedule = await taskScheduler.createSchedule(parsed.data);
      recordActivity?.('schedule', `Scheduled mission "${schedule.name}" every ${schedule.intervalMinutes}m.`);
      res.status(201).json({ ok: true, schedule });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/schedules/:id', async (req, res, next) => {
    if (!taskScheduler) return res.status(503).json({ ok: false, error: 'Task scheduler unavailable.' });
    try {
      const schedule = await taskScheduler.toggleSchedule(req.params.id, Boolean(req.body?.enabled));
      res.json({ ok: true, schedule });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/schedules/:id', async (req, res, next) => {
    if (!taskScheduler) return res.status(503).json({ ok: false, error: 'Task scheduler unavailable.' });
    try {
      await taskScheduler.deleteSchedule(req.params.id);
      res.json({ ok: true, deleted: true });
    } catch (error) {
      next(error);
    }
  });

  // UNIFIED PENDING APPROVALS FEED (Plans, Browser, Outreach, Forge)
  router.get('/approvals', async (_req, res, next) => {
    if (!prisma) return res.json({ ok: true, approvals: [] });
    try {
      const [taskApps, browserApps, outreachApps, forgeApps] = await Promise.all([
        prisma.taskApproval.findMany({ where: { status: 'PENDING' }, include: { plan: true, step: true }, orderBy: { createdAt: 'desc' } }),
        prisma.browserApproval.findMany({ where: { status: 'PENDING' }, include: { task: true, action: true }, orderBy: { createdAt: 'desc' } }),
        prisma.outreachApproval.findMany({ where: { status: 'PENDING' }, include: { application: { include: { jobPosting: true } }, emailMessage: true }, orderBy: { createdAt: 'desc' } }),
        prisma.forgeProposal.findMany({ where: { status: 'AWAITING_APPROVAL' }, orderBy: { createdAt: 'desc' } })
      ]);

      const approvals = [
        ...taskApps.map(a => ({
          id: a.id,
          source: 'PLAN',
          title: a.step?.title || 'Task Step Approval',
          detail: `${a.actionSummary}${a.plan?.objective ? ` — ${a.plan.objective}` : ''}`,
          createdAt: a.createdAt,
          approveEndpoint: `/plans/${a.planId}/approvals/${a.id}`,
          approveBody: { decision: 'APPROVED', decidedBy: 'operator' },
          rejectEndpoint: `/plans/${a.planId}/approvals/${a.id}`,
          rejectBody: { decision: 'REJECTED', decidedBy: 'operator' }
        })),
        ...browserApps.map(a => ({
          id: a.id,
          source: 'BROWSER',
          title: `${a.action?.actionType || 'Browser Action'} · ${a.category}`,
          detail: `${a.reason} (${a.action?.target || a.task?.targetUrl || ''})`,
          createdAt: a.createdAt,
          approveEndpoint: `/browser/tasks/${a.taskId}/approvals/${a.id}`,
          approveBody: { decision: 'APPROVED' },
          rejectEndpoint: `/browser/tasks/${a.taskId}/approvals/${a.id}`,
          rejectBody: { decision: 'REJECTED' }
        })),
        ...outreachApps.map(a => ({
          id: a.id,
          source: 'OUTREACH',
          title: a.actionType === 'EMAIL_SEND' ? 'Send Cold Email' : 'Submit Job Application',
          detail: a.reason,
          createdAt: a.createdAt,
          approveEndpoint: `/outreach/approvals/${a.id}/decision`,
          approveBody: { decision: 'APPROVED' },
          rejectEndpoint: `/outreach/approvals/${a.id}/decision`,
          rejectBody: { decision: 'REJECTED' }
        })),
        ...forgeApps.map(a => ({
          id: a.id,
          source: 'FORGE',
          title: 'Install & Activate Forged Module',
          detail: a.prompt,
          createdAt: a.createdAt,
          approveEndpoint: `/forge/proposals/${a.id}/approve`,
          approveBody: { activate: true },
          rejectEndpoint: `/forge/proposals/${a.id}/reject`,
          rejectBody: {}
        }))
      ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      res.json({ ok: true, approvals });
    } catch (error) {
      next(error);
    }
  });

  // EMERGENCY STOP ALL RUNNING TASKS (Plans, Browser Tasks)
  router.post('/stop-all', async (_req, res, next) => {
    try {
      let plansCancelled = 0;
      let browserTasksCancelled = 0;

      if (prisma) {
        const activePlans = await prisma.taskPlan.findMany({
          where: { status: { in: ['PENDING', 'QUEUED', 'RUNNING', 'AWAITING_APPROVAL'] } },
          select: { id: true }
        });
        for (const p of activePlans) {
          if (executor) {
            await executor.cancelPlan(p.id);
          } else {
            await prisma.taskPlan.update({ where: { id: p.id }, data: { status: 'CANCELLED', cancelRequested: true, completedAt: new Date() } });
          }
          plansCancelled += 1;
        }

        const activeBrowser = await prisma.browserTask.findMany({
          where: { status: { in: ['PENDING', 'RUNNING', 'AWAITING_APPROVAL', 'PAUSED_CAPTCHA'] } },
          select: { id: true }
        });
        for (const b of activeBrowser) {
          if (browserManager) {
            await browserManager.cancelTask(b.id);
          } else {
            await prisma.browserTask.update({ where: { id: b.id }, data: { status: 'CANCELLED', completedAt: new Date() } });
          }
          browserTasksCancelled += 1;
        }
      }

      recordActivity?.('system', `STOP ALL executed: ${plansCancelled} plan(s) and ${browserTasksCancelled} browser task(s) cancelled.`);
      res.json({
        ok: true,
        stopped: {
          plansCancelled,
          browserTasksCancelled
        }
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
