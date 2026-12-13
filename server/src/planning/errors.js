export class TransientTaskError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'TransientTaskError';
    this.errorType = 'TRANSIENT';
    this.details = details;
  }
}

export class PermanentTaskError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'PermanentTaskError';
    this.errorType = 'PERMANENT';
    this.details = details;
  }
}

export class PlanValidationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'PlanValidationError';
    this.statusCode = 400;
    this.details = details;
  }
}

export class PlanCancelledError extends Error {
  constructor(message = 'Plan execution was cancelled.') {
    super(message);
    this.name = 'PlanCancelledError';
    this.errorType = 'CANCELLED';
  }
}

export function classifyTaskError(error) {
  if (!error) {
    return {
      errorType: 'PERMANENT',
      message: 'Unknown execution error.',
      details: {}
    };
  }

  if (error.errorType === 'CANCELLED' || error.name === 'PlanCancelledError') {
    return {
      errorType: 'CANCELLED',
      message: error.message || 'Task cancelled.',
      details: error.details || {}
    };
  }

  if (error.errorType === 'TRANSIENT') {
    return {
      errorType: 'TRANSIENT',
      message: error.message,
      details: error.details || {}
    };
  }

  if (error.errorType === 'PERMANENT') {
    return {
      errorType: 'PERMANENT',
      message: error.message,
      details: error.details || {}
    };
  }

  // Map transient Ollama/network errors (502, 503, 504) to TRANSIENT
  if (error.name === 'OllamaError' && [502, 503, 504].includes(error.statusCode)) {
    return {
      errorType: 'TRANSIENT',
      message: error.message,
      details: { code: error.code, statusCode: error.statusCode }
    };
  }

  const code = error.cause?.code || error.code;
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(code)) {
    return {
      errorType: 'TRANSIENT',
      message: error.message,
      details: { code }
    };
  }

  return {
    errorType: 'PERMANENT',
    message: error.message || 'Step execution failed.',
    details: error.details || {}
  };
}
