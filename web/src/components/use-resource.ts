"use client";

import { useCallback, useEffect, useEffectEvent, useState } from "react";

export type Resource<T> = {
  /** The last loaded value, kept on screen while a reload is under way; null before the first success or after a failure. */
  data: T | null;
  /** The last load failed and there is nothing to show from it. */
  failed: boolean;
  /** The load for the current keys or retry has not answered yet. */
  loading: boolean;
  /** Some load has answered, so there is something (a value or a failure) to show instead of a skeleton. */
  settled: boolean;
  /** Loads the current keys again. */
  retry(): void;
  /** Replaces the loaded value, for instance with what a save returned; does nothing before a value has loaded. */
  update(change: (data: T) => T): void;
};

type Answer<T> = { keys: readonly unknown[]; attempt: number; data: T | null; failed: boolean };

const sameKeys = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((item, index) => Object.is(item, b[index]));

/**
 * Loads with `load()` whenever an item of `keys` changes or on `retry()`, and drops answers that
 * arrive after a newer load started. With `keepStaleOnError`, a failed reload keeps the value it
 * had instead of reporting the failure.
 */
export function useResource<T>(
  load: () => Promise<T>,
  keys: readonly unknown[],
  { keepStaleOnError = false }: { keepStaleOnError?: boolean } = {},
): Resource<T> {
  const [current, setCurrent] = useState(keys);
  if (!sameKeys(current, keys)) setCurrent(keys);
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<Answer<T> | null>(null);
  const run = useEffectEvent(() => load());

  useEffect(() => {
    let active = true;
    new Promise<T>((resolve) => resolve(run())).then(
      (data) => {
        if (active) setAnswer({ keys: current, attempt, data, failed: false });
      },
      () => {
        if (!active) return;
        setAnswer((previous) => keepStaleOnError && previous?.data != null
          ? { keys: current, attempt, data: previous.data, failed: false }
          : { keys: current, attempt, data: null, failed: true });
      },
    );
    return () => {
      active = false;
    };
  }, [current, attempt, keepStaleOnError]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const update = useCallback((change: (data: T) => T) => {
    setAnswer((previous) => previous?.data != null ? { ...previous, data: change(previous.data) } : previous);
  }, []);

  return {
    data: answer?.data ?? null,
    failed: answer?.failed ?? false,
    loading: !answer || answer.keys !== current || !sameKeys(current, keys) || answer.attempt !== attempt,
    settled: answer !== null,
    retry,
    update,
  };
}
