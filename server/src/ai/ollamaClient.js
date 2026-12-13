import { config } from './config.js';

const DEFAULT_MONITOR_INTERVAL_MS = 30_000;

export class OllamaError extends Error {
  constructor(statusCode, code, message, cause) {
    super(message);
    this.name = 'OllamaError';
    this.statusCode = statusCode;
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function modelMatches(entry, targetModel) {
  const candidates = [entry?.name, entry?.model].filter(
    value => typeof value === 'string' && value.length > 0
  );
  return candidates.some(name => {
    if (name === targetModel) return true;
    if (!targetModel.includes(':') && name === `${targetModel}:latest`) return true;
    return false;
  });
}

function isTimeoutError(error) {
  if (!error) return false;
  return (
    error.name === 'TimeoutError' ||
    error.name === 'AbortError' ||
    error.cause?.name === 'TimeoutError' ||
    error.cause?.code === 'ETIMEDOUT'
  );
}

function describeFetchError(error, baseUrl) {
  if (isTimeoutError(error)) {
    return `Timed out waiting for Ollama at ${baseUrl}.`;
  }
  const code = error?.cause?.code || error?.code;
  if (code === 'ECONNREFUSED') {
    return `Cannot reach Ollama at ${baseUrl} (connection refused).`;
  }
  if (code === 'ENOTFOUND') {
    return `Cannot resolve Ollama host for ${baseUrl}.`;
  }
  return `Cannot reach Ollama at ${baseUrl}.`;
}

let lastStatus = {
  ok: false,
  state: 'UNKNOWN',
  provider: 'Ollama',
  ollamaUrl: config.ollamaBaseUrl,
  model: config.ollamaModel,
  reachable: false,
  installed: false,
  loaded: false,
  reason: 'Status check has not completed yet.',
  checkedAt: null
};

let inFlightStatusCheck = null;
let monitorTimer = null;

async function fetchLoadedStatus(baseUrl, model, timeoutMs) {
  try {
    const response = await fetch(`${baseUrl}/api/ps`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) return false;
    const data = await response.json();
    if (!Array.isArray(data?.models)) return false;
    return data.models.some(entry => modelMatches(entry, model));
  } catch {
    return false;
  }
}

function updateCachedStatus(status) {
  lastStatus = status;
  return { ...status };
}

export function getCachedStatus() {
  return { ...lastStatus };
}

export async function checkOllamaStatus() {
  if (inFlightStatusCheck) {
    return inFlightStatusCheck;
  }

  inFlightStatusCheck = (async () => {
    const checkedAt = new Date().toISOString();
    const { ollamaBaseUrl, ollamaModel, ollamaStatusTimeoutMs } = config;

    try {
      const response = await fetch(`${ollamaBaseUrl}/api/tags`, {
        signal: AbortSignal.timeout(ollamaStatusTimeoutMs)
      });

      if (!response.ok) {
        return updateCachedStatus({
          ok: false,
          state: 'ERROR',
          provider: 'Ollama',
          ollamaUrl: ollamaBaseUrl,
          model: ollamaModel,
          reachable: true,
          installed: false,
          loaded: false,
          reason: `Ollama model-listing endpoint returned HTTP ${response.status}.`,
          checkedAt
        });
      }

      let data;
      try {
        data = await response.json();
      } catch {
        return updateCachedStatus({
          ok: false,
          state: 'ERROR',
          provider: 'Ollama',
          ollamaUrl: ollamaBaseUrl,
          model: ollamaModel,
          reachable: true,
          installed: false,
          loaded: false,
          reason: 'Ollama returned malformed JSON from its model-listing endpoint.',
          checkedAt
        });
      }

      if (!Array.isArray(data?.models)) {
        return updateCachedStatus({
          ok: false,
          state: 'ERROR',
          provider: 'Ollama',
          ollamaUrl: ollamaBaseUrl,
          model: ollamaModel,
          reachable: true,
          installed: false,
          loaded: false,
          reason: 'Ollama returned an unexpected model list format.',
          checkedAt
        });
      }

      const installed = data.models.some(entry => modelMatches(entry, ollamaModel));
      const loaded = installed
        ? await fetchLoadedStatus(ollamaBaseUrl, ollamaModel, ollamaStatusTimeoutMs)
        : false;

      if (!installed) {
        return updateCachedStatus({
          ok: false,
          state: 'MODEL_NOT_FOUND',
          provider: 'Ollama',
          ollamaUrl: ollamaBaseUrl,
          model: ollamaModel,
          reachable: true,
          installed: false,
          loaded: false,
          reason: `Configured model "${ollamaModel}" is not installed in Ollama.`,
          checkedAt
        });
      }

      return updateCachedStatus({
        ok: true,
        state: 'ONLINE',
        provider: 'Ollama',
        ollamaUrl: ollamaBaseUrl,
        model: ollamaModel,
        reachable: true,
        installed: true,
        loaded,
        reason: null,
        checkedAt
      });
    } catch (error) {
      return updateCachedStatus({
        ok: false,
        state: 'OFFLINE',
        provider: 'Ollama',
        ollamaUrl: ollamaBaseUrl,
        model: ollamaModel,
        reachable: false,
        installed: false,
        loaded: false,
        reason: describeFetchError(error, ollamaBaseUrl),
        checkedAt
      });
    } finally {
      inFlightStatusCheck = null;
    }
  })();

  return inFlightStatusCheck;
}

export async function chatWithOllama(messages, options = {}) {
  const { ollamaBaseUrl, ollamaModel, ollamaTimeoutMs } = config;
  const payload = {
    model: ollamaModel,
    stream: false,
    messages
  };
  if (options.format !== undefined) payload.format = options.format;
  if (options.think !== undefined) payload.think = options.think;
  if (options.temperature !== undefined || options.numPredict !== undefined) {
    payload.options = {};
    if (options.temperature !== undefined) payload.options.temperature = options.temperature;
    if (options.numPredict !== undefined) payload.options.num_predict = options.numPredict;
  }

  const timeoutMs = options.timeoutMs || ollamaTimeoutMs;

  let response;
  try {
    response = await fetch(`${ollamaBaseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      updateCachedStatus({
        ...lastStatus,
        ok: false,
        state: 'TIMEOUT',
        reason: `Ollama request timed out after ${ollamaTimeoutMs}ms.`,
        checkedAt: new Date().toISOString()
      });
      throw new OllamaError(
        504,
        'OLLAMA_TIMEOUT',
        'Ollama request timed out before generating a response.',
        error
      );
    }

    updateCachedStatus({
      ...lastStatus,
      ok: false,
      state: 'OFFLINE',
      reachable: false,
      installed: false,
      loaded: false,
      reason: describeFetchError(error, ollamaBaseUrl),
      checkedAt: new Date().toISOString()
    });
    throw new OllamaError(
      503,
      'OLLAMA_UNREACHABLE',
      'Ollama service is unreachable. Ensure Ollama is running locally.',
      error
    );
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    throw new OllamaError(
      502,
      'OLLAMA_INVALID_RESPONSE',
      'Received a malformed response from Ollama.',
      error
    );
  }

  if (!response.ok) {
    const upstreamMsg = typeof data?.error === 'string' ? data.error : '';
    const isModelMissing =
      response.status === 404 ||
      /model.*not found/i.test(upstreamMsg);

    if (isModelMissing) {
      updateCachedStatus({
        ...lastStatus,
        ok: false,
        state: 'MODEL_NOT_FOUND',
        reachable: true,
        installed: false,
        loaded: false,
        reason: `Configured model "${ollamaModel}" is not installed in Ollama.`,
        checkedAt: new Date().toISOString()
      });
      throw new OllamaError(
        503,
        'MODEL_NOT_FOUND',
        `Configured model "${ollamaModel}" is not available in Ollama.`,
        new Error(upstreamMsg || `HTTP ${response.status}`)
      );
    }

    throw new OllamaError(
      502,
      'OLLAMA_UPSTREAM_ERROR',
      `Ollama returned an upstream error (HTTP ${response.status}).`,
      new Error(upstreamMsg || `HTTP ${response.status}`)
    );
  }

  const reply = data?.message?.content;
  if (typeof reply !== 'string' || !reply.trim()) {
    throw new OllamaError(
      502,
      'OLLAMA_EMPTY_RESPONSE',
      'Ollama returned an empty or invalid chat response.'
    );
  }

  updateCachedStatus({
    ok: true,
    state: 'ONLINE',
    provider: 'Ollama',
    ollamaUrl: ollamaBaseUrl,
    model: ollamaModel,
    reachable: true,
    installed: true,
    loaded: true,
    reason: null,
    checkedAt: new Date().toISOString()
  });

  return {
    reply: reply.trim(),
    model: typeof data.model === 'string' && data.model ? data.model : ollamaModel
  };
}

export async function streamChatWithOllama(messages, options = {}) {
  const { ollamaBaseUrl, ollamaModel, ollamaTimeoutMs } = config;
  const payload = {
    model: ollamaModel,
    stream: true,
    messages
  };
  if (options.think !== undefined) payload.think = options.think;
  if (options.temperature !== undefined) {
    payload.options = { temperature: options.temperature };
  }

  const timeoutSignal = AbortSignal.timeout(ollamaTimeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  let response;
  try {
    response = await fetch(`${ollamaBaseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: combinedSignal
    });
  } catch (error) {
    if (options.signal?.aborted) {
      const abortErr = new Error('Ollama stream aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (isTimeoutError(error)) {
      throw new OllamaError(504, 'OLLAMA_TIMEOUT', 'Ollama stream timed out.', error);
    }
    throw new OllamaError(
      503,
      'OLLAMA_UNREACHABLE',
      'Ollama service is unreachable. Ensure Ollama is running locally.',
      error
    );
  }

  if (!response.ok || !response.body) {
    throw new OllamaError(
      502,
      'OLLAMA_UPSTREAM_ERROR',
      `Ollama returned HTTP ${response.status} during stream.`
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullReply = '';
  let resolvedModel = ollamaModel;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (parsed.model) resolvedModel = parsed.model;
        const token = parsed.message?.content;
        if (typeof token === 'string' && token.length > 0) {
          fullReply += token;
          await options.onToken?.(token);
        }
      }
    }
  } catch (error) {
    if (options.signal?.aborted) {
      const abortErr = new Error('Ollama stream aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    throw error;
  } finally {
    reader.releaseLock();
  }

  const finalReply = fullReply.trim();
  if (!finalReply) {
    throw new OllamaError(502, 'OLLAMA_EMPTY_RESPONSE', 'Ollama returned an empty streamed response.');
  }

  updateCachedStatus({
    ok: true,
    state: 'ONLINE',
    provider: 'Ollama',
    ollamaUrl: ollamaBaseUrl,
    model: ollamaModel,
    reachable: true,
    installed: true,
    loaded: true,
    reason: null,
    checkedAt: new Date().toISOString()
  });

  return { reply: finalReply, model: resolvedModel };
}

export function startConnectionMonitor(intervalMs = DEFAULT_MONITOR_INTERVAL_MS) {
  stopConnectionMonitor();
  void checkOllamaStatus();
  monitorTimer = setInterval(() => {
    void checkOllamaStatus();
  }, intervalMs);
  monitorTimer.unref();
}

export function stopConnectionMonitor() {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
}
