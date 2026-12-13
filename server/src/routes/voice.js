import { Router } from 'express';
import { config } from '../ai/config.js';

export function createVoiceRouter() {
  const router = Router();

  router.get('/health', async (_req, res) => {
    try {
      const response = await fetch(`${config.voiceServiceUrl}/health`, {
        signal: AbortSignal.timeout(3000)
      });
      if (!response.ok) {
        return res.status(503).json({
          ok: false,
          voiceServiceUrl: config.voiceServiceUrl,
          error: `Voice service returned HTTP ${response.status}.`
        });
      }
      const data = await response.json();
      return res.json({ ...data, voiceServiceUrl: config.voiceServiceUrl });
    } catch (error) {
      return res.status(503).json({
        ok: false,
        offlineReady: false,
        voiceServiceUrl: config.voiceServiceUrl,
        error: `Cannot reach Python voice service at ${config.voiceServiceUrl}: ${error.message}`
      });
    }
  });

  router.get('/voices', async (_req, res) => {
    try {
      const response = await fetch(`${config.voiceServiceUrl}/voices`, {
        signal: AbortSignal.timeout(3000)
      });
      if (!response.ok) {
        return res.status(503).json({
          ok: false,
          error: `Voice service returned HTTP ${response.status}.`
        });
      }
      const data = await response.json();
      return res.json(data);
    } catch (error) {
      return res.status(503).json({
        ok: false,
        error: `Cannot reach Python voice service: ${error.message}`
      });
    }
  });

  router.get('/wakeword/status', async (_req, res) => {
    try {
      const response = await fetch(`${config.voiceServiceUrl}/wakeword/status`, {
        signal: AbortSignal.timeout(3000)
      });
      if (!response.ok) return res.status(503).json({ ok: false });
      return res.json(await response.json());
    } catch (error) {
      return res.status(503).json({ ok: false, error: error.message });
    }
  });

  router.post('/wakeword/enroll', async (req, res) => {
    try {
      const response = await fetch(`${config.voiceServiceUrl}/wakeword/enroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body || {}),
        signal: AbortSignal.timeout(8000)
      });
      const data = await response.json();
      return res.status(response.status).json(data);
    } catch (error) {
      return res.status(503).json({ ok: false, error: error.message });
    }
  });

  return router;
}
