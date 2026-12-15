import { hrtime } from 'node:process';

/**
 * Monotonic seconds that PAUSE while the machine is suspended.
 *
 * os.uptime() is NOT suitable for this: it reads /proc/uptime, which on this
 * kernel includes time spent asleep (verified: uptime ≈ wall-since-boot after a
 * suspend). Using it for liveness made every wake-from-suspend look like hours
 * of a dead socket. CLOCK_MONOTONIC (process.hrtime) does not advance during
 * suspend, so "awake time" is what it actually measures.
 */
export function monoSeconds(): number {
  const [s, ns] = hrtime();
  return s + ns / 1e9;
}
