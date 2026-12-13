import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createPrismaClient } from '../src/planning/prisma.js';
import { SqliteMemoryStore } from '../src/memory/sqliteStore.js';
import { AgentRegistry } from '../src/planning/agents/agentRegistry.js';
import { createBuiltinAgents } from '../src/planning/agents/builtinAgents.js';
import { createPlanner } from '../src/planning/planner.js';
import { QueueDispatcher } from '../src/planning/queue/queueDispatcher.js';
import { PlanExecutor } from '../src/planning/executor.js';
import { validateDependencyDag } from '../src/planning/dependencyGraph.js';
import { parseAndValidateModelJson, IntentSchema } from '../src/planning/schemas.js';
import { TransientTaskError, PermanentTaskError, PlanValidationError } from '../src/planning/errors.js';
import { createApp } from '../src/app.js';

const SERVER_ROOT = path.resolve(import.meta.dirname, '..');

function setupTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-phase3-test-'));
  const plannerDbPath = path.join(dir, 'planner.db');
  const memoryDbPath = path.join(dir, 'memory.db');
  const databaseUrl = `file:${plannerDbPath}`;

  // Apply Prisma schema to temp SQLite DB
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    shell: true,
    stdio: 'pipe'
  });

  return { dir, databaseUrl, memoryDbPath };
}

function createScriptedChatFn(handlers) {
  return async (messages) => {
    const sys = messages[0]?.content || '';
    const user = messages[messages.length - 1]?.content || '';
    return handlers({ sys, user, messages });
  };
}

describe('Phase 3 Reasoning & Task Planning Engine', () => {
  let ctx;
  let prisma;
  let memoryStore;
  let queueDispatcher;

  beforeEach(async () => {
    ctx = setupTestEnv();
    prisma = createPrismaClient(ctx.databaseUrl);
    memoryStore = new SqliteMemoryStore({ dbPath: ctx.memoryDbPath });
    await memoryStore.init();
    queueDispatcher = new QueueDispatcher({ disableRedis: true });
    await queueDispatcher.init();
  });

  afterEach(async () => {
    await queueDispatcher?.close();
    await prisma?.$disconnect();
    await memoryStore?.close();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  });

  it('validates model JSON strictly with Zod and rejects cycles in dependency DAG', () => {
    expect(() =>
      parseAndValidateModelJson('Here is my free-form response without JSON', IntentSchema, 'Intent')
    ).toThrow(PlanValidationError);

    expect(() =>
      parseAndValidateModelJson(JSON.stringify({ objective: 'x', intentType: 'INVALID_TYPE' }), IntentSchema, 'Intent')
    ).toThrow(PlanValidationError);

    expect(() =>
      validateDependencyDag([
        { stepKey: 'a', dependsOn: ['b'] },
        { stepKey: 'b', dependsOn: ['a'] }
      ])
    ).toThrow(PlanValidationError);
  });

  it('executes simple tasks through the DIRECT path without Redis or BullMQ', async () => {
    const registry = new AgentRegistry();
    for (const agent of createBuiltinAgents()) {
      registry.register(agent);
    }

    let enqueueCalled = false;
    const originalEnqueue = queueDispatcher.enqueueStep.bind(queueDispatcher);
    queueDispatcher.enqueueStep = async (...args) => {
      enqueueCalled = true;
      return originalEnqueue(...args);
    };

    const chatFn = createScriptedChatFn(({ sys }) => {
      if (sys.includes('Intent & Classification')) {
        return {
          reply: JSON.stringify({
            objective: 'Run a quick local system check',
            intentType: 'SYSTEM',
            complexity: 'SIMPLE',
            recommendedExecutionMode: 'DIRECT',
            extractedInfo: {
              targetRole: null,
              location: null,
              preferences: [],
              keywords: ['system', 'check'],
              missingInfo: []
            },
            requiresApprovalGate: false
          })
        };
      }
      return {
        reply: JSON.stringify({
          objective: 'Run a quick local system check',
          steps: [
            {
              stepKey: 'system-check',
              title: 'Verify local system readiness',
              description: 'Execute synchronous health check',
              taskType: 'SYSTEM_CHECK',
              agentId: 'assistant-agent',
              executionMode: 'DIRECT',
              requiresApproval: false,
              dependsOn: [],
              maxAttempts: 1,
              input: {}
            }
          ]
        })
      };
    });

    const planner = createPlanner({ chatFn, agentRegistry: registry, memoryStore });
    const executor = new PlanExecutor({ prisma, agentRegistry: registry, memoryStore, queueDispatcher });

    const planned = await planner.planInstruction('Run a quick system check');
    expect(planned.executionMode).toBe('DIRECT');

    const created = await executor.createPlan(planned);
    const finished = await executor.executePlan(created.id);

    expect(enqueueCalled).toBe(false);
    expect(finished.status).toBe('COMPLETED');
    expect(finished.steps[0].status).toBe('COMPLETED');
    expect(finished.steps[0].attempts[0].workerMode).toBe('DIRECT');
    expect(finished.history.some(h => h.eventType === 'PLAN_COMPLETED')).toBe(true);
  });

  it('runs the worked example end-to-end with dependency order, approval gate, and resume', async () => {
    await memoryStore.setProfileCategory('profile', { name: 'Ashwin Menon', location: 'Bangalore' });
    await memoryStore.setProfileCategory('skills', { frontend: ['React', 'JavaScript', 'CSS'] });

    const executionOrder = [];
    const registry = new AgentRegistry();
    for (const agent of createBuiltinAgents({
      chatFn: createScriptedChatFn(({ sys }) => {
        if (sys.includes('Research Agent')) {
          return {
            reply: JSON.stringify({
              summary: 'Compiled React internship targets in Bangalore.',
              searchQueries: ['"React Intern" Bangalore', 'Frontend Intern React Bengaluru'],
              targetChannels: ['LinkedIn Jobs', 'Wellfound', 'Internshala'],
              opportunities: [
                { title: 'Frontend React Intern', focus: 'React + Vite', matchNotes: 'Matches React skills' }
              ],
              limitations: 'Live external scraping is not connected; queries and targets are prepared.'
            })
          };
        }
        return {
          reply: JSON.stringify({
            summary: 'Prepared tailored internship cover letter and resume checklist.',
            coverLetterDraft: 'Dear Hiring Team, I am Ashwin Menon applying for the React internship in Bangalore...',
            resumeTailoringTips: ['Highlight React & JavaScript projects'],
            outreachEmailDraft: 'Hello, I would love to apply for your React Internship in Bangalore.',
            missingApplicantDetails: []
          })
        };
      })
    })) {
      const wrapped = {
        ...agent,
        async execute(ctxArg) {
          executionOrder.push(ctxArg.step.stepKey);
          return agent.execute(ctxArg);
        }
      };
      registry.register(wrapped);
    }

    const plannerChatFn = createScriptedChatFn(({ sys }) => {
      if (sys.includes('Intent & Classification')) {
        return {
          reply: JSON.stringify({
            objective: 'Find React internships in Bangalore and prepare applications',
            intentType: 'JOB_APPLICATION',
            complexity: 'COMPLEX',
            recommendedExecutionMode: 'QUEUED',
            extractedInfo: {
              targetRole: 'React Intern',
              location: 'Bangalore',
              preferences: ['internship'],
              keywords: ['React', 'Bangalore', 'internships'],
              missingInfo: ['education']
            },
            requiresApprovalGate: true
          })
        };
      }
      return {
        reply: JSON.stringify({
          objective: 'Find React internships in Bangalore and prepare applications',
          steps: [
            {
              stepKey: 'profile-lookup',
              title: 'Load Applicant Profile',
              description: 'Retrieve stored profile and React skills from persistent memory',
              taskType: 'PROFILE_LOOKUP',
              agentId: 'profile-agent',
              executionMode: 'DIRECT',
              requiresApproval: false,
              dependsOn: [],
              maxAttempts: 1,
              input: { requiredFields: ['profile', 'skills', 'education'] }
            },
            {
              stepKey: 'research-internships',
              title: 'Research React Internships in Bangalore',
              description: 'Identify target React internship tracks and search channels in Bangalore',
              taskType: 'RESEARCH',
              agentId: 'research-agent',
              executionMode: 'QUEUED',
              requiresApproval: false,
              dependsOn: ['profile-lookup'],
              maxAttempts: 3,
              input: { role: 'React Intern', location: 'Bangalore' }
            },
            {
              stepKey: 'prepare-applications',
              title: 'Prepare Application Documents',
              description: 'Draft tailored cover letter, outreach email, and resume notes',
              taskType: 'DOCUMENT_PREP',
              agentId: 'document-agent',
              executionMode: 'QUEUED',
              requiresApproval: false,
              dependsOn: ['profile-lookup', 'research-internships'],
              maxAttempts: 3,
              input: { role: 'React Intern', location: 'Bangalore' }
            },
            {
              stepKey: 'submit-applications',
              title: 'Submit Prepared Applications',
              description: 'Dispatch prepared applications after operator review',
              taskType: 'SUBMISSION',
              agentId: 'submission-agent',
              executionMode: 'QUEUED',
              requiresApproval: true,
              dependsOn: ['prepare-applications'],
              maxAttempts: 2,
              input: { role: 'React Intern', location: 'Bangalore' }
            }
          ]
        })
      };
    });

    const planner = createPlanner({ chatFn: plannerChatFn, agentRegistry: registry, memoryStore });
    const executor = new PlanExecutor({
      prisma,
      agentRegistry: registry,
      memoryStore,
      queueDispatcher,
      retryBaseDelayMs: 10
    });

    const planned = await planner.planInstruction('Find React internships in Bangalore and prepare applications.');
    const created = await executor.createPlan(planned);

    const idlePromise = executor.waitForPlanIdle(created.id, 10000);
    await executor.executePlan(created.id);
    const pausedPlan = await idlePromise;

    // Must pause at AWAITING_APPROVAL before submission runs
    expect(pausedPlan.status).toBe('AWAITING_APPROVAL');
    expect(executionOrder).toEqual(['profile-lookup', 'research-internships', 'prepare-applications']);
    expect(pausedPlan.steps.find(s => s.stepKey === 'submit-applications').status).toBe('AWAITING_APPROVAL');
    const pendingApproval = pausedPlan.approvals.find(a => a.status === 'PENDING');
    expect(pendingApproval).toBeTruthy();

    // Approve and resume
    const resumeIdle = executor.waitForPlanIdle(created.id, 10000);
    await executor.decideApproval({
      planId: created.id,
      approvalId: pendingApproval.id,
      decision: 'APPROVED',
      note: 'Reviewed documents, proceed'
    });
    const completedPlan = await resumeIdle;

    expect(completedPlan.status).toBe('COMPLETED');
    expect(executionOrder).toEqual([
      'profile-lookup',
      'research-internships',
      'prepare-applications',
      'submit-applications'
    ]);
    expect(completedPlan.steps.every(s => s.status === 'COMPLETED')).toBe(true);
    expect(completedPlan.history.some(h => h.eventType === 'APPROVAL_REQUESTED')).toBe(true);
    expect(completedPlan.history.some(h => h.eventType === 'APPROVAL_GRANTED')).toBe(true);
    expect(completedPlan.history.some(h => h.eventType === 'PLAN_COMPLETED')).toBe(true);
  });

  it('retries transient failures with backoff and stops immediately on permanent failures', async () => {
    const registry = new AgentRegistry();
    let transientCalls = 0;
    let permanentCalls = 0;

    registry.register({
      id: 'flaky-agent',
      name: 'Flaky Agent',
      description: 'Fails twice transiently then succeeds',
      supportedTaskTypes: ['RESEARCH'],
      defaultExecutionMode: 'QUEUED',
      requiresApprovalByDefault: false,
      async execute() {
        transientCalls += 1;
        if (transientCalls < 3) {
          throw new TransientTaskError(`Temporary upstream timeout #${transientCalls}`);
        }
        return { recovered: true, attempts: transientCalls };
      }
    });

    registry.register({
      id: 'bad-input-agent',
      name: 'Bad Input Agent',
      description: 'Fails permanently on first attempt',
      supportedTaskTypes: ['DOCUMENT_PREP'],
      defaultExecutionMode: 'QUEUED',
      requiresApprovalByDefault: false,
      async execute() {
        permanentCalls += 1;
        throw new PermanentTaskError('Invalid credential format');
      }
    });

    registry.register({
      id: 'downstream-agent',
      name: 'Downstream Agent',
      description: 'Depends on bad-input-agent',
      supportedTaskTypes: ['SUBMISSION'],
      defaultExecutionMode: 'QUEUED',
      requiresApprovalByDefault: false,
      async execute() {
        return { shouldNeverRun: true };
      }
    });

    const executor = new PlanExecutor({
      prisma,
      agentRegistry: registry,
      memoryStore,
      queueDispatcher,
      retryBaseDelayMs: 15
    });

    // 1. Transient retry success
    const retryPlan = await executor.createPlan({
      instruction: 'Test transient retries',
      objective: 'Test transient retries',
      intentType: 'RESEARCH',
      complexity: 'COMPLEX',
      executionMode: 'QUEUED',
      extractedInfo: {},
      steps: [
        {
          stepKey: 'flaky-step',
          title: 'Flaky step',
          description: 'Retries transient errors',
          taskType: 'RESEARCH',
          agentId: 'flaky-agent',
          executionMode: 'QUEUED',
          requiresApproval: false,
          dependsOn: [],
          maxAttempts: 3,
          input: {}
        }
      ]
    });

    const retryIdle = executor.waitForPlanIdle(retryPlan.id, 10000);
    await executor.executePlan(retryPlan.id);
    const finishedRetry = await retryIdle;

    expect(finishedRetry.status).toBe('COMPLETED');
    expect(transientCalls).toBe(3);
    expect(finishedRetry.steps[0].attempts.map(a => a.status)).toEqual([
      'FAILED_TRANSIENT',
      'FAILED_TRANSIENT',
      'SUCCEEDED'
    ]);
    expect(finishedRetry.history.filter(h => h.eventType === 'STEP_RETRY_SCHEDULED').length).toBe(2);

    // 2. Permanent error stops immediately without retrying & skips dependent
    const permPlan = await executor.createPlan({
      instruction: 'Test permanent failure',
      objective: 'Test permanent failure',
      intentType: 'DOCUMENT_PREP',
      complexity: 'COMPLEX',
      executionMode: 'QUEUED',
      extractedInfo: {},
      steps: [
        {
          stepKey: 'perm-step',
          title: 'Permanent failure step',
          description: 'Should fail on attempt 1',
          taskType: 'DOCUMENT_PREP',
          agentId: 'bad-input-agent',
          executionMode: 'QUEUED',
          requiresApproval: false,
          dependsOn: [],
          maxAttempts: 3,
          input: {}
        },
        {
          stepKey: 'after-perm',
          title: 'Dependent step',
          description: 'Must be skipped',
          taskType: 'SUBMISSION',
          agentId: 'downstream-agent',
          executionMode: 'QUEUED',
          requiresApproval: false,
          dependsOn: ['perm-step'],
          maxAttempts: 2,
          input: {}
        }
      ]
    });

    const permIdle = executor.waitForPlanIdle(permPlan.id, 10000);
    await executor.executePlan(permPlan.id);
    const finishedPerm = await permIdle;

    expect(finishedPerm.status).toBe('FAILED');
    expect(permanentCalls).toBe(1);
    expect(finishedPerm.steps[0].status).toBe('FAILED');
    expect(finishedPerm.steps[0].attempts.length).toBe(1);
    expect(finishedPerm.steps[0].attempts[0].status).toBe('FAILED_PERMANENT');
    expect(finishedPerm.steps[1].status).toBe('SKIPPED');
  });

  it('cancels in-flight and pending steps cleanly and exposes HTTP cancel & approval routes', async () => {
    const registry = new AgentRegistry();
    let secondStepRan = false;

    registry.register({
      id: 'slow-agent',
      name: 'Slow Agent',
      description: 'Waits for abort or completion',
      supportedTaskTypes: ['RESEARCH'],
      defaultExecutionMode: 'QUEUED',
      requiresApprovalByDefault: false,
      async execute({ signal }) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new Error('Aborted'));
          });
        });
        return { done: true };
      }
    });

    registry.register({
      id: 'next-agent',
      name: 'Next Agent',
      description: 'Dependent step',
      supportedTaskTypes: ['DOCUMENT_PREP'],
      defaultExecutionMode: 'QUEUED',
      requiresApprovalByDefault: false,
      async execute() {
        secondStepRan = true;
        return { done: true };
      }
    });

    const planner = createPlanner({
      chatFn: createScriptedChatFn(({ sys }) => {
        if (sys.includes('Intent & Classification')) {
          return {
            reply: JSON.stringify({
              objective: 'Long research then document prep',
              intentType: 'RESEARCH',
              complexity: 'COMPLEX',
              recommendedExecutionMode: 'QUEUED',
              extractedInfo: { targetRole: null, location: null, preferences: [], keywords: [], missingInfo: [] },
              requiresApprovalGate: false
            })
          };
        }
        return {
          reply: JSON.stringify({
            objective: 'Long research then document prep',
            steps: [
              {
                stepKey: 'slow-research',
                title: 'Slow Research',
                description: 'Runs in background',
                taskType: 'RESEARCH',
                agentId: 'slow-agent',
                executionMode: 'QUEUED',
                requiresApproval: false,
                dependsOn: [],
                maxAttempts: 2,
                input: {}
              },
              {
                stepKey: 'doc-step',
                title: 'Doc Step',
                description: 'Depends on slow research',
                taskType: 'DOCUMENT_PREP',
                agentId: 'next-agent',
                executionMode: 'QUEUED',
                requiresApproval: false,
                dependsOn: ['slow-research'],
                maxAttempts: 2,
                input: {}
              }
            ]
          })
        };
      }),
      agentRegistry: registry,
      memoryStore
    });

    const executor = new PlanExecutor({
      prisma,
      agentRegistry: registry,
      memoryStore,
      queueDispatcher,
      retryBaseDelayMs: 20
    });

    const app = createApp({
      memoryStore,
      planner,
      executor,
      agentRegistry: registry,
      queueDispatcher
    });
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Invalid input -> 400
      const badRes = await fetch(`${baseUrl}/api/plans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: '' })
      });
      expect(badRes.status).toBe(400);

      // Submit slow queued plan
      const createRes = await fetch(`${baseUrl}/api/plans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'Run slow research and prepare docs' })
      });
      expect(createRes.status).toBe(201);
      const createdBody = await createRes.json();
      const planId = createdBody.plan.id;

      await new Promise(r => setTimeout(r, 40));

      const cancelRes = await fetch(`${baseUrl}/api/plans/${planId}/cancel`, { method: 'POST' });
      expect(cancelRes.status).toBe(200);
      const cancelBody = await cancelRes.json();

      expect(cancelBody.plan.status).toBe('CANCELLED');
      expect(cancelBody.plan.steps.every(s => s.status === 'CANCELLED')).toBe(true);
      expect(cancelBody.plan.history.some(h => h.eventType === 'PLAN_CANCELLED')).toBe(true);
      expect(secondStepRan).toBe(false);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
