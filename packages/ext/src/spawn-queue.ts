/**
 * The gap two spawn **starts** keep, so a burst of delegations is not a burst of boots.
 *
 * Six delegations in one message are six `pi` sessions bootstrapping in the same second — each boot is
 * several provider requests (model list, extensions, skills, first turn) before the worker has read a
 * single word of its task. That burst is a rate limit nobody can see coming, and spacing the starts is
 * the smallest thing that breaks it.
 *
 * Spacing is **not** serialization: a spawn starts when the interval has passed since the previous
 * start, and never waits for the previous spawn to finish. That distinction is the admission rule this
 * must not break — a spawn may not queue behind another spawn's readiness wait, which can last the whole
 * boot budget while everything behind it stalls.
 */
export interface SpawnSerializer {
  /** Queue one spawn: it starts when the previous start is one interval old, running as it comes. */
  run<T>(start: () => Promise<T>): Promise<T>;
}

export interface SpawnSerializerOptions {
  /** Clock in milliseconds; a test passes its own. */
  now?: () => number;
  /** Sleep; a test passes one that advances its own clock instead of waiting. */
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createSpawnSerializer(
  intervalMs: number,
  opts: SpawnSerializerOptions = {},
): SpawnSerializer {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const gap = Math.max(0, intervalMs);
  /** Only the spacing is queued: a start's own work runs outside it, in parallel with the next wait. */
  let chain: Promise<unknown> = Promise.resolve();
  let lastStart = Number.NEGATIVE_INFINITY;
  return {
    run<T>(start: () => Promise<T>): Promise<T> {
      const slot = chain.then(async () => {
        const wait = lastStart + gap - now();
        if (wait > 0) await sleep(wait);
        lastStart = now();
      });
      // A wait that fails is not the caller's problem, and must not wedge the queue behind it.
      chain = slot.then(() => undefined, () => undefined);
      return slot.then(() => start());
    },
  };
}
