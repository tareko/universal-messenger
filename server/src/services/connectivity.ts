import { monoSeconds as osUptime } from './monotonic.js';

/**
 * Connectivity / resume coordinator.
 *
 * Suspend-resume and network drops are the single most common cause of
 * trouble for long-lived provider sockets: on wake the old socket is dead but
 * not yet closed, the network takes seconds to settle, and a provider that
 * reconnects immediately either opens a second socket on the same identity
 * (WhatsApp then flags the device as contested → endless 440) or reconnects
 * into a half-up network and loops 408s.
 *
 * This module watches two independent signals and emits ONE event per
 * transition, after the network is actually usable:
 *
 *  - resume: wall clock advanced much more than os.uptime() (which freezes
 *    during suspend) — i.e. the machine just woke.
 *  - network change: connectivity probe flips between online/offline.
 *
 * Consumers (providers) register a handler; the coordinator debounces,
 * waits for a verified-online probe, then calls handlers once.
 */

export type EventHandler = (reason: 'resume' | 'network') => void;

const handlers = new Set<EventHandler>();
let lastWall = Date.now();
let lastUptime = osUptime();
let online: boolean | null = null;
let probeInFlight = false;
let pendingReason: 'resume' | 'network' | null = null;
let lastFiredAt = 0;
const MIN_GAP_MS = 15_000; // never fire more than once per 15s

/** Cheap, dependency-free connectivity probe against several stable hosts. */
async function probeOnce(): Promise<boolean> {
  const hosts = ['https://www.gstatic.com/generate_204', 'https://cloudflare.com/cdn-cgi/trace'];
  const results = await Promise.all(
    hosts.map(async (url) => {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
        return r.ok || r.status === 204;
      } catch {
        return false;
      }
    })
  );
  return results.some(Boolean);
}

async function settleAndFire(reason: 'resume' | 'network'): Promise<void> {
  if (probeInFlight) {
    pendingReason = pendingReason ?? reason;
    return;
  }
  probeInFlight = true;
  try {
    // Wait (bounded) for a genuinely working network before telling anyone.
    let ok = false;
    for (let i = 0; i < 12 && !ok; i++) {
      ok = await probeOnce();
      if (!ok) await new Promise((r) => setTimeout(r, 2500));
    }
    online = ok;
    if (!ok) return; // still offline — the next poll will try again
    const now = Date.now();
    if (now - lastFiredAt < MIN_GAP_MS) return;
    lastFiredAt = now;
    console.log(`[net] ${reason} detected — network verified online, notifying ${handlers.size} consumer(s)`);
    for (const h of handlers) {
      try {
        h(reason);
      } catch (e) {
        console.error('[net] handler failed:', (e as Error).message);
      }
    }
  } finally {
    probeInFlight = false;
    if (pendingReason) {
      const r = pendingReason;
      pendingReason = null;
      void settleAndFire(r);
    }
  }
}

function tick(): void {
  const wall = Date.now();
  const up = osUptime();
  const wallDelta = (wall - lastWall) / 1000;
  const upDelta = up - lastUptime;
  lastWall = wall;
  lastUptime = up;
  // Resume: the wall clock ran while the monotonic clock did not.
  if (wallDelta > 90 && wallDelta - upDelta > 60) {
    console.log(`[net] machine resumed from suspend (~${Math.round(wallDelta / 60)} min asleep)`);
    online = null;
    void settleAndFire('resume');
    return;
  }
  // Network change: periodic lightweight probe while we believe we're online;
  // a flip to offline is reported, and recovery back to online is reported.
  if (online === false && !probeInFlight) {
    void settleAndFire('network');
  } else if (online !== false && !probeInFlight) {
    // Cheap check every tick; only acts on a flip.
    probeInFlight = true;
    probeOnce()
      .then((ok) => {
        if (online === true && !ok) {
          console.log('[net] connectivity lost');
          online = false;
        } else if (online === null && ok) {
          online = true;
        }
      })
      .finally(() => {
        probeInFlight = false;
      });
  }
}

let started = false;
/** Start watching (idempotent). Poll interval is deliberately short. */
export function startConnectivityWatch(intervalMs = 20_000): void {
  if (started) return;
  started = true;
  setInterval(tick, intervalMs).unref();
  // Prime the online state without firing.
  probeInFlight = true;
  probeOnce()
    .then((ok) => {
      online = ok;
    })
    .finally(() => {
      probeInFlight = false;
    });
}

/**
 * Resolve once the network is verified online (probing until it is, up to
 * `timeoutMs`). Called before reconnecting after a resume/recycle so the first
 * attempt doesn't land on a half-up network and burn retries on 408s.
 */
export async function waitUntilOnline(timeoutMs = 45_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (online === true) return true;
    if (await probeOnce()) {
      online = true;
      return true;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

/** Register a handler called (once per transition, after network is verified). */
export function onConnectivityChange(h: EventHandler): () => void {
  handlers.add(h);
  return () => {
    handlers.delete(h);
  };
}
