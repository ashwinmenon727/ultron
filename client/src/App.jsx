import React, { useEffect, useState } from 'react';
import { Activity, BrainCircuit, BriefcaseBusiness, ChevronRight, Command, Cpu, Gauge, Globe, Mail, Mic, Network, Plus, Radio, Send, Settings2, ShieldCheck, Sparkles, Terminal, Workflow } from 'lucide-react';
import CoreVisual from './components/CoreVisual.jsx';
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

export default function App() {
  const [overview, setOverview] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [serviceStatus, setServiceStatus] = useState(null);
  const [active, setActive] = useState('overview');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [apiState, setApiState] = useState('CONNECTING');
  const voice = useUltronVoice({ apiBase: API, sessionId: 'default' });

  async function refresh() {
    try {
      const [ovR, mR, apR] = await Promise.all([
        fetch(`${API}/overview`),
        fetch(`${API}/system/metrics`),
        fetch(`${API}/outreach/approvals?status=PENDING`)
      ]);
      if (!ovR.ok) throw new Error();
      setOverview(await ovR.json());
      if (mR.ok) setMetrics((await mR.json()).metrics || null);
      if (apR.ok) setPendingApprovals(((await apR.json()).approvals || []).length);
      if (window.ultronDesktop?.getServiceStatus) {
        setServiceStatus(await window.ultronDesktop.getServiceStatus());
      }
      setApiState('ONLINE');
    } catch {
      setApiState('API OFFLINE');
    }
  }
  useEffect(() => { refresh(); const timer = setInterval(refresh, 5000); return () => clearInterval(timer); }, []);

  // Tray & Electron desktop shell event wiring
  useEffect(() => {
    if (!window.ultronDesktop?.onDesktopEvent) return undefined;
    return window.ultronDesktop.onDesktopEvent(payload => {
      if (!payload) return;
      if (payload.type === 'navigate' && payload.tab) {
        setActive(payload.tab);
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

  // Keyboard shortcuts: Ctrl+1..9 tabs, Ctrl+M mute mic, Ctrl+Shift+V toggle mic
  useEffect(() => {
    const onKeyDown = e => {
      if (e.ctrlKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1;
        if (nav[idx]) {
          e.preventDefault();
          setActive(nav[idx].id);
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

  async function sendMessage(event) {
    event.preventDefault(); const text = message.trim(); if (!text || busy) return;
    setMessage(''); setBusy(true);
    try { await voice.sendTypedMessage(text); }
    finally { setBusy(false); refresh(); }
  }

  const messages = voice.threadMessages.length > 0
    ? voice.threadMessages.map(m => ({ role: m.role, text: m.content }))
    : [{ role: 'assistant', text: 'Systems initialized. I am ULTRON. My local interface is online; speak or type below.' }];
  const displayMessages = voice.streamingReply
    ? [...messages, { role: 'assistant', text: voice.streamingReply }]
    : messages;

  const modules = overview?.modules || [];
  const activity = overview?.activity || [];
  const enabledCount = modules.filter(m => m.enabled).length;
  const title = nav.find(n => n.id === active)?.label || 'Central Intelligence';
  const aiOnline = overview?.system?.state === 'ONLINE';
  const activeModel = overview?.system?.model || 'qwen3:4b';
  const runningTasks = metrics?.tasks?.totalRunning ?? 0;

  let coreState = 'idle';
  if (apiState === 'API OFFLINE' || voice.voiceError) coreState = 'error';
  else if (voice.voiceState === 'WAKE_DETECTED') coreState = 'wake_detected';
  else if (voice.voiceState === 'LISTENING') coreState = 'listening';
  else if (voice.voiceState === 'PROCESSING') coreState = 'processing';
  else if (voice.voiceState === 'SPEAKING') coreState = 'speaking';
  else if (busy) coreState = 'thinking';
  else if (pendingApprovals > 0) coreState = 'awaiting_approval';
  else if (runningTasks > 0) coreState = 'executing';

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark"><span /></div><div><div className="brand-name">ULTRON<span>_</span></div><div className="brand-sub">PERSONAL INTELLIGENCE</div></div></div>
      <div className="side-label">OPERATIONS</div>
      <nav>{nav.map(item => <button key={item.id} className={`nav-item ${active === item.id ? 'selected' : ''}`} onClick={() => setActive(item.id)}><item.icon size={17}/><span>{item.label}</span>{active === item.id && <ChevronRight size={14} className="nav-arrow"/>}</button>)}</nav>
      <div className="sidebar-bottom"><div className="user-chip"><div className="user-avatar">U</div><div><strong>LOCAL OPERATOR</strong><small>Single-user instance</small></div><Settings2 size={16}/></div><div className="privacy-note"><ShieldCheck size={14}/> LOCAL-FIRST CONTROL</div></div>
    </aside>

    <main className="main-area">
      <header className="topbar"><div className="breadcrumb">ULTRON <span>/</span> {title.toUpperCase()}</div><div className="top-status"><span className={`status-dot ${apiState === 'ONLINE' ? 'live' : ''}`}/><span>{apiState}</span><span className="top-divider"/><Cpu size={15}/><span>{activeModel}</span><span className="top-divider"/><span className="version">BUILD 0.2.0</span></div></header>
      <div className="content">
        <section className="welcome-row"><div><div className="eyebrow"><span className="eyebrow-line"/> PERSONAL AUTONOMOUS SYSTEM</div><h1>{active === 'overview' ? <>Good to see you, <em>Operator.</em></> : title}</h1><p className="subheading">{active === 'overview' ? 'Your intelligence workspace is standing by.' : `ULTRON ${title.toLowerCase()} workspace — local-first execution enabled.`}</p></div><div className="date-chip"><Radio size={14}/> LOCAL INSTANCE <b>01</b></div></section>

        {active === 'overview' ? <>
          <section className="hero-grid">
            <div className="core-panel panel"><div className="panel-heading"><span>01 / INTELLIGENCE CORE</span><span className="live-label"><i/> {aiOnline ? 'ONLINE' : 'STANDBY'}</span></div><CoreVisual state={coreState} micLevel={voice.micLevel} /><div className="core-footer"><div><small>COGNITIVE ENGINE</small><strong>{aiOnline ? 'OLLAMA LOCAL' : (overview?.system?.state || 'STANDBY')}</strong></div><div><small>EXECUTION MODE</small><strong>{serviceStatus?.voice?.status ? `VOICE: ${serviceStatus.voice.status}` : `${overview?.system?.mode || 'LOCAL'} / CONTROLLED`}</strong></div><div><small>ACTIVE MODULES</small><strong>{enabledCount.toString().padStart(2,'0')} / {modules.length.toString().padStart(2,'0')}</strong></div></div></div>
            <div className="right-stack"><div className="metric-card panel"><div className="metric-icon"><Activity size={17}/></div><div className="metric-label">SYSTEM STATE</div><div className="metric-value">{apiState === 'ONLINE' ? 'OPERATIONAL' : 'OFFLINE'}</div><div className="metric-foot"><span className="tiny-dot"/> Local API connection</div></div><div className="metric-card panel"><div className="metric-icon"><Network size={17}/></div><div className="metric-label">MODULE NETWORK</div><div className="metric-value">{enabledCount}<small> / {modules.length}</small></div><div className="metric-foot">Dynamic runtime capabilities</div></div><div className="metric-card panel accent-card"><div className="metric-icon"><Sparkles size={17}/></div><div className="metric-label">AI MODEL</div><div className="metric-value">{activeModel}</div><div className="metric-foot">{aiOnline ? 'Connected to Ollama runtime' : 'Ollama standby / check System Monitor'}</div></div></div>
          </section>
          <section className="lower-grid"><div className="panel command-panel"><div className="panel-heading"><span>02 / DIRECTIVE INTERFACE</span><span className="muted-tag">VOICE: {voice.micMuted ? 'MUTED' : voice.micPaused ? 'PAUSED' : voice.voiceState} · {voice.micActive ? (voice.wakeWordEnabled ? 'WAKE "ULTRON" ON' : 'MIC ARMED') : 'TEXT COMMAND'}</span></div><div className="chat-window">{displayMessages.slice(-4).map((m,i)=><div className={`chat-line ${m.role}`} key={i}><span className="chat-prefix">{m.role === 'assistant' ? 'ULTRON' : 'YOU'}</span>{m.role === 'assistant' ? <MarkdownMessage text={m.text} /> : <p>{m.text}</p>}</div>)}</div><form className="command-form" onSubmit={sendMessage}><Terminal size={17}/><input value={message} onChange={e=>setMessage(e.target.value)} placeholder='Type a command or say "Ultron"...'/><button type="button" className={`mic-button ${voice.micActive ? 'mic-live' : ''}`} title={voice.micActive ? 'Stop microphone (Ctrl+Shift+V)' : 'Start wake word / mic (Ctrl+Shift+V)'} onClick={() => (voice.micActive ? voice.stopMicrophone() : voice.startMicrophone())}><Mic size={17}/></button><button className="send-button" disabled={busy || !message.trim()} aria-label="Send command"><Send size={16}/></button></form><div className="input-hint">CTRL+1..9 NAVIGATE <span>·</span> CTRL+SHIFT+V MIC <span>·</span> {voice.voiceServiceStatus?.offlineReady ? 'OFFLINE VOICE + WAKE WORD READY' : 'LOCAL OLLAMA CORE'}</div></div>
            <div className="panel activity-panel"><div className="panel-heading"><span>03 / SYSTEM ACTIVITY</span><span className="muted-tag">LIVE FEED</span></div><div className="activity-list">{activity.length ? activity.map(item=><div className="activity-item" key={item.id}><span className={`activity-marker ${item.type}`}/><div><p>{item.message}</p><small>{new Date(item.time).toLocaleTimeString()}</small></div></div>) : <div className="empty-state">Awaiting system events.</div>}</div><button className="text-button" onClick={refresh}>REFRESH FEED <ChevronRight size={13}/></button></div></section>
        </> : active === 'voice' ? <VoicePanel voice={voice} /> : active === 'missions' ? <MissionPlanner apiBase={API} /> : active === 'agents' ? <AgentNetwork apiBase={API} /> : active === 'browser' ? <BrowserOperator apiBase={API} /> : active === 'jobs' ? <JobIntelligence apiBase={API} /> : active === 'email' ? <CommunicationsCenter apiBase={API} /> : active === 'memory' ? <MemoryCore apiBase={API} /> : active === 'modules' ? <ModuleForge apiBase={API} /> : active === 'system' ? <SystemMonitor apiBase={API} /> : <SettingsPanel apiBase={API} />}

        <section className="module-strip"><div className="strip-heading"><span>MODULE REGISTRY</span><span>{modules.length} REGISTERED</span></div><div className="module-grid">{modules.slice(0,5).map(m=><div className="module-tile" key={m.id}><span className={`module-state ${m.enabled?'on':''}`}/><div><strong>{m.name}</strong><small>{m.enabled?'CORE ACTIVE':'PLANNED MODULE'}</small></div><span className="module-arrow">↗</span></div>)}</div></section>
        <footer className="footer"><span>ULTRON PERSONAL AI <b>·</b> LOCAL-FIRST ARCHITECTURE</span><span>INTELLIGENCE IS A PROCESS.</span></footer>
      </div>
    </main>
  </div>;
}
