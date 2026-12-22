/**
 * Errors thrown by apps. The execution engine decides retry behaviour from the class,
 * never from app-specific status codes.
 */
export abstract class IntegrationError extends Error {
  abstract readonly retryable: boolean;
  /**
   * When set to `'pre_dispatch'`, certifies the failure originated before the
   * external action was dispatched to the provider, so the provider could not
   * have performed the action. Unset means execution certainty is unknown and
   * the outcome must be treated as ambiguous (`outcome_unknown`).
   */
  readonly executionCertainty?: 'pre_dispatch';
  constructor(message: string, readonly details?: Record<string, unknown>, executionCertainty?: 'pre_dispatch') {
    super(message);
    this.name = new.target.name;
    this.executionCertainty = executionCertainty;
  }
}

/** Temporary failure (network, 5xx, timeouts). Retried with backoff. */
export class TransientIntegrationError extends IntegrationError {
  readonly retryable = true;
  constructor(message: string, details?: Record<string, unknown>, executionCertainty?: 'pre_dispatch') {
    super(message, details, executionCertainty);
  }
}

/** Provider asked us to slow down. Retried with backoff. */
export class RateLimitError extends IntegrationError {
  readonly retryable = true;
  constructor(message: string, readonly retryAfterMs?: number, executionCertainty?: 'pre_dispatch') {
    super(message, undefined, executionCertainty);
  }
}

/** Bad input or a request the provider will never accept. Not retried. */
export class PermanentIntegrationError extends IntegrationError {
  readonly retryable = false;
  constructor(message: string, details?: Record<string, unknown>, executionCertainty?: 'pre_dispatch') {
    super(message, details, executionCertainty);
  }
}

/** Credentials are revoked or missing scopes. Not retried; the user must reconnect. */
export class AuthRequiredError extends IntegrationError {
  readonly retryable = false;
  constructor(message: string, details?: Record<string, unknown>, executionCertainty?: 'pre_dispatch') {
    super(message, details, executionCertainty);
  }
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof IntegrationError) return error.retryable;
  // Unknown errors (bugs, driver hiccups) get a bounded number of retries.
  return true;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 1000);
  return 'Unknown error';
}
