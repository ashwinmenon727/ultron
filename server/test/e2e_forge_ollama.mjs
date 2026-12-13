import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const serverDir = path.resolve(import.meta.dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-phase5-e2e-'));
const memoryDbPath = path.join(tempDir, 'memory.db');
const plannerDbPath = path.join(tempDir, 'planner.db');
const modulesStoreDir = path.join(tempDir, 'modules-store');
const modulesDataDir = path.join(tempDir, 'modules-data');
const databaseUrl = `file:${plannerDbPath}`;
const port = process.env.E2E_PORT || '4108';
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

const child = spawn('node', ['src/index.js'], {
  cwd: serverDir,
  env: {
    ...process.env,
    PORT: port,
    MEMORY_DB_PATH: memoryDbPath,
    DATABASE_URL: databaseUrl,
    MODULES_STORE_DIR: modulesStoreDir,
    MODULES_DATA_DIR: modulesDataDir,
    MODULE_SANDBOX_MODE: 'node-restricted',
    DISABLE_REDIS: 'true'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

let serverLogs = '';
child.stdout.on('data', d => { serverLogs += d.toString(); });
child.stderr.on('data', d => { serverLogs += d.toString(); });

try {
  await waitForReady(`${baseUrl}/api/health`, 30000);

  console.log('1. Submitting Module Forge prompt to live Ollama Qwen3 4B...');
  const prop = await api('/api/forge/proposals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: 'Create a module that monitors internship opportunities.'
    })
  });
  console.log('POST /api/forge/proposals:', prop.status, prop.body.proposal?.manifest?.id, prop.body.proposal?.status);
  assert.equal(prop.status, 201, JSON.stringify(prop.body));

  const proposal = prop.body.proposal;
  assert.ok(proposal.manifest.id);
  assert.ok(proposal.sourceCode);
  assert.ok(proposal.testCode);
  assert.equal(proposal.dependencyCheck.ok, true);
  assert.equal(proposal.sandboxReport.passed, true, JSON.stringify(proposal.sandboxReport));
  assert.equal(proposal.status, 'AWAITING_APPROVAL');

  // Verify not installed before approval
  const beforeInstall = await api(`/api/forge/modules/${proposal.manifest.id}`);
  assert.equal(beforeInstall.status, 404);

  console.log('2. Approving Forge proposal with plain-language permissions...');
  const granted = proposal.plainPermissions.map(p => p.permission);
  const approve = await api(`/api/forge/proposals/${proposal.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grantedPermissions: granted, activate: true })
  });
  console.log('Approve status:', approve.status, approve.body.module?.id, approve.body.module?.enabled);
  assert.equal(approve.status, 200);
  assert.equal(approve.body.module.enabled, true);

  // Verify dynamic runtime health check and overview visibility without rebuild
  const health = await api(`/api/forge/modules/${proposal.manifest.id}/health`, { method: 'POST' });
  console.log('Health check:', health.status, health.body.module.healthStatus);
  assert.equal(health.status, 200);
  assert.equal(health.body.module.healthStatus, 'HEALTHY');

  const overview = await api('/api/overview');
  assert.ok(overview.body.modules.some(m => m.id === proposal.manifest.id));
  console.log('PHASE 5 LIVE OLLAMA FORGE E2E PASSED');
} catch (err) {
  console.error('SERVER LOGS:\n', serverLogs);
  throw err;
} finally {
  child.kill();
  await new Promise(resolve => child.once('exit', resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
}
