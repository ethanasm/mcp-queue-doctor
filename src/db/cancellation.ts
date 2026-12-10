import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The abort signal for the tool call a query belongs to, carried implicitly.
 *
 * A diagnosis runs dozens of queries through adapters and rules that know
 * nothing about MCP requests. Threading a signal parameter through every one of
 * those signatures would touch the whole read path to serve one caller, the
 * task runner. Async context reaches `ReadOnlyDb` from the call site instead:
 * whoever starts the work wraps it in `runWithSignal`, and every query issued
 * inside, however deep, sees the same signal.
 */
const storage = new AsyncLocalStorage<AbortSignal>();

export function runWithSignal<T>(signal: AbortSignal, fn: () => T): T {
  return storage.run(signal, fn);
}

/** The signal of the enclosing call, or undefined outside one. */
export function currentSignal(): AbortSignal | undefined {
  return storage.getStore();
}
