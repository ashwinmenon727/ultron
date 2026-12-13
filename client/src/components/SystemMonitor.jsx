import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Activity, Cpu, Gauge, HardDrive, MonitorCheck, RefreshCw, Sparkles } from 'lucide-react';

export default function SystemMonitor({ apiBase }) {
  const [metrics, setMetrics] = useState(null);
  const [logs, setLogs] = useState([]);
  const [error, setError] = useState('');

  async function refresh() {
    try {
      const [mRes, lRes] = await Promise.all([
        fetch(`${apiBase}/system/metrics`),
        fetch(`${apiBase}/system/logs?limit=35`)
      ]);
      if (mRes.ok) setMetrics((await mRes.json()).metrics || null);
      if (lRes.ok) setLogs((await lRes.json()).logs || []);
      setError('');
    } catch {
      setError('Cannot reach ULTRON System Telemetry API.');
    }
  }

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [apiBase]);

  const cpuPct = metrics?.cpu?.usagePercent ?? 0;
  const ramPct = metrics?.ram?.usedPercent ?? 0;
  const gpu = metrics?.gpu || { available: false };
  const ollama = metrics?.ollama || {};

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
            <Gauge size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            SYSTEM MONITOR // LIVE HARDWARE & RUNTIME TELEMETRY
          </span>
          <div className="voice-head-badges">
            <span className={ollama.ok ? 'pill status-ok' : 'pill status-err'}>
              OLLAMA: {ollama.ok ? 'ONLINE' : (ollama.state || 'OFFLINE')}
            </span>
            <span className="pill status-muted">UPTIME: {metrics?.uptimeSeconds ?? 0}s</span>
            <button type="button" className="text-button inline-refresh" onClick={refresh}>
              <RefreshCw size={11} /> REFRESH
            </button>
          </div>
        </div>

        {error && <div className="mission-error">{error}</div>}

        <div className="telemetry-grid">
          <div className="telemetry-card">
            <div className="telemetry-head">
              <span><Cpu size={13} /> CPU USAGE</span>
              <strong>{cpuPct}%</strong>
            </div>
            <div className="score-bar-wrap">
              <div className="score-bar-fill" style={{ width: `${Math.min(100, cpuPct)}%` }} />
            </div>
            <small>{metrics?.cpu?.cores ?? '-'} cores • {metrics?.cpu?.model || 'Measuring...'}</small>
          </div>

          <div className="telemetry-card">
            <div className="telemetry-head">
              <span><HardDrive size={13} /> RAM USAGE</span>
              <strong>{ramPct}%</strong>
            </div>
            <div className="score-bar-wrap">
              <div className="score-bar-fill" style={{ width: `${Math.min(100, ramPct)}%` }} />
            </div>
            <small>
              {metrics?.ram?.usedGb ?? '-'} / {metrics?.ram?.totalGb ?? '-'} GB • Node RSS: {metrics?.ram?.processRssMb ?? '-'} MB
            </small>
          </div>

          <div className="telemetry-card">
            <div className="telemetry-head">
              <span><Activity size={13} /> GPU COMPUTE</span>
              <strong>{gpu.available ? `${gpu.utilizationPercent}%` : 'UNAVAILABLE'}</strong>
            </div>
            <div className="score-bar-wrap">
              <div className="score-bar-fill" style={{ width: `${gpu.available ? gpu.utilizationPercent : 0}%` }} />
            </div>
            <small>{gpu.available ? `${gpu.name} (${gpu.temperatureC ?? '-'}°C)` : (gpu.reason || 'No NVIDIA driver detected')}</small>
          </div>

          <div className="telemetry-card">
            <div className="telemetry-head">
              <span><MonitorCheck size={13} /> VRAM USAGE</span>
              <strong>{gpu.available ? `${gpu.vramPercent}%` : 'N/A'}</strong>
            </div>
            <div className="score-bar-wrap">
              <div className="score-bar-fill" style={{ width: `${gpu.available ? gpu.vramPercent : 0}%` }} />
            </div>
            <small>
              {gpu.available ? `${gpu.vramUsedMb} / ${gpu.vramTotalMb} MiB` : 'Requires nvidia-smi compatible GPU'}
            </small>
          </div>
        </div>

        <div className="browser-status-grid" style={{ paddingTop: 12 }}>
          <div className="browser-stat-card">
            <small>ACTIVE AI MODEL</small>
            <strong><Sparkles size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />{ollama.activeModel || 'qwen3:4b'}</strong>
            <span>{ollama.loaded ? 'Loaded in VRAM' : (ollama.installed ? 'Installed on disk' : ollama.reason || 'Unreachable')}</span>
          </div>
          <div className="browser-stat-card">
            <small>ACTIVE AGENTS</small>
            <strong>{metrics?.agents?.count ?? 0} Registered Agents</strong>
            <span>{(metrics?.agents?.registered || []).map(a => a.name).join(', ') || 'None'}</span>
          </div>
          <div className="browser-stat-card">
            <small>RUNNING TASKS</small>
            <strong>{metrics?.tasks?.totalRunning ?? 0} Active</strong>
            <span>
              Plans: {metrics?.tasks?.runningPlans?.length ?? 0} • Browser: {metrics?.tasks?.runningBrowserTasks?.length ?? 0}
            </span>
          </div>
          <div className="browser-stat-card">
            <small>OFFLINE VOICE SERVICE</small>
            <strong>{metrics?.voiceService?.reachable ? 'ONLINE (PORT 4200)' : 'OFFLINE'}</strong>
            <span>{metrics?.voiceService?.offlineReady ? 'STT + TTS Ready' : 'Start voice-service to arm'}</span>
          </div>
        </div>
      </section>

      <section className="panel outreach-card-body">
        <div className="panel-heading">
          <span>EXECUTION LOGS // AUDIT TRAIL</span>
          <span className="muted-tag">{logs.length} RECENT EVENTS</span>
        </div>
        <div className="outreach-sublist" style={{ paddingTop: 12 }}>
          <div className="history-list" style={{ maxHeight: 340 }}>
            {logs.length === 0 ? (
              <div className="muted-note">No execution events logged yet.</div>
            ) : (
              logs.map(log => (
                <div key={log.id} className="history-item">
                  <span className="history-type">{log.source.toUpperCase()} / {log.level}</span>
                  <span className="history-msg">{log.message}</span>
                  <small>{new Date(log.time).toLocaleTimeString()}</small>
                </div>
              ))
            )}
          </div>
        </div>
      </section>
    </motion.div>
  );
}
