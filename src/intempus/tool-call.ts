import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Values read from Intempus for one tool call. Nothing read from Intempus is kept between calls: a new call starts
 * with an empty store, and the store is dropped when the call ends. Within one call a lookup that several steps need
 * (the employee list, for instance) is fetched once, so a call does not ask Intempus for the same list twice.
 */
type CallStore = Map<object, Map<string, Promise<unknown>>>;

const store = new AsyncLocalStorage<CallStore>();

/** Run one tool call with a store of its own. */
export function withToolCall<T>(call: () => Promise<T>): Promise<T> {
  return store.run(new Map(), call);
}

/**
 * The value of `read` for `owner` and `key` within the current tool call: read on first use in the call, then reused
 * until the call ends. Outside a tool call it is read every time. A failed read is not reused.
 */
export function onceInToolCall<T>(owner: object, key: string, read: () => Promise<T>): Promise<T> {
  const current = store.getStore();
  if (!current) return read();
  let values = current.get(owner);
  if (!values) {
    values = new Map();
    current.set(owner, values);
  }
  const hit = values.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const value = read();
  values.set(key, value);
  value.catch(() => {
    if (values.get(key) === value) values.delete(key);
  });
  return value;
}

/** Forget a value read earlier in the current tool call (after a change, so the next read is fresh). */
export function forgetInToolCall(owner: object, key: string): void {
  store.getStore()?.get(owner)?.delete(key);
}
