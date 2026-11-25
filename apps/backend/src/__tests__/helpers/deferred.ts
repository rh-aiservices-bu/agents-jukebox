export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

/**
 * A manual promise for interleaving control in tests (#179, #224, #176).
 * Shared by `agent-routes.test.ts` and `credential-routes.test.ts` — a test
 * file cannot import another test file without running its suites.
 * Executor form (not `Promise.withResolvers` — the repo's ES2022 lib).
 */
export function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
