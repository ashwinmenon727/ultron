import { z } from 'zod';
import { chatWithOllama } from '../ai/ollamaClient.js';
import {
  ModuleError,
  validateModuleManifest,
  scanGeneratedSourceForUnsafePatterns
} from './schemas.js';
import { validateDependencies } from './dependencies.js';
import { translatePermissionsToPlainLanguage } from './permissions.js';
import { runModuleTestsInSandbox } from './sandbox/dockerSandbox.js';

const CodeJsonSchema = z.object({
  code: z.string().min(20)
});

function extractFencedOrRawCode(rawText, label) {
  let cleaned = String(rawText || '').trim();
  const thinkEnd = cleaned.lastIndexOf('</think>');
  if (thinkEnd !== -1) {
    cleaned = cleaned.slice(thinkEnd + '</think>'.length).trim();
  }
  const fenced = cleaned.match(/```(?:javascript|js|mjs)?\s*([\s\S]*?)```/i);
  if (fenced) {
    cleaned = fenced[1].trim();
  }
  // Handle case where model still wrapped in JSON { code: "..." }
  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    try {
      const parsed = JSON.parse(cleaned);
      const fromJson = parsed.code ?? parsed.sourceCode ?? parsed.testCode;
      if (typeof fromJson === 'string' && fromJson.trim().length >= 20) {
        cleaned = fromJson.trim();
      }
    } catch {
      // keep raw JS
    }
  }
  const result = CodeJsonSchema.safeParse({ code: cleaned });
  if (!result.success) {
    throw new ModuleError(502, 'FORGE_MODEL_OUTPUT_INVALID', `${label} did not produce valid JavaScript code.`);
  }
  return result.data.code;
}
function parseJsonStrict(rawText, label) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (error) {
    throw new ModuleError(502, 'FORGE_MODEL_JSON_ERROR', `${label} returned invalid JSON: ${error.message}`);
  }
}

export class ModuleForge {
  constructor({
    prisma,
    moduleManager,
    chatFn = chatWithOllama,
    sandboxRunner = runModuleTestsInSandbox
  }) {
    this.prisma = prisma;
    this.moduleManager = moduleManager;
    this.chatFn = chatFn;
    this.sandboxRunner = sandboxRunner;
  }

  _serializeProposal(record) {
    if (!record) return null;
    return {
      id: record.id,
      prompt: record.prompt,
      status: record.status,
      manifest: JSON.parse(record.manifestJson),
      sourceCode: record.sourceCode,
      testCode: record.testCode,
      plainPermissions: JSON.parse(record.plainPermissionsJson),
      sandboxReport: record.sandboxReportJson ? JSON.parse(record.sandboxReportJson) : null,
      dependencyCheck: record.dependencyCheckJson ? JSON.parse(record.dependencyCheckJson) : null,
      installedModuleId: record.installedModuleId || null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      decidedAt: record.decidedAt
    };
  }

  async listProposals({ limit = 25 } = {}) {
    const rows = await this.prisma.forgeProposal.findMany({
      take: Math.min(Math.max(1, Number(limit) || 25), 100),
      orderBy: { createdAt: 'desc' }
    });
    return rows.map(r => this._serializeProposal(r));
  }

  async getProposal(id) {
    const row = await this.prisma.forgeProposal.findUnique({ where: { id } });
    return this._serializeProposal(row);
  }

  async createProposal(prompt, { sandboxMode } = {}) {
    if (typeof prompt !== 'string' || prompt.trim().length < 5) {
      throw new ModuleError(400, 'INVALID_FORGE_PROMPT', 'Forge prompt must be at least 5 characters.');
    }

    const installedModules = await this.moduleManager.listModules();

    // Step 1: Interpret requirements -> Manifest draft (validated with Zod)
    console.log('[FORGE] Step 1: generating manifest...');
    const manifestRes = await this.chatFn(
      [
        {
          role: 'system',
          content: `You are ULTRON Module Forge. Convert the user's capability request into a valid JSON module manifest.
Return ONLY a JSON object with exact keys:
{
  "id": lowercase slug matching ^[a-z][a-z0-9-]{1,62}$ (must not collide with existing IDs: ${installedModules.map(m => m.id).join(', ')}),
  "name": string,
  "description": string,
  "version": "1.0.0",
  "dependencies": {},
  "permissions": array using ONLY allowed values: "fs:read:module-data", "fs:write:module-data", "memory:read", "events:emit", "schedule:run", "system:status", or "net:http:<exact-host>",
  "entryPoint": "index.js",
  "configSchema": {
    "fields": {
      "<fieldName>": { "type": "string"|"number"|"boolean"|"array", "description": string, "default": value }
    }
  },
  "healthCheck": { "method": "healthCheck", "timeoutMs": 3000, "intervalSeconds": 60 }
}`
        },
        { role: 'user', content: prompt.trim() }
      ],
      { format: 'json', think: false, temperature: 0.2, timeoutMs: 180000 }
    );

    const rawManifest = parseJsonStrict(manifestRes.reply, 'Manifest draft');
    const manifest = validateModuleManifest(rawManifest);

    // Step 2: Generate JavaScript ESM module source
    console.log(`[FORGE] Step 2: generating source for ${manifest.id}...`);
    const sourceRes = await this.chatFn(
      [
        {
          role: 'system',
          content: `Write ONLY clean JavaScript ES Module code exporting async function ${manifest.healthCheck.method}(ctx) and async function execute(ctx, input = {}). No prose.
Rules:
- ${manifest.healthCheck.method}(ctx) returns { healthy: true, message: 'OK' }.
- execute(ctx, input) returns { ok: true, result: ... } using ctx.config safely.
- Never import fs/child_process or use process.env/eval/global fetch.`
        },
        { role: 'user', content: `Create module "${manifest.id}": ${prompt.trim()}` }
      ],
      { temperature: 0.2, timeoutMs: 180000 }
    );

    const sourceCode = extractFencedOrRawCode(sourceRes.reply, 'Module source');
    scanGeneratedSourceForUnsafePatterns(sourceCode);

    // Step 3: Generate Vitest test suite for isolated sandbox execution
    console.log(`[FORGE] Step 3: generating tests for ${manifest.id}...`);
    const testRes = await this.chatFn(
      [
        {
          role: 'system',
          content: `Write ONLY clean Vitest ESM test code (no prose) importing { describe, it, expect } from 'vitest', { createSandboxContext } from './sandbox-context.mjs', and * as mod from './${manifest.entryPoint}'.
Create ctx = createSandboxContext({ moduleId: '${manifest.id}', config: {}, grantedPermissions: ${JSON.stringify(manifest.permissions)}, dataDir: process.env.ULTRON_SANDBOX_DATA_DIR || '/sandbox/data' }) and assert (await mod.${manifest.healthCheck.method}(ctx)).healthy === true and await mod.execute(ctx, { dryRun: true }) is an object.`
        },
        {
          role: 'user',
          content: `Generate Vitest test file for "${manifest.id}".`
        }
      ],
      { temperature: 0.2, timeoutMs: 180000 }
    );

    const testCode = extractFencedOrRawCode(testRes.reply, 'Module tests');
    console.log(`[FORGE] Step 4-5: validating deps & running sandbox for ${manifest.id}...`);

    // Step 4: Validate all declared dependencies
    const dependencyCheck = validateDependencies(manifest, installedModules);

    // Step 5: Run module and its tests in isolation inside Docker (or configured sandbox)
    const sandboxReport = dependencyCheck.ok
      ? await this.sandboxRunner({
        manifest,
        sourceCode,
        testCode,
        grantedPermissions: manifest.permissions,
        sandboxMode
      })
      : {
        passed: false,
        engine: 'skipped',
        error: 'Sandbox skipped because dependency validation failed.'
      };

    // Step 6: Plain-language permission summary
    const plainPermissions = translatePermissionsToPlainLanguage(manifest.permissions);

    // Step 7: Persist proposal awaiting explicit owner approval (NOTHING installed yet)
    const status = dependencyCheck.ok && sandboxReport.passed
      ? 'AWAITING_APPROVAL'
      : 'SANDBOX_FAILED';

    const created = await this.prisma.forgeProposal.create({
      data: {
        prompt: prompt.trim(),
        status,
        manifestJson: JSON.stringify(manifest),
        sourceCode,
        testCode,
        plainPermissionsJson: JSON.stringify(plainPermissions),
        sandboxReportJson: JSON.stringify(sandboxReport),
        dependencyCheckJson: JSON.stringify(dependencyCheck)
      }
    });

    await this.moduleManager._audit(
      null,
      'FORGE_PROPOSAL_CREATED',
      `Module Forge created proposal "${manifest.id}" v${manifest.version} (${status}).`,
      { proposalId: created.id, moduleId: manifest.id, status }
    );

    return this._serializeProposal(created);
  }

  async decideProposal(
    proposalId,
    { decision, grantedPermissions = null, activate = true }
  ) {
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      throw new ModuleError(400, 'INVALID_FORGE_DECISION', 'Decision must be APPROVED or REJECTED.');
    }

    const row = await this.prisma.forgeProposal.findUnique({ where: { id: proposalId } });
    if (!row) {
      throw new ModuleError(404, 'PROPOSAL_NOT_FOUND', `Forge proposal "${proposalId}" not found.`);
    }

    if (['INSTALLED', 'REJECTED'].includes(row.status)) {
      throw new ModuleError(409, 'PROPOSAL_ALREADY_DECIDED', `Proposal is already ${row.status}.`);
    }

    const manifest = JSON.parse(row.manifestJson);

    if (decision === 'REJECTED') {
      const updated = await this.prisma.forgeProposal.update({
        where: { id: proposalId },
        data: { status: 'REJECTED', decidedAt: new Date() }
      });
      await this.moduleManager._audit(
        null,
        'FORGE_PROPOSAL_REJECTED',
        `Owner rejected Forge proposal for "${manifest.id}".`,
        { proposalId }
      );
      return { proposal: this._serializeProposal(updated), module: null };
    }

    if (row.status !== 'AWAITING_APPROVAL') {
      throw new ModuleError(
        409,
        'PROPOSAL_NOT_READY',
        `Proposal cannot be approved while in status "${row.status}".`
      );
    }

    const effectiveGrants = Array.isArray(grantedPermissions)
      ? grantedPermissions
      : manifest.permissions;

    // Step 8: Install and register module ONLY after explicit owner approval
    const installedModule = await this.moduleManager.installModule({
      manifest,
      sourceCode: row.sourceCode,
      testCode: row.testCode,
      sourceType: 'FORGED',
      grantedPermissions: effectiveGrants,
      activate: Boolean(activate)
    });

    const updated = await this.prisma.forgeProposal.update({
      where: { id: proposalId },
      data: {
        status: 'INSTALLED',
        installedModuleId: installedModule.id,
        decidedAt: new Date()
      }
    });

    return {
      proposal: this._serializeProposal(updated),
      module: installedModule
    };
  }
}
