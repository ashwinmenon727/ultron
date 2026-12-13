import { satisfiesRange } from './semver.js';
import { ModuleError } from './schemas.js';

export function validateDependencies(manifest, installedModules, { requireActive = false } = {}) {
  const byId = new Map(installedModules.map(mod => [mod.id, mod]));
  const errors = [];
  const resolved = [];

  for (const [depId, range] of Object.entries(manifest.dependencies || {})) {
    if (depId === manifest.id) {
      errors.push({ depId, reason: `Module "${manifest.id}" cannot depend on itself.` });
      continue;
    }

    const installed = byId.get(depId);
    if (!installed) {
      errors.push({ depId, reason: `Missing required dependency "${depId}" (${range}).` });
      continue;
    }

    if (requireActive && !installed.enabled) {
      errors.push({ depId, reason: `Required dependency "${depId}" is installed but not active.` });
      continue;
    }

    if (!satisfiesRange(installed.activeVersion, range)) {
      errors.push({
        depId,
        reason: `Dependency version conflict for "${depId}": requires "${range}", found "${installed.activeVersion}".`
      });
      continue;
    }

    resolved.push({
      id: depId,
      requiredRange: range,
      installedVersion: installed.activeVersion
    });
  }

  // Check for dependency cycles including the candidate manifest
  const graph = new Map();
  for (const mod of installedModules) {
    graph.set(mod.id, Object.keys(mod.dependencies || {}));
  }
  graph.set(manifest.id, Object.keys(manifest.dependencies || {}));

  const visiting = new Set();
  const visited = new Set();

  function hasCycle(nodeId) {
    if (visiting.has(nodeId)) return true;
    if (visited.has(nodeId)) return false;
    visiting.add(nodeId);
    for (const neighbor of graph.get(nodeId) || []) {
      if (hasCycle(neighbor)) return true;
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
    return false;
  }

  if (hasCycle(manifest.id)) {
    errors.push({
      depId: manifest.id,
      reason: `Dependency cycle detected involving "${manifest.id}".`
    });
  }

  return {
    ok: errors.length === 0,
    resolved,
    errors
  };
}

export function assertDependenciesSatisfied(manifest, installedModules, options = {}) {
  const check = validateDependencies(manifest, installedModules, options);
  if (!check.ok) {
    throw new ModuleError(
      409,
      'DEPENDENCY_ERROR',
      check.errors.map(e => e.reason).join(' '),
      check.errors
    );
  }
  return check;
}

export function findDependents(targetId, installedModules, { activeOnly = false } = {}) {
  return installedModules.filter(mod => {
    if (mod.id === targetId) return false;
    if (activeOnly && !mod.enabled) return false;
    return Object.prototype.hasOwnProperty.call(mod.dependencies || {}, targetId);
  });
}
