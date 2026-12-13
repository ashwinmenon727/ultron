import fsSync from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

export const APP_ID_ENUM = z.enum([
  'notepad',
  'calculator',
  'chrome',
  'vscode',
  'explorer',
  'task_manager'
]);

export const SAFE_DESKTOP_APPS = Object.freeze({
  notepad: Object.freeze({
    id: 'notepad',
    label: 'Notepad',
    replyOpen: 'Notepad is open.',
    candidates: [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe')
    ],
    args: [],
    processNames: ['notepad.exe', 'Notepad.exe'],
    allowExplorerFallback: false
  }),
  calculator: Object.freeze({
    id: 'calculator',
    label: 'Calculator',
    replyOpen: 'Calculator is open.',
    candidates: [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'calc.exe')
    ],
    args: [],
    processNames: ['CalculatorApp.exe', 'calc.exe', 'win32calc.exe'],
    allowExplorerFallback: false
  }),
  chrome: Object.freeze({
    id: 'chrome',
    label: 'Google Chrome',
    replyOpen: 'Google Chrome is open.',
    candidates: [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env.LocalAppData || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
    ].filter(Boolean),
    args: [],
    processNames: ['chrome.exe'],
    allowExplorerFallback: false
  }),
  vscode: Object.freeze({
    id: 'vscode',
    label: 'Visual Studio Code',
    replyOpen: 'Visual Studio Code is open.',
    candidates: [
      path.join(process.env.LocalAppData || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft VS Code', 'Code.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft VS Code', 'Code.exe')
    ].filter(Boolean),
    args: [],
    processNames: ['Code.exe'],
    allowExplorerFallback: false
  }),
  explorer: Object.freeze({
    id: 'explorer',
    label: 'File Explorer',
    replyOpen: 'File Explorer is open.',
    candidates: [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')
    ],
    args: [],
    processNames: ['explorer.exe'],
    allowExplorerFallback: false
  }),
  task_manager: Object.freeze({
    id: 'task_manager',
    label: 'Task Manager',
    replyOpen: 'Task Manager is open.',
    candidates: [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'Taskmgr.exe')
    ],
    args: [],
    processNames: ['Taskmgr.exe'],
    allowExplorerFallback: true
  })
});

export function validateAllowlistedAppId(appId) {
  const parsed = APP_ID_ENUM.safeParse(appId);
  if (!parsed.success) {
    const err = new Error(`Application "${appId}" is not on ULTRON's security allowlist.`);
    err.code = 'APP_NOT_ALLOWLISTED';
    err.statusCode = 403;
    throw err;
  }
  return parsed.data;
}

function resolveExecutable(spec) {
  for (const candidate of spec.candidates) {
    if (candidate && fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function listRunningProcessNamesWin() {
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      windowsHide: true,
      timeout: 3000
    });
    const names = new Set();
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('"')) continue;
      const endQuote = trimmed.indexOf('"', 1);
      if (endQuote > 1) {
        names.add(trimmed.slice(1, endQuote).toLowerCase());
      }
    }
    return names;
  } catch {
    return new Set();
  }
}

async function verifyProcessStarted(spec, pid) {
  if (process.platform !== 'win32') {
    if (!pid) return { verified: false, processName: null };
    try {
      process.kill(pid, 0);
      return { verified: true, processName: spec.label };
    } catch {
      return { verified: false, processName: null };
    }
  }

  const wanted = spec.processNames.map(n => n.toLowerCase());
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const running = await listRunningProcessNamesWin();
    const matched = wanted.find(name => running.has(name));
    if (matched) {
      return { verified: true, processName: matched };
    }
    await new Promise(r => setTimeout(r, 250));
  }

  if (pid) {
    try {
      process.kill(pid, 0);
      return { verified: true, processName: spec.processNames[0] || spec.label };
    } catch {
      return { verified: false, processName: null };
    }
  }
  return { verified: false, processName: null };
}

function spawnDetachedBinary(executablePath, args = []) {
  return new Promise(resolve => {
    try {
      const child = spawn(executablePath, args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false
      });
      let settled = false;
      child.once('error', err => {
        if (!settled) {
          settled = true;
          resolve({ spawned: false, pid: null, error: err.message, code: err.code || null });
        }
      });
      setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.unref();
          } catch {
            // ignore
          }
          resolve({ spawned: Boolean(child.pid), pid: child.pid || null, error: null, code: null });
        }
      }, 200);
    } catch (err) {
      resolve({ spawned: false, pid: null, error: err.message, code: err.code || null });
    }
  });
}

/**
 * Directly launches an allowlisted Windows application with shell=false
 * and verifies that the target OS process is running.
 */
export async function launchAllowlistedAppLocal(appId, { viaElectronMain = false } = {}) {
  const validId = validateAllowlistedAppId(appId);
  const spec = SAFE_DESKTOP_APPS[validId];

  if (process.platform !== 'win32') {
    return {
      launched: false,
      verified: false,
      appId: validId,
      label: spec.label,
      pid: null,
      viaElectronMain,
      error: `Desktop app launching for ${spec.label} is only supported on Windows.`
    };
  }

  const executablePath = resolveExecutable(spec);
  if (!executablePath) {
    return {
      launched: false,
      verified: false,
      appId: validId,
      label: spec.label,
      pid: null,
      viaElectronMain,
      error: `${spec.label} executable was not found in standard Windows installation paths.`
    };
  }

  let spawnRes = await spawnDetachedBinary(executablePath, spec.args);

  // Taskmgr.exe carries a UAC/uiAccess manifest; unelevated CreateProcess can return EACCES.
  // Launching the allowlisted Taskmgr.exe via Windows explorer.exe preserves elevation UI cleanly.
  if (!spawnRes.spawned && spec.allowExplorerFallback && spawnRes.code === 'EACCES') {
    const explorerBin = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    if (fsSync.existsSync(explorerBin)) {
      spawnRes = await spawnDetachedBinary(explorerBin, [executablePath]);
    }
  }

  if (!spawnRes.spawned) {
    return {
      launched: false,
      verified: false,
      appId: validId,
      label: spec.label,
      executablePath,
      pid: null,
      viaElectronMain,
      error: spawnRes.error || `Failed to spawn ${spec.label}.`
    };
  }

  const verification = await verifyProcessStarted(spec, spawnRes.pid);
  if (!verification.verified) {
    return {
      launched: false,
      verified: false,
      appId: validId,
      label: spec.label,
      executablePath,
      pid: spawnRes.pid,
      viaElectronMain,
      error: `${spec.label} spawned (PID ${spawnRes.pid || 'unknown'}) but no running process could be verified.`
    };
  }

  return {
    launched: true,
    verified: true,
    appId: validId,
    label: spec.label,
    executablePath,
    pid: spawnRes.pid,
    processName: verification.processName,
    viaElectronMain,
    reply: spec.replyOpen
  };
}

/**
 * Executes an allowlisted Windows desktop app launch. When running under Electron,
 * routes the validated appId through Electron main process's secured loopback handler.
 */
export async function launchDesktopApp(appId) {
  const validId = validateAllowlistedAppId(appId);
  const actionUrl = (process.env.ULTRON_DESKTOP_ACTION_URL || '').trim();
  const actionToken = (process.env.ULTRON_DESKTOP_ACTION_TOKEN || '').trim();

  if (actionUrl && actionToken) {
    const res = await fetch(`${actionUrl.replace(/\/+$/, '')}/launch-app`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Ultron-Desktop-Token': actionToken
      },
      body: JSON.stringify({ appId: validId }),
      signal: AbortSignal.timeout(8000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      throw new Error(data?.error || `Electron desktop launcher returned HTTP ${res.status}.`);
    }
    return data;
  }

  return launchAllowlistedAppLocal(validId, { viaElectronMain: false });
}
