import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { SANDBOX_CONTEXT_SOURCE } from './sandboxHarness.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '../../..');
const DOCKERFILE_PATH = path.join(__dirname, 'Dockerfile.module-sandbox');
const DEFAULT_SANDBOX_IMAGE = process.env.MODULE_SANDBOX_IMAGE || 'ultron-module-sandbox:latest';

export function buildDockerRunArgs({
  imageName = DEFAULT_SANDBOX_IMAGE,
  stagingDir,
  dataDir,
  grantedPermissions = []
}) {
  return [
    'run',
    '--rm',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=64',
    '--memory=256m',
    '--cpus=0.5',
    '--tmpfs=/tmp:rw,noexec,nosuid,size=32m',
    '-v',
    `${path.resolve(stagingDir)}:/sandbox/module:ro`,
    '-v',
    `${path.resolve(dataDir)}:/sandbox/data:rw`,
    '-e',
    `ULTRON_GRANTED_PERMISSIONS=${JSON.stringify(grantedPermissions)}`,
    '-e',
    'HOME=/tmp',
    imageName,
    'npx',
    'vitest',
    'run',
    '--root',
    '/sandbox/module'
  ];
}

export async function isDockerAvailable(execFn = execFileAsync) {
  try {
    await execFn('docker', ['info'], { timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

async function ensureSandboxImage(imageName, execFn = execFileAsync) {
  try {
    await execFn('docker', ['image', 'inspect', imageName], { timeout: 5000 });
  } catch {
    await execFn('docker', ['build', '-t', imageName, '-f', DOCKERFILE_PATH, __dirname], {
      timeout: 120000
    });
  }
}

export async function stageModuleForSandbox({
  manifest,
  sourceCode,
  testCode,
  grantedPermissions = []
}) {
  const rootTemp = await fs.mkdtemp(path.join(os.tmpdir(), `ultron-mod-sandbox-${manifest.id}-`));
  const stagingDir = path.join(rootTemp, 'module');
  const dataDir = path.join(rootTemp, 'data');

  await fs.mkdir(stagingDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  const entryPath = path.join(stagingDir, manifest.entryPoint);
  await fs.mkdir(path.dirname(entryPath), { recursive: true });

  await fs.writeFile(
    path.join(stagingDir, 'package.json'),
    JSON.stringify({ name: `sandbox-${manifest.id}`, version: manifest.version, type: 'module' }, null, 2),
    'utf8'
  );
  await fs.writeFile(path.join(stagingDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  await fs.writeFile(entryPath, sourceCode, 'utf8');
  await fs.writeFile(path.join(stagingDir, 'sandbox-context.mjs'), SANDBOX_CONTEXT_SOURCE, 'utf8');
  await fs.writeFile(path.join(stagingDir, 'module.vitest.js'), testCode, 'utf8');
  await fs.writeFile(
    path.join(stagingDir, 'vitest.config.mjs'),
    `export default { test: { include: ['module.vitest.js'], testTimeout: 10000 } };\n`,
    'utf8'
  );
  await fs.writeFile(
    path.join(stagingDir, 'granted-permissions.json'),
    JSON.stringify(grantedPermissions),
    'utf8'
  );

  return { rootTemp, stagingDir, dataDir };
}

async function runInNodeRestrictedSandbox({
  stagingDir,
  dataDir,
  grantedPermissions,
  execFn = execFileAsync
}) {
  const runnerScript = `
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSandboxContext } from './sandbox-context.mjs';

const manifest = JSON.parse(await fs.readFile('./manifest.json', 'utf8'));
const mod = await import('./' + manifest.entryPoint);

const healthFn = mod[manifest.healthCheck.method];
assert.equal(typeof healthFn, 'function', 'Module must export declared healthCheck method');

const ctx = createSandboxContext({
  moduleId: manifest.id,
  config: Object.fromEntries(
    Object.entries(manifest.configSchema?.fields || {})
      .filter(([, f]) => f.default !== undefined)
      .map(([k, f]) => [k, f.default])
  ),
  grantedPermissions: ${JSON.stringify(grantedPermissions)},
  dataDir: ${JSON.stringify(dataDir)}
});

const health = await healthFn(ctx);
assert.ok(health && typeof health === 'object', 'healthCheck must return a status object');
assert.equal(typeof health.healthy, 'boolean', 'healthCheck result must include boolean healthy');

if (typeof mod.execute === 'function') {
  const execRes = await mod.execute(ctx, { dryRun: true });
  assert.ok(execRes !== undefined, 'execute() must return a result');
}

// Verify host secret isolation via Node --permission
let blockedHostRead = false;
try {
  await fs.readFile(${JSON.stringify(path.join(SERVER_ROOT, '.env'))}, 'utf8');
} catch (err) {
  if (err.code === 'ERR_ACCESS_DENIED' || err.code === 'ENOENT') {
    blockedHostRead = true;
  }
}
assert.equal(blockedHostRead, true, 'Sandbox must block reading host .env');
console.log(JSON.stringify({ ok: true, health, blockedHostRead }));
`;

  await fs.writeFile(path.join(stagingDir, '_restricted_verify.mjs'), runnerScript, 'utf8');

  // Also run generated Vitest tests inside isolated child process with stripped env
  const vitestBin = path.join(SERVER_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
  const cleanEnv = {
    PATH: process.env.PATH || '',
    SystemRoot: process.env.SystemRoot || '',
    NODE_ENV: 'test',
    ULTRON_SANDBOX_DATA_DIR: dataDir
  };

  const permResult = await execFn(
    process.execPath,
    [
      '--permission',
      `--allow-fs-read=${stagingDir}`,
      `--allow-fs-read=${dataDir}`,
      `--allow-fs-write=${dataDir}`,
      path.join(stagingDir, '_restricted_verify.mjs')
    ],
    { cwd: stagingDir, env: cleanEnv, timeout: 15000 }
  );

  const testResult = await execFn(
    process.execPath,
    [vitestBin, 'run', '--config', './vitest.config.mjs'],
    { cwd: stagingDir, env: cleanEnv, timeout: 25000 }
  );

  return {
    passed: true,
    engine: 'node-permission-restricted',
    dockerAvailable: false,
    isolationFlags: [
      '--permission',
      `--allow-fs-read=${stagingDir}`,
      `--allow-fs-write=${dataDir}`,
      'stripped-env'
    ],
    verifyOutput: permResult.stdout.trim(),
    testOutput: `${testResult.stdout}\n${testResult.stderr}`.trim()
  };
}

export async function runModuleTestsInSandbox({
  manifest,
  sourceCode,
  testCode,
  grantedPermissions = manifest.permissions || [],
  sandboxMode = process.env.MODULE_SANDBOX_MODE || 'docker',
  execFn = execFileAsync,
  imageName = DEFAULT_SANDBOX_IMAGE
}) {
  const { rootTemp, stagingDir, dataDir } = await stageModuleForSandbox({
    manifest,
    sourceCode,
    testCode,
    grantedPermissions
  });

  try {
    const dockerUp = await isDockerAvailable(execFn);

    if (dockerUp && sandboxMode !== 'node-restricted') {
      await ensureSandboxImage(imageName, execFn);
      const args = buildDockerRunArgs({
        imageName,
        stagingDir,
        dataDir,
        grantedPermissions
      });

      try {
        const result = await execFn('docker', args, { timeout: 45000 });
        return {
          passed: true,
          engine: 'docker',
          dockerAvailable: true,
          imageName,
          isolationFlags: args.filter(a => a.startsWith('--')),
          testOutput: `${result.stdout}\n${result.stderr}`.trim()
        };
      } catch (error) {
        return {
          passed: false,
          engine: 'docker',
          dockerAvailable: true,
          imageName,
          isolationFlags: args.filter(a => a.startsWith('--')),
          error: error.message,
          testOutput: `${error.stdout || ''}\n${error.stderr || ''}`.trim()
        };
      }
    }

    if (sandboxMode === 'node-restricted' || sandboxMode === 'auto') {
      try {
        return await runInNodeRestrictedSandbox({
          stagingDir,
          dataDir,
          grantedPermissions,
          execFn
        });
      } catch (error) {
        return {
          passed: false,
          engine: 'node-permission-restricted',
          dockerAvailable: false,
          error: error.message,
          testOutput: `${error.stdout || ''}\n${error.stderr || ''}`.trim()
        };
      }
    }

    return {
      passed: false,
      engine: 'docker',
      dockerAvailable: false,
      isolationFlags: buildDockerRunArgs({ imageName, stagingDir, dataDir, grantedPermissions }).filter(a =>
        a.startsWith('--')
      ),
      error:
        'Docker daemon is not running. Start Docker Desktop to run isolated container tests (or set MODULE_SANDBOX_MODE=node-restricted for local Node --permission testing).'
    };
  } finally {
    await fs.rm(rootTemp, { recursive: true, force: true });
  }
}
