export class HubError extends Error {
  constructor(readonly code: string, message: string, readonly nextAction: string, readonly retryable = false) {
    super(message);
  }
}

export function errorResult(error: unknown) {
  if (error instanceof HubError) {
    return { error: { code: error.code, message: error.message, retryable: error.retryable, next_action: error.nextAction } };
  }
  return { error: { code: 'WORKER_LOST', message: 'The adapter stopped or returned an unexpected response', retryable: false, next_action: 'Inspect the task before retrying' } };
}

export function invalid(message: string): never {
  throw new HubError('INVALID_REQUEST', message, 'Check the tool inputs');
}
