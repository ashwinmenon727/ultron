import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Mic,
  MicOff,
  Pause,
  Play,
  Radio,
  Send,
  Settings2,
  ShieldOff,
  Square,
  Volume2,
  VolumeX
} from 'lucide-react';
import MarkdownMessage from './MarkdownMessage.jsx';

function stateBadgeClass(state) {
  switch (state) {
    case 'LISTENING':
    case 'WAKE_DETECTED':
      return 'voice-pill listening';
    case 'PROCESSING':
      return 'voice-pill processing';
    case 'SPEAKING':
      return 'voice-pill speaking';
    default:
      return 'voice-pill idle';
  }
}

export default function VoicePanel({ voice }) {
  const canvasRef = useRef(null);
  const [typedInput, setTypedInput] = useState('');

  const {
    wsConnected,
    voiceServiceStatus,
    voiceState,
    micActive,
    micPaused,
    micMuted,
    wakeWordEnabled,
    devices,
    availableVoices,
    availableWhisperModels,
    voiceConfig,
    threadMessages,
    streamingReply,
    lastTranscript,
    voiceError,
    analyserRef,
    playbackAnalyserRef,
    startMicrophone,
    stopMicrophone,
    disableMicrophone,
    setMicPaused,
    setMicMuted,
    setWakeWordEnabled,
    updateVoiceConfig,
    sendTypedMessage,
    interruptNow
  } = voice;

  // Live Web Audio API waveform visualization
  useEffect(() => {
    let rafId = null;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const ctx = canvas.getContext('2d');
    const buffer = new Uint8Array(512);

    function draw() {
      const width = canvas.width;
      const height = canvas.height;
      ctx.fillStyle = '#070605';
      ctx.fillRect(0, 0, width, height);

      // Center grid line
      ctx.strokeStyle = 'rgba(239, 232, 220, 0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.stroke();

      const activeAnalyser =
        voiceState === 'SPEAKING' && playbackAnalyserRef.current
          ? playbackAnalyserRef.current
          : analyserRef.current;

      if (activeAnalyser && (micActive || voiceState === 'SPEAKING')) {
        activeAnalyser.getByteTimeDomainData(buffer);
        ctx.strokeStyle = voiceState === 'SPEAKING' ? '#efe8dc' : '#ff4a24';
        ctx.lineWidth = 2;
        ctx.beginPath();
        const sliceWidth = width / buffer.length;
        let x = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          const v = buffer[i] / 128.0;
          const y = (v * height) / 2;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
          x += sliceWidth;
        }
        ctx.stroke();
      } else {
        // Standby flat pulse line
        ctx.strokeStyle = '#ff4a24';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, height / 2);
        ctx.lineTo(width, height / 2);
        ctx.stroke();
      }

      rafId = requestAnimationFrame(draw);
    }

    rafId = requestAnimationFrame(draw);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [analyserRef, playbackAnalyserRef, micActive, voiceState]);

  async function handleTypedSubmit(event) {
    event.preventDefault();
    const text = typedInput.trim();
    if (!text) return;
    setTypedInput('');
    await sendTypedMessage(text);
  }

  return (
    <div className="voice-layout">
      <section className="panel voice-stage-panel">
        <div className="panel-heading">
          <span>01 / OFFLINE VOICE INTELLIGENCE CORE</span>
          <div className="voice-head-badges">
            <span className={`pill ${wsConnected ? 'status-ok' : 'status-err'}`}>
              {wsConnected ? 'GATEWAY WS CONNECTED' : 'WS DISCONNECTED'}
            </span>
            <span className={`pill ${voiceServiceStatus?.offlineReady ? 'status-ok' : 'status-warn'}`}>
              {voiceServiceStatus?.offlineReady ? 'OFFLINE VOICE READY' : 'VOICE SERVICE CHECKING'}
            </span>
            <span className={`pill ${voiceServiceStatus?.wakeword?.ready ? 'status-ok' : 'status-muted'}`}>
              WAKE WORD: {wakeWordEnabled ? (voiceServiceStatus?.wakeword?.ready ? '"ULTRON" ARMED' : 'INIT') : 'OFF'}
            </span>
          </div>
        </div>

        <div className="voice-stage-body">
          <div className="voice-status-row">
            <div className={stateBadgeClass(voiceState)}>
              <span className="voice-dot" />
              <strong>{micMuted ? 'MUTED' : micPaused ? 'PAUSED' : voiceState}</strong>
              <small>
                {micMuted && 'Microphone muted locally (zero audio frames sent).'}
                {!micMuted && micPaused && 'Listening paused; resume to continue.'}
                {!micMuted && !micPaused && voiceState === 'WAKE_DETECTED' && 'Wake word "Ultron" detected! Listening...'}
                {!micMuted && !micPaused && voiceState === 'LISTENING' && 'Capturing utterance with silence end-of-speech...'}
                {!micMuted && !micPaused && voiceState === 'PROCESSING' && 'Transcribing (faster-whisper) & thinking locally...'}
                {!micMuted && !micPaused && voiceState === 'SPEAKING' && 'Speaking via Piper (echo-protected; speak loudly to interrupt)'}
                {!micMuted && !micPaused && voiceState === 'IDLE' && (
                  micActive
                    ? (wakeWordEnabled ? 'Monitoring locally for wake word "Ultron"...' : 'Hands-free VAD armed')
                    : 'Microphone hardware released (off)'
                )}
              </small>
            </div>

            <div className="voice-action-buttons">
              <button
                type="button"
                className={`outline-button compact-btn ${micActive ? 'danger-btn' : 'approve-btn'}`}
                onClick={() => (micActive ? stopMicrophone() : startMicrophone())}
              >
                {micActive ? <MicOff size={14} /> : <Mic size={14} />}
                <span>{micActive ? 'STOP MIC' : 'START MIC'}</span>
              </button>

              {micActive && (
                <>
                  <button
                    type="button"
                    className="outline-button compact-btn"
                    onClick={() => setMicPaused(p => !p)}
                  >
                    {micPaused ? <Play size={13} /> : <Pause size={13} />}
                    <span>{micPaused ? 'RESUME' : 'PAUSE'}</span>
                  </button>

                  <button
                    type="button"
                    className={`outline-button compact-btn ${micMuted ? 'danger-btn' : ''}`}
                    onClick={() => setMicMuted(m => !m)}
                  >
                    {micMuted ? <VolumeX size={13} /> : <Mic size={13} />}
                    <span>{micMuted ? 'UNMUTE' : 'MUTE'}</span>
                  </button>

                  <button
                    type="button"
                    className="outline-button compact-btn danger-btn"
                    onClick={disableMicrophone}
                    title="Releases OS microphone capture and disables wake word monitoring"
                  >
                    <ShieldOff size={13} />
                    <span>DISABLE MIC (PRIVACY)</span>
                  </button>
                </>
              )}

              {(voiceState === 'SPEAKING' || voiceState === 'PROCESSING') && (
                <button
                  type="button"
                  className="outline-button compact-btn danger-btn"
                  onClick={interruptNow}
                >
                  <Square size={13} />
                  <span>INTERRUPT</span>
                </button>
              )}
            </div>
          </div>

          <div className="waveform-frame">
            <canvas ref={canvasRef} width={760} height={110} className="waveform-canvas" />
            <div className="waveform-legend">
              <span><Radio size={12} /> 100% OFFLINE (FASTER-WHISPER + PIPER)</span>
              {lastTranscript && <span>LAST TRANSCRIPT: &ldquo;{lastTranscript}&rdquo;</span>}
            </div>
          </div>

          {voiceError && (
            <div className="mission-error">
              <AlertTriangle size={14} />
              <span>{voiceError}</span>
            </div>
          )}
        </div>
      </section>

      <div className="voice-lower-grid">
        <section className="panel voice-thread-panel">
          <div className="panel-heading">
            <span>02 / UNIFIED VOICE &amp; TEXT CONVERSATION</span>
            <span className="muted-tag">SYNCED WITH COMMAND CENTER</span>
          </div>

          <div className="voice-thread-window">
            {threadMessages.length === 0 && !streamingReply ? (
              <div className="empty-state">Speak into your microphone or type below. Both share this persistent conversation thread.</div>
            ) : (
              threadMessages.slice(-20).map((m, idx) => (
                <div key={m.id || idx} className={`chat-line ${m.role}`}>
                  <span className="chat-prefix">{m.role === 'assistant' ? 'ULTRON' : 'YOU'}</span>
                  {m.role === 'assistant' ? <MarkdownMessage text={m.content} /> : <p>{m.content}</p>}
                </div>
              ))
            )}
            {streamingReply && (
              <div className="chat-line assistant">
                <span className="chat-prefix">ULTRON</span>
                <MarkdownMessage text={streamingReply} />
              </div>
            )}
          </div>

          <form className="command-form" onSubmit={handleTypedSubmit}>
            <Activity size={16} />
            <input
              value={typedInput}
              onChange={e => setTypedInput(e.target.value)}
              placeholder="Type a message (synced with voice thread)..."
            />
            <button type="submit" className="send-button" disabled={!typedInput.trim()}>
              <Send size={15} />
            </button>
          </form>
        </section>

        <section className="panel voice-config-panel">
          <div className="panel-heading">
            <span>03 / VOICE CONFIGURATION</span>
            <Settings2 size={14} />
          </div>

          <div className="voice-config-form">
            <label>
              <span>INPUT MICROPHONE</span>
              <select
                value={voiceConfig.deviceId}
                onChange={e => updateVoiceConfig({ deviceId: e.target.value })}
              >
                <option value="">System Default Microphone</option>
                {devices.map((d, idx) => (
                  <option key={d.deviceId || idx} value={d.deviceId}>
                    {d.label || `Microphone ${idx + 1}`}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <span>PIPER VOICE MODEL (CPU)</span>
              <select
                value={voiceConfig.voiceModel}
                onChange={e => updateVoiceConfig({ voiceModel: e.target.value })}
              >
                {availableVoices.map(v => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
            </label>

            <label>
              <span>WHISPER MODEL SIZE</span>
              <select
                value={voiceConfig.whisperModel}
                onChange={e => updateVoiceConfig({ whisperModel: e.target.value })}
              >
                {availableWhisperModels.map(m => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </label>

            <label>
              <span>SPEECH RATE: {voiceConfig.speechRate.toFixed(2)}x</span>
              <input
                type="range"
                min="0.6"
                max="1.6"
                step="0.05"
                value={voiceConfig.speechRate}
                onChange={e => updateVoiceConfig({ speechRate: Number(e.target.value) })}
              />
            </label>

            <label>
              <span><Volume2 size={12} /> VOLUME: {Math.round(voiceConfig.volume * 100)}%</span>
              <input
                type="range"
                min="0"
                max="1.5"
                step="0.05"
                value={voiceConfig.volume}
                onChange={e => updateVoiceConfig({ volume: Number(e.target.value) })}
              />
            </label>

            <label>
              <span>VAD SENSITIVITY THRESHOLD: {voiceConfig.vadThreshold.toFixed(3)}</span>
              <input
                type="range"
                min="0.006"
                max="0.08"
                step="0.002"
                value={voiceConfig.vadThreshold}
                onChange={e => updateVoiceConfig({ vadThreshold: Number(e.target.value) })}
              />
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={wakeWordEnabled}
                onChange={e => setWakeWordEnabled(e.target.checked)}
              />
              <span>Require local wake word &ldquo;Ultron&rdquo; before capturing command</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={voiceConfig.speakTypedReplies}
                onChange={e => updateVoiceConfig({ speakTypedReplies: e.target.checked })}
              />
              <span>Speak replies to typed messages</span>
            </label>
          </div>
        </section>
      </div>
    </div>
  );
}
