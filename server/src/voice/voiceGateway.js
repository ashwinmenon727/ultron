import { WebSocket, WebSocketServer } from 'ws';
import { config } from '../ai/config.js';
import { executeCoreChat } from '../ai/chatService.js';
import { OllamaError } from '../ai/ollamaClient.js';
import { SentenceBuffer } from './sentenceBuffer.js';

function toPythonWsUrl(httpBaseUrl) {
  return `${httpBaseUrl.replace(/^http/i, 'ws')}/ws/voice`;
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function attachVoiceGateway({
  httpServer = null,
  memoryStore,
  settingsStore = null,
  autonomousDeps = null,
  chatExecutor = executeCoreChat,
  recordActivity
}) {
  const wss = new WebSocketServer(httpServer ? { server: httpServer, path: '/ws/voice' } : { noServer: true });
  const pythonWsUrl = toPythonWsUrl(config.voiceServiceUrl);
  const clients = new Set();

  async function loadThreadMessages(sessionId) {
    if (!memoryStore) return [];
    const targetId = sessionId || 'default';
    await memoryStore.ensureSession(targetId, targetId === 'default' ? 'Command Center' : undefined);
    const session = await memoryStore.getSession(targetId);
    return (session?.messages || []).map(m => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: m.createdAt
    }));
  }

  async function broadcastHistorySync(sessionId) {
    const messages = await loadThreadMessages(sessionId);
    for (const client of clients) {
      if (client.sessionId === (sessionId || 'default')) {
        sendJson(client.browserWs, {
          type: 'history_sync',
          sessionId: client.sessionId,
          messages
        });
      }
    }
  }

  wss.on('connection', browserWs => {
    const clientState = {
      browserWs,
      sessionId: 'default',
      voiceConfig: {
        whisperModel: 'base',
        voiceModel: 'en_US-lessac-medium',
        speechRate: 1.0,
        volume: 1.0
      },
      pyWs: null,
      pyConnectPromise: null,
      activeAbortController: null,
      activeTurnId: 0,
      ttsQueue: [],
      ttsBusy: false,
      currentTtsResolver: null,
      ttsStreamEnded: false
    };
    clients.add(clientState);

    function setState(state) {
      sendJson(browserWs, { type: 'state', state });
    }

    async function ensurePythonWs() {
      if (clientState.pyWs && clientState.pyWs.readyState === WebSocket.OPEN) {
        return clientState.pyWs;
      }
      if (clientState.pyConnectPromise) {
        return clientState.pyConnectPromise;
      }

      clientState.pyConnectPromise = new Promise((resolve, reject) => {
        const pyWs = new WebSocket(pythonWsUrl);
        const timeout = setTimeout(() => {
          pyWs.terminate();
          reject(new Error(`Timed out connecting to Python Voice Service at ${pythonWsUrl}.`));
        }, 4000);

        pyWs.once('open', () => {
          clearTimeout(timeout);
          clientState.pyWs = pyWs;
          sendJson(pyWs, { type: 'config', ...clientState.voiceConfig });
          resolve(pyWs);
        });

        pyWs.once('error', err => {
          clearTimeout(timeout);
          reject(new Error(`Voice service unavailable at ${pythonWsUrl}: ${err.message}`));
        });

        pyWs.on('message', raw => {
          let msg;
          try {
            msg = JSON.parse(raw.toString());
          } catch {
            return;
          }

          if (msg.type === 'config_ack') {
            sendJson(browserWs, { type: 'config_ack', config: msg.config });
          } else if (msg.type === 'wake_detected') {
            recordActivity?.('voice', `Wake word "${msg.keyword}" detected (confidence ${msg.confidence}).`);
            setState('WAKE_DETECTED');
            sendJson(browserWs, msg);
          } else if (msg.type === 'transcript') {
            void handleTranscript(msg);
          } else if (msg.type === 'tts_chunk') {
            if (clientState.activeTurnId > 0) {
              setState('SPEAKING');
              sendJson(browserWs, {
                type: 'tts_chunk',
                requestId: msg.requestId,
                data: msg.data,
                sampleRate: msg.sampleRate,
                channels: msg.channels
              });
            }
          } else if (msg.type === 'tts_done') {
            if (clientState.currentTtsResolver) {
              const res = clientState.currentTtsResolver;
              clientState.currentTtsResolver = null;
              res(msg);
            }
          } else if (msg.type === 'error') {
            sendJson(browserWs, { type: 'error', message: msg.message });
          }
        });

        pyWs.on('close', () => {
          if (clientState.pyWs === pyWs) {
            clientState.pyWs = null;
          }
          if (clientState.currentTtsResolver) {
            const res = clientState.currentTtsResolver;
            clientState.currentTtsResolver = null;
            res({ interrupted: true });
          }
        });
      }).finally(() => {
        clientState.pyConnectPromise = null;
      });

      return clientState.pyConnectPromise;
    }

    async function interruptActiveTurn(nextState = 'IDLE') {
      clientState.activeTurnId += 1;
      clientState.ttsQueue = [];
      clientState.ttsBusy = false;

      if (clientState.activeAbortController) {
        clientState.activeAbortController.abort();
        clientState.activeAbortController = null;
      }

      if (clientState.pyWs && clientState.pyWs.readyState === WebSocket.OPEN) {
        sendJson(clientState.pyWs, { type: 'interrupt' });
      }

      if (clientState.currentTtsResolver) {
        const res = clientState.currentTtsResolver;
        clientState.currentTtsResolver = null;
        res({ interrupted: true });
      }

      sendJson(browserWs, { type: 'tts_end', interrupted: true });
      setState(nextState);
    }

    async function drainTtsQueue(turnId) {
      if (clientState.ttsBusy) return;
      clientState.ttsBusy = true;
      try {
        while (clientState.ttsQueue.length > 0) {
          if (turnId !== clientState.activeTurnId) break;
          const sentence = clientState.ttsQueue.shift();
          const pyWs = await ensurePythonWs();
          if (turnId !== clientState.activeTurnId) break;

          const reqId = `turn-${turnId}-${Date.now()}`;
          const waitDone = new Promise(resolve => {
            clientState.currentTtsResolver = resolve;
          });
          sendJson(pyWs, {
            type: 'tts_synthesize',
            requestId: reqId,
            text: sentence,
            voiceModel: clientState.voiceConfig.voiceModel,
            speechRate: clientState.voiceConfig.speechRate,
            volume: clientState.voiceConfig.volume
          });
          await waitDone;
        }
      } catch (error) {
        sendJson(browserWs, {
          type: 'error',
          message: `Voice synthesis error: ${error.message}`
        });
      } finally {
        clientState.ttsBusy = false;
        if (turnId === clientState.activeTurnId && clientState.ttsStreamEnded) {
          sendJson(browserWs, { type: 'tts_end', interrupted: false });
          setState('IDLE');
        }
      }
    }

    async function runCoreTurn({ message, speakReply = true, source = 'voice' }) {
      const cleaned = (message || '').trim();
      if (!cleaned) {
        setState('IDLE');
        return;
      }

      const turnId = ++clientState.activeTurnId;
      clientState.ttsQueue = [];
      clientState.ttsStreamEnded = false;
      const controller = new AbortController();
      clientState.activeAbortController = controller;

      setState('PROCESSING');
      const sentenceBuffer = new SentenceBuffer();

      try {
        const result = await chatExecutor({
          message: cleaned,
          sessionId: clientState.sessionId,
          memoryStore,
          settingsStore,
          autonomousDeps,
          stream: true,
          signal: controller.signal,
          recordActivity,
          onToken: token => {
            if (turnId !== clientState.activeTurnId) return;
            sendJson(browserWs, {
              type: 'assistant_token',
              token,
              sessionId: clientState.sessionId
            });

            if (speakReply) {
              const readySentences = sentenceBuffer.push(token);
              if (readySentences.length > 0) {
                clientState.ttsQueue.push(...readySentences);
                void drainTtsQueue(turnId);
              }
            }
          }
        });

        if (turnId !== clientState.activeTurnId) return;

        if (speakReply) {
          const tail = sentenceBuffer.flush();
          if (tail.length > 0) {
            clientState.ttsQueue.push(...tail);
          }
          clientState.ttsStreamEnded = true;
          if (clientState.ttsQueue.length > 0) {
            void drainTtsQueue(turnId);
          } else if (!clientState.ttsBusy) {
            sendJson(browserWs, { type: 'tts_end', interrupted: false });
            setState('IDLE');
          }
        } else {
          setState('IDLE');
        }

        sendJson(browserWs, {
          type: 'assistant_message',
          text: result.reply,
          sessionId: result.sessionId,
          source
        });
        await broadcastHistorySync(result.sessionId);
      } catch (error) {
        if (error?.name === 'AbortError' || turnId !== clientState.activeTurnId) {
          return;
        }
        const safeMessage = error instanceof OllamaError
          ? error.message
          : 'ULTRON could not process this voice request.';
        sendJson(browserWs, { type: 'error', message: safeMessage });
        setState('IDLE');
      } finally {
        if (clientState.activeAbortController === controller) {
          clientState.activeAbortController = null;
        }
      }
    }

    async function handleTranscript(msg) {
      const text = (msg.text || '').trim();
      sendJson(browserWs, {
        type: 'transcript',
        text,
        language: msg.language || 'en',
        durationSeconds: msg.durationSeconds || 0,
        sessionId: clientState.sessionId
      });

      if (!text) {
        setState('IDLE');
        return;
      }

      await runCoreTurn({ message: text, speakReply: true, source: 'voice' });
    }

    // Initial state & thread sync
    setState('IDLE');
    void loadThreadMessages(clientState.sessionId).then(messages => {
      sendJson(browserWs, {
        type: 'history_sync',
        sessionId: clientState.sessionId,
        messages
      });
    });

    browserWs.on('message', async (rawData, isBinary) => {
      try {
        if (isBinary) {
          const pyWs = await ensurePythonWs();
          sendJson(pyWs, {
            type: 'audio_chunk',
            data: Buffer.from(rawData).toString('base64')
          });
          return;
        }

        const msg = JSON.parse(rawData.toString());
        switch (msg.type) {
          case 'config': {
            if (typeof msg.sessionId === 'string' && msg.sessionId.trim()) {
              clientState.sessionId = msg.sessionId.trim();
              const messages = await loadThreadMessages(clientState.sessionId);
              sendJson(browserWs, {
                type: 'history_sync',
                sessionId: clientState.sessionId,
                messages
              });
            }
            if (typeof msg.whisperModel === 'string') {
              clientState.voiceConfig.whisperModel = msg.whisperModel;
            }
            if (typeof msg.voiceModel === 'string') {
              clientState.voiceConfig.voiceModel = msg.voiceModel;
            }
            if (msg.speechRate !== undefined) {
              clientState.voiceConfig.speechRate = Number(msg.speechRate) || 1.0;
            }
            if (msg.volume !== undefined) {
              clientState.voiceConfig.volume = Number(msg.volume) ?? 1.0;
            }
            try {
              const pyWs = await ensurePythonWs();
              sendJson(pyWs, { type: 'config', ...clientState.voiceConfig });
            } catch {
              sendJson(browserWs, { type: 'config_ack', config: clientState.voiceConfig });
            }
            break;
          }

          case 'audio_start': {
            setState('LISTENING');
            const pyWs = await ensurePythonWs();
            sendJson(pyWs, {
              type: 'audio_start',
              sampleRate: msg.sampleRate || 16000
            });
            break;
          }

          case 'audio_chunk': {
            const pyWs = await ensurePythonWs();
            sendJson(pyWs, { type: 'audio_chunk', data: msg.data });
            break;
          }

          case 'wake_chunk': {
            const pyWs = await ensurePythonWs();
            sendJson(pyWs, {
              type: 'wake_chunk',
              data: msg.data,
              sampleRate: msg.sampleRate || 16000
            });
            break;
          }

          case 'wake_reset': {
            if (clientState.pyWs && clientState.pyWs.readyState === WebSocket.OPEN) {
              sendJson(clientState.pyWs, { type: 'wake_reset' });
            }
            break;
          }

          case 'audio_end': {
            setState('PROCESSING');
            const pyWs = await ensurePythonWs();
            sendJson(pyWs, { type: 'audio_end' });
            break;
          }

          case 'text_input': {
            if (typeof msg.sessionId === 'string' && msg.sessionId.trim()) {
              clientState.sessionId = msg.sessionId.trim();
            }
            await runCoreTurn({
              message: msg.message,
              speakReply: Boolean(msg.speakReply),
              source: 'text'
            });
            break;
          }

          case 'interrupt': {
            await interruptActiveTurn(msg.nextState || 'LISTENING');
            break;
          }

          default:
            sendJson(browserWs, { type: 'error', message: `Unknown voice message type: ${msg.type}` });
        }
      } catch (error) {
        sendJson(browserWs, { type: 'error', message: error.message || 'Voice gateway error.' });
        setState('IDLE');
      }
    });

    browserWs.on('close', () => {
      clients.delete(clientState);
      if (clientState.activeAbortController) {
        clientState.activeAbortController.abort();
      }
      if (clientState.pyWs) {
        clientState.pyWs.close();
        clientState.pyWs = null;
      }
    });
  });

  return {
    wss,
    notifySessionUpdated: broadcastHistorySync,
    close: () => new Promise(resolve => wss.close(resolve))
  };
}
