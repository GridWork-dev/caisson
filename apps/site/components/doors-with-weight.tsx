"use client";

import { useEffect } from "react";

// Doors With Weight — first-load shim. The impl module drives interruptible springs imperatively
// over the SERVER-rendered door cards (the hero's HTML/LCP contract is untouched; this component
// renders nothing). It needs no motion library: lib/doors-with-weight-impl.ts has a small integrator
// of its own. The lazy chunk is requested only with a real hover pointer, without reduced motion and
// once the browser is idle, so mobile and reduced-motion visitors never download it (the same idiom
// as hero-field-canvas.tsx).
export function DoorsWithWeight() {
  useEffect(() => {
    const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
    const motionOk = window.matchMedia(
      "(prefers-reduced-motion: no-preference)",
    );
    if (!fine.matches || !motionOk.matches) return;

    let cancelled = false;
    let detach: (() => void) | null = null;
    let idleId = 0;
    const timers: number[] = [];

    async function mount(): Promise<void> {
      if (cancelled) return;
      const container = document.querySelector<HTMLElement>("[data-doors]");
      if (!container) return;
      const { attachDoorWeight } = await import("@/lib/doors-with-weight-impl");
      if (cancelled) return;
      detach = attachDoorWeight(container);
    }

    function scheduleIdle(): void {
      if (cancelled) return;
      const ric = (
        window as unknown as {
          requestIdleCallback?: (
            cb: () => void,
            opts?: { timeout: number },
          ) => number;
        }
      ).requestIdleCallback;
      if (ric) idleId = ric(() => void mount(), { timeout: 2000 });
      else timers.push(window.setTimeout(() => void mount(), 200));
    }

    if (document.readyState === "complete") scheduleIdle();
    else window.addEventListener("load", scheduleIdle, { once: true });

    return () => {
      cancelled = true;
      window.removeEventListener("load", scheduleIdle);
      const cic = (
        window as unknown as { cancelIdleCallback?: (id: number) => void }
      ).cancelIdleCallback;
      if (idleId && cic) cic(idleId);
      for (const t of timers) clearTimeout(t);
      detach?.();
    };
  }, []);

  return null;
}
