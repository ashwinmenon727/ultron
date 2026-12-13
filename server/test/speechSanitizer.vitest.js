import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { WebSocket, WebSocketServer } from 'ws';
import { sanitizeForSpeech } from '../src/voice/sanitizeForSpeech.js';
import { SentenceBuffer } from '../src/voice/sentenceBuffer.js';
import { attachVoiceGateway } from '../src/voice/voiceGateway.js';
import { config } from '../src/ai/config.js';
import { SqliteMemoryStore } from '../src/memory/sqliteStore.js';
import { createPrismaClient } from '../src/planning/prisma.js';

const SERVER_ROOT = path.resolve(import.meta.dirname, '..');

describe('Speech Sanitizer & Dual Display/Speech Pipeline', () => {
  it('removes bold, italic, heading, blockquote, inline code, emoji, and repeated punctuation syntax', () => {
    expect(sanitizeForSpeech('**Important** update!')).toBe('Important update!');
    expect(sanitizeForSpeech('*Important* reminder')).toBe('Important reminder.');
    expect(sanitizeForSpeech('### My Heading\nEverything looks good!!!')).toBe('My Heading. Everything looks good!');
    expect(sanitizeForSpeech('Run `npm install` to set up.')).toBe('Run npm install to set up.');
    expect(sanitizeForSpeech('> Quoted note here\n\nNormal text???')).toBe('Quoted note here. Normal text?');
    expect(sanitizeForSpeech('Systems ready 🚀✨🔥!')).toBe('Systems ready!');
    expect(sanitizeForSpeech('Wait... what?!')).toBe('Wait. what?!');
  });

  it('converts links cleanly without speaking query strings character by character', () => {
    const out = sanitizeForSpeech('Open [Google](https://www.google.com/search?q=ultron) or visit https://mail.google.com/mail/u/0/#inbox.');
    expect(out).not.toMatch(/https?:\/\//);
    expect(out).not.toContain('[');
    expect(out).not.toContain(']');
    expect(out).toContain('Open Google');
    expect(out).toContain('mail.google.com');
  });

  it('converts headings and bullet lists into natural conversational speech', () => {
    const raw = `### Skills required

**Problem-solving skills**
- Python
- SQL
- AWS`;

    const spoken = sanitizeForSpeech(raw);
    expect(spoken).not.toMatch(/(^|\s)[#*\-]+(\s|$)/);
    expect(spoken).toContain('Skills required include Problem-solving skills, Python, SQL, and AWS.');

    const standalone = sanitizeForSpeech('- React\n- Node.js\n- SQLite');
    expect(standalone).toBe('React, Node.js, and SQLite.');
  });

  it('preserves numbered list sequence cleanly without formatting characters', () => {
    const spoken = sanitizeForSpeech('1. Open Notepad\n2. Type hello\n3. Save the file');
    expect(spoken).not.toMatch(/[*#\-]/);
    expect(spoken).toContain('1: Open Notepad.');
    expect(spoken).toContain('2: Type hello.');
    expect(spoken).toContain('3: Save the file.');
  });

  it('summarizes code blocks and Markdown tables cleanly', () => {
    const withCode = 'Here is the command.\n\n```bash\nnpm install && npm test\n```\n\nRun that first.';
    const spokenCode = sanitizeForSpeech(withCode);
    expect(spokenCode).not.toContain('```');
    expect(spokenCode).not.toContain('npm test');
    expect(spokenCode).toContain('Here is the command.');
    expect(spokenCode).toContain('code snippet on screen');
    expect(spokenCode).toContain('Run that first.');

    const smallTable = `| Language | Runtime |\n| --- | --- |\n| JavaScript | Node.js |\n| Python | Python 3 |`;
    const spokenTable = sanitizeForSpeech(smallTable);
    expect(spokenTable).not.toContain('|');
    expect(spokenTable).not.toContain('---');
    expect(spokenTable).toContain('Language is JavaScript, Runtime is Node.js.');
    expect(spokenTable).toContain('Language is Python, Runtime is Python 3.');

    const bigTable = `| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n| 7 | 8 | 9 |\n| 10 | 11 | 12 |`;
    const spokenBig = sanitizeForSpeech(bigTable);
    expect(spokenBig).not.toContain('|');
    expect(spokenBig).toContain('summary table');
  });

  it('buffers incomplete streaming Markdown tokens without emitting raw formatting or duplicates', () => {
    const buffer = new SentenceBuffer({ sanitizeSpeech: true });
    const tokens = [
      'Check ',
      '**Imp',
      'ortant** ',
      'steps:\n\n',
      '### Skills ',
      'required\n',
      '- Py',
      'thon\n',
      '- SQL\n',
      '- AWS\n\n',
      'Also see [Goo',
      'gle](https://www.google.com/search?q=1). ',
      'Let me know if you need more help!'
    ];

    const emitted = [];
    for (const tok of tokens) {
      const chunks = buffer.push(tok);
      for (const c of chunks) {
        expect(c).not.toMatch(/(\*\*|###|`|\[|\]|https?:\/\/)/);
        emitted.push(c);
      }
    }
    emitted.push(...buffer.flush());

    const combined = emitted.join(' ');
    expect(combined).not.toMatch(/(\*\*|###|`|\|)/);
    expect(combined).toContain('Important steps');
    expect(combined).toContain('Skills required include Python, SQL, and AWS.');
    expect(combined).toContain('Also see Google.');
    expect(combined).toContain('Let me know if you need more help!');

    // Verify no sentence was emitted twice
    expect(new Set(emitted).size).toBe(emitted.length);
  });

  describe('VoiceGateway Piper TTS payload verification (display keeps Markdown, speech is plain)', () => {
    let tmpDir;
    let prisma;
    let memoryStore;
    let pyWss;
    let pyServer;
    let nodeServer;
    let voiceGateway;
    let prevVoiceUrl;
    const piperReceivedTexts = [];

    beforeEach(async () => {
      tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ultron-vg-speech-'));
      const plannerDb = path.join(tmpDir, 'planner.db');
      const memoryDb = path.join(tmpDir, 'memory.db');
      const dbUrl = `file:${plannerDb}`;
      execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
        cwd: SERVER_ROOT,
        env: { ...process.env, DATABASE_URL: dbUrl },
        shell: true,
        stdio: 'pipe'
      });
      prisma = createPrismaClient(dbUrl);
      memoryStore = new SqliteMemoryStore({ dbPath: memoryDb });
      await memoryStore.init();

      piperReceivedTexts.length = 0;
      pyServer = http.createServer();
      pyWss = new WebSocketServer({ server: pyServer, path: '/ws/voice' });
      pyWss.on('connection', ws => {
        ws.on('message', raw => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'config') {
            ws.send(JSON.stringify({ type: 'config_ack', config: msg }));
          } else if (msg.type === 'tts_synthesize') {
            piperReceivedTexts.push(msg.text);
            ws.send(JSON.stringify({ type: 'tts_done', requestId: msg.requestId, interrupted: false }));
          }
        });
      });
      await new Promise(r => pyServer.listen(0, '127.0.0.1', r));
      prevVoiceUrl = config.voiceServiceUrl;
      config.voiceServiceUrl = `http://127.0.0.1:${pyServer.address().port}`;

      const streamedMarkdownChunks = [
        '### Skills ',
        'required\n\n**Problem-',
        'solving skills**\n- Py',
        'thon\n- SQL\n- AWS\n\n',
        'Use `npm install` or visit [Goo',
        'gle](https://www.google.com/search?q=docs).\n\n',
        '```js\nconsole.log(1);\n```\n\n',
        '| Tool | Status |\n|---|---|\n| Piper | Ready |\n'
      ];
      const fullMarkdown = streamedMarkdownChunks.join('');

      nodeServer = http.createServer();
      voiceGateway = attachVoiceGateway({
        httpServer: nodeServer,
        memoryStore,
        autonomousDeps: { prisma },
        chatExecutor: async ({ onToken, sessionId }) => {
          for (const ch of streamedMarkdownChunks) {
            onToken?.(ch);
          }
          return { reply: fullMarkdown, model: 'test-stream', sessionId };
        }
      });
      await new Promise(r => nodeServer.listen(0, '127.0.0.1', r));
    });

    afterEach(async () => {
      config.voiceServiceUrl = prevVoiceUrl;
      await voiceGateway?.close();
      await new Promise(r => nodeServer.close(r));
      await new Promise(r => pyWss.close(() => pyServer.close(r)));
      await prisma?.$disconnect();
      await memoryStore?.close();
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('sends clean natural speech to Piper while preserving raw Markdown for UI display', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${nodeServer.address().port}/ws/voice`);
      await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });

      const donePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for tts_end')), 10000);
        const uiEvents = [];
        ws.on('message', raw => {
          const pkt = JSON.parse(raw.toString());
          uiEvents.push(pkt);
          if (pkt.type === 'tts_end') {
            clearTimeout(timer);
            resolve(uiEvents);
          }
        });
      });

      ws.send(JSON.stringify({
        type: 'text_input',
        message: 'Tell me the required skills and setup',
        speakReply: true
      }));

      const events = await donePromise;
      ws.close();

      // Display UI keeps raw Markdown intact
      const assistantMsg = events.find(e => e.type === 'assistant_message');
      expect(assistantMsg?.text).toContain('### Skills required');
      expect(assistantMsg?.text).toContain('**Problem-solving skills**');
      expect(assistantMsg?.text).toContain('```js');
      expect(assistantMsg?.text).toContain('| Tool | Status |');

      // Piper TTS receives strictly sanitized conversational speech
      expect(piperReceivedTexts.length).toBeGreaterThan(0);
      const spokenAll = piperReceivedTexts.join(' ');
      for (const spokenChunk of piperReceivedTexts) {
        expect(spokenChunk).not.toMatch(/(\*\*|###|`|```|\||https?:\/\/|\[|\])/);
      }
      expect(spokenAll).toContain('Skills required include Problem-solving skills, Python, SQL, and AWS.');
      expect(spokenAll).toContain('Use npm install or visit Google.');
      expect(spokenAll).toContain('code snippet on screen');
      expect(spokenAll).toContain('Tool is Piper, Status is Ready.');
    });
  });
});
