import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { createPrismaClient } from '../src/planning/prisma.js';
import { SqliteMemoryStore } from '../src/memory/sqliteStore.js';
import {
  classifyCommandIntentDeterministic,
  normalizeDirectiveText,
  tryExecuteAutonomousDirective
} from '../src/ai/commandRouter.js';
import { validateAllowlistedAppId } from '../src/system/appLauncher.js';
import { attachVoiceGateway } from '../src/voice/voiceGateway.js';
import { createApp } from '../src/app.js';

const SERVER_ROOT = path.resolve(import.meta.dirname, '..');

function setupTempEnv() {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ultron-cmd-vitest-'));
  const plannerDbPath = path.join(dir, 'planner.db');
  const memoryDbPath = path.join(dir, 'memory.db');
  const databaseUrl = `file:${plannerDbPath}`;

  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    shell: true,
    stdio: 'pipe'
  });

  return { dir, databaseUrl, memoryDbPath };
}

describe('Command Router, Allowlist Security & Unified Voice/Text Pipeline', () => {
  let ctx;
  let prisma;
  let memoryStore;

  beforeEach(async () => {
    ctx = setupTempEnv();
    prisma = createPrismaClient(ctx.databaseUrl);
    memoryStore = new SqliteMemoryStore({ dbPath: ctx.memoryDbPath });
    await memoryStore.init();
  });

  afterEach(async () => {
    await prisma?.$disconnect();
    await memoryStore?.close();
    fsSync.rmSync(ctx.dir, { recursive: true, force: true });
  });

  it('normalizes wake-word prefixes and classifies app, browser, and job intents deterministically', () => {
    expect(normalizeDirectiveText('Ultron, open Notepad.')).toBe('open Notepad');
    expect(normalizeDirectiveText('Hey Ultron, please open Calculator!')).toBe('open Calculator');

    expect(classifyCommandIntentDeterministic('Open Notepad.')).toMatchObject({ kind: 'APP_LAUNCH', appId: 'notepad' });
    expect(classifyCommandIntentDeterministic('Ultron, open Notepad.')).toMatchObject({ kind: 'APP_LAUNCH', appId: 'notepad' });
    expect(classifyCommandIntentDeterministic('Open Calculator.')).toMatchObject({ kind: 'APP_LAUNCH', appId: 'calculator' });
    expect(classifyCommandIntentDeterministic('Open Chrome.')).toMatchObject({ kind: 'APP_LAUNCH', appId: 'chrome' });
    expect(classifyCommandIntentDeterministic('Open VS Code.')).toMatchObject({ kind: 'APP_LAUNCH', appId: 'vscode' });
    expect(classifyCommandIntentDeterministic('Open File Explorer.')).toMatchObject({ kind: 'APP_LAUNCH', appId: 'explorer' });
    expect(classifyCommandIntentDeterministic('Open Task Manager.')).toMatchObject({ kind: 'APP_LAUNCH', appId: 'task_manager' });

    expect(classifyCommandIntentDeterministic('Open Gmail.')).toMatchObject({
      kind: 'BROWSER_SITE',
      siteKey: 'gmail',
      targetUrl: 'https://mail.google.com/'
    });
    expect(classifyCommandIntentDeterministic('Open GitHub.')).toMatchObject({
      kind: 'BROWSER_SITE',
      siteKey: 'github',
      targetUrl: 'https://github.com/'
    });
    expect(classifyCommandIntentDeterministic('Search Google for Playwright Electron')).toMatchObject({
      kind: 'GOOGLE_SEARCH',
      query: 'Playwright Electron'
    });
    expect(classifyCommandIntentDeterministic('Navigate to https://example.org/docs')).toMatchObject({
      kind: 'BROWSER_SITE',
      targetUrl: 'https://example.org/docs'
    });
    expect(classifyCommandIntentDeterministic('Search for React developer jobs')).toMatchObject({
      kind: 'JOB_SEARCH',
      stackKeywords: ['react']
    });
  });

  it('enforces explicit app allowlist and blocks SSRF / unapproved send actions', async () => {
    expect(() => validateAllowlistedAppId('powershell')).toThrow(/not on ULTRON's security allowlist/i);
    expect(() => validateAllowlistedAppId('notepad.exe && calc')).toThrow(/not on ULTRON's security allowlist/i);

    const gated = await tryExecuteAutonomousDirective({
      message: 'Send email to recruiter@example.com right now'
    });
    expect(gated.handled).toBe(true);
    expect(gated.requiresApproval).toBe(true);
    expect(gated.verified).toBe(false);

    const fakeBrowserManager = {
      openInteractiveUrl: async ({ targetUrl }) => {
        if (targetUrl.includes('169.254.169.254')) {
          throw new Error('Navigation to restricted metadata/unspecified address is blocked.');
        }
        return { ok: true, verified: true, url: targetUrl, title: 'Ok' };
      }
    };
    const ssrfRes = await tryExecuteAutonomousDirective({
      message: 'Navigate to http://169.254.169.254/latest/meta-data',
      browserManager: fakeBrowserManager
    });
    expect(ssrfRes.handled).toBe(true);
    expect(ssrfRes.verified).toBe(false);
    expect(ssrfRes.directReply).toMatch(/blocked|failed/i);
  });

  it('executes spoken voice commands and typed HTTP chat through the same pipeline', async () => {
    const app = createApp({ memoryStore, prisma });
    const httpServer = http.createServer(app);
    const voiceGateway = attachVoiceGateway({
      httpServer,
      memoryStore,
      autonomousDeps: { prisma }
    });

    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address();

    try {
      // 1. Spoken wake-word command over /ws/voice
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/voice`);
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      const assistantMsg = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for voice assistant_message')), 10000);
        ws.on('message', raw => {
          const pkt = JSON.parse(raw.toString());
          if (pkt.type === 'assistant_message') {
            clearTimeout(timer);
            resolve(pkt);
          }
        });
        ws.send(JSON.stringify({
          type: 'text_input',
          message: 'Ultron, open Notepad.',
          speakReply: false
        }));
      });
      ws.close();

      expect(assistantMsg.text).toBe('Notepad is open.');

      // 2. Typed command over HTTP POST /api/chat
      const chatRes = await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Open Notepad.' })
      });
      expect(chatRes.status).toBe(200);
      const chatBody = await chatRes.json();
      expect(chatBody.reply).toBe('Notepad is open.');
    } finally {
      await voiceGateway.close();
      await new Promise(r => httpServer.close(r));
      // Clean up Notepad spawned during test if present
      if (process.platform === 'win32') {
        try {
          execFileSync('taskkill', ['/IM', 'Notepad.exe', '/F'], { windowsHide: true, stdio: 'ignore' });
          execFileSync('taskkill', ['/IM', 'notepad.exe', '/F'], { windowsHide: true, stdio: 'ignore' });
        } catch {
          // ignore if already closed
        }
      }
    }
  });
});
