import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ModuleError,
  validateModuleManifest,
  validateModuleConfig,
  scanGeneratedSourceForUnsafePatterns
} from './schemas.js';
import { compareSemver } from './semver.js';
import { assertDependenciesSatisfied, findDependents } from './dependencies.js';
import {
  createScopedRuntimeContext,
  translatePermissionsToPlainLanguage,
  describePermission
} from './permissions.js';

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

const BUILTIN_ASSISTANT_SOURCE = `export async function healthCheck(ctx) {
  return {
    healthy: true,
    message: 'Personal Assistant core module operational.',
    grantedPermissions: ctx.grantedPermissions
  };
}

export async function execute(ctx, input = {}) {
  const profile = ctx.grantedPermissions.includes('memory:read')
    ? await ctx.memory.getProfileSummary()
    : null;
  return {
    ok: true,
    note: 'Personal Assistant executed inside scoped runtime.',
    input,
    profile
  };
}
`;

const BUILTIN_ASSISTANT_MANIFEST = {
  id: 'personal-assistant',
  name: 'Personal Assistant',
  description: 'Conversation, planning, and personal memory workflows.',
  version: '1.0.0',
  dependencies: {},
  permissions: ['memory:read', 'events:emit'],
  entryPoint: 'index.js',
  configSchema: {
    fields: {
      responseStyle: {
        type: 'string',
        description: 'Preferred assistant tone',
        default: 'concise'
      }
    }
  },
  healthCheck: {
    method: 'healthCheck',
    timeoutMs: 3000,
    intervalSeconds: 60
  }
};

export class ModuleManager {
  constructor({
    prisma,
    modulesStoreDir,
    modulesDataDir,
    memoryStore = null,
    recordActivity = null,
    fetchImpl = globalThis.fetch
  }) {
    this.prisma = prisma;
    this.modulesStoreDir = path.resolve(modulesStoreDir);
    this.modulesDataDir = path.resolve(modulesDataDir);
    this.memoryStore = memoryStore;
    this.recordActivity = recordActivity;
    this.fetchImpl = fetchImpl;
  }

  async _audit(moduleId, eventType, message, metadata = null) {
    await this.prisma.moduleAuditLog.create({
      data: {
        moduleId: moduleId || null,
        eventType,
        message,
        metadataJson: metadata ? JSON.stringify(metadata) : null
      }
    });
    if (['INSTALL', 'ACTIVATE', 'DEACTIVATE', 'UPDATE', 'ROLLBACK', 'UNINSTALL', 'PERMISSION_BLOCKED'].includes(eventType)) {
      this.recordActivity?.('module', message.slice(0, 140));
    }
  }

  _serializeModule(record) {
    if (!record) return null;
    const currentVersion = (record.versions || []).find(v => v.isCurrent) || record.versions?.[0] || null;
    const manifest = currentVersion ? safeJsonParse(currentVersion.manifestJson, {}) : {};
    const configSchema = currentVersion ? safeJsonParse(currentVersion.configSchemaJson, { fields: {} }) : { fields: {} };
    const dependencies = currentVersion ? safeJsonParse(currentVersion.dependenciesJson, {}) : {};
    const healthCheckConfig = currentVersion ? safeJsonParse(currentVersion.healthCheckConfigJson, {}) : {};

    return {
      id: record.id,
      name: record.name,
      description: record.description,
      version: record.activeVersion,
      activeVersion: record.activeVersion,
      previousVersion: record.previousVersion || null,
      enabled: record.enabled,
      status: record.status,
      sourceType: record.sourceType,
      dependencies,
      config: safeJsonParse(record.configJson, {}),
      configSchema,
      healthCheck: healthCheckConfig,
      healthStatus: record.healthStatus,
      healthMessage: record.healthMessage || null,
      lastHealthCheckAt: record.lastHealthCheckAt,
      permissions: (record.permissions || []).map(p => ({
        id: p.id,
        permission: p.permission,
        description: p.plainDescription,
        status: p.status,
        updatedAt: p.updatedAt
      })),
      manifest,
      versions: (record.versions || []).map(v => ({
        version: v.version,
        isCurrent: v.isCurrent,
        createdAt: v.createdAt
      })),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    };
  }

  async _fetchAllRecords() {
    return this.prisma.platformModule.findMany({
      orderBy: { createdAt: 'asc' },
      include: {
        versions: { orderBy: { createdAt: 'desc' } },
        permissions: { orderBy: { permission: 'asc' } }
      }
    });
  }

  async _fetchRecord(id) {
    return this.prisma.platformModule.findUnique({
      where: { id },
      include: {
        versions: { orderBy: { createdAt: 'desc' } },
        permissions: { orderBy: { permission: 'asc' } }
      }
    });
  }

  async _writeModuleFiles(moduleId, version, manifest, sourceCode, testCode = '') {
    const versionDir = path.join(this.modulesStoreDir, moduleId, version);
    const entryTarget = path.join(versionDir, manifest.entryPoint);
    await fs.mkdir(path.dirname(entryTarget), { recursive: true });
    await fs.writeFile(path.join(versionDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    await fs.writeFile(entryTarget, sourceCode, 'utf8');
    if (testCode) {
      await fs.writeFile(path.join(versionDir, 'module.vitest.js'), testCode, 'utf8');
    }
    return versionDir;
  }

  async init() {
    await fs.mkdir(this.modulesStoreDir, { recursive: true });
    await fs.mkdir(this.modulesDataDir, { recursive: true });

    const existingAssistant = await this._fetchRecord('personal-assistant');
    if (!existingAssistant) {
      await this.installModule({
        manifest: BUILTIN_ASSISTANT_MANIFEST,
        sourceCode: BUILTIN_ASSISTANT_SOURCE,
        sourceType: 'BUILTIN',
        grantedPermissions: ['memory:read', 'events:emit'],
        activate: true
      });
    }

    await this.discoverManualModules();
  }

  /**
   * Discovers manually placed module folders inside modulesStoreDir/<id>/manifest.json
   * that are not yet registered in SQLite.
   */
  async discoverManualModules() {
    const entries = await fs.readdir(this.modulesStoreDir, { withFileTypes: true }).catch(() => []);
    const discovered = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folder = path.join(this.modulesStoreDir, entry.name);
      const manifestPath = path.join(folder, 'manifest.json');
      try {
        const rawManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
        const manifest = validateModuleManifest(rawManifest);
        const existing = await this._fetchRecord(manifest.id);
        if (existing) continue;

        const sourceCode = await fs.readFile(path.join(folder, manifest.entryPoint), 'utf8');
        const installed = await this.installModule({
          manifest,
          sourceCode,
          sourceType: 'MANUAL',
          grantedPermissions: [],
          activate: false
        });
        discovered.push(installed);
      } catch {
        // Ignore non-manifest or versioned internal directories
      }
    }

    return discovered;
  }

  async listModules() {
    const records = await this._fetchAllRecords();
    return records.map(r => this._serializeModule(r));
  }

  async getModule(id) {
    const record = await this._fetchRecord(id);
    return this._serializeModule(record);
  }

  async installModule({
    manifest: rawManifest,
    sourceCode,
    testCode = '',
    sourceType = 'MANUAL',
    grantedPermissions = null,
    activate = false,
    initialConfig = {}
  }) {
    const manifest = validateModuleManifest(rawManifest);
    scanGeneratedSourceForUnsafePatterns(sourceCode);

    const existing = await this._fetchRecord(manifest.id);
    if (existing) {
      throw new ModuleError(
        409,
        'MODULE_ALREADY_EXISTS',
        `Module "${manifest.id}" is already installed (v${existing.activeVersion}). Use update instead.`
      );
    }

    const installed = await this.listModules();
    assertDependenciesSatisfied(manifest, installed, { requireActive: activate });

    const validatedConfig = validateModuleConfig(manifest.configSchema, initialConfig);
    const versionDir = await this._writeModuleFiles(
      manifest.id,
      manifest.version,
      manifest,
      sourceCode,
      testCode
    );

    // Deny-by-default: only explicitly listed permissions are GRANTED; all others start DENIED
    const grantSet = new Set(Array.isArray(grantedPermissions) ? grantedPermissions : []);
    const plainList = translatePermissionsToPlainLanguage(manifest.permissions);

    await this.prisma.$transaction(async tx => {
      await tx.platformModule.create({
        data: {
          id: manifest.id,
          name: manifest.name,
          description: manifest.description,
          activeVersion: manifest.version,
          previousVersion: null,
          enabled: Boolean(activate),
          status: activate ? 'ACTIVE' : 'INACTIVE',
          sourceType,
          moduleDir: versionDir,
          configJson: JSON.stringify(validatedConfig),
          healthStatus: 'UNKNOWN'
        }
      });

      await tx.moduleVersion.create({
        data: {
          moduleId: manifest.id,
          version: manifest.version,
          manifestJson: JSON.stringify(manifest),
          sourceCode,
          testCode,
          entryPoint: manifest.entryPoint,
          dependenciesJson: JSON.stringify(manifest.dependencies),
          configSchemaJson: JSON.stringify(manifest.configSchema),
          healthCheckConfigJson: JSON.stringify(manifest.healthCheck),
          isCurrent: true
        }
      });

      for (const perm of plainList) {
        const permStatus = grantSet.has(perm.permission) ? 'GRANTED' : 'DENIED';
        await tx.modulePermission.create({
          data: {
            moduleId: manifest.id,
            permission: perm.permission,
            plainDescription: perm.description,
            status: permStatus
          }
        });
      }
    });

    await this._audit(
      manifest.id,
      'INSTALL',
      `Installed module "${manifest.name}" v${manifest.version} (${sourceType}).`,
      { version: manifest.version, sourceType }
    );

    for (const perm of plainList) {
      const granted = grantSet.has(perm.permission);
      await this._audit(
        manifest.id,
        granted ? 'PERMISSION_GRANTED' : 'PERMISSION_DENIED',
        `Permission "${perm.permission}" ${granted ? 'granted' : 'denied'} on install for "${manifest.id}".`,
        { permission: perm.permission }
      );
    }

    if (activate) {
      await this._audit(manifest.id, 'ACTIVATE', `Activated module "${manifest.name}" v${manifest.version}.`);
    }

    return this.getModule(manifest.id);
  }

  async updateModule(id, { manifest: rawManifest, sourceCode, testCode = '' }) {
    const existingRecord = await this._fetchRecord(id);
    if (!existingRecord) {
      throw new ModuleError(404, 'MODULE_NOT_FOUND', `Module "${id}" not found.`);
    }

    const manifest = validateModuleManifest(rawManifest);
    if (manifest.id !== id) {
      throw new ModuleError(400, 'MANIFEST_ID_MISMATCH', `Manifest id "${manifest.id}" does not match "${id}".`);
    }
    scanGeneratedSourceForUnsafePatterns(sourceCode);

    if (compareSemver(manifest.version, existingRecord.activeVersion) <= 0) {
      throw new ModuleError(
        409,
        'INVALID_UPDATE_VERSION',
        `Update version "${manifest.version}" must be greater than active version "${existingRecord.activeVersion}".`
      );
    }

    const installed = await this.listModules();
    assertDependenciesSatisfied(manifest, installed, { requireActive: existingRecord.enabled });

    // Preserve and re-validate existing module configuration against new configSchema
    const existingConfig = safeJsonParse(existingRecord.configJson, {});
    const preservedConfig = validateModuleConfig(manifest.configSchema, existingConfig, { stripUnknown: true });

    const versionDir = await this._writeModuleFiles(
      manifest.id,
      manifest.version,
      manifest,
      sourceCode,
      testCode
    );

    const existingPermMap = new Map(
      (existingRecord.permissions || []).map(p => [p.permission, p.status])
    );
    const plainList = translatePermissionsToPlainLanguage(manifest.permissions);

    await this.prisma.$transaction(async tx => {
      await tx.moduleVersion.updateMany({
        where: { moduleId: id, isCurrent: true },
        data: { isCurrent: false }
      });

      await tx.moduleVersion.create({
        data: {
          moduleId: id,
          version: manifest.version,
          manifestJson: JSON.stringify(manifest),
          sourceCode,
          testCode,
          entryPoint: manifest.entryPoint,
          dependenciesJson: JSON.stringify(manifest.dependencies),
          configSchemaJson: JSON.stringify(manifest.configSchema),
          healthCheckConfigJson: JSON.stringify(manifest.healthCheck),
          isCurrent: true
        }
      });

      // Replace permissions list while preserving prior grants for unchanged permissions (deny-by-default for new ones)
      await tx.modulePermission.deleteMany({ where: { moduleId: id } });
      for (const perm of plainList) {
        const status = existingPermMap.get(perm.permission) === 'GRANTED' ? 'GRANTED' : 'DENIED';
        await tx.modulePermission.create({
          data: {
            moduleId: id,
            permission: perm.permission,
            plainDescription: perm.description,
            status
          }
        });
      }

      await tx.platformModule.update({
        where: { id },
        data: {
          name: manifest.name,
          description: manifest.description,
          previousVersion: existingRecord.activeVersion,
          activeVersion: manifest.version,
          moduleDir: versionDir,
          configJson: JSON.stringify(preservedConfig),
          healthStatus: 'UNKNOWN'
        }
      });
    });

    await this._audit(
      id,
      'UPDATE',
      `Updated module "${manifest.name}" from v${existingRecord.activeVersion} to v${manifest.version} (config preserved).`,
      { fromVersion: existingRecord.activeVersion, toVersion: manifest.version }
    );

    return this.getModule(id);
  }

  async rollbackModule(id) {
    const existingRecord = await this._fetchRecord(id);
    if (!existingRecord) {
      throw new ModuleError(404, 'MODULE_NOT_FOUND', `Module "${id}" not found.`);
    }
    if (!existingRecord.previousVersion) {
      throw new ModuleError(409, 'NO_PREVIOUS_VERSION', `Module "${id}" has no previous version to roll back to.`);
    }

    const targetVersionRecord = (existingRecord.versions || []).find(
      v => v.version === existingRecord.previousVersion
    );
    if (!targetVersionRecord) {
      throw new ModuleError(
        404,
        'VERSION_SNAPSHOT_MISSING',
        `Previous version "${existingRecord.previousVersion}" snapshot not found.`
      );
    }

    const targetManifest = validateModuleManifest(safeJsonParse(targetVersionRecord.manifestJson, {}));
    const installed = await this.listModules();
    assertDependenciesSatisfied(targetManifest, installed, { requireActive: existingRecord.enabled });

    const existingConfig = safeJsonParse(existingRecord.configJson, {});
    const compatibleConfig = validateModuleConfig(targetManifest.configSchema, existingConfig, { stripUnknown: true });
    const rolledDir = path.join(this.modulesStoreDir, id, targetManifest.version);

    const existingPermMap = new Map(
      (existingRecord.permissions || []).map(p => [p.permission, p.status])
    );
    const plainList = translatePermissionsToPlainLanguage(targetManifest.permissions);

    await this.prisma.$transaction(async tx => {
      await tx.moduleVersion.updateMany({
        where: { moduleId: id },
        data: { isCurrent: false }
      });

      await tx.moduleVersion.update({
        where: { id: targetVersionRecord.id },
        data: { isCurrent: true }
      });

      await tx.modulePermission.deleteMany({ where: { moduleId: id } });
      for (const perm of plainList) {
        const status = existingPermMap.get(perm.permission) === 'GRANTED' ? 'GRANTED' : 'DENIED';
        await tx.modulePermission.create({
          data: {
            moduleId: id,
            permission: perm.permission,
            plainDescription: perm.description,
            status
          }
        });
      }

      await tx.platformModule.update({
        where: { id },
        data: {
          name: targetManifest.name,
          description: targetManifest.description,
          activeVersion: targetManifest.version,
          previousVersion: existingRecord.activeVersion,
          moduleDir: rolledDir,
          configJson: JSON.stringify(compatibleConfig),
          healthStatus: 'UNKNOWN'
        }
      });
    });

    await this._audit(
      id,
      'ROLLBACK',
      `Rolled back module "${id}" from v${existingRecord.activeVersion} to v${targetManifest.version}.`,
      { fromVersion: existingRecord.activeVersion, toVersion: targetManifest.version }
    );

    return this.getModule(id);
  }

  async activateModule(id) {
    const mod = await this.getModule(id);
    if (!mod) throw new ModuleError(404, 'MODULE_NOT_FOUND', `Module "${id}" not found.`);

    const installed = await this.listModules();
    assertDependenciesSatisfied(mod.manifest, installed, { requireActive: true });

    await this.prisma.platformModule.update({
      where: { id },
      data: { enabled: true, status: 'ACTIVE' }
    });
    await this._audit(id, 'ACTIVATE', `Activated module "${mod.name}" v${mod.activeVersion}.`);
    return this.getModule(id);
  }

  async deactivateModule(id) {
    const mod = await this.getModule(id);
    if (!mod) throw new ModuleError(404, 'MODULE_NOT_FOUND', `Module "${id}" not found.`);

    const installed = await this.listModules();
    const activeDependents = findDependents(id, installed, { activeOnly: true });
    if (activeDependents.length > 0) {
      throw new ModuleError(
        409,
        'ACTIVE_DEPENDENTS',
        `Cannot deactivate "${id}": active module(s) depend on it (${activeDependents.map(d => d.id).join(', ')}).`
      );
    }

    await this.prisma.platformModule.update({
      where: { id },
      data: { enabled: false, status: 'INACTIVE' }
    });
    await this._audit(id, 'DEACTIVATE', `Deactivated module "${mod.name}" v${mod.activeVersion}.`);
    return this.getModule(id);
  }

  async uninstallModule(id) {
    const mod = await this.getModule(id);
    if (!mod) throw new ModuleError(404, 'MODULE_NOT_FOUND', `Module "${id}" not found.`);
    if (mod.sourceType === 'BUILTIN') {
      throw new ModuleError(409, 'CANNOT_REMOVE_BUILTIN', `Core module "${id}" cannot be uninstalled.`);
    }

    const installed = await this.listModules();
    const dependents = findDependents(id, installed);
    if (dependents.length > 0) {
      throw new ModuleError(
        409,
        'HAS_DEPENDENTS',
        `Cannot remove "${id}": required by ${dependents.map(d => d.id).join(', ')}.`
      );
    }

    await this._audit(id, 'UNINSTALL', `Uninstalled module "${mod.name}" v${mod.activeVersion}.`, {
      version: mod.activeVersion
    });

    await this.prisma.platformModule.delete({ where: { id } });
    await fs.rm(path.join(this.modulesStoreDir, id), { recursive: true, force: true });
    return { removed: true, id };
  }

  async updateModuleConfig(id, rawConfig) {
    const mod = await this.getModule(id);
    if (!mod) throw new ModuleError(404, 'MODULE_NOT_FOUND', `Module "${id}" not found.`);

    const validated = validateModuleConfig(mod.configSchema, rawConfig);
    await this.prisma.platformModule.update({
      where: { id },
      data: { configJson: JSON.stringify(validated) }
    });

    await this._audit(id, 'CONFIG_UPDATE', `Updated configuration for module "${id}".`);
    return this.getModule(id);
  }

  async setModulePermission(id, permission, status) {
    if (!['GRANTED', 'DENIED'].includes(status)) {
      throw new ModuleError(400, 'INVALID_PERMISSION_STATUS', 'Permission status must be GRANTED or DENIED.');
    }

    const existing = await this.prisma.modulePermission.findUnique({
      where: { moduleId_permission: { moduleId: id, permission } }
    });
    if (!existing) {
      throw new ModuleError(404, 'PERMISSION_NOT_DECLARED', `Module "${id}" does not declare permission "${permission}".`);
    }

    await this.prisma.modulePermission.update({
      where: { id: existing.id },
      data: {
        status,
        plainDescription: describePermission(permission)
      }
    });

    await this._audit(
      id,
      status === 'GRANTED' ? 'PERMISSION_GRANTED' : 'PERMISSION_DENIED',
      `Permission "${permission}" ${status.toLowerCase()} for module "${id}".`,
      { permission, status }
    );

    return this.getModule(id);
  }

  async _loadModuleExports(record) {
    const currentVersion = (record.versions || []).find(v => v.isCurrent);
    if (!currentVersion) {
      throw new Error(`No current version record for module "${record.id}".`);
    }
    const entryFile = path.join(record.moduleDir, currentVersion.entryPoint);
    const fileUrl = `${pathToFileURL(entryFile).href}?v=${encodeURIComponent(record.activeVersion)}&t=${Date.now()}`;
    return import(fileUrl);
  }

  _buildContextForRecord(record) {
    const grantedPermissions = (record.permissions || [])
      .filter(p => p.status === 'GRANTED')
      .map(p => p.permission);

    return createScopedRuntimeContext({
      moduleId: record.id,
      config: safeJsonParse(record.configJson, {}),
      grantedPermissions,
      moduleDataDir: path.join(this.modulesDataDir, record.id),
      memoryStore: this.memoryStore,
      onAudit: (modId, evt, msg, meta) => this._audit(modId, evt, msg, meta),
      onEvent: this.recordActivity,
      fetchImpl: this.fetchImpl
    });
  }

  async runHealthCheck(id) {
    const record = await this._fetchRecord(id);
    if (!record) throw new ModuleError(404, 'MODULE_NOT_FOUND', `Module "${id}" not found.`);

    const currentVersion = (record.versions || []).find(v => v.isCurrent);
    const healthCfg = currentVersion ? safeJsonParse(currentVersion.healthCheckConfigJson, {}) : {};
    const methodName = healthCfg.method || 'healthCheck';
    const timeoutMs = Number(healthCfg.timeoutMs) || 3000;

    let healthStatus = 'UNHEALTHY';
    let healthMessage = 'Health check failed.';

    try {
      const modExports = await this._loadModuleExports(record);
      const fn = modExports[methodName];
      if (typeof fn !== 'function') {
        throw new Error(`Module does not export healthCheck method "${methodName}".`);
      }

      const ctx = this._buildContextForRecord(record);
      const result = await Promise.race([
        Promise.resolve().then(() => fn(ctx)),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Health check timed out after ${timeoutMs}ms`)), timeoutMs))
      ]);

      healthStatus = result?.healthy ? 'HEALTHY' : 'UNHEALTHY';
      healthMessage = result?.message || (result?.healthy ? 'Module healthy.' : 'Module reported unhealthy.');
    } catch (error) {
      healthStatus = 'UNHEALTHY';
      healthMessage = error.message || 'Health check threw an error.';
    }

    const now = new Date();
    await this.prisma.platformModule.update({
      where: { id },
      data: {
        healthStatus,
        healthMessage,
        lastHealthCheckAt: now,
        status: record.enabled ? (healthStatus === 'HEALTHY' ? 'ACTIVE' : 'UNHEALTHY') : 'INACTIVE'
      }
    });

    await this._audit(
      id,
      'HEALTH_CHECK',
      `Health check for "${id}" v${record.activeVersion}: ${healthStatus} (${healthMessage})`,
      { healthStatus }
    );

    return this.getModule(id);
  }

  async runAllHealthChecks() {
    const records = await this._fetchAllRecords();
    const results = [];
    for (const r of records) {
      results.push(await this.runHealthCheck(r.id));
    }
    return results;
  }

  async executeModule(id, input = {}) {
    const record = await this._fetchRecord(id);
    if (!record) throw new ModuleError(404, 'MODULE_NOT_FOUND', `Module "${id}" not found.`);
    if (!record.enabled) {
      throw new ModuleError(409, 'MODULE_INACTIVE', `Module "${id}" must be activated before execution.`);
    }

    const modExports = await this._loadModuleExports(record);
    if (typeof modExports.execute !== 'function') {
      throw new ModuleError(500, 'MISSING_EXECUTE_EXPORT', `Module "${id}" does not export execute(ctx, input).`);
    }

    const ctx = this._buildContextForRecord(record);
    return modExports.execute(ctx, input);
  }

  async getAuditLogs({ moduleId = null, limit = 50 } = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    const logs = await this.prisma.moduleAuditLog.findMany({
      where: moduleId ? { moduleId } : undefined,
      orderBy: { createdAt: 'desc' },
      take: safeLimit
    });

    return logs.map(log => ({
      id: log.id,
      moduleId: log.moduleId || null,
      eventType: log.eventType,
      message: log.message,
      metadata: safeJsonParse(log.metadataJson, null),
      createdAt: log.createdAt
    }));
  }
}
