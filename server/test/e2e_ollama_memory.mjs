import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const serverDir = path.resolve(import.meta.dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-e2e-'));
const dbPath = path.join(tempDir, 'ultron-e2e.db');
const port = process.env.E2E_PORT || '4105';
const baseUrl = `http://127.0.0.1:${port}`;

async function waitForReady(url, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function startServer() {
  const child = spawn('node', ['src/index.js'], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: port,
      MEMORY_DB_PATH: dbPath
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  await waitForReady(`${baseUrl}/api/health`);
  return () => new Promise(resolve => {
    child.once('exit', resolve);
    child.kill();
  });
}

async function api(route, options = {}) {
  const res = await fetch(`${baseUrl}${route}`, options);
  return { status: res.status, body: await res.json() };
}

try {
  console.log('1. Starting ULTRON server (Instance 1)...');
  let stop = await startServer();

  const aiStatus = await api('/api/ai/status');
  console.log('GET /api/ai/status:', aiStatus.status, aiStatus.body.state);
  assert.equal(aiStatus.status, 200);
  assert.equal(aiStatus.body.ok, true);

  const prof = await api('/api/memory/profile/profile', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Ashwin Menon', role: 'AI Systems Developer' })
  });
  assert.equal(prof.status, 200);

  const s1 = await api('/api/memory/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Session 1 - Facts' })
  });
  assert.equal(s1.status, 201);

  const chat1 = await api('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: s1.body.session.id,
      message: 'Remember that my primary project codename is ORION-9 and my favorite editor is Neovim.'
    })
  });
  console.log('Session 1 POST /api/chat:', chat1.status, chat1.body.reply);
  assert.equal(chat1.status, 200);
  assert.ok(chat1.body.memoriesSaved.length >= 1);

  console.log('2. Stopping Instance 1 (simulating restart)...');
  await stop();

  console.log('3. Starting ULTRON server (Instance 2, fresh process, same SQLite DB)...');
  stop = await startServer();

  const s2 = await api('/api/memory/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Session 2 - Recall' })
  });
  assert.equal(s2.status, 201);

  const chat2 = await api('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: s2.body.session.id,
      message: 'What is my name, my primary project codename, and my favorite editor?'
    })
  });
  console.log('Session 2 recall reply:', chat2.status, chat2.body.reply);
  assert.equal(chat2.status, 200);
  assert.match(chat2.body.reply, /Ashwin/i);
  assert.match(chat2.body.reply, /ORION-9/i);
  assert.match(chat2.body.reply, /Neovim/i);

  const chat3 = await api('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: s2.body.session.id,
      message: 'What is my passport number?'
    })
  });
  console.log('Session 2 unknown-fact reply:', chat3.status, chat3.body.reply);
  assert.equal(chat3.status, 200);
  assert.match(chat3.body.reply, /do not have|not stored|don't have|no record|not in/i);

  await stop();
  console.log('E2E PERSISTENT MEMORY + OLLAMA CHECK PASSED');
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
