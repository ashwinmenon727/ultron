import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const serverDir = path.resolve(import.meta.dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-phase3-e2e-'));
const memoryDbPath = path.join(tempDir, 'memory.db');
const plannerDbPath = path.join(tempDir, 'planner.db');
const databaseUrl = `file:${plannerDbPath}`;
const port = process.env.E2E_PORT || '4106';
const baseUrl = `http://127.0.0.1:${port}`;

execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
  cwd: serverDir,
  env: { ...process.env, DATABASE_URL: databaseUrl },
  shell: true,
  stdio: 'pipe'
});

async function waitForReady(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function api(route, options = {}) {
  const res = await fetch(`${baseUrl}${route}`, options);
  return { status: res.status, body: await res.json() };
}

async function pollUntil(planId, targetStatuses, timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await api(`/api/plans/${planId}`);
    assert.equal(res.status, 200);
    if (targetStatuses.includes(res.body.plan.status)) {
      return res.body.plan;
    }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`Plan ${planId} did not reach [${targetStatuses.join(', ')}] within ${timeoutMs}ms`);
}

const child = spawn('node', ['src/index.js'], {
  cwd: serverDir,
  env: {
    ...process.env,
    PORT: port,
    MEMORY_DB_PATH: memoryDbPath,
    DATABASE_URL: databaseUrl,
    DISABLE_REDIS: 'true'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

try {
  await waitForReady(`${baseUrl}/api/health`);

  // Populate applicant profile in Phase 2 memory
  await api('/api/memory/profile/profile', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Ashwin Menon', location: 'Bangalore', headline: 'Frontend & AI Developer' })
  });
  await api('/api/memory/profile/skills', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ frontend: ['React', 'JavaScript', 'Vite'], backend: ['Node.js', 'Express'] })
  });

  console.log('1. Submitting worked example to live Ollama Qwen3 4B...');
  const created = await api('/api/plans', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      instruction: 'Find React internships in Bangalore and prepare applications.'
    })
  });
  console.log('POST /api/plans status:', created.status, 'objective:', created.body.plan?.objective);
  assert.equal(created.status, 201);
  const planId = created.body.plan.id;

  const pausedOrDone = await pollUntil(planId, ['AWAITING_APPROVAL', 'COMPLETED', 'FAILED']);
  console.log('Plan status after initial run:', pausedOrDone.status);
  console.log('Steps:', pausedOrDone.steps.map(s => `${s.stepKey}:${s.taskType}:${s.status}`));
  assert.notEqual(pausedOrDone.status, 'FAILED');

  if (pausedOrDone.status === 'AWAITING_APPROVAL') {
    const pendingApproval = pausedOrDone.approvals.find(a => a.status === 'PENDING');
    assert.ok(pendingApproval, 'Expected a pending approval record');
    console.log('2. Approval gate triggered:', pendingApproval.actionSummary);

    const approved = await api(`/api/plans/${planId}/approvals/${pendingApproval.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', note: 'Verified documents via E2E' })
    });
    assert.equal(approved.status, 200);

    const completed = await pollUntil(planId, ['COMPLETED', 'FAILED']);
    console.log('3. Final plan status after approval:', completed.status);
    assert.equal(completed.status, 'COMPLETED');
  }

  console.log('PHASE 3 LIVE OLLAMA E2E PASSED');
} finally {
  child.kill();
  await new Promise(resolve => child.once('exit', resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
}
