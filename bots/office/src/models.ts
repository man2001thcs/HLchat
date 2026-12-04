export type ModelError = 'timeout' | 'rate_limit' | 'model_error';
export type ModelEvent = { model: string; errorClass?: ModelError };
export class ModelHttpError extends Error {
  readonly status: number;
  constructor(status: number) { super('Model request failed'); this.status = status; }
}
export class ModelsUnavailable extends Error {
  readonly errorClass: ModelError;
  constructor(errorClass: ModelError) { super('Models unavailable'); this.errorClass = errorClass; }
}

const COOLDOWN = 600_000;
export class ModelAttempts {
  private readonly failures = new Map<string, { until: number; errorClass: ModelError }>();

  private readonly timeout: number;
  private readonly now: () => number;

  constructor(timeout = 40_000, now = Date.now) {
    this.timeout = timeout;
    this.now = now;
  }

  async run<T>(models: string[], turn: AbortSignal, report: (event: ModelEvent) => void,
    request: (model: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    let failure: ModelError | undefined;
    for (const model of new Set(models)) {
      turn.throwIfAborted();
      const cached = this.failures.get(model);
      if (cached && cached.until > this.now()) {
        failure = failure === 'timeout' ? failure : cached.errorClass;
        report({ model, errorClass: cached.errorClass });
        continue;
      }
      const timer = new AbortController();
      const timeout = setTimeout(() => timer.abort(new Error('Model deadline exceeded')), this.timeout);
      const signal = AbortSignal.any([turn, timer.signal]);
      let onAbort: () => void = () => {};
      try {
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        report({ model });
        return await Promise.race([request(model, signal), aborted]);
      } catch (error) {
        turn.throwIfAborted();
        const errorClass = timer.signal.aborted ? 'timeout'
          : error instanceof ModelHttpError && error.status === 429 ? 'rate_limit' : 'model_error';
        failure = failure === 'timeout' ? failure : errorClass;
        this.failures.set(model, { until: this.now() + COOLDOWN, errorClass });
        report({ model, errorClass });
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
      }
    }
    throw new ModelsUnavailable(failure ?? 'model_error');
  }
}
