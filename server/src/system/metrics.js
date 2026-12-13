import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from '../ai/config.js';
import { checkOllamaStatus } from '../ai/ollamaClient.js';

const execFileAsync = promisify(execFile);

let prevCpuSample = snapshotCpu();

function snapshotCpu() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
  }
  return { idle, total, cores: cpus.length, model: cpus[0]?.model || 'Unknown CPU' };
}

export function measureCpuUsage() {
  const next = snapshotCpu();
  const totalDelta = next.total - prevCpuSample.total;
  const idleDelta = next.idle - prevCpuSample.idle;
  prevCpuSample = next;

  const usagePercent = totalDelta > 0
    ? Number((((totalDelta - idleDelta) / totalDelta) * 100).toFixed(1))
    : 0;

  return {
    usagePercent: Math.max(0, Math.min(100, usagePercent)),
    cores: next.cores,
    model: next.model
  };
}

export function measureRamUsage() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const usedPercent = totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0;
  const processRssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

  return {
    totalGb: Number((totalBytes / (1024 ** 3)).toFixed(2)),
    usedGb: Number((usedBytes / (1024 ** 3)).toFixed(2)),
    freeGb: Number((freeBytes / (1024 ** 3)).toFixed(2)),
    usedPercent,
    processRssMb
  };
}

export async function measureGpuUsage() {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
        '--format=csv,noheader,nounits'
      ],
      { timeout: 2500, windowsHide: true }
    );
    const line = String(stdout || '').trim().split(/\r?\n/)[0];
    if (!line) {
      return { available: false, reason: 'No NVIDIA GPU data returned.' };
    }
    const [name, utilStr, vramUsedStr, vramTotalStr, tempStr] = line.split(',').map(s => s.trim());
    const vramUsedMb = Number(vramUsedStr);
    const vramTotalMb = Number(vramTotalStr);
    const utilizationPercent = Number(utilStr);
    const temperatureC = Number(tempStr);

    return {
      available: true,
      name: name || 'NVIDIA GPU',
      utilizationPercent: Number.isFinite(utilizationPercent) ? utilizationPercent : 0,
      vramUsedMb: Number.isFinite(vramUsedMb) ? vramUsedMb : 0,
      vramTotalMb: Number.isFinite(vramTotalMb) ? vramTotalMb : 0,
      vramPercent: vramTotalMb > 0 ? Number(((vramUsedMb / vramTotalMb) * 100).toFixed(1)) : 0,
      temperatureC: Number.isFinite(temperatureC) ? temperatureC : null
    };
  } catch (err) {
    return {
      available: false,
      reason: err?.code === 'ENOENT' ? 'nvidia-smi not found on PATH.' : 'GPU telemetry unavailable.'
    };
  }
}

export async function listInstalledOllamaModels() {
  try {
    const res = await fetch(`${config.ollamaBaseUrl}/api/tags`, {
      signal: AbortSignal.timeout(config.ollamaStatusTimeoutMs)
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.models)
      ? data.models.map(m => ({ name: m.name || m.model, size: m.size || 0 })).filter(m => m.name)
      : [];
  } catch {
    return [];
  }
}

export async function collectSystemMetrics({
  prisma = null,
  agentRegistry = null,
  queueDispatcher = null,
  moduleManager = null,
  browserManager = null,
  outreachQueues = null
} = {}) {
  const [gpu, aiStatus, installedModels] = await Promise.all([
    measureGpuUsage(),
    checkOllamaStatus(),
    listInstalledOllamaModels()
  ]);

  const cpu = measureCpuUsage();
  const ram = measureRamUsage();

  let runningPlans = [];
  let runningBrowserTasks = [];
  let activeSessions = 0;

  if (prisma) {
    [runningPlans, runningBrowserTasks, activeSessions] = await Promise.all([
      prisma.taskPlan.findMany({
        where: { status: { in: ['RUNNING', 'QUEUED', 'AWAITING_APPROVAL'] } },
        orderBy: { updatedAt: 'desc' },
        take: 10,
        select: { id: true, objective: true, status: true, updatedAt: true }
      }),
      prisma.browserTask.findMany({
        where: { status: { in: ['RUNNING', 'AWAITING_APPROVAL', 'PAUSED_CAPTCHA'] } },
        orderBy: { updatedAt: 'desc' },
        take: 10,
        select: { id: true, instruction: true, status: true, updatedAt: true }
      }),
      prisma.browserSession.count({ where: { status: 'ACTIVE' } })
    ]);
  }

  let voiceService = { reachable: false };
  try {
    const vr = await fetch(`${config.voiceServiceUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (vr.ok) voiceService = { reachable: true, ...(await vr.json()) };
  } catch {
    voiceService = { reachable: false };
  }

  const agents = agentRegistry ? agentRegistry.list() : [];
  const activeModules = moduleManager ? (await moduleManager.listModules()).filter(m => m.active) : [];

  return {
    measuredAt: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    cpu,
    ram,
    gpu,
    ollama: {
      ...aiStatus,
      activeModel: config.ollamaModel,
      installedModels
    },
    agents: {
      count: agents.length,
      registered: agents,
      activeModules: activeModules.map(m => ({ id: m.id, name: m.name, version: m.version })),
      browserSessions: browserManager ? activeSessions : 0
    },
    tasks: {
      runningPlans,
      runningBrowserTasks,
      totalRunning: runningPlans.length + runningBrowserTasks.length
    },
    queues: {
      planner: queueDispatcher ? queueDispatcher.getStatus() : { mode: 'DISABLED' },
      outreach: outreachQueues ? outreachQueues.getTopologyStatus() : { mode: 'DISABLED' }
    },
    voiceService
  };
}
