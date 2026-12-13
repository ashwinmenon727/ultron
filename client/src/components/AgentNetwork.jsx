import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Bot, Cpu, Network, RefreshCw, Shield, Workflow } from 'lucide-react';

export default function AgentNetwork({ apiBase }) {
  const [agents, setAgents] = useState([]);
  const [modules, setModules] = useState([]);
  const [metrics, setMetrics] = useState(null);
  const [error, setError] = useState('');

  async function refresh() {
    try {
      const [agRes, modRes, metRes] = await Promise.all([
        fetch(`${apiBase}/plans/agents`),
        fetch(`${apiBase}/modules`),
        fetch(`${apiBase}/system/metrics`)
      ]);
      if (agRes.ok) setAgents((await agRes.json()).agents || []);
      if (modRes.ok) setModules((await modRes.json()).modules || []);
      if (metRes.ok) setMetrics((await metRes.json()).metrics || null);
      setError('');
    } catch {
      setError('Cannot reach ULTRON Agent Network API.');
    }
  }

  useEffect(() => {
    refresh();
  }, [apiBase]);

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
            <Network size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            AGENT NETWORK // REGISTERED COGNITIVE & RUNTIME AGENTS
          </span>
          <div className="voice-head-badges">
            <span className="pill status-ok">AGENTS: {agents.length}</span>
            <span className="pill status-muted">ACTIVE TASKS: {metrics?.tasks?.totalRunning ?? 0}</span>
            <button type="button" className="text-button inline-refresh" onClick={refresh}>
              <RefreshCw size={11} /> REFRESH
            </button>
          </div>
        </div>

        {error && <div className="mission-error">{error}</div>}

        <div className="outreach-sublist" style={{ paddingTop: 14 }}>
          <div className="sub-heading">PLANNING & EXECUTION AGENTS</div>
          <div className="outreach-grid-cards">
            {agents.map(agent => (
              <div key={agent.id || agent.name} className="step-card">
                <div className="step-card-head">
                  <strong>
                    <Bot size={13} style={{ verticalAlign: 'middle', marginRight: 6, color: '#ff4a24' }} />
                    {agent.name}
                  </strong>
                  <span className="pill status-ok">READY</span>
                </div>
                <p className="step-desc">{agent.description}</p>
                <div className="step-pills">
                  {(agent.supportedTaskTypes || agent.capabilities || []).map(cap => (
                    <span key={cap} className="pill status-muted">{cap}</span>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <div className="sub-heading" style={{ marginTop: 10 }}>AUTONOMOUS SUBSYSTEMS & QUEUE TOPOLOGY</div>
          <div className="outreach-grid-cards">
            <div className="step-card">
              <div className="step-card-head">
                <strong><Cpu size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />Browser Operator (OpenClaw)</strong>
                <span className="pill status-ok">SESSIONS: {metrics?.agents?.browserSessions ?? 0}</span>
              </div>
              <p className="step-desc">Isolated Playwright Chromium execution gated by domain allowlists and CAPTCHA pause controls.</p>
            </div>
            <div className="step-card">
              <div className="step-card-head">
                <strong><Workflow size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />Planner & Outreach Queues</strong>
                <span className="pill status-muted">{metrics?.queues?.outreach?.mode || 'LOCAL_FALLBACK'}</span>
              </div>
              <p className="step-desc">
                Planner mode: {metrics?.queues?.planner?.mode || 'DIRECT'} • Outreach queues: {(metrics?.queues?.outreach?.queues || []).length}
              </p>
            </div>
            <div className="step-card">
              <div className="step-card-head">
                <strong><Shield size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />Runtime Modules</strong>
                <span className="pill status-ok">ENABLED: {modules.filter(m => m.enabled).length}/{modules.length}</span>
              </div>
              <p className="step-desc">Capability-sandboxed modules loaded dynamically without rebuilding the desktop shell.</p>
            </div>
          </div>
        </div>
      </section>
    </motion.div>
  );
}
