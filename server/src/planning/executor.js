import { classifyTaskError, PlanCancelledError } from './errors.js';
import { getReadySteps, getBlockedByFailedOrCancelledSteps } from './dependencyGraph.js';

function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function serializePlan(plan) {
  if (!plan) return null;
  return {
    id: plan.id,
    instruction: plan.instruction,
    objective: plan.objective,
    intentType: plan.intentType,
    complexity: plan.complexity,
    executionMode: plan.executionMode,
    status: plan.status,
    extractedInfo: safeJsonParse(plan.extractedInfoJson, {}),
    contextSnapshot: safeJsonParse(plan.contextSnapshotJson, null),
    cancelRequested: plan.cancelRequested,
    errorSummary: plan.errorSummary || null,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    startedAt: plan.startedAt,
    completedAt: plan.completedAt,
    steps: (plan.steps || []).map(step => ({
      id: step.id,
      stepKey: step.stepKey,
      orderIndex: step.orderIndex,
      title: step.title,
      description: step.description,
      taskType: step.taskType,
      agentId: step.agentId,
      executionMode: step.executionMode,
      requiresApproval: step.requiresApproval,
      maxAttempts: step.maxAttempts,
      attemptCount: step.attemptCount,
      status: step.status,
      input: safeJsonParse(step.inputJson, {}),
      result: safeJsonParse(step.resultJson, null),
      error: safeJsonParse(step.errorJson, null),
      queueJobId: step.queueJobId || null,
      dependsOnIds: (step.dependencies || []).map(d => d.dependsOnStepId),
      dependsOnKeys: (step.dependencies || [])
        .map(d => d.dependsOnStep?.stepKey)
        .filter(Boolean),
      attempts: (step.attempts || []).map(a => ({
        id: a.id,
        attemptNumber: a.attemptNumber,
        status: a.status,
        workerMode: a.workerMode,
        errorType: a.errorType,
        errorMessage: a.errorMessage,
        errorDetails: safeJsonParse(a.errorDetailsJson, null),
        startedAt: a.startedAt,
        finishedAt: a.finishedAt
      })),
      createdAt: step.createdAt,
      updatedAt: step.updatedAt,
      startedAt: step.startedAt,
      completedAt: step.completedAt
    })),
    approvals: (plan.approvals || []).map(a => ({
      id: a.id,
      planId: a.planId,
      stepId: a.stepId,
      actionSummary: a.actionSummary,
      payloadPreview: safeJsonParse(a.payloadPreviewJson, {}),
      status: a.status,
      decisionNote: a.decisionNote || null,
      decidedBy: a.decidedBy || null,
      createdAt: a.createdAt,
      decidedAt: a.decidedAt
    })),
    history: (plan.history || []).map(h => ({
      id: h.id,
      stepId: h.stepId || null,
      eventType: h.eventType,
      message: h.message,
      metadata: safeJsonParse(h.metadataJson, null),
      createdAt: h.createdAt
    }))
  };
}

export class PlanExecutor {
  constructor({
    prisma,
    agentRegistry,
    memoryStore = null,
    queueDispatcher,
    retryBaseDelayMs = 250
  }) {
    this.prisma = prisma;
    this.agentRegistry = agentRegistry;
    this.memoryStore = memoryStore;
    this.queueDispatcher = queueDispatcher;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.directControllers = new Map();
    this.idleWaiters = new Map();
    this.advancingPlans = new Map();
    this.pendingAdvance = new Set();
  }

  async _logEvent(planId, eventType, message, { stepId = null, metadata = null } = {}) {
    await this.prisma.taskHistoryEvent.create({
      data: {
        planId,
        stepId,
        eventType,
        message,
        metadataJson: metadata ? JSON.stringify(metadata) : null
      }
    });
  }

  async _fetchHydratedPlan(planId) {
    return this.prisma.taskPlan.findUnique({
      where: { id: planId },
      include: {
        steps: {
          orderBy: { orderIndex: 'asc' },
          include: {
            dependencies: {
              include: {
                dependsOnStep: { select: { id: true, stepKey: true, status: true } }
              }
            },
            attempts: { orderBy: { attemptNumber: 'asc' } },
            approvals: { orderBy: { createdAt: 'desc' } }
          }
        },
        approvals: { orderBy: { createdAt: 'desc' } },
        history: { orderBy: { createdAt: 'asc' } }
      }
    });
  }

  async getPlan(planId) {
    const plan = await this._fetchHydratedPlan(planId);
    return serializePlan(plan);
  }

  async listPlans({ limit = 30 } = {}) {
    const plans = await this.prisma.taskPlan.findMany({
      take: Math.min(Math.max(1, Number(limit) || 30), 100),
      orderBy: { createdAt: 'desc' },
      include: {
        steps: {
          orderBy: { orderIndex: 'asc' },
          include: {
            dependencies: {
              include: {
                dependsOnStep: { select: { id: true, stepKey: true, status: true } }
              }
            },
            attempts: { orderBy: { attemptNumber: 'asc' } }
          }
        },
        approvals: { orderBy: { createdAt: 'desc' } },
        history: { orderBy: { createdAt: 'asc' } }
      }
    });
    return plans.map(serializePlan);
  }

  async createPlan(planData) {
    const createdId = await this.prisma.$transaction(async tx => {
      const plan = await tx.taskPlan.create({
        data: {
          instruction: planData.instruction,
          objective: planData.objective,
          intentType: planData.intentType,
          complexity: planData.complexity,
          executionMode: planData.executionMode,
          status: 'PENDING',
          extractedInfoJson: JSON.stringify(planData.extractedInfo || {}),
          contextSnapshotJson: planData.contextSnapshot
            ? JSON.stringify(planData.contextSnapshot)
            : null
        }
      });

      const stepIdByKey = new Map();
      for (let i = 0; i < planData.steps.length; i += 1) {
        const s = planData.steps[i];
        const createdStep = await tx.taskStep.create({
          data: {
            planId: plan.id,
            stepKey: s.stepKey,
            orderIndex: i,
            title: s.title,
            description: s.description,
            taskType: s.taskType,
            agentId: s.agentId,
            executionMode: s.executionMode,
            requiresApproval: Boolean(s.requiresApproval),
            maxAttempts: s.maxAttempts || (s.executionMode === 'DIRECT' ? 1 : 3),
            status: 'PENDING',
            inputJson: JSON.stringify(s.input || {})
          }
        });
        stepIdByKey.set(s.stepKey, createdStep.id);
      }

      for (const s of planData.steps) {
        const stepId = stepIdByKey.get(s.stepKey);
        const seen = new Set();
        for (const depKey of s.dependsOn || []) {
          const dependsOnStepId = stepIdByKey.get(depKey);
          if (!dependsOnStepId || seen.has(dependsOnStepId)) continue;
          seen.add(dependsOnStepId);
          await tx.taskDependency.create({
            data: { stepId, dependsOnStepId }
          });
        }
      }

      await tx.taskHistoryEvent.create({
        data: {
          planId: plan.id,
          eventType: 'PLAN_CREATED',
          message: `Created ${planData.executionMode} plan with ${planData.steps.length} step(s): ${planData.objective}`,
          metadataJson: JSON.stringify({
            intentType: planData.intentType,
            complexity: planData.complexity
          })
        }
      });

      return plan.id;
    });

    return this.getPlan(createdId);
  }

  _notifyWaiters(planId, finalPlan) {
    const waiters = this.idleWaiters.get(planId);
    if (!waiters || waiters.length === 0) return;
    this.idleWaiters.delete(planId);
    for (const resolve of waiters) {
      resolve(finalPlan);
    }
  }

  waitForPlanIdle(planId, timeoutMs = 60_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for plan ${planId} to settle.`));
      }, timeoutMs);

      const finish = plan => {
        clearTimeout(timer);
        resolve(plan);
      };

      const list = this.idleWaiters.get(planId) || [];
      list.push(finish);
      this.idleWaiters.set(planId, list);
    });
  }

  async executePlan(planId) {
    const existing = await this.prisma.taskPlan.findUnique({ where: { id: planId } });
    if (!existing) return null;
    if (['COMPLETED', 'CANCELLED'].includes(existing.status)) {
      return this.getPlan(planId);
    }

    await this.prisma.taskPlan.update({
      where: { id: planId },
      data: {
        status: 'RUNNING',
        startedAt: existing.startedAt || new Date()
      }
    });

    await this._logEvent(planId, 'PLAN_STARTED', `Execution started (${existing.executionMode} mode).`);
    return this._advancePlan(planId);
  }

  async _advancePlan(planId) {
    if (this.advancingPlans.has(planId)) {
      this.pendingAdvance.add(planId);
      return this.advancingPlans.get(planId);
    }

    const promise = (async () => {
      let result;
      do {
        this.pendingAdvance.delete(planId);
        result = await this._advancePlanImpl(planId);
      } while (this.pendingAdvance.has(planId));
      return result;
    })().finally(() => {
      this.advancingPlans.delete(planId);
      this.pendingAdvance.delete(planId);
    });
    this.advancingPlans.set(planId, promise);
    return promise;
  }

  async _advancePlanImpl(planId) {
    while (true) {
      const plan = await this._fetchHydratedPlan(planId);
      if (!plan) return null;

      if (plan.cancelRequested || plan.status === 'CANCELLED') {
        const finalized = await this.getPlan(planId);
        this._notifyWaiters(planId, finalized);
        return finalized;
      }

      // Skip steps whose dependencies failed, cancelled, or skipped
      const blockedSteps = getBlockedByFailedOrCancelledSteps(plan.steps);
      if (blockedSteps.length > 0) {
        for (const blocked of blockedSteps) {
          await this.prisma.taskStep.update({
            where: { id: blocked.id },
            data: { status: 'SKIPPED', completedAt: new Date() }
          });
          await this._logEvent(
            planId,
            'STEP_SKIPPED',
            `Skipped "${blocked.title}" because a prerequisite step did not complete.`,
            { stepId: blocked.id }
          );
        }
        continue;
      }

      const activeSteps = plan.steps.filter(s => ['QUEUED', 'RUNNING'].includes(s.status));
      const readySteps = getReadySteps(plan.steps);
      const awaitingSteps = plan.steps.filter(s => s.status === 'AWAITING_APPROVAL');

      if (readySteps.length === 0) {
        if (activeSteps.length > 0) {
          // Background queued work is still running; return current snapshot
          return serializePlan(plan);
        }

        if (awaitingSteps.length > 0) {
          if (plan.status !== 'AWAITING_APPROVAL') {
            await this.prisma.taskPlan.update({
              where: { id: planId },
              data: { status: 'AWAITING_APPROVAL' }
            });
          }
          const paused = await this.getPlan(planId);
          this._notifyWaiters(planId, paused);
          return paused;
        }

        const hasFailed = plan.steps.some(s => s.status === 'FAILED');
        const hasCancelled = plan.steps.some(s => s.status === 'CANCELLED');
        const finalStatus = hasFailed ? 'FAILED' : hasCancelled ? 'CANCELLED' : 'COMPLETED';

        await this.prisma.taskPlan.update({
          where: { id: planId },
          data: {
            status: finalStatus,
            completedAt: new Date(),
            errorSummary: hasFailed ? 'One or more plan steps failed.' : null
          }
        });

        await this._logEvent(
          planId,
          `PLAN_${finalStatus}`,
          `Plan finished with status ${finalStatus}.`
        );

        const finalized = await this.getPlan(planId);
        this._notifyWaiters(planId, finalized);
        return finalized;
      }

      // Process ready steps (one approval gate or queued dispatch or direct execution)
      let ranDirectStep = false;
      let dispatchedQueued = false;

      for (const step of readySteps) {
        // Re-check cancellation before each step
        const latestPlan = await this.prisma.taskPlan.findUnique({ where: { id: planId } });
        if (latestPlan?.cancelRequested || latestPlan?.status === 'CANCELLED') {
          const cancelled = await this.getPlan(planId);
          this._notifyWaiters(planId, cancelled);
          return cancelled;
        }

        // Check approval gate
        if (step.requiresApproval) {
          const approvedRecord = (step.approvals || []).find(a => a.status === 'APPROVED');
          if (!approvedRecord) {
            const pendingApproval = (step.approvals || []).find(a => a.status === 'PENDING');
            if (!pendingApproval) {
              const depResults = this._collectDependencyResults(plan.steps, step);
              await this.prisma.taskApproval.create({
                data: {
                  planId,
                  stepId: step.id,
                  actionSummary: `Authorize "${step.title}" (${step.agentId})`,
                  payloadPreviewJson: JSON.stringify({
                    stepTitle: step.title,
                    description: step.description,
                    input: safeJsonParse(step.inputJson, {}),
                    preparedFromDependencies: depResults
                  }),
                  status: 'PENDING'
                }
              });
            }

            await this.prisma.taskStep.update({
              where: { id: step.id },
              data: { status: 'AWAITING_APPROVAL' }
            });
            await this.prisma.taskPlan.update({
              where: { id: planId },
              data: { status: 'AWAITING_APPROVAL' }
            });
            await this._logEvent(
              planId,
              'APPROVAL_REQUESTED',
              `Paused before consequential step "${step.title}" awaiting operator approval.`,
              { stepId: step.id }
            );

            const paused = await this.getPlan(planId);
            this._notifyWaiters(planId, paused);
            return paused;
          }
        }

        // Direct synchronous path (NO Redis / BullMQ used)
        if (step.executionMode === 'DIRECT') {
          await this._executeDirectStep(plan, step);
          ranDirectStep = true;
          break; // Re-evaluate DAG after each direct step
        }

        // Queued background path (BullMQ + Redis, or local queue fallback)
        await this._dispatchQueuedStep(plan, step);
        dispatchedQueued = true;
      }

      if (ranDirectStep) {
        continue;
      }
      if (dispatchedQueued) {
        return this.getPlan(planId);
      }
    }
  }

  _collectDependencyResults(allSteps, step) {
    const stepById = new Map(allSteps.map(s => [s.id, s]));
    const results = {};
    for (const dep of step.dependencies || []) {
      const parent = stepById.get(dep.dependsOnStepId);
      if (parent && parent.resultJson) {
        results[parent.stepKey] = safeJsonParse(parent.resultJson, null);
      }
    }
    return results;
  }

  async _runSingleAttempt({ planId, stepId, attemptNumber, workerMode, signal }) {
    const freshPlan = await this._fetchHydratedPlan(planId);
    if (!freshPlan || freshPlan.cancelRequested || freshPlan.status === 'CANCELLED' || signal?.aborted) {
      throw new PlanCancelledError('Plan was cancelled before step attempt ran.');
    }

    const freshStep = freshPlan.steps.find(s => s.id === stepId);
    if (!freshStep || freshStep.status === 'CANCELLED') {
      throw new PlanCancelledError('Step was cancelled.');
    }

    const agent = this.agentRegistry.get(freshStep.agentId) || this.agentRegistry.selectForTask(freshStep.taskType);
    if (!agent) {
      throw new Error(`No registered agent found for "${freshStep.agentId}".`);
    }

    await this.prisma.taskStep.update({
      where: { id: stepId },
      data: {
        status: 'RUNNING',
        attemptCount: attemptNumber,
        startedAt: freshStep.startedAt || new Date()
      }
    });

    const attemptRecord = await this.prisma.taskAttempt.create({
      data: {
        stepId,
        attemptNumber,
        status: 'RUNNING',
        workerMode
      }
    });

    await this._logEvent(
      planId,
      'STEP_STARTED',
      `Running "${freshStep.title}" via ${agent.id} (attempt ${attemptNumber}/${freshStep.maxAttempts}, ${workerMode}).`,
      { stepId, attemptNumber, workerMode }
    );

    const dependencyResults = this._collectDependencyResults(freshPlan.steps, freshStep);
    const approvedRecord = (freshStep.approvals || []).find(a => a.status === 'APPROVED') || null;

    try {
      const output = await agent.execute({
        step: {
          ...freshStep,
          input: safeJsonParse(freshStep.inputJson, {})
        },
        plan: serializePlan(freshPlan),
        dependencyResults,
        approval: approvedRecord,
        memoryStore: this.memoryStore,
        signal
      });

      // Check if cancelled while awaiting agent output
      const postCheck = await this.prisma.taskPlan.findUnique({ where: { id: planId } });
      if (postCheck?.cancelRequested || postCheck?.status === 'CANCELLED' || signal?.aborted) {
        throw new PlanCancelledError('Plan was cancelled during step execution.');
      }

      const outputJson = JSON.stringify(output ?? {});
      await this.prisma.taskAttempt.update({
        where: { id: attemptRecord.id },
        data: {
          status: 'SUCCEEDED',
          outputJson,
          finishedAt: new Date()
        }
      });

      await this.prisma.taskStep.update({
        where: { id: stepId },
        data: {
          status: 'COMPLETED',
          resultJson: outputJson,
          errorJson: null,
          completedAt: new Date()
        }
      });

      await this._logEvent(
        planId,
        'STEP_COMPLETED',
        `Completed "${freshStep.title}".`,
        { stepId, attemptNumber }
      );

      return output;
    } catch (error) {
      const postCheck = await this.prisma.taskPlan.findUnique({
        where: { id: planId },
        select: { cancelRequested: true, status: true }
      });
      const wasCancelled =
        Boolean(signal?.aborted) ||
        Boolean(postCheck?.cancelRequested) ||
        postCheck?.status === 'CANCELLED';

      const classified = wasCancelled
        ? { errorType: 'CANCELLED', message: 'Step aborted due to plan cancellation.', details: {} }
        : classifyTaskError(error);
      const attemptStatus =
        classified.errorType === 'CANCELLED'
          ? 'CANCELLED'
          : classified.errorType === 'TRANSIENT'
            ? 'FAILED_TRANSIENT'
            : 'FAILED_PERMANENT';

      await this.prisma.taskAttempt.update({
        where: { id: attemptRecord.id },
        data: {
          status: attemptStatus,
          errorType: classified.errorType,
          errorMessage: classified.message,
          errorDetailsJson: JSON.stringify(classified.details || {}),
          finishedAt: new Date()
        }
      });

      if (classified.errorType === 'TRANSIENT' && attemptNumber < freshStep.maxAttempts) {
        await this._logEvent(
          planId,
          'STEP_RETRY_SCHEDULED',
          `Transient error in "${freshStep.title}" (attempt ${attemptNumber}/${freshStep.maxAttempts}): ${classified.message}. Retrying.`,
          { stepId, attemptNumber, errorType: classified.errorType }
        );
      }

      const wrapped = new Error(classified.message);
      wrapped.errorType = classified.errorType;
      wrapped.details = classified.details;
      throw wrapped;
    }
  }

  async _markStepTerminalFailure(planId, stepId, error) {
    const planState = await this.prisma.taskPlan.findUnique({
      where: { id: planId },
      select: { cancelRequested: true, status: true }
    });
    const classified =
      planState?.cancelRequested || planState?.status === 'CANCELLED'
        ? { errorType: 'CANCELLED', message: 'Plan cancelled.' }
        : classifyTaskError(error);

    if (classified.errorType === 'CANCELLED') {
      await this.prisma.taskStep.update({
        where: { id: stepId },
        data: { status: 'CANCELLED', completedAt: new Date() }
      });
      return;
    }

    await this.prisma.taskStep.update({
      where: { id: stepId },
      data: {
        status: 'FAILED',
        errorJson: JSON.stringify(classified),
        completedAt: new Date()
      }
    });

    await this._logEvent(
      planId,
      'STEP_FAILED',
      `Step failed (${classified.errorType}): ${classified.message}`,
      { stepId, errorType: classified.errorType }
    );
  }

  async _executeDirectStep(plan, step) {
    const controller = new AbortController();
    this.directControllers.set(step.id, controller);

    try {
      for (let attempt = 1; attempt <= step.maxAttempts; attempt += 1) {
        if (controller.signal.aborted) {
          throw new PlanCancelledError();
        }
        try {
          await this._runSingleAttempt({
            planId: plan.id,
            stepId: step.id,
            attemptNumber: attempt,
            workerMode: 'DIRECT',
            signal: controller.signal
          });
          return;
        } catch (error) {
          const isFinal =
            error?.errorType === 'PERMANENT' ||
            error?.errorType === 'CANCELLED' ||
            attempt >= step.maxAttempts;
          if (isFinal) {
            await this._markStepTerminalFailure(plan.id, step.id, error);
            return;
          }
          const delay = this.retryBaseDelayMs * Math.pow(2, attempt - 1);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    } catch (error) {
      await this._markStepTerminalFailure(plan.id, step.id, error);
    } finally {
      this.directControllers.delete(step.id);
    }
  }

  async _dispatchQueuedStep(plan, step) {
    await this.prisma.taskStep.update({
      where: { id: step.id },
      data: { status: 'QUEUED' }
    });

    const dispatchInfo = await this.queueDispatcher.enqueueStep({
      planId: plan.id,
      stepId: step.id,
      maxAttempts: step.maxAttempts,
      backoffDelayMs: this.retryBaseDelayMs,
      runAttempt: ({ attemptNumber, workerMode, signal }) =>
        this._runSingleAttempt({
          planId: plan.id,
          stepId: step.id,
          attemptNumber,
          workerMode,
          signal
        }),
      onSuccess: async () => {
        await this._advancePlan(plan.id);
      },
      onTerminalFailure: async error => {
        await this._markStepTerminalFailure(plan.id, step.id, error);
        await this._advancePlan(plan.id);
      }
    });

    await this.prisma.taskStep.update({
      where: { id: step.id },
      data: { queueJobId: dispatchInfo.queueJobId }
    });

    await this._logEvent(
      plan.id,
      'STEP_QUEUED',
      `Queued "${step.title}" (${dispatchInfo.workerMode}, job ${dispatchInfo.queueJobId}).`,
      { stepId: step.id, workerMode: dispatchInfo.workerMode }
    );
  }

  async decideApproval({ planId, approvalId, decision, note = null, decidedBy = 'operator' }) {
    const approval = await this.prisma.taskApproval.findFirst({
      where: { id: approvalId, planId }
    });
    if (!approval) return null;

    if (approval.status !== 'PENDING') {
      const err = new Error(`Approval has already been decided (${approval.status}).`);
      err.statusCode = 409;
      throw err;
    }

    const now = new Date();
    await this.prisma.taskApproval.update({
      where: { id: approvalId },
      data: {
        status: decision,
        decisionNote: note || null,
        decidedBy,
        decidedAt: now
      }
    });

    if (decision === 'APPROVED') {
      await this.prisma.taskStep.update({
        where: { id: approval.stepId },
        data: { status: 'PENDING' }
      });
      await this.prisma.taskPlan.update({
        where: { id: planId },
        data: { status: 'RUNNING' }
      });
      await this._logEvent(
        planId,
        'APPROVAL_GRANTED',
        `Approval granted by ${decidedBy}: ${approval.actionSummary}`,
        { stepId: approval.stepId, approvalId, note }
      );
      return this._advancePlan(planId);
    }

    // REJECTED
    await this.prisma.taskStep.update({
      where: { id: approval.stepId },
      data: { status: 'CANCELLED', completedAt: now }
    });
    await this._logEvent(
      planId,
      'APPROVAL_REJECTED',
      `Approval rejected by ${decidedBy}: ${approval.actionSummary}`,
      { stepId: approval.stepId, approvalId, note }
    );

    await this.prisma.taskPlan.update({
      where: { id: planId },
      data: {
        status: 'CANCELLED',
        cancelRequested: true,
        completedAt: now,
        errorSummary: note || 'Operator rejected approval request.'
      }
    });

    const finalized = await this.getPlan(planId);
    this._notifyWaiters(planId, finalized);
    return finalized;
  }

  async cancelPlan(planId) {
    const plan = await this._fetchHydratedPlan(planId);
    if (!plan) return null;

    if (['COMPLETED', 'CANCELLED'].includes(plan.status)) {
      return serializePlan(plan);
    }

    const now = new Date();
    await this.prisma.taskPlan.update({
      where: { id: planId },
      data: {
        cancelRequested: true,
        status: 'CANCELLED',
        completedAt: now
      }
    });

    for (const step of plan.steps) {
      const directController = this.directControllers.get(step.id);
      if (directController) {
        directController.abort();
      }
      await this.queueDispatcher.cancelStep(step.id);

      if (['PENDING', 'QUEUED', 'RUNNING', 'AWAITING_APPROVAL'].includes(step.status)) {
        await this.prisma.taskStep.update({
          where: { id: step.id },
          data: { status: 'CANCELLED', completedAt: now }
        });
      }
    }

    await this.prisma.taskApproval.updateMany({
      where: { planId, status: 'PENDING' },
      data: { status: 'CANCELLED', decidedAt: now }
    });

    await this._logEvent(planId, 'PLAN_CANCELLED', 'Plan cancelled by operator.');
    const finalized = await this.getPlan(planId);
    this._notifyWaiters(planId, finalized);
    return finalized;
  }
}
