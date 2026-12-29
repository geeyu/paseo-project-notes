const MAX_TIMEOUT_MS = 2_147_483_647;

export class TimeoutError extends Error {
  constructor(message = "Operation timed out") {
    super(message);
    this.name = "TimeoutError";
  }
}

/** Creates a Node 22 native timeout AbortSignal; returns `undefined` when `ms` is non-finite or exceeds 32-bit timer range. */
export function createTimeoutSignal(ms: number): AbortSignal | undefined {
  if (!Number.isFinite(ms) || ms > MAX_TIMEOUT_MS) return undefined;
  return AbortSignal.timeout(Math.max(0, ms));
}

/** Rejects after `ms` (always clearing its timer on settlement to avoid handle leaks). */
export function withTimeout<T>(promise: Promise<T>, ms: number, message?: string | (() => Error)): Promise<T> {
  if (!Number.isFinite(ms) || ms > MAX_TIMEOUT_MS) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(typeof message === "function" ? message() : new TimeoutError(message ?? `Timed out after ${ms}ms`));
    }, Math.max(0, ms));
    (timer as { unref?: () => void }).unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}
