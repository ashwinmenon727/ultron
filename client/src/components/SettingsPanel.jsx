import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Bell, CheckCircle2, KeyRound, Laptop, RefreshCw, Settings2, ShieldCheck, Trash2 } from 'lucide-react';

export default function SettingsPanel({ apiBase }) {
  const [settings, setSettings] = useState(null);
  const [models, setModels] = useState([]);
  const [credentials, setCredentials] = useState([]);
  const [desktopInfo, setDesktopInfo] = useState(null);
  const [credKey, setCredKey] = useState('GMAIL_CLIENT_ID');
  const [credValue, setCredValue] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [updateMsg, setUpdateMsg] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const isElectron = Boolean(window.ultronDesktop?.isDesktop);

  async function refresh() {
    try {
      const [sRes, cRes, mRes] = await Promise.all([
        fetch(`${apiBase}/system/settings`),
        fetch(`${apiBase}/system/credentials`),
        fetch(`${apiBase}/system/metrics`)
      ]);
      if (sRes.ok) {
        const sData = await sRes.json();
        setSettings(sData.settings);
        setCustomModel(sData.settings?.ollamaModel || '');
      }
      if (cRes.ok) {
        const cData = await cRes.json();
        setCredentials(cData.credentials || []);
      }
      if (mRes.ok) {
        const mData = await mRes.json();
        setModels(mData.metrics?.ollama?.installedModels || []);
      }
      if (isElectron) {
        const [info, dSettings] = await Promise.all([
          window.ultronDesktop.getAppInfo(),
          window.ultronDesktop.getDesktopSettings()
        ]);
        setDesktopInfo({ ...info, ...dSettings });
      }
    } catch {
      setError('Cannot reach ULTRON Settings API.');
    }
  }

  useEffect(() => {
    refresh();
  }, [apiBase]);

  async function updateSettings(patch) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/system/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to update settings.');
      } else {
        setSettings(data.settings);
        if (isElectron) {
          const desktopPatch = {};
          if (typeof patch.launchAtStartup === 'boolean') desktopPatch.launchAtStartup = patch.launchAtStartup;
          if (typeof patch.launchMinimized === 'boolean') desktopPatch.launchMinimized = patch.launchMinimized;
          if (typeof patch.minimizeToTray === 'boolean') desktopPatch.minimizeToTray = patch.minimizeToTray;
          if (typeof patch.desktopNotifications === 'boolean') desktopPatch.desktopNotifications = patch.desktopNotifications;
          if (Object.keys(desktopPatch).length > 0) {
            await window.ultronDesktop.updateDesktopSettings(desktopPatch);
          }
        }
        setNotice('Settings saved and applied cleanly.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function saveCredential(e) {
    e.preventDefault();
    if (!credValue.trim()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${apiBase}/system/credentials/${credKey}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: credValue.trim() })
      });
      const data = await res.json();
      if (!res.ok) setError(data.error || 'Failed to store credential.');
      else {
        setCredValue('');
        setNotice(`Encrypted credential ${credKey} stored locally (${data.credential.masked}).`);
        await refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function deleteCredential(key) {
    setBusy(true);
    try {
      await fetch(`${apiBase}/system/credentials/${key}`, { method: 'DELETE' });
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function checkUpdates() {
    if (!isElectron) {
      setUpdateMsg('Desktop updater is only active inside the Electron shell.');
      return;
    }
    const res = await window.ultronDesktop.checkForUpdates();
    setUpdateMsg(res.message);
  }

  async function testNotification() {
    if (!isElectron) {
      setNotice('Desktop notifications require the Electron desktop app.');
      return;
    }
    await window.ultronDesktop.notify('ULTRON Desktop', 'System notifications and tray telemetry are active.');
    setNotice('Sent Windows desktop notification.');
  }

  const perms = settings?.permissions || {};

  return (
    <motion.div
      className="outreach-layout"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
    >
      <section className="panel outreach-card-body">
        <div className="panel-heading">
          <span>
            <Settings2 size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            SYSTEM SETTINGS // PERMISSIONS, MODEL, DESKTOP SHELL & ENCRYPTED VAULT
          </span>
          <div className="voice-head-badges">
            <span className={isElectron ? 'pill status-ok' : 'pill status-muted'}>
              RUNTIME: {isElectron ? `ELECTRON ${desktopInfo?.version || ''}` : 'BROWSER VIEW'}
            </span>
            <button type="button" className="text-button inline-refresh" onClick={refresh}>
              <RefreshCw size={11} /> REFRESH
            </button>
          </div>
        </div>

        {error && <div className="mission-error">{error}</div>}
        {notice && (
          <div className="forge-notice">
            <CheckCircle2 size={14} />
            <span>{notice}</span>
          </div>
        )}

        <div className="action-columns" style={{ padding: 14 }}>
          <div className="step-card">
            <div className="sub-heading"><ShieldCheck size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />AGENT PERMISSIONS</div>
            <label className="perm-check-row">
              <input
                type="checkbox"
                checked={Boolean(perms.requireBrowserDomainApproval)}
                onChange={e => updateSettings({ permissions: { requireBrowserDomainApproval: e.target.checked } })}
              />
              <span>Require domain approval before external browser navigation</span>
            </label>
            <label className="perm-check-row">
              <input
                type="checkbox"
                checked={Boolean(perms.requireJobSubmitApproval)}
                onChange={e => updateSettings({ permissions: { requireJobSubmitApproval: e.target.checked } })}
              />
              <span>Require operator approval before job submissions</span>
            </label>
            <label className="perm-check-row">
              <input
                type="checkbox"
                checked={Boolean(perms.requireEmailSendApproval)}
                onChange={e => updateSettings({ permissions: { requireEmailSendApproval: e.target.checked } })}
              />
              <span>Require operator approval before sending cold emails</span>
            </label>
            <label className="perm-check-row">
              <input
                type="checkbox"
                checked={Boolean(perms.strictSandbox)}
                onChange={e => updateSettings({ permissions: { strictSandbox: e.target.checked } })}
              />
              <span>Enforce strict sandbox isolation for forged modules</span>
            </label>
            <label className="perm-check-row">
              <input
                type="checkbox"
                checked={settings?.allowMemoryStorage !== false}
                onChange={e => updateSettings({ allowMemoryStorage: e.target.checked })}
              />
              <span>Store conversations and extracted memories locally in SQLite (privacy toggle)</span>
            </label>
          </div>

          <div className="step-card">
            <div className="sub-heading"><Laptop size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />WINDOWS DESKTOP &amp; STARTUP</div>
            <label className="perm-check-row">
              <input
                type="checkbox"
                checked={Boolean(settings?.launchAtStartup)}
                onChange={e => updateSettings({ launchAtStartup: e.target.checked })}
              />
              <span>Start ULTRON automatically with Windows</span>
            </label>
            <label className="perm-check-row">
              <input
                type="checkbox"
                checked={Boolean(settings?.launchMinimized)}
                onChange={e => updateSettings({ launchMinimized: e.target.checked })}
              />
              <span>Launch minimized to System Tray</span>
            </label>
            <label className="perm-check-row">
              <input
                type="checkbox"
                checked={Boolean(settings?.minimizeToTray)}
                onChange={e => updateSettings({ minimizeToTray: e.target.checked })}
              />
              <span>Minimize to Windows System Tray when closing window</span>
            </label>
            <label className="perm-check-row">
              <input
                type="checkbox"
                checked={Boolean(settings?.desktopNotifications)}
                onChange={e => updateSettings({ desktopNotifications: e.target.checked })}
              />
              <span>Desktop notifications for approvals &amp; mission completion</span>
            </label>
            <div className="step-pills" style={{ marginTop: 6 }}>
              <button type="button" className="outline-button compact-btn" onClick={testNotification}>
                <Bell size={12} /> Test Notification
              </button>
              <button type="button" className="outline-button compact-btn" onClick={checkUpdates}>
                Check Updates
              </button>
              {isElectron && (
                <button
                  type="button"
                  className="outline-button compact-btn danger-btn"
                  onClick={() => window.ultronDesktop.restartApp()}
                >
                  Restart ULTRON
                </button>
              )}
            </div>
            {updateMsg && <small className="muted-note">{updateMsg}</small>}
          </div>
        </div>

        <div className="action-columns" style={{ padding: '0 14px 14px' }}>
          <div className="step-card">
            <div className="sub-heading">ACTIVE OLLAMA MODEL SELECTION</div>
            <div className="allowlist-form">
              <select
                value={customModel}
                onChange={e => setCustomModel(e.target.value)}
              >
                {models.length === 0 && <option value={customModel || 'qwen3:4b'}>{customModel || 'qwen3:4b'}</option>}
                {models.map(m => (
                  <option key={m.name} value={m.name}>{m.name}</option>
                ))}
              </select>
              <input
                aria-label="Custom Ollama model tag"
                placeholder="Model tag (e.g. qwen3:4b)"
                value={customModel}
                onChange={e => setCustomModel(e.target.value)}
              />
              <button
                type="button"
                className="send-button wide-send"
                disabled={busy || !customModel.trim()}
                onClick={() => updateSettings({ ollamaModel: customModel.trim() })}
              >
                APPLY MODEL
              </button>
            </div>
            <small className="muted-note">
              Current active model: <b>{settings?.ollamaModel || 'qwen3:4b'}</b>
            </small>
          </div>

          <div className="step-card">
            <div className="sub-heading"><KeyRound size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />ENCRYPTED CREDENTIAL VAULT (AES-256-GCM)</div>
            <form className="outreach-form-grid" style={{ padding: 0 }} onSubmit={saveCredential}>
              <div className="allowlist-form">
                <select value={credKey} onChange={e => setCredKey(e.target.value)}>
                  {credentials.map(c => (
                    <option key={c.key} value={c.key}>{c.key}</option>
                  ))}
                </select>
                <input
                  type="password"
                  placeholder="Enter secret value (write-only)"
                  value={credValue}
                  onChange={e => setCredValue(e.target.value)}
                />
                <button type="submit" className="send-button wide-send" disabled={busy || !credValue.trim()}>
                  ENCRYPT & SAVE
                </button>
              </div>
            </form>
            <div className="outreach-sublist" style={{ padding: 0, marginTop: 8 }}>
              {credentials.map(c => (
                <div key={c.key} className="session-mini-row">
                  <div>
                    <span className={c.configured ? 'pill status-ok' : 'pill status-muted'}>
                      {c.configured ? c.masked : 'UNSET'}
                    </span>
                    <strong>{c.key}</strong>
                  </div>
                  {c.configured && c.source === 'encrypted-vault' && (
                    <button type="button" className="outline-button compact-btn danger-btn" onClick={() => deleteCredential(c.key)}>
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    </motion.div>
  );
}
