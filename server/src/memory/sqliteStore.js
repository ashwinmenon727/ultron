import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import {
  MemoryStore,
  PROFILE_CATEGORIES,
  MEMORY_CATEGORIES,
  isValidProfileCategory
} from './storeInterface.js';
import {
  normalizeText,
  tokenizeKeywords,
  areNearDuplicateMemories,
  hasPersonalQueryCue,
  scoreTextRelevance,
  escapeSqlLike
} from './textUtils.js';

export class MemoryError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = 'MemoryError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mapProfileRow(row) {
  if (!row) return null;
  return {
    category: row.category,
    data: JSON.parse(row.data_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapSessionRow(row) {
  if (!row) return null;
  const mapped = {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (typeof row.message_count === 'number') {
    mapped.messageCount = row.message_count;
  }
  if (row.last_message !== undefined) {
    mapped.lastMessage = row.last_message || null;
  }
  return mapped;
}

function mapMessageRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    model: row.model || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapMemoryRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    category: row.category,
    content: row.content,
    sourceSessionId: row.source_session_id || null,
    importance: row.importance,
    metadata: JSON.parse(row.metadata_json || '{}'),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class SqliteMemoryStore extends MemoryStore {
  constructor({ dbPath }) {
    super();
    this.dbPath = dbPath;
    this.db = null;
  }

  _requireDb() {
    if (!this.db) {
      throw new Error('Memory store has not been initialized. Call init() first.');
    }
    return this.db;
  }

  _runInTransaction(fn) {
    const db = this._requireDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction was already aborted
      }
      throw error;
    }
  }

  async init() {
    if (this.db) return;

    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS profile_sections (
        category TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversation_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversation_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
        content TEXT NOT NULL,
        model TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES conversation_sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session_created
        ON conversation_messages(session_id, created_at);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        normalized_content TEXT NOT NULL UNIQUE,
        source_session_id TEXT,
        importance INTEGER NOT NULL DEFAULT 1,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_category_updated
        ON memories(category, updated_at DESC);
    `);
  }

  async close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  // ---- Personal Profile Memory ----

  async getProfile() {
    const db = this._requireDb();
    const rows = db.prepare('SELECT * FROM profile_sections').all();
    const byCategory = Object.fromEntries(PROFILE_CATEGORIES.map(cat => [cat, null]));

    for (const row of rows) {
      if (isValidProfileCategory(row.category)) {
        byCategory[row.category] = mapProfileRow(row);
      }
    }
    return byCategory;
  }

  async getProfileCategory(category) {
    if (!isValidProfileCategory(category)) {
      throw new MemoryError(
        400,
        'INVALID_PROFILE_CATEGORY',
        `Invalid profile category "${category}". Expected one of: ${PROFILE_CATEGORIES.join(', ')}.`
      );
    }
    const db = this._requireDb();
    const row = db
      .prepare('SELECT * FROM profile_sections WHERE category = ?')
      .get(category);
    return mapProfileRow(row);
  }

  async setProfileCategory(category, data) {
    if (!isValidProfileCategory(category)) {
      throw new MemoryError(
        400,
        'INVALID_PROFILE_CATEGORY',
        `Invalid profile category "${category}". Expected one of: ${PROFILE_CATEGORIES.join(', ')}.`
      );
    }
    if (data === undefined || data === null || (typeof data !== 'object')) {
      throw new MemoryError(
        400,
        'INVALID_PROFILE_DATA',
        'Profile category data must be a JSON object or array.'
      );
    }

    const db = this._requireDb();
    const now = new Date().toISOString();
    const existing = db
      .prepare('SELECT created_at FROM profile_sections WHERE category = ?')
      .get(category);
    const createdAt = existing ? existing.created_at : now;

    db.prepare(`
      INSERT INTO profile_sections (category, data_json, created_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(category) DO UPDATE SET
        data_json = excluded.data_json,
        updated_at = excluded.updated_at
    `).run(category, JSON.stringify(data), createdAt, now);

    return this.getProfileCategory(category);
  }

  async patchProfileCategory(category, patch) {
    if (!isValidProfileCategory(category)) {
      throw new MemoryError(
        400,
        'INVALID_PROFILE_CATEGORY',
        `Invalid profile category "${category}". Expected one of: ${PROFILE_CATEGORIES.join(', ')}.`
      );
    }
    if (!isPlainObject(patch)) {
      throw new MemoryError(
        400,
        'INVALID_PROFILE_PATCH',
        'PATCH requires a JSON object of fields to merge.'
      );
    }

    const existing = await this.getProfileCategory(category);
    if (!existing) {
      return this.setProfileCategory(category, patch);
    }
    if (!isPlainObject(existing.data)) {
      throw new MemoryError(
        400,
        'PROFILE_CATEGORY_NOT_OBJECT',
        `Profile category "${category}" stores a list; use PUT to replace it.`
      );
    }

    return this.setProfileCategory(category, { ...existing.data, ...patch });
  }

  async deleteProfileCategory(category) {
    if (!isValidProfileCategory(category)) {
      throw new MemoryError(
        400,
        'INVALID_PROFILE_CATEGORY',
        `Invalid profile category "${category}". Expected one of: ${PROFILE_CATEGORIES.join(', ')}.`
      );
    }
    const db = this._requireDb();
    const result = db
      .prepare('DELETE FROM profile_sections WHERE category = ?')
      .run(category);
    return result.changes > 0;
  }

  // ---- Conversation Memory ----

  async createSession({ id, title } = {}) {
    const db = this._requireDb();
    const sessionId = (typeof id === 'string' && id.trim()) ? id.trim() : randomUUID();
    const sessionTitle = (typeof title === 'string' && title.trim())
      ? title.trim().slice(0, 120)
      : 'New Conversation';
    const now = new Date().toISOString();

    const existing = db
      .prepare('SELECT id FROM conversation_sessions WHERE id = ?')
      .get(sessionId);
    if (existing) {
      throw new MemoryError(409, 'SESSION_EXISTS', `Session "${sessionId}" already exists.`);
    }

    db.prepare(`
      INSERT INTO conversation_sessions (id, title, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `).run(sessionId, sessionTitle, now, now);

    return {
      id: sessionId,
      title: sessionTitle,
      createdAt: now,
      updatedAt: now
    };
  }

  async ensureSession(sessionId, title = 'Command Center') {
    const db = this._requireDb();
    const row = db
      .prepare('SELECT * FROM conversation_sessions WHERE id = ?')
      .get(sessionId);
    if (row) return mapSessionRow(row);
    return this.createSession({ id: sessionId, title });
  }

  async listSessions({ limit = 50, offset = 0 } = {}) {
    const db = this._requireDb();
    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    const safeOffset = Math.max(0, Number(offset) || 0);

    const rows = db.prepare(`
      SELECT
        s.*,
        (SELECT COUNT(*) FROM conversation_messages m WHERE m.session_id = s.id) AS message_count,
        (SELECT m.content FROM conversation_messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message
      FROM conversation_sessions s
      ORDER BY s.updated_at DESC, s.rowid DESC
      LIMIT ? OFFSET ?
    `).all(safeLimit, safeOffset);

    return rows.map(mapSessionRow);
  }

  async getSession(sessionId) {
    const db = this._requireDb();
    const sessionRow = db
      .prepare('SELECT * FROM conversation_sessions WHERE id = ?')
      .get(sessionId);
    if (!sessionRow) return null;

    const messageRows = db.prepare(`
      SELECT * FROM conversation_messages
      WHERE session_id = ?
      ORDER BY created_at ASC, rowid ASC
    `).all(sessionId);

    return {
      ...mapSessionRow(sessionRow),
      messages: messageRows.map(mapMessageRow)
    };
  }

  async appendMessage({ sessionId, role, content, model = null }) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new MemoryError(400, 'INVALID_SESSION_ID', 'sessionId is required.');
    }
    if (!['user', 'assistant', 'system'].includes(role)) {
      throw new MemoryError(400, 'INVALID_ROLE', 'Message role must be user, assistant, or system.');
    }
    if (typeof content !== 'string' || !content.trim()) {
      throw new MemoryError(400, 'INVALID_MESSAGE_CONTENT', 'Message content must be a non-empty string.');
    }

    return this._runInTransaction(db => {
      const session = db
        .prepare('SELECT id FROM conversation_sessions WHERE id = ?')
        .get(sessionId);
      if (!session) {
        throw new MemoryError(404, 'SESSION_NOT_FOUND', `Conversation session "${sessionId}" not found.`);
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      const cleanContent = content.trim();

      db.prepare(`
        INSERT INTO conversation_messages (id, session_id, role, content, model, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, sessionId, role, cleanContent, model, now, now);

      db.prepare(`
        UPDATE conversation_sessions SET updated_at = ? WHERE id = ?
      `).run(now, sessionId);

      return {
        id,
        sessionId,
        role,
        content: cleanContent,
        model: model || null,
        createdAt: now,
        updatedAt: now
      };
    });
  }

  async searchConversations(query, { sessionId = null, excludeSessionId = null, limit = 10 } = {}) {
    const db = this._requireDb();
    const rawQuery = String(query || '').trim();
    if (!rawQuery) return [];

    const safeLimit = Math.min(Math.max(1, Number(limit) || 10), 50);
    const keywords = tokenizeKeywords(rawQuery);
    const terms = keywords.length > 0 ? keywords : [rawQuery.toLowerCase()];

    const conditions = [];
    const params = [];

    if (sessionId) {
      conditions.push('m.session_id = ?');
      params.push(sessionId);
    }
    if (excludeSessionId) {
      conditions.push('m.session_id != ?');
      params.push(excludeSessionId);
    }

    const termConditions = terms.map(() => "LOWER(m.content) LIKE ? ESCAPE '\\'");
    conditions.push(`(${termConditions.join(' OR ')})`);
    for (const term of terms) {
      params.push(`%${escapeSqlLike(term)}%`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = db.prepare(`
      SELECT m.*, s.title AS session_title
      FROM conversation_messages m
      JOIN conversation_sessions s ON s.id = m.session_id
      ${whereClause}
      ORDER BY m.created_at DESC, m.rowid DESC
      LIMIT 100
    `).all(...params);

    const scored = rows
      .map(row => ({
        ...mapMessageRow(row),
        sessionTitle: row.session_title,
        score: scoreTextRelevance(rawQuery, row.content)
      }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.createdAt.localeCompare(a.createdAt);
      });

    return scored.slice(0, safeLimit);
  }

  async deleteSession(sessionId) {
    const db = this._requireDb();
    const result = db
      .prepare('DELETE FROM conversation_sessions WHERE id = ?')
      .run(sessionId);
    return result.changes > 0;
  }

  // ---- Long-Term Memory ----

  async addMemory({
    content,
    category = 'fact',
    sourceSessionId = null,
    importance = 1,
    metadata = {}
  }) {
    if (typeof content !== 'string' || !content.trim()) {
      throw new MemoryError(400, 'INVALID_MEMORY_CONTENT', 'Memory content must be a non-empty string.');
    }

    const cleanCategory = typeof category === 'string' && MEMORY_CATEGORIES.includes(category)
      ? category
      : null;
    if (!cleanCategory) {
      throw new MemoryError(
        400,
        'INVALID_MEMORY_CATEGORY',
        `Invalid memory category "${category}". Expected one of: ${MEMORY_CATEGORIES.join(', ')}.`
      );
    }

    const cleanImportance = Number.isFinite(Number(importance))
      ? Math.min(Math.max(1, Math.round(Number(importance))), 5)
      : 1;
    const cleanMetadata = isPlainObject(metadata) ? metadata : {};
    const cleanContent = content.trim();
    const normalizedContent = normalizeText(cleanContent);

    return this._runInTransaction(db => {
      const exactMatch = db
        .prepare('SELECT * FROM memories WHERE normalized_content = ?')
        .get(normalizedContent);
      if (exactMatch) {
        return {
          created: false,
          duplicate: true,
          memory: mapMemoryRow(exactMatch)
        };
      }

      const existingRows = db.prepare('SELECT * FROM memories').all();
      for (const row of existingRows) {
        if (areNearDuplicateMemories(cleanContent, row.content)) {
          return {
            created: false,
            duplicate: true,
            memory: mapMemoryRow(row)
          };
        }
      }

      const id = randomUUID();
      const now = new Date().toISOString();

      db.prepare(`
        INSERT INTO memories (
          id, category, content, normalized_content,
          source_session_id, importance, metadata_json, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        cleanCategory,
        cleanContent,
        normalizedContent,
        sourceSessionId || null,
        cleanImportance,
        JSON.stringify(cleanMetadata),
        now,
        now
      );

      const inserted = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
      return {
        created: true,
        duplicate: false,
        memory: mapMemoryRow(inserted)
      };
    });
  }

  async listMemories({ category = null, query = null, limit = 100, offset = 0 } = {}) {
    const db = this._requireDb();
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 500);
    const safeOffset = Math.max(0, Number(offset) || 0);

    const conditions = [];
    const params = [];

    if (category) {
      if (!MEMORY_CATEGORIES.includes(category)) {
        throw new MemoryError(
          400,
          'INVALID_MEMORY_CATEGORY',
          `Invalid memory category "${category}".`
        );
      }
      conditions.push('category = ?');
      params.push(category);
    }

    if (typeof query === 'string' && query.trim()) {
      conditions.push("LOWER(content) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeSqlLike(query.trim().toLowerCase())}%`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT * FROM memories
      ${whereClause}
      ORDER BY updated_at DESC, rowid DESC
      LIMIT ? OFFSET ?
    `).all(...params, safeLimit, safeOffset);

    return rows.map(mapMemoryRow);
  }

  async getMemory(id) {
    const db = this._requireDb();
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    return mapMemoryRow(row);
  }

  async updateMemory(id, updates = {}) {
    const db = this._requireDb();
    const existingRow = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    if (!existingRow) return null;

    let nextContent = existingRow.content;
    let nextNormalized = existingRow.normalized_content;

    if (updates.content !== undefined) {
      if (typeof updates.content !== 'string' || !updates.content.trim()) {
        throw new MemoryError(400, 'INVALID_MEMORY_CONTENT', 'Memory content must be a non-empty string.');
      }
      nextContent = updates.content.trim();
      nextNormalized = normalizeText(nextContent);

      const otherRows = db.prepare('SELECT * FROM memories WHERE id != ?').all(id);
      for (const row of otherRows) {
        if (row.normalized_content === nextNormalized || areNearDuplicateMemories(nextContent, row.content)) {
          return {
            updated: false,
            duplicate: true,
            existing: mapMemoryRow(row)
          };
        }
      }
    }

    let nextCategory = existingRow.category;
    if (updates.category !== undefined) {
      if (typeof updates.category !== 'string' || !MEMORY_CATEGORIES.includes(updates.category)) {
        throw new MemoryError(
          400,
          'INVALID_MEMORY_CATEGORY',
          `Invalid memory category "${updates.category}".`
        );
      }
      nextCategory = updates.category;
    }

    let nextImportance = existingRow.importance;
    if (updates.importance !== undefined) {
      const parsed = Number(updates.importance);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 5) {
        throw new MemoryError(400, 'INVALID_IMPORTANCE', 'Importance must be an integer between 1 and 5.');
      }
      nextImportance = Math.round(parsed);
    }

    let nextMetadataJson = existingRow.metadata_json;
    if (updates.metadata !== undefined) {
      if (!isPlainObject(updates.metadata)) {
        throw new MemoryError(400, 'INVALID_METADATA', 'Metadata must be a JSON object.');
      }
      nextMetadataJson = JSON.stringify(updates.metadata);
    }

    const now = new Date().toISOString();
    db.prepare(`
      UPDATE memories
      SET category = ?, content = ?, normalized_content = ?, importance = ?, metadata_json = ?, updated_at = ?
      WHERE id = ?
    `).run(nextCategory, nextContent, nextNormalized, nextImportance, nextMetadataJson, now, id);

    const updated = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    return {
      updated: true,
      duplicate: false,
      memory: mapMemoryRow(updated)
    };
  }

  async deleteMemory(id) {
    const db = this._requireDb();
    const result = db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    return result.changes > 0;
  }

  async searchMemories(query, { limit = 8, category = null } = {}) {
    const db = this._requireDb();
    const safeLimit = Math.min(Math.max(1, Number(limit) || 8), 50);

    const rows = category
      ? db.prepare('SELECT * FROM memories WHERE category = ? ORDER BY updated_at DESC').all(category)
      : db.prepare('SELECT * FROM memories ORDER BY updated_at DESC').all();

    const personalCue = hasPersonalQueryCue(query);

    const scored = rows
      .map(row => {
        const mapped = mapMemoryRow(row);
        const lexicalScore = scoreTextRelevance(query, `${mapped.category} ${mapped.content}`);
        const importanceBoost = (mapped.importance - 1) * 0.05;
        const cueFallback = personalCue ? 0.15 : 0;
        const totalScore = lexicalScore > 0
          ? lexicalScore + importanceBoost
          : cueFallback + (personalCue ? importanceBoost : 0);

        return {
          ...mapped,
          score: totalScore
        };
      })
      .filter(item => item.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.updatedAt.localeCompare(a.updatedAt);
      });

    return scored.slice(0, safeLimit);
  }

  // ---- Unified Context Retrieval ----

  async retrieveContext(query, { currentSessionId = null, memoryLimit = 8, conversationLimit = 5 } = {}) {
    const profile = await this.getProfile();
    const populatedProfile = {};
    for (const category of PROFILE_CATEGORIES) {
      if (profile[category]) {
        populatedProfile[category] = profile[category];
      }
    }

    const memories = await this.searchMemories(query, { limit: memoryLimit });
    const conversations = await this.searchConversations(query, {
      excludeSessionId: currentSessionId,
      limit: conversationLimit
    });

    return {
      profile: populatedProfile,
      memories,
      conversations
    };
  }

  // ---- Backup, Restore & Privacy Clear ----

  async exportBackup() {
    const db = this._requireDb();
    return this._runInTransaction(() => {
      const profileRows = db.prepare('SELECT * FROM profile_sections ORDER BY category ASC').all();
      const sessionRows = db.prepare('SELECT * FROM conversation_sessions ORDER BY created_at ASC').all();
      const messageRows = db.prepare('SELECT * FROM conversation_messages ORDER BY created_at ASC, rowid ASC').all();
      const memoryRows = db.prepare('SELECT * FROM memories ORDER BY created_at ASC, rowid ASC').all();

      return {
        version: 1,
        exportedAt: new Date().toISOString(),
        profile: profileRows.map(mapProfileRow),
        sessions: sessionRows.map(mapSessionRow),
        messages: messageRows.map(mapMessageRow),
        memories: memoryRows.map(mapMemoryRow)
      };
    });
  }

  async restoreBackup(snapshot, { mode = 'replace' } = {}) {
    if (!isPlainObject(snapshot) || snapshot.version !== 1) {
      throw new MemoryError(400, 'INVALID_BACKUP_FORMAT', 'Backup snapshot must be a version 1 JSON object.');
    }
    if (mode !== 'replace' && mode !== 'merge') {
      throw new MemoryError(400, 'INVALID_RESTORE_MODE', 'Restore mode must be "replace" or "merge".');
    }

    const profileItems = Array.isArray(snapshot.profile) ? snapshot.profile : [];
    const sessionItems = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
    const messageItems = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const memoryItems = Array.isArray(snapshot.memories) ? snapshot.memories : [];

    return this._runInTransaction(db => {
      if (mode === 'replace') {
        db.exec(`
          DELETE FROM conversation_messages;
          DELETE FROM conversation_sessions;
          DELETE FROM memories;
          DELETE FROM profile_sections;
        `);
      }

      const counts = { profile: 0, sessions: 0, messages: 0, memories: 0 };
      const now = new Date().toISOString();

      const upsertProfile = db.prepare(`
        INSERT INTO profile_sections (category, data_json, created_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(category) DO UPDATE SET
          data_json = excluded.data_json,
          updated_at = excluded.updated_at
      `);

      for (const item of profileItems) {
        if (!item || !isValidProfileCategory(item.category) || item.data === undefined) continue;
        upsertProfile.run(
          item.category,
          JSON.stringify(item.data),
          item.createdAt || now,
          item.updatedAt || now
        );
        counts.profile += 1;
      }

      const insertSession = db.prepare(`
        INSERT OR IGNORE INTO conversation_sessions (id, title, created_at, updated_at)
        VALUES (?, ?, ?, ?)
      `);

      for (const session of sessionItems) {
        if (!session?.id || typeof session.title !== 'string') continue;
        const res = insertSession.run(
          session.id,
          session.title,
          session.createdAt || now,
          session.updatedAt || now
        );
        counts.sessions += res.changes;
      }

      const insertMessage = db.prepare(`
        INSERT OR IGNORE INTO conversation_messages (id, session_id, role, content, model, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      for (const msg of messageItems) {
        if (!msg?.id || !msg?.sessionId || !msg?.role || typeof msg?.content !== 'string') continue;
        const res = insertMessage.run(
          msg.id,
          msg.sessionId,
          msg.role,
          msg.content,
          msg.model || null,
          msg.createdAt || now,
          msg.updatedAt || now
        );
        counts.messages += res.changes;
      }

      const insertMemory = db.prepare(`
        INSERT OR IGNORE INTO memories (
          id, category, content, normalized_content,
          source_session_id, importance, metadata_json, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const mem of memoryItems) {
        if (!mem?.id || typeof mem?.content !== 'string' || !mem.content.trim()) continue;
        const cleanCategory = MEMORY_CATEGORIES.includes(mem.category) ? mem.category : 'fact';
        const res = insertMemory.run(
          mem.id,
          cleanCategory,
          mem.content.trim(),
          normalizeText(mem.content),
          mem.sourceSessionId || null,
          Number.isFinite(Number(mem.importance)) ? Math.min(Math.max(1, Math.round(Number(mem.importance))), 5) : 1,
          JSON.stringify(isPlainObject(mem.metadata) ? mem.metadata : {}),
          mem.createdAt || now,
          mem.updatedAt || now
        );
        counts.memories += res.changes;
      }

      return { mode, restored: counts };
    });
  }

  async backupToFile(destinationPath) {
    if (typeof destinationPath !== 'string' || !destinationPath.trim()) {
      throw new MemoryError(400, 'INVALID_BACKUP_PATH', 'Destination backup path is required.');
    }
    const db = this._requireDb();
    const resolved = path.resolve(destinationPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    await backup(db, resolved);
    return { path: resolved, backedUpAt: new Date().toISOString() };
  }

  async restoreFromFile(sourcePath) {
    if (typeof sourcePath !== 'string' || !sourcePath.trim()) {
      throw new MemoryError(400, 'INVALID_RESTORE_PATH', 'Source backup path is required.');
    }
    const resolved = path.resolve(sourcePath);
    if (!fs.existsSync(resolved)) {
      throw new MemoryError(404, 'BACKUP_FILE_NOT_FOUND', `Backup file not found: ${resolved}`);
    }

    const sourceDb = new DatabaseSync(resolved, { readOnly: true });
    try {
      const profileRows = sourceDb.prepare('SELECT * FROM profile_sections ORDER BY category ASC').all();
      const sessionRows = sourceDb.prepare('SELECT * FROM conversation_sessions ORDER BY created_at ASC').all();
      const messageRows = sourceDb.prepare('SELECT * FROM conversation_messages ORDER BY created_at ASC, rowid ASC').all();
      const memoryRows = sourceDb.prepare('SELECT * FROM memories ORDER BY created_at ASC, rowid ASC').all();

      return await this.restoreBackup(
        {
          version: 1,
          exportedAt: new Date().toISOString(),
          profile: profileRows.map(mapProfileRow),
          sessions: sessionRows.map(mapSessionRow),
          messages: messageRows.map(mapMessageRow),
          memories: memoryRows.map(mapMemoryRow)
        },
        { mode: 'replace' }
      );
    } finally {
      sourceDb.close();
    }
  }

  async clearAll() {
    this._runInTransaction(db => {
      db.exec(`
        DELETE FROM conversation_messages;
        DELETE FROM conversation_sessions;
        DELETE FROM memories;
        DELETE FROM profile_sections;
      `);
    });
    return { cleared: true };
  }
}
