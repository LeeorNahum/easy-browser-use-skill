// One deadline per agent call. The adapter sends the moment it stops waiting, the server keeps a reserve before it to
// answer in, and every step the call takes, however deep, sees what is left: a step that would start after the
// deadline does not start, and the agent hears that nothing was done.
import { AsyncLocalStorage } from 'node:async_hooks';

const calls = new AsyncLocalStorage();

// The server answers this long before the adapter stops waiting
export const RESERVE_MS = 3000;

export function withDeadline(at, run) { return calls.run({ at }, run); }

// Work the server owns rather than the call that happened to start it, such as the helper process and its events
export function outsideCall(run) { return calls.exit(run); }

// The deadline of the call this code runs for, or undefined outside any call
export function deadlineAt() { return calls.getStore()?.at; }

export function msLeft() {
  const at = deadlineAt();
  return at === undefined ? Infinity : at - Date.now();
}
