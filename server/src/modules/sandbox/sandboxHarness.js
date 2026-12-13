/**
 * Self-contained scoped capability context written into isolated module staging directories
 * so Docker containers and node --permission runners never mount ULTRON's host codebase.
 */
export const SANDBOX_CONTEXT_SOURCE = `import fs from 'node:fs/promises';
import path from 'node:path';

export function createSandboxContext({ moduleId, config = {}, grantedPermissions = [], dataDir = '/sandbox/data' } = {}) {
  const granted = new Set(grantedPermissions);

  function deny(permission, msg) {
    const err = new Error(msg);
    err.code = 'PERMISSION_DENIED';
    err.permission = permission;
    throw err;
  }

  function requirePerm(permission, action) {
    if (!granted.has(permission)) {
      deny(permission, \`Permission "\${permission}" denied for \${action}\`);
    }
  }

  function confine(relPath) {
    if (typeof relPath !== 'string' || !relPath.trim() || path.isAbsolute(relPath)) {
      deny('fs:scope', 'Invalid relative path');
    }
    const root = path.resolve(dataDir);
    const target = path.resolve(root, relPath);
    if (target !== root && !target.startsWith(root + path.sep)) {
      deny('fs:scope', 'Path escapes isolated data directory');
    }
    return target;
  }

  return {
    moduleId: moduleId || 'sandbox-module',
    config: Object.freeze({ ...config }),
    grantedPermissions: [...granted],
    storage: {
      async readFile(rel) {
        requirePerm('fs:read:module-data', 'storage.readFile');
        return fs.readFile(confine(rel), 'utf8');
      },
      async writeFile(rel, content) {
        requirePerm('fs:write:module-data', 'storage.writeFile');
        const target = confine(rel);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, String(content), 'utf8');
        return { written: true, path: rel };
      },
      async listFiles() {
        requirePerm('fs:read:module-data', 'storage.listFiles');
        await fs.mkdir(dataDir, { recursive: true });
        return fs.readdir(dataDir);
      }
    },
    net: {
      async fetch(url) {
        const parsed = new URL(url);
        const perm = \`net:http:\${parsed.hostname}\`;
        requirePerm(perm, \`net.fetch(\${parsed.hostname})\`);
        throw new Error('Network disabled in isolated test sandbox');
      }
    },
    memory: {
      async getProfileSummary() {
        requirePerm('memory:read', 'memory.getProfileSummary');
        return { skills: ['JavaScript', 'React'], job_preferences: { locations: ['Bangalore'] } };
      }
    },
    events: {
      emit(message) {
        requirePerm('events:emit', 'events.emit');
        return { emitted: true, message };
      }
    }
  };
}
`;
