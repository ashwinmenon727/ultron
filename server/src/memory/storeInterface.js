export const PROFILE_CATEGORIES = [
  'profile',
  'skills',
  'education',
  'internships',
  'projects',
  'career_goals',
  'job_preferences'
];

export const MEMORY_CATEGORIES = [
  'profile',
  'preference',
  'skill',
  'education',
  'experience',
  'project',
  'goal',
  'fact',
  'general'
];

export function isValidProfileCategory(category) {
  return typeof category === 'string' && PROFILE_CATEGORIES.includes(category);
}

/**
 * Storage contract for ULTRON's persistent memory system.
 * Implementations (e.g. SQLite now, or a vector-search backend later)
 * must implement these methods so routes and chat orchestration remain
 * decoupled from the underlying persistence engine.
 */
export class MemoryStore {
  async init() {
    throw new Error('MemoryStore.init() must be implemented');
  }

  async close() {
    throw new Error('MemoryStore.close() must be implemented');
  }

  async getProfile() {
    throw new Error('MemoryStore.getProfile() must be implemented');
  }

  async getProfileCategory(_category) {
    throw new Error('MemoryStore.getProfileCategory() must be implemented');
  }

  async setProfileCategory(_category, _data) {
    throw new Error('MemoryStore.setProfileCategory() must be implemented');
  }

  async patchProfileCategory(_category, _patch) {
    throw new Error('MemoryStore.patchProfileCategory() must be implemented');
  }

  async deleteProfileCategory(_category) {
    throw new Error('MemoryStore.deleteProfileCategory() must be implemented');
  }

  async createSession(_options) {
    throw new Error('MemoryStore.createSession() must be implemented');
  }

  async ensureSession(_sessionId, _title) {
    throw new Error('MemoryStore.ensureSession() must be implemented');
  }

  async listSessions(_options) {
    throw new Error('MemoryStore.listSessions() must be implemented');
  }

  async getSession(_sessionId) {
    throw new Error('MemoryStore.getSession() must be implemented');
  }

  async appendMessage(_input) {
    throw new Error('MemoryStore.appendMessage() must be implemented');
  }

  async searchConversations(_query, _options) {
    throw new Error('MemoryStore.searchConversations() must be implemented');
  }

  async deleteSession(_sessionId) {
    throw new Error('MemoryStore.deleteSession() must be implemented');
  }

  async addMemory(_input) {
    throw new Error('MemoryStore.addMemory() must be implemented');
  }

  async listMemories(_options) {
    throw new Error('MemoryStore.listMemories() must be implemented');
  }

  async getMemory(_id) {
    throw new Error('MemoryStore.getMemory() must be implemented');
  }

  async updateMemory(_id, _updates) {
    throw new Error('MemoryStore.updateMemory() must be implemented');
  }

  async deleteMemory(_id) {
    throw new Error('MemoryStore.deleteMemory() must be implemented');
  }

  async searchMemories(_query, _options) {
    throw new Error('MemoryStore.searchMemories() must be implemented');
  }

  async retrieveContext(_query, _options) {
    throw new Error('MemoryStore.retrieveContext() must be implemented');
  }

  async exportBackup() {
    throw new Error('MemoryStore.exportBackup() must be implemented');
  }

  async restoreBackup(_snapshot, _options) {
    throw new Error('MemoryStore.restoreBackup() must be implemented');
  }

  async backupToFile(_destinationPath) {
    throw new Error('MemoryStore.backupToFile() must be implemented');
  }

  async restoreFromFile(_sourcePath) {
    throw new Error('MemoryStore.restoreFromFile() must be implemented');
  }

  async clearAll() {
    throw new Error('MemoryStore.clearAll() must be implemented');
  }
}
