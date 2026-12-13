import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const serverDir = path.join(repoRoot, 'server');
const voiceDir = path.join(repoRoot, 'voice-service');
const pythonExe = path.join(voiceDir, '.venv', 'Scripts', 'python.exe');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-voice-e2e-'));
const memoryDbPath = path.join(tempDir, 'memory.db');
const plannerDbPath = path.join(tempDir, 'planner.db');
const databaseUrl = `file:${plannerDbPath}`;

const nodePort = process.env.E2E_NODE_PORT || '4107';
const voicePort = process.env.E2E_VOICE_PORT || '4201';
const nodeBaseUrl = `http://127.0.0.1:${nodePort}`;
const voiceBaseUrl = `http://127.0.0.1:${voicePort}`;

execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
  cwd: serverDir,
  env: { ...process.env, DATABASE_URL: databaseUrl },
  shell: true,
  stdio: 'pipe'
});

async function waitForReady(url, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const pyProc = spawn(
  pythonExe,
  ['-m', 'uvicorn', 'app.main:app', '--app-dir', voiceDir, '--host', '127.0.0.1', '--port', voicePort],
  {
    cwd: voiceDir,
    env: {
      ...process.env,
      HF_HUB_OFFLINE: '1',
      WHISPER_LOCAL_FILES_ONLY: 'true',
      VOICE_PRELOAD_MODELS: 'true'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  }
);

const nodeProc = spawn('node', ['src/index.js'], {
  cwd: serverDir,
  env: {
    ...process.env,
    PORT: nodePort,
    VOICE_SERVICE_URL: voiceBaseUrl,
    MEMORY_DB_PATH: memoryDbPath,
    DATABASE_URL: databaseUrl,
    DISABLE_REDIS: 'true'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

try {
  const voiceHealth = await waitForReady(`${voiceBaseUrl}/health`, 30000);
  console.log('Python voice service health:', JSON.stringify(voiceHealth));
  assert.equal(voiceHealth.ok, true);
  assert.equal(voiceHealth.offlineReady, true);
  assert.ok(voiceHealth.whisper.loadedModels.includes('base'));
  assert.ok(voiceHealth.piper.loadedVoices.includes('en_US-lessac-medium'));

  await waitForReady(`${nodeBaseUrl}/api/health`, 15000);
  const proxyHealth = await (await fetch(`${nodeBaseUrl}/api/voice/health`)).json();
  assert.equal(proxyHealth.ok, true);

  // Store user's name in ULTRON memory so core answer is verifiable
  await fetch(`${nodeBaseUrl}/api/memory/profile/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Ashwin Menon' })
  });

  // Synthesize real spoken test audio with Piper offline (no mic hardware needed in CI)
  const synthRes = await fetch(`${voiceBaseUrl}/tts/synthesize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Hello Ultron, what is my name?' })
  });
  assert.equal(synthRes.status, 200);
  const synthData = await synthRes.json();
  console.log('Synthesized input speech sampleRate:', synthData.sampleRate);

  // Connect to Node WebSocket Gateway as browser client
  const ws = new WebSocket(`ws://127.0.0.1:${nodePort}/ws/voice`);
  const events = [];
  let ttsBytes = 0;

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Voice E2E WebSocket timeout')), 45000);

    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'audio_start', sampleRate: synthData.sampleRate }));
      ws.send(JSON.stringify({ type: 'audio_chunk', data: synthData.audioBase64 }));
      ws.send(JSON.stringify({ type: 'audio_end' }));
    });

    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      events.push(msg.type);
      if (msg.type === 'transcript') {
        console.log('Offline Whisper transcript:', msg.text);
        assert.match(msg.text.toLowerCase(), /ultron|name/);
      } else if (msg.type === 'tts_chunk') {
        ttsBytes += Buffer.from(msg.data, 'base64').length;
      } else if (msg.type === 'assistant_message') {
        console.log('ULTRON core reply:', msg.text);
        assert.match(msg.text, /Ashwin/i);
      } else if (msg.type === 'tts_end') {
        console.log('Streamed Piper TTS output bytes:', ttsBytes);
        assert.ok(ttsBytes > 1000, 'Expected real Piper PCM audio output');
        clearTimeout(timer);
        resolve();
      } else if (msg.type === 'error') {
        clearTimeout(timer);
        reject(new Error(`WebSocket error: ${msg.message}`));
      }
    });

    ws.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });

  // Verify unified text & voice thread synchronization via HTTP /api/chat/history
  const histRes = await (await fetch(`${nodeBaseUrl}/api/chat/history?sessionId=default`)).json();
  console.log('Synced thread message count:', histRes.messages.length);
  assert.ok(histRes.messages.length >= 2);
  assert.match(histRes.messages[histRes.messages.length - 1].content, /Ashwin/i);

  ws.close();
  console.log('OFFLINE VOICE E2E PASSED');
} finally {
  nodeProc.kill();
  pyProc.kill();
  await Promise.all([
    new Promise(r => nodeProc.once('exit', r)),
    new Promise(r => pyProc.once('exit', r))
  ]);
  fs.rmSync(tempDir, { recursive: true, force: true });
}
