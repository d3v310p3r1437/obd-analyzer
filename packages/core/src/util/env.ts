// `@obda/core` compiles without DOM or Node type definitions so it stays portable
// (React Native, Node, browsers). The few runtime globals it needs are typed here
// structurally and looked up on `globalThis` at call time (which also keeps fake timers working).

/** Structural subset of the standard `AbortSignal`; real signals satisfy it. */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export type TimerHandle = unknown;

interface TimerGlobals {
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

const timers = (): TimerGlobals => globalThis as unknown as TimerGlobals;

export function setTimer(callback: () => void, ms: number): TimerHandle {
  return timers().setTimeout(callback, ms);
}

export function clearTimer(handle: TimerHandle): void {
  timers().clearTimeout(handle);
}

export function now(): number {
  return Date.now();
}
