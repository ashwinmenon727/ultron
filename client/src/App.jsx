import React, { useEffect, useState } from 'react';
import {
  Activity,
  BrainCircuit,
  BriefcaseBusiness,
  ChevronRight,
  Command,
  Gauge,
  Globe,
  Mail,
  Menu,
  MessageSquare,
  Mic,
  Network,
  Plus,
  Send,
  Settings2,
  ShieldAlert,
  Square,
  Workflow,
  X,
  Zap
} from 'lucide-react';
import CoreVisual3D from './components/CoreVisual3D.jsx';
import MissionPlanner from './components/MissionPlanner.jsx';
import VoicePanel from './components/VoicePanel.jsx';
import ModuleForge from './components/ModuleForge.jsx';
import BrowserOperator from './components/BrowserOperator.jsx';
import JobIntelligence from './components/JobIntelligence.jsx';
import CommunicationsCenter from './components/CommunicationsCenter.jsx';
import AgentNetwork from './components/AgentNetwork.jsx';
import MemoryCore from './components/MemoryCore.jsx';
import SystemMonitor from './components/SystemMonitor.jsx';
import SettingsPanel from './components/SettingsPanel.jsx';
import MarkdownMessage from './components/MarkdownMessage.jsx';
import ApprovalModal from './components/ApprovalModal.jsx';
import { useUltronVoice } from './hooks/useUltronVoice.js';

const API = 'http://127.0.0.1:4100/api';

const nav = [
  { label: 'Central Intelligence', icon: Command, id: 'overview' },
  { label: 'Mission Control', icon: Workflow, id: 'missions' },
  { label: 'Agent Network', icon: Network, id: 'agents' },
  { label: 'Browser Automation', icon: Globe, id: 'browser' },
  { label: 'Job Applications', icon: BriefcaseBusiness, id: 'jobs' },
  { label: 'Email Automation', icon: Mail, id: 'email' },
  { label: 'Personal Memory', icon: BrainCircuit, id: 'memory' },
  { label: 'Module Forge', icon: Plus, id: 'modules' },
  { label: 'Voice Assistant', icon: Mic, id: 'voice' },
  { label: 'System Monitor', icon: Gauge, id: 'system' },
  { label: 'Settings', icon: Settings2, id: 'settings' }
];

const CORE_STATE_TABS = [
  { id: 'idle', label: 'IDLE' },
  { id: 'listening', label: 'LISTENING' },
  { id: 'thinking', label: 'THINKING' },
  { id: 'speaking', label: 'SPEAKING' },
  { id: 'executing', label: 'EXECUTING' },
  { id: 'error', label: 'ERROR' }
];

const STATE_CAPTIONS = {
  idle: 'STANDING BY FOR OPERATOR DIRECTIVE',
  wake_detected: 'WAKE SIGNAL CONFIRMED',
  listening: 'CAPTURING SPOKEN AUDIO',
  processing: 'TRANSCRIBING LOCAL AUDIO',
  thinking: 'REASONING OVER LOCAL CONTEXT',
  speaking: 'SYNTHESIZING OFFLINE SPEECH',
  executing: 'EXECUTING LOCAL OPERATION',
  awaiting_approval: 'OPERATOR AUTHORIZATION REQUIRED',
  error: 'SYSTEM FAULT DETECTED'
};

const RISKY_COMMAND_RE = /\b(delete|remove|wipe|erase|purge|send|submit|run\s+command|execute\s+command|powershell|cmd|shell)\b/i;

export default function App() {
  const [overview, setOverview] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const [backendApprovals, setBackendApprovals] = useState([]);
  const [dismissedApprovalIds, setDismissedApprovalIds] = useState(() => new Set());
  const [pendingRiskyAction, setPendingRiskyAction] = useState(null);
  const [approvalBusy, setApprovalBusy] = useState(false);

  const [serviceStatus, setServiceStatus] = useState(null);
  const [lowPowerMode, setLowPowerMode] = useState(false);
  const [active, setActive] = useState('overview');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [statePreview, setStatePreview] = useState(null);

  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [stopNotice, setStopNotice] = useState('');
  const [apiState, setApiState] = useState('CONNECTING');
  const voice = useUltronVoice({ apiBase: API, sessionId: 'default' });

  async function refresh() {
    try {
      const [ovR, mR, apR, setR] = await Promise.all([
        fetch(`${API}/overview`),
        fetch(`${API}/system/metrics`),
        fetch(`${API}/system/approvals`),
        fetch(`${API}/system/settings`)
      ]);
      if (!ovR.ok) throw new Error('overview');
      setOverview(await ovR.json());
      if (mR.ok) setMetrics((await mR.json()).metrics || null);
      if (apR.ok) setBackendApprovals((await apR.json()).approvals || []);
      if (setR.ok) {
        const sData = await setR.json();
        if (typeof sData.settings?.lowPowerMode === 'boolean') {
          setLowPowerMode(sData.settings.lowPowerMode);
        }
      }
      if (window.ultronDesktop?.getServiceStatus) {
        setServiceStatus(await window.ultronDesktop.getServiceStatus());
      }
      setApiState('ONLINE');
    } catch {
      setApiState('API OFFLINE');
    }
  }

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, []);

  // Tray & Electron desktop shell event wiring
  useEffect(() => {
    if (!window.ultronDesktop?.onDesktopEvent) return undefined;
    return window.ultronDesktop.onDesktopEvent(payload => {
      if (!payload) return;
      if (payload.type === 'navigate' && payload.tab) {
        setActive(payload.tab);
        setDrawerOpen(false);
      } else if (payload.type === 'services:status') {
        setServiceStatus(payload.services || null);
      } else if (payload.type === 'voice:command') {
        if (payload.command === 'start-listening') void voice.startMicrophone();
        else if (payload.command === 'pause-listening') voice.setMicPaused(true);
        else if (payload.command === 'set-muted') voice.setMicMuted(Boolean(payload.value));
        else if (payload.command === 'set-wakeword') voice.setWakeWordEnabled(Boolean(payload.value));
      }
    });
  }, [voice]);

  // Keyboard shortcuts: Esc closes drawer, Ctrl+1..9 tabs, Ctrl+M mute mic, Ctrl+Shift+V toggle mic
  useEffect(() => {
    const onKeyDown = e => {
      if (e.key === 'Escape') {
        setDrawerOpen(false);
        setTranscriptOpen(false);
      } else if (e.ctrlKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1;
        if (nav[idx]) {
          e.preventDefault();
          setActive(nav[idx].id);
          setDrawerOpen(false);
        }
      } else if (e.ctrlKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        voice.setMicMuted(m => !m);
      } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        if (voice.micActive) voice.stopMicrophone();
        else void voice.startMicrophone();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [voice]);

  async function dispatchDirective(text) {
    setBusy(true);
    setStatePreview(null);
    setStopNotice('');
    try {
      await voice.sendTypedMessage(text);
    } finally {
      setBusy(false);
      refresh();
    }
  }

  async function sendMessage(event) {
    event.preventDefault();
    const text = message.trim();
    if (!text || busy) return;
    setMessage('');

    if (RISKY_COMMAND_RE.test(text)) {
      setPendingRiskyAction({
        kind: 'COMMAND_CONFIRM',
        title: 'Confirm Sensitive Directive',
        detail: text,
        source: 'DIRECTIVE INPUT',
        createdAt: new Date().toISOString()
      });
      return;
    }

    await dispatchDirective(text);
  }

  async function handleStopAll() {
    setBusy(false);
    setPendingRiskyAction(null);
    setStatePreview(null);
    voice.interruptNow();
    if (voice.micActive) {
      voice.stopMicrophone();
    }
    try {
      const res = await fetch(`${API}/system/stop-all`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.stopped) {
        setStopNotice(
          `HALTED · ${data.stopped.plansCancelled} plan(s), ${data.stopped.browserTasksCancelled} browser task(s)`
        );
      } else {
        setStopNotice('HALTED LOCAL AUDIO & INPUT');
      }
    } catch {
      setStopNotice('HALTED LOCAL VOICE · API UNREACHABLE');
    }
    refresh();
  }

  async function toggleLowPower() {
    const nextVal = !lowPowerMode;
    setLowPowerMode(nextVal);
    try {
      await fetch(`${API}/system/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lowPowerMode: nextVal })
      });
    } catch {
      // Keep local override if backend offline
    }
  }

  async function handleModalApprove(item) {
    if (item.kind === 'COMMAND_CONFIRM') {
      const cmd = item.detail;
      setPendingRiskyAction(null);
      await dispatchDirective(cmd);
      return;
    }

    setApprovalBusy(true);
    try {
      await fetch(`${API}${item.approveEndpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item.approveBody || {})
      });
      await refresh();
      setForceApprovalsModal(false);
    } finally {
      setApprovalBusy(false);
    }
  }

  async function handleModalDeny(item) {
    if (item.kind === 'COMMAND_CONFIRM') {
      setPendingRiskyAction(null);
      setStopNotice('DENIED RISKY DIRECTIVE');
      return;
    }

    setApprovalBusy(true);
    try {
      await fetch(`${API}${item.rejectEndpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item.rejectBody || {})
      });
      await refresh();
      setForceApprovalsModal(false);
    } finally {
      setApprovalBusy(false);
    }
  }

  const modules = overview?.modules || [];
  const enabledCount = modules.filter(m => m.enabled).length;
  const title = nav.find(n => n.id === active)?.label || 'Central Intelligence';
  const aiOnline = overview?.system?.state === 'ONLINE';
  const activeModel = metrics?.ollama?.activeModel || overview?.system?.model || 'qwen3:4b';
  const runningTasks = metrics?.tasks?.totalRunning ?? 0;

  let liveCoreState = 'idle';
  if (apiState === 'API OFFLINE' || voice.voiceError) liveCoreState = 'error';
  else if (voice.voiceState === 'WAKE_DETECTED') liveCoreState = 'wake_detected';
  else if (voice.voiceState === 'LISTENING') liveCoreState = 'listening';
  else if (voice.voiceState === 'PROCESSING') liveCoreState = 'processing';
  else if (voice.voiceState === 'SPEAKING') liveCoreState = 'speaking';
  else if (busy) liveCoreState = 'thinking';
  else if (backendApprovals.length > 0 || pendingRiskyAction) liveCoreState = 'awaiting_approval';
  else if (runningTasks > 0) liveCoreState = 'executing';

  const effectiveState = statePreview || liveCoreState;
  const activeTabHighlight =
    effectiveState === 'wake_detected' ? 'listening'
      : effectiveState === 'processing' ? 'thinking'
        : effectiveState === 'awaiting_approval' ? 'executing'
          : effectiveState;

  const messages = voice.threadMessages.length > 0
    ? voice.threadMessages.map(m => ({ role: m.role, text: m.content }))
    : [{ role: 'assistant', text: 'Local intelligence initialized. Speak "Ultron" or enter a directive.' }];
  const displayMessages = voice.streamingReply
    ? [...messages, { role: 'assistant', text: voice.streamingReply }]
    : messages;
  const latestAssistant = [...displayMessages].reverse().find(m => m.role === 'assistant');

  const captionHeadline = stopNotice
    ? stopNotice
    : effectiveState === 'idle' && latestAssistant?.text && voice.threadMessages.length > 0
      ? latestAssistant.text.replace(/[#*`>_~]/g, '').replace(/\s+/g, ' ').slice(0, 88)
      : (STATE_CAPTIONS[effectiveState] || STATE_CAPTIONS.idle);

  const [forceApprovalsModal, setForceApprovalsModal] = useState(false);
  const visibleBackendApproval = backendApprovals.find(a => !dismissedApprovalIds.has(a.id)) || null;
  const activeApprovalItem =
    pendingRiskyAction || ((active === 'overview' || forceApprovalsModal) ? visibleBackendApproval : null);

  const cpuPct = metrics?.cpu?.usagePercent ?? 0;
  const ramText = metrics?.ram ? `${metrics.ram.usedGb}/${metrics.ram.totalGb} GB` : 'MEASURING';
  const vramText = metrics?.gpu?.available ? ` · VRAM ${metrics.gpu.vramUsedMb}/${metrics.gpu.vramTotalMb}M` : '';

  const voiceReadout = voice.micMuted
    ? 'MUTED'
    : voice.micPaused
      ? 'PAUSED'
      : voice.voiceServiceStatus?.offlineReady
        ? voice.voiceState
        : (serviceStatus?.voice?.status || 'OFFLINE');

  const wakeReadout = !voice.wakeWordEnabled
    ? 'DISABLED'
    : voice.voiceServiceStatus?.wakeword?.ready
      ? '"ULTRON" ARMED'
      : 'OFFLINE';

  return (
    <div className="museum-app">
      {/* Top Header Strip */}
      <header className="museum-topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="museum-menu-btn"
            onClick={() => setDrawerOpen(o => !o)}
            aria-label="Toggle navigation menu"
            aria-expanded={drawerOpen}
          >
            <Menu size={15} />
            <span>MENU</span>
          </button>
          <button
            type="button"
            className="local-core-mark"
            onClick={() => {
              setActive('overview');
              setDrawerOpen(false);
            }}
          >
            <span className={`core-dot ${apiState === 'ONLINE' ? 'online' : ''}`} />
            <strong>LOCAL CORE</strong>
          </button>
          {active !== 'overview' && (
            <span className="workspace-crumb">/ {title.toUpperCase()}</span>
          )}
        </div>

        <div className="topbar-right">
          {backendApprovals.length > 0 && (
            <button
              type="button"
              className="approval-alert-pill"
              onClick={() => {
                setDismissedApprovalIds(new Set());
                setForceApprovalsModal(true);
              }}
            >
              <ShieldAlert size={13} />
              <span>{backendApprovals.length} APPROVAL{backendApprovals.length > 1 ? 'S' : ''}</span>
            </button>
          )}
          <button
            type="button"
            className={`power-toggle-btn ${lowPowerMode ? 'active' : ''}`}
            onClick={toggleLowPower}
            title="Throttle WebGL rendering to spare GPU/VRAM for Ollama"
          >
            <Zap size={12} />
            <span>{lowPowerMode ? 'LOW POWER' : '60 FPS'}</span>
          </button>
          <div className="model-readout" title={aiOnline ? 'Ollama connected' : 'Ollama standby'}>
            <span>{activeModel}</span>
            <small>{aiOnline ? 'LIVE' : (overview?.system?.state || 'STANDBY')}</small>
          </div>
        </div>
      </header>

      {/* Hidden Side Menu Drawer (Reaches all 11 screens) */}
      <div
        className={`museum-drawer-overlay ${drawerOpen ? 'open' : ''}`}
        aria-hidden={!drawerOpen}
        onClick={() => setDrawerOpen(false)}
      />
      <aside className={`museum-drawer ${drawerOpen ? 'open' : ''}`} aria-hidden={!drawerOpen}>
        <div className="drawer-head">
          <span>DIRECTORY // MODULES</span>
          <button type="button" className="museum-icon-btn" onClick={() => setDrawerOpen(false)} aria-label="Close navigation menu">
            <X size={16} />
          </button>
        </div>
        <nav className="drawer-nav">
          {nav.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              className={`drawer-item ${active === item.id ? 'selected' : ''}`}
              onClick={() => {
                setActive(item.id);
                setDrawerOpen(false);
              }}
            >
              <span className="drawer-num">{String(idx + 1).padStart(2, '0')}</span>
              <item.icon size={15} />
              <span className="drawer-label">{item.label}</span>
              <ChevronRight size={14} className="drawer-arrow" />
            </button>
          ))}
        </nav>
        <div className="drawer-foot">
          <span>CTRL+1..9 NAVIGATE · CTRL+SHIFT+V MIC</span>
        </div>
      </aside>

      {/* Primary Gallery Sculpture Screen OR Subscreen Workspace */}
      {active === 'overview' ? (
        <main className="museum-stage" aria-label="01 / INTELLIGENCE CORE">
          <div className="backdrop-core-word" aria-hidden="true">CORE</div>

          <div className="sculpture-centerpiece">
            <CoreVisual3D
              state={effectiveState}
              micLevel={voice.micLevel}
              playbackAnalyserRef={voice.playbackAnalyserRef}
              lowPower={lowPowerMode}
            />
          </div>

          {/* Bottom-Left: State, Large Caption, & Minimal Directive Controls */}
          <section className="stage-hud-left">
            <div className="state-kicker">
              <span className={`kicker-dot ${effectiveState === 'error' ? 'fault' : ''}`} />
              <span>01 / INTELLIGENCE CORE · {effectiveState.toUpperCase().replace(/_/g, ' ')}</span>
              {statePreview && (
                <button type="button" className="preview-reset-tag" onClick={() => setStatePreview(null)}>
                  PREVIEW (RESET TO LIVE)
                </button>
              )}
            </div>

            <h1 className="stage-caption">{captionHeadline}</h1>

            {transcriptOpen && (
              <div className="museum-transcript-drawer">
                <div className="transcript-head">
                  <span>CONVERSATION LOG</span>
                  <button type="button" className="museum-icon-btn" onClick={() => setTranscriptOpen(false)}>
                    <X size={13} />
                  </button>
                </div>
                <div className="transcript-scroll">
                  {displayMessages.slice(-8).map((m, i) => (
                    <div className={`chat-line ${m.role}`} key={i}>
                      <span className="chat-prefix">{m.role === 'assistant' ? 'ULTRON' : 'YOU'}</span>
                      {m.role === 'assistant' ? <MarkdownMessage text={m.text} /> : <p>{m.text}</p>}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <form className="museum-command-bar" onSubmit={sendMessage}>
              <input
                value={message}
                onChange={e => setMessage(e.target.value)}
                placeholder='Enter directive or say "Ultron"...'
                aria-label="Enter directive"
              />
              <button
                type="button"
                className={`museum-ctrl-btn ${voice.micActive ? 'mic-live' : ''}`}
                title={voice.micActive ? 'Stop microphone' : 'Start wake word / mic'}
                onClick={() => (voice.micActive ? voice.stopMicrophone() : voice.startMicrophone())}
                aria-label="Toggle microphone"
              >
                <Mic size={15} />
              </button>
              <button
                type="button"
                className={`museum-ctrl-btn ${transcriptOpen ? 'active' : ''}`}
                onClick={() => setTranscriptOpen(o => !o)}
                title="Show conversation log"
                aria-label="Toggle conversation log"
              >
                <MessageSquare size={15} />
              </button>
              <button type="submit" className="museum-send-btn" disabled={busy || !message.trim()} aria-label="Send command">
                <Send size={14} />
              </button>
            </form>
          </section>

          {/* Bottom-Right: Thin Ruled Real Data Rows */}
          <aside className="stage-hud-right" aria-label="Live system telemetry summary">
            <div className="ruled-row" onClick={() => setActive('voice')}>
              <span className="ruled-key">VOICE</span>
              <strong className="ruled-val">{voiceReadout}</strong>
            </div>
            <div className="ruled-row" onClick={() => setActive('voice')}>
              <span className="ruled-key">WAKE WORD</span>
              <strong className="ruled-val">{wakeReadout}</strong>
            </div>
            <div className="ruled-row" onClick={() => setActive('modules')}>
              <span className="ruled-key">MODULES</span>
              <strong className="ruled-val">{enabledCount.toString().padStart(2, '0')} / {modules.length.toString().padStart(2, '0')} ACTIVE</strong>
            </div>
            <div className="ruled-row" onClick={() => setActive('system')}>
              <span className="ruled-key">SYSTEM</span>
              <strong className="ruled-val">CPU {cpuPct}% · {ramText}{vramText}</strong>
            </div>
          </aside>
        </main>
      ) : (
        <main className="museum-workspace">
          <div className="workspace-header-bar">
            <div>
              <span className="workspace-kicker">SUBSYSTEM VIEW</span>
              <h1 className="workspace-title">{title.toUpperCase()}</h1>
            </div>
            <button type="button" className="outline-button compact-btn" onClick={() => setActive('overview')}>
              ← BACK TO CORE
            </button>
          </div>
          <div className="workspace-body">
            {active === 'voice' ? <VoicePanel voice={voice} />
              : active === 'missions' ? <MissionPlanner apiBase={API} />
                : active === 'agents' ? <AgentNetwork apiBase={API} />
                  : active === 'browser' ? <BrowserOperator apiBase={API} />
                    : active === 'jobs' ? <JobIntelligence apiBase={API} />
                      : active === 'email' ? <CommunicationsCenter apiBase={API} />
                        : active === 'memory' ? <MemoryCore apiBase={API} />
                          : active === 'modules' ? <ModuleForge apiBase={API} />
                            : active === 'system' ? <SystemMonitor apiBase={API} />
                              : <SettingsPanel apiBase={API} />}
          </div>
        </main>
      )}

      {/* Bottom Bar: Current-State Tabs + Solid Red STOP ALL */}
      <footer className="museum-bottombar">
        <div className="state-tabs" role="tablist" aria-label="Core state tabs">
          <button
            type="button"
            className={`state-tab ${statePreview === null ? 'live-sync' : ''}`}
            onClick={() => {
              setStatePreview(null);
              if (active !== 'overview') setActive('overview');
            }}
          >
            <Activity size={12} />
            <span>LIVE</span>
          </button>
          {CORE_STATE_TABS.map(tab => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTabHighlight === tab.id}
              className={`state-tab ${activeTabHighlight === tab.id ? 'active' : ''}`}
              onClick={() => {
                if (active !== 'overview') setActive('overview');
                setStatePreview(tab.id === statePreview ? null : tab.id);
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <button type="button" className="stop-all-btn" onClick={handleStopAll}>
          <Square size={13} fill="currentColor" />
          <span>STOP ALL</span>
        </button>
      </footer>

      <ApprovalModal
        item={activeApprovalItem}
        pendingCount={backendApprovals.length}
        busy={approvalBusy}
        onApprove={handleModalApprove}
        onDeny={handleModalDeny}
        onDismiss={
          pendingRiskyAction
            ? () => setPendingRiskyAction(null)
            : () => {
              setForceApprovalsModal(false);
              if (visibleBackendApproval) {
                setDismissedApprovalIds(prev => new Set([...prev, visibleBackendApproval.id]));
              }
            }
        }
      />
    </div>
  );
}
