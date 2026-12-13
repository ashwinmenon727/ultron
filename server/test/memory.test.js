import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { SqliteMemoryStore, MemoryError } from '../src/memory/sqliteStore.js';
import { PROFILE_CATEGORIES } from '../src/memory/storeInterface.js';
import { captureMemoriesFromTurn } from '../src/memory/extractor.js';
import { buildSystemPromptWithMemory } from '../src/memory/contextBuilder.js';
import { createApp } from '../src/app.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-memory-test-'));
}

test('personal profile categories are independently readable, editable, and timestamped', async () => {
  const dir = createTempDir();
  const dbPath = path.join(dir, 'memory.db');
  const store = new SqliteMemoryStore({ dbPath });
  await store.init();

  try {
    const emptyProfile = await store.getProfile();
    assert.deepEqual(Object.keys(emptyProfile), PROFILE_CATEGORIES);
    for (const cat of PROFILE_CATEGORIES) {
      assert.equal(emptyProfile[cat], null);
    }

    const created = await store.setProfileCategory('profile', {
      name: 'Ashwin Menon',
      headline: 'Backend & AI Systems Engineer'
    });
    assert.equal(created.data.name, 'Ashwin Menon');
    assert.ok(created.createdAt);
    assert.ok(created.updatedAt);

    await new Promise(resolve => setTimeout(resolve, 10));
    const patched = await store.patchProfileCategory('profile', { location: 'Bengaluru' });
    assert.equal(patched.data.name, 'Ashwin Menon');
    assert.equal(patched.data.location, 'Bengaluru');
    assert.equal(patched.createdAt, created.createdAt);
    assert.notEqual(patched.updatedAt, created.updatedAt);

    await store.setProfileCategory('skills', { languages: ['Python', 'JavaScript', 'SQL'] });
    await store.setProfileCategory('education', [{ institution: 'NIT', degree: 'B.Tech CS' }]);
    await store.setProfileCategory('internships', [{ company: 'Acme Labs', role: 'SWE Intern' }]);
    await store.setProfileCategory('projects', [{ name: 'ULTRON', stack: ['Node.js', 'SQLite', 'Ollama'] }]);
    await store.setProfileCategory('career_goals', { target: 'AI Infrastructure Engineer' });
    await store.setProfileCategory('job_preferences', { workMode: 'hybrid', locations: ['Bengaluru'] });

    const skills = await store.getProfileCategory('skills');
    assert.deepEqual(skills.data.languages, ['Python', 'JavaScript', 'SQL']);

    const deleted = await store.deleteProfileCategory('internships');
    assert.equal(deleted, true);
    assert.equal(await store.getProfileCategory('internships'), null);
    assert.ok(await store.getProfileCategory('projects'));

    await assert.rejects(
      () => store.getProfileCategory('nonexistent_category'),
      err => err instanceof MemoryError && err.statusCode === 400
    );
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persists across store close and reopen and separates sessions cleanly', async () => {
  const dir = createTempDir();
  const dbPath = path.join(dir, 'persistent.db');

  // Session 1: store profile, conversation, and extracted memories, then close
  const store1 = new SqliteMemoryStore({ dbPath });
  await store1.init();
  await store1.setProfileCategory('projects', [{ name: 'Atlas RAG', description: 'Local document search' }]);
  const s1 = await store1.createSession({ id: 'session-1', title: 'Initial Briefing' });
  await store1.appendMessage({
    sessionId: s1.id,
    role: 'user',
    content: 'Remember that my favorite testing framework is Pytest and I prefer concise bullet points.'
  });
  await store1.appendMessage({
    sessionId: s1.id,
    role: 'assistant',
    content: 'Noted. I will keep your preference for Pytest and concise bullet points in mind.',
    model: 'qwen3:4b'
  });

  const captured = await captureMemoriesFromTurn(store1, {
    message: 'Remember that my favorite testing framework is Pytest and I prefer concise bullet points.',
    sessionId: s1.id
  });
  assert.equal(captured.saved.length, 1);

  const s2 = await store1.createSession({ id: 'session-2', title: 'Unrelated Topic' });
  await store1.appendMessage({
    sessionId: s2.id,
    role: 'user',
    content: 'Let us discuss PostgreSQL indexing strategies.'
  });
  await store1.close();

  // Session 2 (new store instance simulating server restart)
  const store2 = new SqliteMemoryStore({ dbPath });
  await store2.init();
  try {
    const loadedS1 = await store2.getSession('session-1');
    const loadedS2 = await store2.getSession('session-2');
    assert.equal(loadedS1.messages.length, 2);
    assert.equal(loadedS2.messages.length, 1);
    assert.ok(!loadedS2.messages.some(m => m.content.includes('Pytest')));

    const s3 = await store2.createSession({ id: 'session-3', title: 'Follow-up Session' });
    const retrieved = await store2.retrieveContext('Which testing framework do I prefer?', {
      currentSessionId: s3.id
    });

    assert.ok(retrieved.profile.projects);
    assert.ok(retrieved.memories.some(m => m.content.includes('Pytest')));
    assert.ok(retrieved.conversations.some(c => c.sessionId === 'session-1' && c.content.includes('Pytest')));

    const prompt = buildSystemPromptWithMemory(retrieved);
    assert.ok(prompt.includes('[PERSISTENT MEMORY CONTEXT'));
    assert.ok(prompt.includes('Pytest'));
    assert.ok(prompt.includes('Atlas RAG'));

    const searchHits = await store2.searchConversations('PostgreSQL');
    assert.equal(searchHits.length, 1);
    assert.equal(searchHits[0].sessionId, 'session-2');
  } finally {
    await store2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prevents duplicate and near-duplicate memories and supports edit and delete', async () => {
  const dir = createTempDir();
  const dbPath = path.join(dir, 'dedup.db');
  const store = new SqliteMemoryStore({ dbPath });
  await store.init();

  try {
    const first = await store.addMemory({
      content: 'I prefer dark mode in code editors.',
      category: 'preference',
      importance: 3
    });
    assert.equal(first.created, true);
    assert.equal(first.duplicate, false);

    const exactDup = await store.addMemory({
      content: '  i prefer dark mode in code editors!  ',
      category: 'preference'
    });
    assert.equal(exactDup.created, false);
    assert.equal(exactDup.duplicate, true);
    assert.equal(exactDup.memory.id, first.memory.id);

    const nearDup = await store.addMemory({
      content: 'I prefer dark mode in my code editors',
      category: 'preference'
    });
    assert.equal(nearDup.created, false);
    assert.equal(nearDup.duplicate, true);

    const distinct1 = await store.addMemory({ content: 'I like Python for scripting', category: 'preference' });
    const distinct2 = await store.addMemory({ content: 'I like Rust for CLI tools', category: 'preference' });
    assert.equal(distinct1.created, true);
    assert.equal(distinct2.created, true);

    const dupOnUpdate = await store.updateMemory(distinct2.memory.id, {
      content: 'I like Python for scripting!'
    });
    assert.equal(dupOnUpdate.updated, false);
    assert.equal(dupOnUpdate.duplicate, true);

    await new Promise(resolve => setTimeout(resolve, 10));
    const updated = await store.updateMemory(distinct2.memory.id, {
      content: 'I like Rust for systems programming',
      importance: 5
    });
    assert.equal(updated.updated, true);
    assert.equal(updated.memory.importance, 5);
    assert.equal(updated.memory.createdAt, distinct2.memory.createdAt);
    assert.notEqual(updated.memory.updatedAt, distinct2.memory.updatedAt);

    assert.equal(await store.deleteMemory(first.memory.id), true);
    assert.equal(await store.getMemory(first.memory.id), null);
    assert.equal((await store.listMemories()).length, 2);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup and restore round-trips work for JSON snapshots and SQLite files', async () => {
  const dir = createTempDir();
  const dbPath = path.join(dir, 'primary.db');
  const backupFilePath = path.join(dir, 'backups', 'snapshot.db');
  const store = new SqliteMemoryStore({ dbPath });
  await store.init();

  try {
    await store.setProfileCategory('profile', { name: 'Ashwin', role: 'Engineer' });
    const session = await store.createSession({ id: 's-bak', title: 'Backup Check' });
    await store.appendMessage({ sessionId: session.id, role: 'user', content: 'Remember my laptop has an RTX 4050.' });
    const mem = await store.addMemory({ content: 'My laptop has an RTX 4050', category: 'fact', importance: 4 });

    // 1. JSON snapshot backup/restore
    const jsonBackup = await store.exportBackup();
    assert.equal(jsonBackup.version, 1);
    assert.equal(jsonBackup.profile.length, 1);
    assert.equal(jsonBackup.sessions.length, 1);
    assert.equal(jsonBackup.messages.length, 1);
    assert.equal(jsonBackup.memories.length, 1);

    // 2. Binary SQLite file backup
    await store.backupToFile(backupFilePath);
    assert.ok(fs.existsSync(backupFilePath));

    // Wipe everything
    await store.clearAll();
    assert.equal((await store.getProfile()).profile, null);
    assert.equal((await store.listSessions()).length, 0);
    assert.equal((await store.listMemories()).length, 0);

    // Restore from JSON
    const jsonRestore = await store.restoreBackup(jsonBackup, { mode: 'replace' });
    assert.equal(jsonRestore.restored.memories, 1);
    assert.equal((await store.getMemory(mem.memory.id)).content, 'My laptop has an RTX 4050');
    assert.equal((await store.getSession('s-bak')).messages.length, 1);

    // Wipe again and restore from SQLite file
    await store.clearAll();
    assert.equal((await store.listMemories()).length, 0);

    const fileRestore = await store.restoreFromFile(backupFilePath);
    assert.equal(fileRestore.restored.profile, 1);
    assert.equal(fileRestore.restored.sessions, 1);
    assert.equal(fileRestore.restored.messages, 1);
    assert.equal(fileRestore.restored.memories, 1);
    assert.equal((await store.getProfileCategory('profile')).data.name, 'Ashwin');
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memory HTTP routes expose CRUD, session deletion, backup/restore, and full wipe', async () => {
  const dir = createTempDir();
  const dbPath = path.join(dir, 'http.db');
  const store = new SqliteMemoryStore({ dbPath });
  await store.init();

  const app = createApp({ memoryStore: store });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function api(route, options = {}) {
    const res = await fetch(`${baseUrl}${route}`, options);
    return { status: res.status, body: await res.json() };
  }

  try {
    // Profile PUT / PATCH / GET
    const putProf = await api('/api/memory/profile/career_goals', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shortTerm: 'Land AI Systems role' })
    });
    assert.equal(putProf.status, 200);

    const getProf = await api('/api/memory/profile/career_goals');
    assert.equal(getProf.status, 200);
    assert.equal(getProf.body.data.shortTerm, 'Land AI Systems role');

    // Memories POST / duplicate 409 / PATCH / DELETE
    const createMem = await api('/api/memory/memories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'I use Neovim for quick edits', category: 'preference' })
    });
    assert.equal(createMem.status, 201);
    const memId = createMem.body.memory.id;

    const dupMem = await api('/api/memory/memories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'i use neovim for quick edits.', category: 'preference' })
    });
    assert.equal(dupMem.status, 409);
    assert.equal(dupMem.body.duplicate, true);

    const patchMem = await api(`/api/memory/memories/${memId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ importance: 5 })
    });
    assert.equal(patchMem.status, 200);
    assert.equal(patchMem.body.memory.importance, 5);

    // Sessions POST / GET / DELETE
    const createSess = await api('/api/memory/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API Test Session' })
    });
    assert.equal(createSess.status, 201);
    const sessId = createSess.body.session.id;

    // Backup & Wipe & Restore
    const backup = await api('/api/memory/backup');
    assert.equal(backup.status, 200);
    assert.equal(backup.body.backup.memories.length, 1);

    const wipe = await api('/api/memory', { method: 'DELETE' });
    assert.equal(wipe.status, 200);
    assert.equal((await api('/api/memory/memories')).body.memories.length, 0);

    const restore = await api('/api/memory/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup: backup.body.backup, mode: 'replace' })
    });
    assert.equal(restore.status, 200);
    assert.equal(restore.body.restored.memories, 1);

    // Delete single memory & single session
    const delMem = await api(`/api/memory/memories/${memId}`, { method: 'DELETE' });
    assert.equal(delMem.status, 200);
    const delSess = await api(`/api/memory/sessions/${sessId}`, { method: 'DELETE' });
    assert.equal(delSess.status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
