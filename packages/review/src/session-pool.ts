// Fair concurrency pool shared across side-by-side seats so parallel seats
// stay within one global live-session cap (<= 3 on <= 8 GB RAM laptops, <= 4
// above) and schedule fairly without starving any seat.
export type SessionPool = {
  readonly limit: number;
  acquire(lane: string): Promise<() => void>;
};

export function createSessionPool(limit: number): SessionPool {
  const cap = Math.max(1, Math.floor(limit));
  let inUse = 0;
  let seq = 0;
  let drainScheduled = false;
  const active = new Map<string, number>();
  const lastGranted = new Map<string, number>();
  const queues = new Map<string, (() => void)[]>();

  const drain = () => {
    drainScheduled = false;
    while (inUse < cap) {
      let bestLane: string | null = null;
      let bestActive = Infinity;
      let bestLast = Infinity;
      for (const [lane, q] of queues) {
        if (q.length === 0) continue;
        const act = active.get(lane) ?? 0;
        const last = lastGranted.get(lane) ?? 0;
        if (act < bestActive || (act === bestActive && last < bestLast)) {
          bestLane = lane;
          bestActive = act;
          bestLast = last;
        }
      }
      if (bestLane === null) break;
      const q = queues.get(bestLane)!;
      const grant = q.shift()!;
      if (q.length === 0) queues.delete(bestLane);
      inUse++;
      active.set(bestLane, (active.get(bestLane) ?? 0) + 1);
      lastGranted.set(bestLane, ++seq);
      grant();
    }
  };

  const scheduleDrain = () => {
    if (drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(drain);
  };

  return {
    limit: cap,
    acquire(lane: string): Promise<() => void> {
      return new Promise<() => void>((resolve) => {
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          inUse--;
          const nextAct = (active.get(lane) ?? 1) - 1;
          if (nextAct <= 0) active.delete(lane);
          else active.set(lane, nextAct);
          scheduleDrain();
        };
        let q = queues.get(lane);
        if (!q) {
          q = [];
          queues.set(lane, q);
        }
        q.push(() => resolve(release));
        scheduleDrain();
      });
    },
  };
}
