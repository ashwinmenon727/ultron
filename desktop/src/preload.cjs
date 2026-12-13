const { contextBridge, ipcRenderer } = require('electron');

// Security boundary: contextIsolation=true, nodeIntegration=false, sandbox=true.
// Only strictly allowlisted IPC channels are exposed to the React renderer.
contextBridge.exposeInMainWorld('ultronDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  getAppInfo: () => ipcRenderer.invoke('ultron:app:get-info'),
  restartApp: () => ipcRenderer.invoke('ultron:app:restart'),
  getServiceStatus: () => ipcRenderer.invoke('ultron:services:status'),
  getDesktopSettings: () => ipcRenderer.invoke('ultron:settings:get'),
  updateDesktopSettings: settings => ipcRenderer.invoke('ultron:settings:set', settings),
  windowControl: action => ipcRenderer.invoke('ultron:window:control', { action }),
  notify: (title, body) => ipcRenderer.invoke('ultron:notify', { title, body }),
  checkForUpdates: () => ipcRenderer.invoke('ultron:updates:check'),
  launchApp: appId => ipcRenderer.invoke('ultron:apps:launch', { appId }),
  readLogFile: filename => ipcRenderer.invoke('ultron:workspace:read-log', { filename }),
  onDesktopEvent: callback => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('ultron:desktop-event', handler);
    return () => ipcRenderer.removeListener('ultron:desktop-event', handler);
  }
}));
