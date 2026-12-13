import { z } from 'zod';

export class ModuleError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = 'ModuleError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MODULE_ID_RE = /^[a-z][a-z0-9-]{1,62}$/;

const EXACT_PERMISSIONS = new Set([
  'memory:read',
  'events:emit',
  'schedule:run',
  'system:status'
]);

const FS_SCOPE_RE = /^fs:(read|write):(module-data|workspace-reports)$/;
const NET_HOST_RE = /^net:http:([a-zA-Z0-9.-]+)$/;

export function isAllowedPermissionString(perm) {
  if (typeof perm !== 'string') return false;
  if (EXACT_PERMISSIONS.has(perm)) return true;
  if (FS_SCOPE_RE.test(perm)) return true;
  const netMatch = perm.match(NET_HOST_RE);
  if (netMatch) {
    const host = netMatch[1];
    return !host.includes('*') && !host.includes('..') && host.length >= 3;
  }
  return false;
}

export const ModulePermissionSchema = z
  .string()
  .trim()
  .refine(isAllowedPermissionString, {
    message:
      'Permission must be one of memory:read, events:emit, schedule:run, system:status, fs:read|write:module-data|workspace-reports, or net:http:<exact-host>.'
  });

export const ConfigFieldSchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'array']),
  description: z.string().trim().max(240).optional().default(''),
  required: z.boolean().optional().default(false),
  default: z.unknown().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  minLength: z.number().int().min(0).optional(),
  maxLength: z.number().int().min(1).optional(),
  itemType: z.enum(['string', 'number', 'boolean']).optional()
});

export const ModuleConfigSchemaDef = z.object({
  fields: z.record(z.string().trim().min(1).max(64), ConfigFieldSchema).default({})
});

export const ModuleHealthCheckSchema = z.object({
  method: z.string().trim().min(1).max(64).regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).default('healthCheck'),
  timeoutMs: z.number().int().min(200).max(15000).default(3000),
  intervalSeconds: z.number().int().min(5).max(3600).default(60)
});

export const ModuleManifestSchema = z.object({
  id: z.string().trim().regex(MODULE_ID_RE, 'Module id must be a lowercase slug (2-63 chars).'),
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().min(5).max(400),
  version: z.string().trim().regex(SEMVER_RE, 'Version must be valid semantic version (x.y.z).'),
  dependencies: z.record(z.string().trim().regex(MODULE_ID_RE), z.string().trim().min(1)).default({}),
  permissions: z.array(ModulePermissionSchema).default([]),
  entryPoint: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine(
      p => !p.includes('..') && !p.startsWith('/') && !p.startsWith('\\') && /\.(?:js|mjs)$/.test(p),
      'entryPoint must be a relative .js or .mjs file path without traversal.'
    )
    .default('index.js'),
  configSchema: ModuleConfigSchemaDef.default({ fields: {} }),
  healthCheck: ModuleHealthCheckSchema.default({
    method: 'healthCheck',
    timeoutMs: 3000,
    intervalSeconds: 60
  })
});

export function buildConfigZodSchema(configSchemaDef, { stripUnknown = false } = {}) {
  const parsedDef = ModuleConfigSchemaDef.parse(configSchemaDef || { fields: {} });
  const shape = {};

  for (const [key, field] of Object.entries(parsedDef.fields)) {
    let validator;
    if (field.type === 'string') {
      validator = z.string();
      if (field.minLength !== undefined) validator = validator.min(field.minLength);
      if (field.maxLength !== undefined) validator = validator.max(field.maxLength);
    } else if (field.type === 'number') {
      validator = z.number().finite();
      if (field.min !== undefined) validator = validator.min(field.min);
      if (field.max !== undefined) validator = validator.max(field.max);
    } else if (field.type === 'boolean') {
      validator = z.boolean();
    } else {
      const itemValidator =
        field.itemType === 'number'
          ? z.number().finite()
          : field.itemType === 'boolean'
            ? z.boolean()
            : z.string();
      validator = z.array(itemValidator);
    }

    if (field.default !== undefined) {
      validator = validator.default(field.default);
    } else if (!field.required) {
      validator = validator.optional();
    }

    shape[key] = validator;
  }

  const obj = z.object(shape);
  return stripUnknown ? obj.strip() : obj.strict();
}

export function validateModuleConfig(configSchemaDef, rawConfig = {}, options = {}) {
  const schema = buildConfigZodSchema(configSchemaDef, options);
  const result = schema.safeParse(rawConfig ?? {});
  if (!result.success) {
    throw new ModuleError(
      400,
      'INVALID_MODULE_CONFIG',
      'Module configuration failed Zod validation.',
      result.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }))
    );
  }
  return result.data;
}

export function validateModuleManifest(rawManifest) {
  const result = ModuleManifestSchema.safeParse(rawManifest);
  if (!result.success) {
    throw new ModuleError(
      400,
      'INVALID_MANIFEST',
      'Module manifest failed Zod validation.',
      result.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }))
    );
  }
  return result.data;
}

const FORBIDDEN_CODE_PATTERNS = [
  { pattern: /\b(?:node:)?child_process\b/, reason: 'Direct child_process access is forbidden in modules.' },
  {
    pattern: /(?:from\s+['"](?:node:)?fs(?:\/promises)?['"]|import\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)|require\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\))/,
    reason: 'Direct filesystem access is forbidden; use ctx.storage.'
  },
  { pattern: /\b(?:node:)?worker_threads\b/, reason: 'Direct worker_threads spawning is forbidden.' },
  { pattern: /\bprocess\.env\b/, reason: 'Reading host process.env secrets is forbidden.' },
  { pattern: /\bprocess\.exit\b/, reason: 'Calling process.exit is forbidden.' },
  { pattern: /\beval\s*\(/, reason: 'Dynamic eval() is forbidden.' },
  { pattern: /\bnew\s+Function\s*\(/, reason: 'Dynamic Function() constructor is forbidden.' },
  { pattern: /\bglobalThis\.fetch\b|\b(?<![\w.])fetch\s*\(/, reason: 'Direct global fetch is forbidden; use ctx.net.fetch.' }
];

export function scanGeneratedSourceForUnsafePatterns(sourceCode) {
  if (typeof sourceCode !== 'string' || !sourceCode.trim()) {
    throw new ModuleError(400, 'EMPTY_MODULE_SOURCE', 'Module source code must not be empty.');
  }

  const violations = [];
  for (const rule of FORBIDDEN_CODE_PATTERNS) {
    if (rule.pattern.test(sourceCode)) {
      violations.push(rule.reason);
    }
  }
  if (violations.length > 0) {
    throw new ModuleError(400, 'UNSAFE_MODULE_SOURCE', violations.join(' '), { violations });
  }
}
