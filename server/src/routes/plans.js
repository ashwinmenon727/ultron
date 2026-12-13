import { Router } from 'express';
import {
  CreatePlanRequestSchema,
  ApprovalDecisionSchema
} from '../planning/schemas.js';
import { PlanValidationError } from '../planning/errors.js';
import { OllamaError } from '../ai/ollamaClient.js';

export function createPlansRouter({
  planner,
  executor,
  agentRegistry,
  queueDispatcher,
  recordActivity
}) {
  const router = Router();

  router.get('/agents', (_req, res) => {
    res.json({ ok: true, agents: agentRegistry.list() });
  });

  router.get('/queue/status', (_req, res) => {
    res.json({ ok: true, queue: queueDispatcher.getStatus() });
  });

  router.get('/', async (req, res, next) => {
    try {
      const plans = await executor.listPlans({ limit: req.query.limit });
      res.json({ ok: true, plans });
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req, res, next) => {
    const parsed = CreatePlanRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        error: parsed.error.issues[0]?.message || 'Invalid plan request.',
        issues: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }))
      });
    }

    const { instruction, autoRun } = parsed.data;

    try {
      const planned = await planner.planInstruction(instruction);
      const created = await executor.createPlan(planned);
      recordActivity?.('plan', `Plan created (${created.executionMode}): ${created.objective}`);

      const resultPlan = autoRun ? await executor.executePlan(created.id) : created;
      return res.status(201).json({ ok: true, plan: resultPlan });
    } catch (error) {
      if (error instanceof PlanValidationError) {
        console.error('[ULTRON PLANNER VALIDATION]', error.message, error.details);
        return res.status(502).json({
          ok: false,
          error: error.message,
          details: error.details
        });
      }
      if (error instanceof OllamaError) {
        console.error('[ULTRON PLANNER OLLAMA]', error.code, error.message);
        return res.status(error.statusCode).json({
          ok: false,
          error: error.message,
          code: error.code
        });
      }
      return next(error);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const plan = await executor.getPlan(req.params.id);
      if (!plan) {
        return res.status(404).json({ ok: false, error: 'Task plan not found.' });
      }
      return res.json({ ok: true, plan });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id/execute', async (req, res, next) => {
    try {
      const plan = await executor.executePlan(req.params.id);
      if (!plan) {
        return res.status(404).json({ ok: false, error: 'Task plan not found.' });
      }
      return res.json({ ok: true, plan });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id/cancel', async (req, res, next) => {
    try {
      const plan = await executor.cancelPlan(req.params.id);
      if (!plan) {
        return res.status(404).json({ ok: false, error: 'Task plan not found.' });
      }
      recordActivity?.('plan', `Plan cancelled: ${plan.objective}`);
      return res.json({ ok: true, plan });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id/approvals/:approvalId', async (req, res, next) => {
    const parsed = ApprovalDecisionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        error: parsed.error.issues[0]?.message || 'Invalid approval decision.',
        issues: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }))
      });
    }

    try {
      const plan = await executor.decideApproval({
        planId: req.params.id,
        approvalId: req.params.approvalId,
        decision: parsed.data.decision,
        note: parsed.data.note,
        decidedBy: parsed.data.decidedBy || 'operator'
      });
      if (!plan) {
        return res.status(404).json({ ok: false, error: 'Approval request not found for this plan.' });
      }
      recordActivity?.('plan', `Approval ${parsed.data.decision.toLowerCase()} for plan ${plan.objective}`);
      return res.json({ ok: true, plan });
    } catch (error) {
      if (error.statusCode === 409) {
        return res.status(409).json({ ok: false, error: error.message });
      }
      return next(error);
    }
  });

  return router;
}
