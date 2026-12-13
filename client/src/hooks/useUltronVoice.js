import { useCallback, useEffect, useRef, useState } from 'react';

function floatTo16BitPcm(float32Array, inputSampleRate, targetSampleRate = 16000) {
  let samples = float32Array;
  if (inputSampleRate !== targetSampleRate && inputSampleRate > 0) {
    const ratio = inputSampleRate / targetSampleRate;
    const newLen = Math.max(1, Math.floor(float32Array.length / ratio));
    const downsampled = new Float32Array(newLen);
    for (let i = 0; i < newLen; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(float32Array.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j += 1) {
        sum += float32Array[j];
      }
      downsampled[i] = end > start ? sum / (end - start) : float32Array[start];
    }
    samples = downsampled;
  }

  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return pcm;
}

function pcm16BytesToBase64(int16Array) {
  const bytes = new Uint8Array(int16Array.buffer, int16Array.byteOffset, int16Array.byteLength);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToFloat32FromPcm16(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const sampleCount = Math.floor(len / 2);
  const float32 = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    float32[i] = view.getInt16(i * 2, true) / 32768.0;
  }
  return float32;
}

export function useUltronVoice({ apiBase, sessionId = 'default' }) {
  const [wsConnected, setWsConnected] = useState(false);
  const [voiceServiceStatus, setVoiceServiceStatus] = useState(null);
  const [voiceState, setVoiceState] = useState('IDLE');
  const [micActive, setMicActive] = useState(false);
  const [micPaused, setMicPaused] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [wakeWordEnabled, setWakeWordEnabled] = useState(true);
  const [micLevel, setMicLevel] = useState(0);
  const [devices, setDevices] = useState([]);
  const [availableVoices, setAvailableVoices] = useState(['en_US-lessac-medium']);
  const [availableWhisperModels, setAvailableWhisperModels] = useState(['tiny', 'tiny.en', 'base', 'base.en', 'small', 'small.en']);
  const [threadMessages, setThreadMessages] = useState([]);
  const [streamingReply, setStreamingReply] = useState('');
  const [lastTranscript, setLastTranscript] = useState('');
  const [voiceError, setVoiceError] = useState('');

  const [voiceConfig, setVoiceConfig] = useState({
    deviceId: '',
    whisperModel: 'base',
    voiceModel: 'en_US-lessac-medium',
    speechRate: 1.0,
    volume: 1.0,
    vadThreshold: 0.02,
    speakTypedReplies: true
  });

  const wsRef = useRef(null);
  const voiceConfigRef = useRef(voiceConfig);
  voiceConfigRef.current = voiceConfig;

  const voiceStateRef = useRef(voiceState);
  voiceStateRef.current = voiceState;
  const micPausedRef = useRef(micPaused);
  micPausedRef.current = micPaused;
  const micMutedRef = useRef(micMuted);
  micMutedRef.current = micMuted;
  const wakeEnabledRef = useRef(wakeWordEnabled);
  wakeEnabledRef.current = wakeWordEnabled;

  const micStreamRef = useRef(null);
  const captureCtxRef = useRef(null);
  const analyserRef = useRef(null);
  const processorRef = useRef(null);

  const playbackCtxRef = useRef(null);
  const playbackGainRef = useRef(null);
  const playbackAnalyserRef = useRef(null);
  const activeSourcesRef = useRef(new Set());
  const nextPlayTimeRef = useRef(0);
  const lastPlaybackEndedAtRef = useRef(0);

  const isSpeakingUtteranceRef = useRef(false);
  const speechFrameCountRef = useRef(0);
  const silenceSinceRef = useRef(0);
  const preSpeechBufferRef = useRef([]);

  const stopPlayback = useCallback(() => {
    for (const src of activeSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // ignore
      }
    }
    activeSourcesRef.current.clear();
    lastPlaybackEndedAtRef.current = performance.now();
    if (playbackCtxRef.current) {
      nextPlayTimeRef.current = playbackCtxRef.current.currentTime;
    } else {
      nextPlayTimeRef.current = 0;
    }
  }, []);

  const ensurePlaybackContext = useCallback(() => {
    if (!playbackCtxRef.current) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const gain = ctx.createGain();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      gain.gain.value = voiceConfigRef.current.volume;
      gain.connect(analyser);
      analyser.connect(ctx.destination);
      playbackCtxRef.current = ctx;
      playbackGainRef.current = gain;
      playbackAnalyserRef.current = analyser;
    }
    if (playbackCtxRef.current.state === 'suspended') {
      void playbackCtxRef.current.resume();
    }
    if (playbackGainRef.current) {
      playbackGainRef.current.gain.value = voiceConfigRef.current.volume;
    }
    return playbackCtxRef.current;
  }, []);

  const playActivationChime = useCallback(() => {
    try {
      const ctx = ensurePlaybackContext();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(740, now);
      osc.frequency.exponentialRampToValueAtTime(1180, now + 0.09);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.14, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.17);
    } catch {
      // Ignore if audio context unavailable
    }
  }, [ensurePlaybackContext]);

  const schedulePcmChunk = useCallback((base64, sampleRate = 22050) => {
    const ctx = ensurePlaybackContext();
    const float32 = base64ToFloat32FromPcm16(base64);
    if (float32.length === 0) return;

    const buffer = ctx.createBuffer(1, float32.length, sampleRate);
    buffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(playbackGainRef.current);

    const startTime = Math.max(ctx.currentTime + 0.02, nextPlayTimeRef.current);
    nextPlayTimeRef.current = startTime + buffer.duration;

    activeSourcesRef.current.add(source);
    source.onended = () => {
      activeSourcesRef.current.delete(source);
      if (activeSourcesRef.current.size === 0) {
        lastPlaybackEndedAtRef.current = performance.now();
      }
    };
    source.start(startTime);
  }, [ensurePlaybackContext]);

  const sendWs = useCallback(payload => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  const refreshVoiceMetadata = useCallback(async () => {
    try {
      const [healthRes, voicesRes, historyRes] = await Promise.all([
        fetch(`${apiBase}/voice/health`),
        fetch(`${apiBase}/voice/voices`),
        fetch(`${apiBase}/chat/history?sessionId=${encodeURIComponent(sessionId)}`)
      ]);
      if (healthRes.ok) {
        setVoiceServiceStatus(await healthRes.json());
      } else {
        setVoiceServiceStatus(await healthRes.json().catch(() => ({ ok: false })));
      }
      if (voicesRes.ok) {
        const v = await voicesRes.json();
        if (Array.isArray(v.piperVoices) && v.piperVoices.length > 0) {
          setAvailableVoices(v.piperVoices);
        }
        if (Array.isArray(v.whisperModels) && v.whisperModels.length > 0) {
          setAvailableWhisperModels(v.whisperModels);
        }
      }
      if (historyRes.ok) {
        const h = await historyRes.json();
        setThreadMessages(h.messages || []);
      }
    } catch {
      // ignore metadata refresh failures when backend offline
    }
  }, [apiBase, sessionId]);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      setDevices(all.filter(d => d.kind === 'audioinput'));
    } catch {
      // ignore permission-denied device enumeration
    }
  }, []);

  useEffect(() => {
    refreshVoiceMetadata();
    refreshDevices();
    if (navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
      return () => navigator.mediaDevices.removeEventListener('devicechange', refreshDevices);
    }
    return undefined;
  }, [refreshVoiceMetadata, refreshDevices]);

  useEffect(() => {
    const wsUrl = `${apiBase.replace(/^http/i, 'ws').replace(/\/api$/, '')}/ws/voice`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      setWsConnected(true);
      setVoiceError('');
      ws.send(JSON.stringify({
        type: 'config',
        sessionId,
        whisperModel: voiceConfigRef.current.whisperModel,
        voiceModel: voiceConfigRef.current.voiceModel,
        speechRate: voiceConfigRef.current.speechRate,
        volume: voiceConfigRef.current.volume
      }));
    };

    ws.onclose = () => {
      setWsConnected(false);
    };

    ws.onerror = () => {
      setVoiceError('WebSocket connection to ULTRON voice gateway failed.');
    };

    ws.onmessage = event => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'wake_detected') {
        playActivationChime();
        if (voiceStateRef.current === 'SPEAKING' || activeSourcesRef.current.size > 0) {
          stopPlayback();
          sendWs({ type: 'interrupt', nextState: 'LISTENING' });
        }
        isSpeakingUtteranceRef.current = true;
        speechFrameCountRef.current = 2;
        silenceSinceRef.current = performance.now();
        setVoiceState('WAKE_DETECTED');
        sendWs({ type: 'audio_start', sampleRate: 16000 });
        for (const buffered of preSpeechBufferRef.current) {
          sendWs({ type: 'audio_chunk', data: buffered });
        }
        preSpeechBufferRef.current = [];
        setTimeout(() => {
          if (isSpeakingUtteranceRef.current) setVoiceState('LISTENING');
        }, 250);
      } else if (msg.type === 'state') {
        setVoiceState(msg.state);
      } else if (msg.type === 'history_sync') {
        setThreadMessages(msg.messages || []);
        setStreamingReply('');
      } else if (msg.type === 'transcript') {
        setLastTranscript(msg.text || '');
        if (msg.text) {
          setThreadMessages(prev => [
            ...prev,
            { id: `local-u-${Date.now()}`, role: 'user', content: msg.text }
          ]);
        }
      } else if (msg.type === 'assistant_token') {
        setStreamingReply(prev => prev + (msg.token || ''));
      } else if (msg.type === 'assistant_message') {
        setStreamingReply('');
      } else if (msg.type === 'tts_chunk') {
        schedulePcmChunk(msg.data, msg.sampleRate || 22050);
      } else if (msg.type === 'tts_end') {
        if (msg.interrupted) {
          stopPlayback();
        }
      } else if (msg.type === 'error') {
        setVoiceError(msg.message || 'Voice error');
      }
    };

    return () => {
      ws.close();
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    };
  }, [apiBase, sessionId, schedulePcmChunk, stopPlayback, playActivationChime, sendWs]);

  const updateVoiceConfig = useCallback(patch => {
    setVoiceConfig(prev => {
      const next = { ...prev, ...patch };
      if (playbackGainRef.current && patch.volume !== undefined) {
        playbackGainRef.current.gain.value = next.volume;
      }
      sendWs({
        type: 'config',
        sessionId,
        whisperModel: next.whisperModel,
        voiceModel: next.voiceModel,
        speechRate: next.speechRate,
        volume: next.volume
      });
      return next;
    });
  }, [sendWs, sessionId]);

  const stopMicrophone = useCallback(() => {
    if (isSpeakingUtteranceRef.current) {
      isSpeakingUtteranceRef.current = false;
      sendWs({ type: 'audio_end' });
    }
    sendWs({ type: 'wake_reset' });
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (analyserRef.current) {
      analyserRef.current.disconnect();
      analyserRef.current = null;
    }
    if (captureCtxRef.current) {
      void captureCtxRef.current.close();
      captureCtxRef.current = null;
    }
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        track.stop();
      }
      micStreamRef.current = null;
    }
    preSpeechBufferRef.current = [];
    speechFrameCountRef.current = 0;
    setMicLevel(0);
    setMicActive(false);
    if (['LISTENING', 'WAKE_LISTENING', 'WAKE_DETECTED'].includes(voiceStateRef.current)) {
      setVoiceState('IDLE');
    }
  }, [sendWs]);

  const disableMicrophone = useCallback(() => {
    setWakeWordEnabled(false);
    setMicPaused(false);
    setMicMuted(false);
    stopMicrophone();
  }, [stopMicrophone]);

  const startMicrophone = useCallback(async () => {
    if (micActive) return;
    setVoiceError('');

    if (!navigator.mediaDevices?.getUserMedia) {
      setVoiceError('Microphone capture is unavailable in this environment.');
      return;
    }

    try {
      ensurePlaybackContext();
      const constraints = {
        audio: {
          deviceId: voiceConfigRef.current.deviceId
            ? { exact: voiceConfigRef.current.deviceId }
            : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      };

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      micStreamRef.current = stream;
      await refreshDevices();

      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          setVoiceError('Microphone disconnected. Select or reconnect an input device.');
          stopMicrophone();
        });
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      captureCtxRef.current = ctx;

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyserRef.current = analyser;

      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processorRef.current = processor;

      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;

      source.connect(analyser);
      analyser.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(ctx.destination);

      processor.onaudioprocess = event => {
        if (micPausedRef.current || micMutedRef.current) {
          setMicLevel(0);
          return;
        }

        const input = event.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i += 1) {
          sumSq += input[i] * input[i];
        }
        const rms = Math.sqrt(sumSq / input.length);
        setMicLevel(Math.min(1, rms * 8));

        const pcm16 = floatTo16BitPcm(input, ctx.sampleRate, 16000);
        const b64 = pcm16BytesToBase64(pcm16);
        const now = performance.now();
        const threshold = voiceConfigRef.current.vadThreshold;
        const speakerBusy =
          voiceStateRef.current === 'SPEAKING' ||
          activeSourcesRef.current.size > 0 ||
          now - lastPlaybackEndedAtRef.current < 450;

        // Pre-speech ring buffer (~400ms) for crisp phrase start
        preSpeechBufferRef.current.push(b64);
        if (preSpeechBufferRef.current.length > 4) {
          preSpeechBufferRef.current.shift();
        }

        // Prevent self-echo from triggering wake word; only deliberate louder speech interrupts TTS
        if (speakerBusy) {
          if (rms >= Math.max(0.055, threshold * 2.5)) {
            speechFrameCountRef.current += 1;
            if (speechFrameCountRef.current >= 3) {
              stopPlayback();
              sendWs({ type: 'interrupt', nextState: 'LISTENING' });
              isSpeakingUtteranceRef.current = true;
              silenceSinceRef.current = now;
              setVoiceState('LISTENING');
              sendWs({ type: 'audio_start', sampleRate: 16000 });
              for (const buffered of preSpeechBufferRef.current) {
                sendWs({ type: 'audio_chunk', data: buffered });
              }
              preSpeechBufferRef.current = [];
            }
          } else {
            speechFrameCountRef.current = 0;
          }
          return;
        }

        // Mode 1: Wake-word standby ("Ultron") -> lightweight local embedding check ONLY
        if (wakeEnabledRef.current && !isSpeakingUtteranceRef.current && voiceStateRef.current !== 'PROCESSING') {
          sendWs({ type: 'wake_chunk', data: b64, sampleRate: 16000 });
          return;
        }

        // Mode 2: Active utterance capture with silence-based end-of-speech detection
        if (rms >= threshold) {
          speechFrameCountRef.current += 1;
          silenceSinceRef.current = now;

          if (!isSpeakingUtteranceRef.current && speechFrameCountRef.current >= 2) {
            isSpeakingUtteranceRef.current = true;
            setVoiceState('LISTENING');
            sendWs({ type: 'audio_start', sampleRate: 16000 });
            for (const buffered of preSpeechBufferRef.current) {
              sendWs({ type: 'audio_chunk', data: buffered });
            }
            preSpeechBufferRef.current = [];
          } else if (isSpeakingUtteranceRef.current) {
            sendWs({ type: 'audio_chunk', data: b64 });
          }
        } else {
          speechFrameCountRef.current = 0;
          if (isSpeakingUtteranceRef.current) {
            sendWs({ type: 'audio_chunk', data: b64 });
            if (now - silenceSinceRef.current > 1100) {
              isSpeakingUtteranceRef.current = false;
              setVoiceState('PROCESSING');
              sendWs({ type: 'audio_end' });
            }
          }
        }
      };

      setMicActive(true);
      setMicPaused(false);
    } catch (error) {
      const msg = error?.name === 'NotAllowedError'
        ? 'Microphone permission was denied. Enable mic access in Windows privacy settings to use voice.'
        : `Microphone error: ${error.message}`;
      setVoiceError(msg);
      stopMicrophone();
    }
  }, [ensurePlaybackContext, micActive, refreshDevices, sendWs, stopMicrophone, stopPlayback]);

  const sendTypedMessage = useCallback(async (text, { speakReply } = {}) => {
    const cleaned = (text || '').trim();
    if (!cleaned) return false;
    setVoiceError('');

    const shouldSpeak = speakReply ?? voiceConfigRef.current.speakTypedReplies;
    if (shouldSpeak) {
      ensurePlaybackContext();
    }

    setThreadMessages(prev => [
      ...prev,
      { id: `local-t-${Date.now()}`, role: 'user', content: cleaned }
    ]);

    const sent = sendWs({
      type: 'text_input',
      message: cleaned,
      sessionId,
      speakReply: shouldSpeak
    });

    if (sent) return true;

    const res = await fetch(`${apiBase}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: cleaned, sessionId })
    });
    const data = await res.json();
    if (!res.ok) {
      setVoiceError(data.error || 'Chat request failed.');
      return false;
    }
    await refreshVoiceMetadata();
    return true;
  }, [apiBase, ensurePlaybackContext, refreshVoiceMetadata, sendWs, sessionId]);

  const interruptNow = useCallback(() => {
    stopPlayback();
    isSpeakingUtteranceRef.current = false;
    sendWs({ type: 'interrupt', nextState: 'IDLE' });
  }, [sendWs, stopPlayback]);

  useEffect(() => () => {
    stopMicrophone();
    stopPlayback();
  }, [stopMicrophone, stopPlayback]);

  return {
    wsConnected,
    voiceServiceStatus,
    voiceState,
    micActive,
    micPaused,
    micMuted,
    wakeWordEnabled,
    micLevel,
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
    interruptNow,
    refreshVoiceMetadata
  };
}
