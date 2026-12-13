import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DesktopCredentialCipher,
  readDesignatedLog,
  validateIpcRequest
} from './security.js';

const require = createRequire(import.meta.url);
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, nativeImage, safeStorage, session } = require('electron');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');
const BACKEND_PORT = Number(process.env.PORT || 4100);
const VOICE_PORT = Number(process.env.VOICE_PORT || 4200);
const BACKEND_ORIGIN = `http://127.0.0.1:${BACKEND_PORT}`;
const VOICE_ORIGIN = `http://127.0.0.1:${VOICE_PORT}`;
const IS_SMOKE_TEST = process.env.ULTRON_DESKTOP_SMOKE === '1';
if (process.env.ULTRON_USER_DATA_DIR) {
  app.setPath('userData', process.env.ULTRON_USER_DATA_DIR);
}
const LAUNCHED_WITH_FLAG = process.argv.includes('--minimized');
const MAX_RESTARTS_IN_WINDOW = 3;
const RESTART_WINDOW_MS = 120_000;

let mainWindow = null;
let tray = null;
let rebuildTrayMenu = () => {};
let backendProcess = null;
let voiceProcess = null;
let backendStartPromise = null;
let voiceStartPromise = null;
let backendOwnedByDesktop = false;
let voiceOwnedByDesktop = false;
let desktopApiToken = '';
let desktopActionServer = null;
let desktopActionUrl = '';
let desktopActionToken = '';
let isQuitting = false;
let isRestarting = false;
let notificationPollTimer = null;
let healthMonitorTimer = null;
const seenApprovalIds = new Set();

const trayVoiceState = {
  muted: false,
  wakeWordEnabled: true,
  listening: false
};

const serviceTelemetry = {
  backend: { status: 'STARTING', restarts: 0, restartTimestamps: [], lastError: null, owned: false },
  voice: { status: 'STARTING', restarts: 0, restartTimestamps: [], lastError: null, owned: false }
};

function resolveRuntimePaths() {
  const isPackaged = app.isPackaged;
  const serverRoot = isPackaged
    ? path.join(process.resourcesPath, 'server')
    : path.join(REPO_ROOT, 'server');
  const voiceRoot = isPackaged && fsSync.existsSync(path.join(process.resourcesPath, 'voice-service'))
    ? path.join(process.resourcesPath, 'voice-service')
    : path.join(REPO_ROOT, 'voice-service');
  const clientDistDir = isPackaged
    ? path.join(process.resourcesPath, 'client', 'dist')
    : path.join(REPO_ROOT, 'client', 'dist');
  const dataRoot = isPackaged
    ? path.join(app.getPath('userData'), 'ultron-data')
    : path.join(serverRoot, 'data');
  const logsDir = path.join(dataRoot, 'logs');
  const settingsFile = path.join(dataRoot, 'ultron-desktop.json');

  return {
    isPackaged,
    serverRoot,
    voiceRoot,
    clientDistDir,
    dataRoot,
    logsDir,
    settingsFile
  };
}

let runtimePaths = null;
let desktopSettings = {
  launchAtStartup: false,
  launchMinimized: false,
  minimizeToTray: true,
  desktopNotifications: true
};

function emitDesktopEvent(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('ultron:desktop-event', payload);
  }
}

function applyStartupLoginSettings(settings) {
  if (process.platform !== 'win32' || IS_SMOKE_TEST) return;
  try {
    const args = settings.launchMinimized ? ['--minimized'] : [];
    app.setLoginItemSettings({
      openAtLogin: Boolean(settings.launchAtStartup),
      path: process.execPath,
      args: app.isPackaged ? args : [DESKTOP_ROOT, ...args]
    });
  } catch {
    // Ignore if running in restricted sandbox
  }
}

async function loadDesktopSettings() {
  try {
    const raw = await fs.readFile(runtimePaths.settingsFile, 'utf8');
    desktopSettings = { ...desktopSettings, ...JSON.parse(raw) };
  } catch {
    await fs.mkdir(path.dirname(runtimePaths.settingsFile), { recursive: true });
    await fs.writeFile(runtimePaths.settingsFile, JSON.stringify(desktopSettings, null, 2), 'utf8');
  }
}

async function saveDesktopSettings(patch) {
  desktopSettings = { ...desktopSettings, ...patch };
  await fs.mkdir(path.dirname(runtimePaths.settingsFile), { recursive: true });
  await fs.writeFile(runtimePaths.settingsFile, JSON.stringify(desktopSettings, null, 2), 'utf8');
  if (typeof patch.launchAtStartup === 'boolean' || typeof patch.launchMinimized === 'boolean') {
    applyStartupLoginSettings(desktopSettings);
  }
  return desktopSettings;
}

async function checkHttpHealth(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

function killProcessTree(proc) {
  if (!proc || proc.killed || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

function canAttemptRestart(entry) {
  const cutoff = Date.now() - RESTART_WINDOW_MS;
  entry.restartTimestamps = entry.restartTimestamps.filter(ts => ts > cutoff);
  return entry.restartTimestamps.length < MAX_RESTARTS_IN_WINDOW;
}

function appendDesktopLog(msg) {
  if (!runtimePaths?.logsDir) return;
  try {
    fsSync.mkdirSync(runtimePaths.logsDir, { recursive: true });
    fsSync.appendFileSync(
      path.join(runtimePaths.logsDir, 'desktop-main.log'),
      `[${new Date().toISOString()}] ${msg}\n`,
      'utf8'
    );
  } catch {
    // ignore log write failures
  }
}

async function startBackendIfNeeded() {
  if (backendStartPromise) return backendStartPromise;
  backendStartPromise = (async () => {
    if ((backendProcess && !backendProcess.killed) || (await checkHttpHealth(`${BACKEND_ORIGIN}/api/health`))) {
      backendOwnedByDesktop = Boolean(backendProcess && !backendProcess.killed);
      serviceTelemetry.backend.status = 'ONLINE';
      serviceTelemetry.backend.owned = backendOwnedByDesktop;
      return;
    }

    await fs.mkdir(runtimePaths.dataRoot, { recursive: true });
    await fs.mkdir(runtimePaths.logsDir, { recursive: true });

    const plannerDbPath = path.join(runtimePaths.dataRoot, 'ultron-planner.db');
    const databaseUrl = `file:${plannerDbPath}`;

    if (!fsSync.existsSync(plannerDbPath)) {
      const prismaCli = path.join(runtimePaths.serverRoot, 'node_modules', 'prisma', 'build', 'index.js');
      const schemaPath = path.join(runtimePaths.serverRoot, 'prisma', 'schema.prisma');
      if (fsSync.existsSync(prismaCli) && fsSync.existsSync(schemaPath)) {
        const execCmd = app.isPackaged ? process.execPath : 'node';
        const pushEnv = { ...process.env, DATABASE_URL: databaseUrl };
        if (app.isPackaged) pushEnv.ELECTRON_RUN_AS_NODE = '1';
        try {
          appendDesktopLog(`Initializing Prisma SQLite database at ${plannerDbPath}`);
          execFileSync(execCmd, [prismaCli, 'db', 'push', '--skip-generate', '--schema', schemaPath], {
            cwd: runtimePaths.serverRoot,
            env: pushEnv,
            windowsHide: true,
            stdio: 'pipe'
          });
        } catch (err) {
          const detail = err?.stderr?.toString?.() || err?.message || String(err);
          appendDesktopLog(`Prisma db push failed: ${detail}`);
          throw new Error(`Failed to initialize ULTRON SQLite database: ${detail}`);
        }
      }
    }

    desktopApiToken = crypto.randomBytes(32).toString('hex');
    await ensureDesktopActionServer();

    const env = {
      ...process.env,
      PORT: String(BACKEND_PORT),
      ULTRON_API_TOKEN: desktopApiToken,
      ULTRON_DESKTOP_ACTION_URL: desktopActionUrl,
      ULTRON_DESKTOP_ACTION_TOKEN: desktopActionToken,
      VOICE_SERVICE_URL: VOICE_ORIGIN,
      CLIENT_DIST_DIR: runtimePaths.clientDistDir,
      MEMORY_DB_PATH: path.join(runtimePaths.dataRoot, 'ultron-memory.db'),
      DATABASE_URL: databaseUrl,
      ULTRON_SETTINGS_PATH: path.join(runtimePaths.dataRoot, 'ultron-settings.json'),
      ULTRON_VAULT_PATH: path.join(runtimePaths.dataRoot, 'ultron-vault.enc'),
      MODULES_STORE_DIR: path.join(runtimePaths.dataRoot, 'modules-store'),
      MODULES_DATA_DIR: path.join(runtimePaths.dataRoot, 'modules'),
      BROWSER_PROFILES_DIR: path.join(runtimePaths.dataRoot, 'browser-profiles'),
      BROWSER_SCREENSHOTS_DIR: path.join(runtimePaths.dataRoot, 'browser-screenshots'),
      BROWSER_DOWNLOADS_DIR: path.join(runtimePaths.dataRoot, 'browser-downloads'),
      DISABLE_REDIS: process.env.DISABLE_REDIS || 'true'
    };

    const entryScript = path.join(runtimePaths.serverRoot, 'src', 'index.js');
    if (!fsSync.existsSync(entryScript)) {
      const msg = `Server entry script missing at ${entryScript}`;
      appendDesktopLog(msg);
      throw new Error(msg);
    }

    const execCmd = app.isPackaged ? process.execPath : 'node';
    if (app.isPackaged) env.ELECTRON_RUN_AS_NODE = '1';

    const serverLogPath = path.join(runtimePaths.logsDir, 'server.log');
    const logStream = fsSync.createWriteStream(serverLogPath, { flags: 'a' });
    appendDesktopLog(`Spawning backend (${execCmd} ${entryScript})`);

    backendProcess = spawn(execCmd, [entryScript], {
      cwd: runtimePaths.serverRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    backendProcess.stdout?.pipe(logStream);
    backendProcess.stderr?.pipe(logStream);
    backendOwnedByDesktop = true;
    serviceTelemetry.backend.owned = true;

    let earlyExitError = null;
    backendProcess.once('exit', code => {
      const procExitedBeforeReady = serviceTelemetry.backend.status !== 'ONLINE';
      backendProcess = null;
      if (isQuitting || isRestarting || IS_SMOKE_TEST) return;
      earlyExitError = `Backend exited prematurely with code ${code}. See ${serverLogPath}`;
      appendDesktopLog(earlyExitError);
      serviceTelemetry.backend.status = 'CRASHED';
      serviceTelemetry.backend.lastError = earlyExitError;
      emitDesktopEvent({ type: 'services:status', services: getServiceStatusSnapshot() });
      if (!procExitedBeforeReady && canAttemptRestart(serviceTelemetry.backend)) {
        serviceTelemetry.backend.restarts += 1;
        serviceTelemetry.backend.restartTimestamps.push(Date.now());
        serviceTelemetry.backend.status = 'RECOVERING';
        emitDesktopEvent({ type: 'services:status', services: getServiceStatusSnapshot() });
        setTimeout(() => { void startBackendIfNeeded(); }, 1500).unref();
      }
    });

    session.defaultSession.webRequest.onBeforeSendHeaders(
      { urls: [`${BACKEND_ORIGIN}/api/*`] },
      (details, callback) => {
        callback({
          requestHeaders: {
            ...details.requestHeaders,
            Authorization: `Bearer ${desktopApiToken}`
          }
        });
      }
    );

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (earlyExitError) {
        serviceTelemetry.backend.status = 'FAILED';
        throw new Error(earlyExitError);
      }
      if (await checkHttpHealth(`${BACKEND_ORIGIN}/api/health`)) {
        serviceTelemetry.backend.status = 'ONLINE';
        serviceTelemetry.backend.lastError = null;
        appendDesktopLog('Backend online and healthy.');
        return;
      }
      await new Promise(r => setTimeout(r, 250));
    }
    serviceTelemetry.backend.status = 'FAILED';
    const timeoutErr = `ULTRON local backend did not start within 20 seconds. Inspect logs at ${serverLogPath}`;
    appendDesktopLog(timeoutErr);
    throw new Error(timeoutErr);
  })().finally(() => {
    backendStartPromise = null;
  });

  return backendStartPromise;
}

async function startVoiceServiceIfNeeded() {
  if (voiceStartPromise) return voiceStartPromise;
  voiceStartPromise = (async () => {
    if (IS_SMOKE_TEST) {
      serviceTelemetry.voice.status = 'SKIPPED_SMOKE';
      return;
    }
    if ((voiceProcess && !voiceProcess.killed) || (await checkHttpHealth(`${VOICE_ORIGIN}/health`))) {
      voiceOwnedByDesktop = Boolean(voiceProcess && !voiceProcess.killed);
      serviceTelemetry.voice.status = 'ONLINE';
      serviceTelemetry.voice.owned = voiceOwnedByDesktop;
      return;
    }

    const venvPython = path.join(runtimePaths.voiceRoot, '.venv', 'Scripts', 'python.exe');
    const pythonBin = fsSync.existsSync(venvPython) ? venvPython : 'python';
    const entryApp = path.join(runtimePaths.voiceRoot, 'app', 'main.py');

    if (!fsSync.existsSync(entryApp)) {
      serviceTelemetry.voice.status = 'UNAVAILABLE';
      serviceTelemetry.voice.lastError = 'voice-service directory not found.';
      appendDesktopLog(serviceTelemetry.voice.lastError);
      return;
    }

    await fs.mkdir(runtimePaths.logsDir, { recursive: true });
    const logStream = fsSync.createWriteStream(path.join(runtimePaths.logsDir, 'voice-service.log'), { flags: 'a' });
    appendDesktopLog(`Spawning voice-service (${pythonBin} -m uvicorn app.main:app)`);

    const env = {
      ...process.env,
      VOICE_HOST: '127.0.0.1',
      VOICE_PORT: String(VOICE_PORT),
      ULTRON_CORE_URL: BACKEND_ORIGIN,
      WHISPER_DEVICE: process.env.WHISPER_DEVICE || 'cpu',
      WHISPER_COMPUTE_TYPE: process.env.WHISPER_COMPUTE_TYPE || 'int8'
    };

    voiceProcess = spawn(
      pythonBin,
      ['-m', 'uvicorn', 'app.main:app', '--app-dir', runtimePaths.voiceRoot, '--host', '127.0.0.1', '--port', String(VOICE_PORT)],
      { cwd: runtimePaths.voiceRoot, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    voiceProcess.stdout?.pipe(logStream);
    voiceProcess.stderr?.pipe(logStream);
    voiceOwnedByDesktop = true;
    serviceTelemetry.voice.owned = true;
    serviceTelemetry.voice.status = 'STARTING';

    voiceProcess.once('exit', code => {
      voiceProcess = null;
      if (isQuitting || isRestarting) return;
      serviceTelemetry.voice.status = 'DEGRADED';
      serviceTelemetry.voice.lastError = `Voice service exited (${code})`;
      appendDesktopLog(serviceTelemetry.voice.lastError);
      emitDesktopEvent({ type: 'services:status', services: getServiceStatusSnapshot() });
      if (canAttemptRestart(serviceTelemetry.voice)) {
        serviceTelemetry.voice.restarts += 1;
        serviceTelemetry.voice.restartTimestamps.push(Date.now());
        setTimeout(() => { void startVoiceServiceIfNeeded(); }, 2000).unref();
      }
    });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await checkHttpHealth(`${VOICE_ORIGIN}/health`)) {
        serviceTelemetry.voice.status = 'ONLINE';
        serviceTelemetry.voice.lastError = null;
        appendDesktopLog('Voice service online and healthy.');
        emitDesktopEvent({ type: 'services:status', services: getServiceStatusSnapshot() });
        return;
      }
      await new Promise(r => setTimeout(r, 400));
    }
  })().finally(() => {
    voiceStartPromise = null;
  });

  return voiceStartPromise;
}

function getServiceStatusSnapshot() {
  return {
    backend: { ...serviceTelemetry.backend },
    voice: { ...serviceTelemetry.voice },
    trayVoiceState: { ...trayVoiceState }
  };
}

function sendDesktopNotification(title, body) {
  if (!desktopSettings.desktopNotifications || !Notification.isSupported()) return false;
  const n = new Notification({
    title,
    body,
    icon: path.join(DESKTOP_ROOT, 'assets', 'ultron.png')
  });
  n.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  n.show();
  return true;
}

function startMonitors() {
  if (!notificationPollTimer) {
    notificationPollTimer = setInterval(async () => {
      if (!desktopSettings.desktopNotifications) return;
      try {
        const headers = desktopApiToken ? { Authorization: `Bearer ${desktopApiToken}` } : {};
        const res = await fetch(`${BACKEND_ORIGIN}/api/outreach/approvals?status=PENDING`, {
          headers,
          signal: AbortSignal.timeout(2000)
        });
        if (!res.ok) return;
        const data = await res.json();
        for (const approval of data.approvals || []) {
          if (!seenApprovalIds.has(approval.id)) {
            seenApprovalIds.add(approval.id);
            sendDesktopNotification('ULTRON Approval Required', `${approval.actionType}: ${approval.reason}`);
          }
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 15_000);
    notificationPollTimer.unref();
  }

  if (!healthMonitorTimer) {
    healthMonitorTimer = setInterval(async () => {
      const [bUp, vUp] = await Promise.all([
        checkHttpHealth(`${BACKEND_ORIGIN}/api/health`),
        checkHttpHealth(`${VOICE_ORIGIN}/health`)
      ]);
      serviceTelemetry.backend.status = bUp ? 'ONLINE' : (serviceTelemetry.backend.status === 'RECOVERING' ? 'RECOVERING' : 'OFFLINE');
      serviceTelemetry.voice.status = vUp ? 'ONLINE' : (serviceTelemetry.voice.status === 'STARTING' ? 'STARTING' : 'OFFLINE');
      emitDesktopEvent({ type: 'services:status', services: getServiceStatusSnapshot() });
    }, 5_000);
    healthMonitorTimer.unref();
  }
}

function createTray() {
  const iconPath = path.join(DESKTOP_ROOT, 'assets', 'ultron.png');
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('ULTRON Personal AI');

  rebuildTrayMenu = () => {
    const menu = Menu.buildFromTemplate([
      {
        label: 'Open ULTRON',
        click: () => {
          mainWindow?.show();
          mainWindow?.focus();
        }
      },
      { type: 'separator' },
      {
        label: 'Start Listening',
        click: () => {
          trayVoiceState.listening = true;
          emitDesktopEvent({ type: 'voice:command', command: 'start-listening' });
          rebuildTrayMenu();
        }
      },
      {
        label: 'Pause Listening',
        click: () => {
          trayVoiceState.listening = false;
          emitDesktopEvent({ type: 'voice:command', command: 'pause-listening' });
          rebuildTrayMenu();
        }
      },
      {
        label: 'Mute Microphone',
        type: 'checkbox',
        checked: trayVoiceState.muted,
        click: item => {
          trayVoiceState.muted = item.checked;
          emitDesktopEvent({ type: 'voice:command', command: 'set-muted', value: item.checked });
          rebuildTrayMenu();
        }
      },
      {
        label: trayVoiceState.wakeWordEnabled ? 'Disable Wake Word ("Ultron")' : 'Enable Wake Word ("Ultron")',
        click: () => {
          trayVoiceState.wakeWordEnabled = !trayVoiceState.wakeWordEnabled;
          emitDesktopEvent({ type: 'voice:command', command: 'set-wakeword', value: trayVoiceState.wakeWordEnabled });
          rebuildTrayMenu();
        }
      },
      { type: 'separator' },
      {
        label: 'System Status',
        click: async () => {
          try {
            const headers = desktopApiToken ? { Authorization: `Bearer ${desktopApiToken}` } : {};
            const res = await fetch(`${BACKEND_ORIGIN}/api/system/metrics`, { headers, signal: AbortSignal.timeout(2500) });
            if (res.ok) {
              const { metrics } = await res.json();
              const gpuTxt = metrics.gpu?.available ? `GPU ${metrics.gpu.utilizationPercent}% (${metrics.gpu.vramUsedMb} MiB)` : 'GPU N/A';
              sendDesktopNotification(
                'ULTRON System Status',
                `CPU ${metrics.cpu.usagePercent}% | RAM ${metrics.ram.usedGb}/${metrics.ram.totalGb} GB | ${gpuTxt} | Ollama: ${metrics.ollama.ok ? metrics.ollama.activeModel : 'OFFLINE'}`
              );
            }
          } catch {
            sendDesktopNotification('ULTRON System Status', `Backend: ${serviceTelemetry.backend.status} | Voice: ${serviceTelemetry.voice.status}`);
          }
          mainWindow?.show();
          emitDesktopEvent({ type: 'navigate', tab: 'system' });
        }
      },
      {
        label: 'Restart ULTRON',
        click: () => {
          performCleanRestart();
        }
      },
      {
        label: 'Exit ULTRON',
        click: () => {
          isQuitting = true;
          app.quit();
        }
      }
    ]);
    tray.setContextMenu(menu);
  };

  rebuildTrayMenu();
  tray.on('double-click', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
}

function stopChildServices() {
  if (notificationPollTimer) clearInterval(notificationPollTimer);
  if (healthMonitorTimer) clearInterval(healthMonitorTimer);
  if (desktopActionServer) {
    try { desktopActionServer.close(); } catch { /* ignore */ }
    desktopActionServer = null;
  }
  if (backendOwnedByDesktop && backendProcess) killProcessTree(backendProcess);
  if (voiceOwnedByDesktop && voiceProcess) killProcessTree(voiceProcess);
}

let cachedAppLauncher = null;
async function launchAppViaMainProcess(appId) {
  const validated = validateIpcRequest('ultron:apps:launch', { appId });
  if (!cachedAppLauncher) {
    const launcherUrl = pathToFileURL(path.join(runtimePaths.serverRoot, 'src', 'system', 'appLauncher.js')).href;
    cachedAppLauncher = await import(launcherUrl);
  }
  const result = await cachedAppLauncher.launchAllowlistedAppLocal(validated.appId, { viaElectronMain: true });
  appendDesktopLog(`App launch [${validated.appId}]: launched=${result.launched} verified=${result.verified} pid=${result.pid ?? 'none'}`);
  return result;
}

async function ensureDesktopActionServer() {
  if (desktopActionServer) return;
  desktopActionToken = crypto.randomBytes(32).toString('hex');
  desktopActionServer = http.createServer(async (req, res) => {
    try {
      const provided = String(req.headers['x-ultron-desktop-token'] || '');
      const a = Buffer.from(provided, 'utf8');
      const b = Buffer.from(desktopActionToken, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized desktop action request.' }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/launch-app') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Not found.' }));
        return;
      }
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 8192) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Payload too large.' }));
          return;
        }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const result = await launchAppViaMainProcess(body?.appId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      const status = err?.code === 'IPC_PAYLOAD_INVALID' ? 400 : 500;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, launched: false, verified: false, error: err?.message || String(err) }));
    }
  });
  await new Promise(resolve => {
    desktopActionServer.listen(0, '127.0.0.1', () => {
      const addr = desktopActionServer.address();
      desktopActionUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
}

function performCleanRestart() {
  isRestarting = true;
  isQuitting = true;
  stopChildServices();
  app.relaunch();
  app.exit(0);
}

async function checkUpdatesSafe() {
  if (!app.isPackaged) {
    return {
      ok: false,
      checked: false,
      reason: 'UNPACKAGED_DEV_MODE',
      message: 'Auto-update checks require a packaged Electron Builder release.'
    };
  }
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = false;
    const result = await autoUpdater.checkForUpdates();
    return {
      ok: true,
      checked: true,
      updateAvailable: Boolean(result?.updateInfo?.version && result.updateInfo.version !== app.getVersion()),
      version: result?.updateInfo?.version || app.getVersion(),
      message: `Latest version: ${result?.updateInfo?.version || app.getVersion()}`
    };
  } catch (error) {
    return {
      ok: false,
      checked: true,
      reason: 'UPDATE_FEED_UNREACHABLE',
      message: error?.message || 'Update server unreachable (offline).'
    };
  }
}

function registerSecureIpc() {
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_event, payload) => {
      const validated = validateIpcRequest(channel, payload);
      return fn(validated);
    });
  };

  handle('ultron:app:get-info', () => {
    const cipher = new DesktopCredentialCipher({ safeStorage });
    return {
      name: 'ULTRON',
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      platform: process.platform,
      backendUrl: BACKEND_ORIGIN,
      voiceUrl: VOICE_ORIGIN,
      dpapiAvailable: Boolean(safeStorage?.isEncryptionAvailable?.()),
      encryptionReady: Boolean(cipher)
    };
  });

  handle('ultron:app:restart', () => {
    setTimeout(() => performCleanRestart(), 100);
    return { restarting: true };
  });

  handle('ultron:services:status', () => getServiceStatusSnapshot());

  handle('ultron:settings:get', () => desktopSettings);

  handle('ultron:settings:set', async patch => saveDesktopSettings(patch));

  handle('ultron:window:control', ({ action }) => {
    if (!mainWindow) return { ok: false };
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (action === 'hide-to-tray') {
      mainWindow.hide();
    } else if (action === 'show') {
      mainWindow.show();
      mainWindow.focus();
    }
    return { ok: true, action };
  });

  handle('ultron:notify', ({ title, body }) => ({
    sent: sendDesktopNotification(title, body)
  }));

  handle('ultron:updates:check', async () => checkUpdatesSafe());

  handle('ultron:apps:launch', async ({ appId }) => launchAppViaMainProcess(appId));

  handle('ultron:workspace:read-log', async ({ filename }) => {
    const content = await readDesignatedLog(runtimePaths.logsDir, filename);
    return { filename, content: content.slice(-16_000) };
  });
}

async function createMainWindow() {
  const iconPath = path.join(DESKTOP_ROOT, 'assets', 'ultron.png');
  const startHidden = !IS_SMOKE_TEST && (desktopSettings.launchMinimized || LAUNCHED_WITH_FLAG);

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 960,
    minHeight: 680,
    show: !startHidden && !IS_SMOKE_TEST,
    title: 'ULTRON — Personal Autonomous System',
    backgroundColor: '#090909',
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  });

  mainWindow.on('close', event => {
    if (!isQuitting && desktopSettings.minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
      emitDesktopEvent({ type: 'hidden-to-tray' });
    }
  });

  const targetUrl = process.env.ULTRON_CLIENT_URL || BACKEND_ORIGIN;
  await mainWindow.loadURL(targetUrl);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    runtimePaths = resolveRuntimePaths();
    await loadDesktopSettings();
    registerSecureIpc();
    await startBackendIfNeeded();
    await createMainWindow();

    if (!IS_SMOKE_TEST) {
      createTray();
      startMonitors();
      void startVoiceServiceIfNeeded();
    } else {
      const hasBridge = await mainWindow.webContents.executeJavaScript(
        'Boolean(window.ultronDesktop && window.ultronDesktop.isDesktop && !window.require)'
      );
      const info = await mainWindow.webContents.executeJavaScript('window.ultronDesktop.getAppInfo()');
      console.log('[ULTRON DESKTOP SMOKE]', JSON.stringify({ hasBridge, info }));
      isQuitting = true;
      app.quit();
    }
  }).catch(err => {
    appendDesktopLog(`FATAL startup error: ${err?.stack || err?.message || err}`);
    console.error('[ULTRON DESKTOP FATAL]', err);
    isQuitting = true;
    app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopChildServices();
  });

  app.on('window-all-closed', () => {
    if (isQuitting || process.platform !== 'darwin') {
      if (!desktopSettings.minimizeToTray || isQuitting) {
        app.quit();
      }
    }
  });
}
