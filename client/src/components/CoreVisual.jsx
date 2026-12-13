import React from 'react';

const STATE_LABELS = {
  idle: 'IDLE // STANDBY',
  wake_detected: 'WAKE WORD DETECTED',
  listening: 'LISTENING',
  processing: 'PROCESSING AUDIO',
  thinking: 'THINKING (QWEN3)',
  speaking: 'SPEAKING (PIPER)',
  executing: 'EXECUTING TASK',
  awaiting_approval: 'AWAITING APPROVAL',
  error: 'FAULT / ERROR'
};

export default function CoreVisual({ state = 'idle', micLevel = 0 }) {
  const normalized = String(state || 'idle').toLowerCase();
  const label = STATE_LABELS[normalized] || 'IDLE // STANDBY';
  const scale = 1 + Math.min(0.22, Number(micLevel || 0) * 0.22);

  return (
    <div
      className={`core-visual ${normalized}`}
      style={{ '--mic-scale': scale.toFixed(3) }}
      aria-label={`ULTRON core state: ${label}`}
    >
      <div className="core-orbit orbit-one" />
      <div className="core-orbit orbit-two" />
      <div className="core-ring ring-one" />
      <div className="core-ring ring-two" />
      <div className="core-face">
        <span className="eye eye-left" />
        <span className="eye eye-right" />
        <span className="face-line" />
        <span className="jaw-line" />
      </div>
      <div className="core-crosshair crosshair-x" />
      <div className="core-crosshair crosshair-y" />
      <div className="core-caption">
        <i /> NEURAL CORE <b>{label}</b>
      </div>
    </div>
  );
}
