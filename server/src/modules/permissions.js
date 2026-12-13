import fs from 'node:fs/promises';
import path from 'node:path';
import { ModuleError } from './schemas.js';

export class PermissionDeniedError extends ModuleError {
  constructor(permission, message) {
    super(403, 'PERMISSION_DENIED', message, { permission });
    this.name = 'PermissionDeniedError';
    this.permission = permission;
  }
}

export function describePermission(permission) {
  if (permission === 'fs:read:module-data') {
    return "Read files inside this module's isolated data folder only";
  }
  if (permission === 'fs:write:module-data') {
    return "Write files inside this module's isolated data folder only";
  }
  if (permission === 'fs:read:workspace-reports') {
    return 'Read generated report files inside the scoped workspace reports folder';
  }
  if (permission === 'fs:write:workspace-reports') {
    return 'Write generated report files inside the scoped workspace reports folder';
  }
  if (permission === 'memory:read') {
    return 'Read non-sensitive user profile and career preferences from ULTRON memory';
  }
  if (permission === 'events:emit') {
    return 'Emit activity notifications to the ULTRON dashboard';
  }
  if (permission === 'schedule:run') {
    return 'Run periodic background checks on its configured schedule';
  }
  if (permission === 'system:status') {
    return 'Inspect non-sensitive ULTRON runtime health metadata';
  }
  if (permission.startsWith('net:http:')) {
    const host = permission.slice('net:http:'.length);
    return `Make outbound HTTP(S) requests ONLY to host "${host}"`;
  }
  return `Access capability "${permission}"`;
}

export function translatePermissionsToPlainLanguage(permissions = []) {
  return permissions.map(permission => ({
    permission,
    description: describePermission(permission)
  }));
}

function resolveConfinedPath(rootDir, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw new PermissionDeniedError('fs:scope', 'File path must be a non-empty relative path.');
  }
  if (path.isAbsolute(relativePath)) {
    throw new PermissionDeniedError('fs:scope', `Absolute host paths are forbidden: "${relativePath}".`);
  }

  const normalizedRoot = path.resolve(rootDir);
  const resolved = path.resolve(normalizedRoot, relativePath);
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    throw new PermissionDeniedError(
      'fs:scope',
      `Path "${relativePath}" escapes the module's isolated data directory.`
    );
  }
  return resolved;
}

/**
 * Runtime deny-by-default capability guard injected into modules.
 * Modules never receive raw Node fs, env, or global fetch; every call checks
 * granted permissions and logs denials/blocks to ModuleAuditLog.
 */
export function createScopedRuntimeContext({
  moduleId,
  config = {},
  grantedPermissions = [],
  moduleDataDir,
  memoryStore = null,
  onAudit = null,
  onEvent = null,
  fetchImpl = globalThis.fetch
}) {
  const grantedSet = new Set(grantedPermissions);

  function blockAndThrow(permission, reason) {
    if (onAudit) {
      void onAudit(moduleId, 'PERMISSION_BLOCKED', reason, { permission });
    }
    throw new PermissionDeniedError(permission, reason);
  }

  function requireGranted(permission, actionLabel) {
    if (!grantedSet.has(permission)) {
      blockAndThrow(
        permission,
        `Module "${moduleId}" blocked from ${actionLabel}: permission "${permission}" is not granted.`
      );
    }
  }

  const frozenConfig = Object.freeze({ ...config });

  return {
    moduleId,
    config: frozenConfig,
    grantedPermissions: [...grantedSet],

    storage: {
      async readFile(relPath) {
        requireGranted('fs:read:module-data', `reading "${relPath}"`);
        let target;
        try {
          target = resolveConfinedPath(moduleDataDir, relPath);
        } catch (err) {
          blockAndThrow('fs:read:module-data', err.message);
        }
        await fs.mkdir(moduleDataDir, { recursive: true });
        return fs.readFile(target, 'utf8');
      },

      async writeFile(relPath, content) {
        requireGranted('fs:write:module-data', `writing "${relPath}"`);
        let target;
        try {
          target = resolveConfinedPath(moduleDataDir, relPath);
        } catch (err) {
          blockAndThrow('fs:write:module-data', err.message);
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, String(content), 'utf8');
        return { written: true, path: relPath };
      },

      async listFiles() {
        requireGranted('fs:read:module-data', 'listing isolated module files');
        await fs.mkdir(moduleDataDir, { recursive: true });
        return fs.readdir(moduleDataDir);
      }
    },

    net: {
      async fetch(url, init = {}) {
        let parsed;
        try {
          parsed = new URL(url);
        } catch {
          blockAndThrow('net:http', `Invalid URL "${url}".`);
        }

        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          blockAndThrow('net:http', `Protocol "${parsed.protocol}" is forbidden.`);
        }

        const requiredPermission = `net:http:${parsed.hostname}`;
        requireGranted(requiredPermission, `connecting to host "${parsed.hostname}"`);
        return fetchImpl(parsed.toString(), init);
      }
    },

    memory: {
      async getProfileSummary() {
        requireGranted('memory:read', 'reading user profile preferences');
        if (!memoryStore) return {};
        const profile = await memoryStore.getProfile();
        return {
          skills: profile.skills?.data || null,
          career_goals: profile.career_goals?.data || null,
          job_preferences: profile.job_preferences?.data || null
        };
      }
    },

    events: {
      emit(message) {
        requireGranted('events:emit', 'emitting dashboard events');
        onEvent?.('module', `[${moduleId}] ${String(message).slice(0, 140)}`);
        return { emitted: true };
      }
    }
  };
}
