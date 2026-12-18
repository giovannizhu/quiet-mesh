"use client";

import { useEffect, useState } from "react";

export function useRelativeClock(seedMs: number): number {
  const [clockMs, setClockMs] = useState(seedMs);

  useEffect(() => {
    let timer = 0;
    const tick = () => {
      setClockMs(Date.now());
      timer = window.setTimeout(tick, 30_000);
    };
    timer = window.setTimeout(tick, 0);
    return () => window.clearTimeout(timer);
  }, []);

  return Math.max(clockMs, seedMs);
}
