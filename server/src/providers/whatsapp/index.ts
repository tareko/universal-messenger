import { mkdirSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { monoSeconds as osUptime } from '../../services/monotonic.js';
import { resolve } from 'node:path';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  WAMessageStubType,
  type AnyMessageContent,
  type ConnectionState,
  type WASocket,
  type WAMessage,
  type WAMessageKey,
  type proto,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { projectRoot } from '../../config.js';
import type { Chat, Message } from '../../types.js';
import type { Provider, SendPayload, SendResult } from '../types.js';
import {
  addReaction,
  addReceiptReader,
  countReceiptReaders,
  getDb,
  getKv,
  setKv,
  getMessage,
  getMessages,
  getName,
  getOldestMessage,
  getChat,
  getOrCreateChat,
  getReactionsForMessage,
  getMediaPending,
  fillMediaPending,
  markMessageDeleted,
  mergeChats,
  recipientCount,
  removeReactions,
  replaceChatParticipants,
  rewriteMentionDigits,
  rewriteSender,
  setAccountStatus,
  setChatEphemeral,
  setChatTitleIfBlank,
  setName,
  setProviderAccountsStatus,
  updateMessageBody,
  updateMessageMedia,
  updateMessageReceipt,
  upsertAccount,
} from '../../store/db.js';
import { saveMediaBuffer, saveUploadedMedia } from '../../services/media.js';
import { ingest, ingestBatch } from '../../services/ingest.js';
import { broadcast, broadcastTyping, clientCount } from '../../realtime/sse.js';
import { onConnectivityChange, waitUntilOnline } from '../../services/connectivity.js';
import { listAccounts } from '../registry.js';
import type { NormalizedMessage } from '../types.js';

const logger = pino({ level: 'warn' });
const sessionDir = resolve(projectRoot, 'data', 'sessions', 'whatsapp');
const HISTORY_PER_CHAT = 150;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

export type WaState = 'idle' | 'connecting' | 'qr' | 'open' | 'close';

/**
 * WhatsApp provider via Baileys (WhatsApp Web multi-device protocol).
 * Unofficial: the account is linked by scanning a QR code, like WhatsApp Web.
 * Session credentials persist under data/sessions/whatsapp/.
 */
/** Recovery sweep backoff (ms): 90s → 3m → 10m → 30m (cap). */
const RECOVERY_BACKOFF = [90_000, 180_000, 600_000, 1_800_000];

/** fetchLatestBaileysVersion() is a STALE ORACLE — it has repeatedly reported
 *  an outdated WA web version as "latest" for days while WhatsApp 405'd it
 *  (Baileys #2912). When a version is rejected we walk this curated ladder of
 *  known-accepted versions, newest first, instead of re-trusting the fetch. */
const KNOWN_GOOD_VERSIONS: [number, number, number][] = [
  [2, 3000, 1054953954],
  [2, 3000, 1043857760],
];

export class WhatsAppProvider implements Provider {
  id = 'whatsapp';
  capabilities = {
    reply: true,
    react: true,
    forward: false, // copy-fallback forwarding handled by the server
    edit: true,
    delete: true,
    groups: true,
    attachments: true,
    crossChatQuotes: true, // native quotes can reference the original (group) chat
  };

  private sock: WASocket | null = null;
  private state: WaState = 'idle';
  private qr: string | null = null;
  private accountId: string | null = null; // 'whatsapp:+<digits>' once linked
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private rejections405 = 0;
  private stableTimer: NodeJS.Timeout | null = null;
  private connectWatchdog: NodeJS.Timeout | null = null;
  /** Liveness: monotonic seconds (os.uptime()) of the last DATA event from
   *  Baileys (messages/receipts/chats/presence). NOT raw frames: a zombie
   *  socket still receives keepalive pongs, so frame-level liveness cannot
   *  see it — only the absence of real traffic can. Monotonic time does not
   *  advance during suspend, so sleep never looks like a dead socket. */
  private lastDataMono = osUptime();
  /** A Baileys socket we asked to end but whose close hasn't landed yet. */
  private retiringSock: { ws?: unknown } | null = null;
  private replacedStreak = 0;
  /** Wall time the current socket reached 'open'. */
  private openedAt = 0;
  private connectivityInstalled = false;
  private livenessTimer: NodeJS.Timeout | null = null;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private nextRecoveryAt = 0;
  private recoveryFailures = 0;
  private pendingGroupTitle = new Set<string>();
  private wasPaired = false;

  /** Suspend/resume + network drops, handled in one place: the old socket is
   *  dead but may not know it yet, and reconnecting before the network is
   *  actually up is what produced the 408 storms and the contested-device 440
   *  loops. The coordinator only calls us once the network is VERIFIED, so
   *  here we retire cleanly and reconnect exactly once. */
  private installConnectivityHandler(): void {
    if (this.connectivityInstalled) return;
    this.connectivityInstalled = true;
    onConnectivityChange((reason) => {
      if (this.state !== 'open' && !this.sock) return; // nothing to retire
      // Only retire a socket that is actually STALE. The zombie monitor and
      // the normal 408 path usually reconnect within seconds of a blip; if
      // the coordinator then retires that fresh, healthy socket it causes the
      // very overlap it exists to prevent (every contested episode tonight
      // started this way). Fresh = received data in the last 60s, or opened
      // in the last 60s.
      const sinceData = (osUptime() - this.lastDataMono) * 1000;
      const sinceOpen = Date.now() - this.openedAt;
      if (sinceData < 60_000 || sinceOpen < 60_000) {
        console.log(
          `[whatsapp] ${reason}: socket already fresh (data ${Math.round(sinceData / 1000)}s ago, opened ${Math.round(sinceOpen / 1000)}s ago) — leaving it alone`
        );
        return;
      }
      console.log(`[whatsapp] ${reason}: retiring stale socket for a clean reconnect`);
      const prev = this.sock;
      this.sock = null;
      this.state = 'close';
      if (prev) {
        this.retiringSock = prev;
        void this.retireSocket(prev).finally(() => {
          if (this.retiringSock === prev) this.retiringSock = null;
        });
      }
      // Let the network settle a little longer, then one clean connect.
      this.reconnectAttempts = 0;
      this.nextRecoveryAt = Date.now();
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void this.connect();
      }, 3000);
    });
  }

  async start(): Promise<void> {
    this.installConnectivityHandler();
    // Auto-connect only if we have persisted credentials to resume.
    if (existsSync(sessionDir) && readdirSync(sessionDir).length > 0) {
      await this.connect();
    } else {
      console.log('[whatsapp] no session — connect via the Accounts dialog to link');
    }
    // Boot-time safety net: if the network isn't up yet when the service
    // starts, the first connect can die without ever scheduling a retry
    // (observed after host reboot: state 'close', zero log lines, no timer).
    // Connect whenever nothing else is pending — with BACKOFF: repeated
    // failed attempts are what gets a session throttled by WhatsApp (the
    // edge then stalls every handshake with an instant 408), so after each
    // failed recovery wait 90s → 3m → 10m → 30m before trying again.
    if (!this.recoveryTimer) {
      this.nextRecoveryAt = Date.now();
      this.recoveryTimer = setInterval(() => {
        if (this.state === 'open' || this.state === 'qr') return;
        if (this.sock || this.reconnectTimer) return; // an attempt is in flight or scheduled
        if (Date.now() < this.nextRecoveryAt) return;
        const waitMin = Math.round(RECOVERY_BACKOFF[Math.min(this.recoveryFailures, RECOVERY_BACKOFF.length - 1)] / 60_000);
        console.warn(
          `[whatsapp] recovery sweep: state=${this.state} — connecting (next retry in ${waitMin}m if this fails)`
        );
        void this.connect().catch((e) => console.error('[whatsapp] recovery connect failed:', (e as Error).message));
        this.nextRecoveryAt = Date.now() + RECOVERY_BACKOFF[Math.min(this.recoveryFailures, RECOVERY_BACKOFF.length - 1)];
        this.recoveryFailures++;
      }, 30_000);
    }
  }

  /** Drop EVERY piece of live socket state so the next connect() is exactly
   *  like a fresh process start (the one thing proven to clear a contested
   *  device). Waits for the socket to be fully closed first. */
  private fullTeardown(): void {
    for (const t of [this.reconnectTimer, this.connectWatchdog, this.stableTimer]) {
      if (t) clearTimeout(t);
    }
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.reconnectTimer = null;
    this.connectWatchdog = null;
    this.stableTimer = null;
    this.livenessTimer = null;
    this.qr = null;
    const prev = this.sock;
    this.sock = null;
    this.state = 'close';
    if (prev) {
      this.retiringSock = prev;
      void this.retireSocket(prev).finally(() => {
        if (this.retiringSock === prev) this.retiringSock = null;
      });
    }
  }

  /** Manual reconnect: tear the socket down (unlike connect(), which
   *  early-returns while a socket exists) and connect fresh. */
  async reconnect(): Promise<void> {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.connectWatchdog) clearTimeout(this.connectWatchdog);
    const prev = this.sock;
    this.sock = null;
    if (prev) {
      this.retiringSock = prev;
      await this.retireSocket(prev);
      if (this.retiringSock === prev) this.retiringSock = null;
    }
    this.reconnectAttempts = 0;
    this.recoveryFailures = 0;
    this.nextRecoveryAt = Date.now();
    await this.connect();
  }

  stop(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    if (this.connectWatchdog) clearTimeout(this.connectWatchdog);
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.sock?.end(undefined);
    this.sock = null;
  }

  status(): string {
    // 'open' with no identity (connected as undefined) is NOT connected: it is
    // the contested-device state, sends fail, nothing is received. Never report
    // it as healthy.
    if (this.state === 'open' && this.accountId) return this.state;
    if (this.state === 'open' && !this.accountId) {
      const waitMs = this.nextRecoveryAt - Date.now();
      const inMin = waitMs > 0 ? `; next attempt in ${Math.ceil(waitMs / 60_000)}m` : '';
      return `contested — WhatsApp sees this device as connected elsewhere${inMin}`;
    }
    // No session = unlinked. Say so instead of "close": reconnects can't help,
    // only a QR link (Accounts dialog) can — the popover offers no ↻ for this.
    const hasSession = existsSync(sessionDir) && readdirSync(sessionDir).length > 0;
    if (!hasSession) return 'unlinked';
    // Surface the loss reason for the status popover ("close (connection lost…)"),
    // and when the recovery backoff has us waiting, say for how long.
    const waitMs = this.nextRecoveryAt - Date.now();
    const waiting = waitMs > 60_000 && !this.sock && !this.reconnectTimer ? `; retrying in ${Math.ceil(waitMs / 60_000)}m` : '';
    return this.lastError ? `${this.state} (${this.lastError})${waiting}` : this.state + waiting;
  }

  getState(): { state: WaState; qr: string | null; accountId: string | null; pairingError: string | null } {
    // No session = 'idle' for the UI (not linked; Accounts offers "Connect"),
    // never a leftover 'close' (which made it show stale unlink controls).
    const hasSession = existsSync(sessionDir) && readdirSync(sessionDir).length > 0;
    // A socket with no identity is not connected — present it as 'close' so
    // the UI shows disconnected instead of a fake 'open'.
    const state: WaState =
      this.state === 'open' && !this.accountId
        ? 'close'
        : !hasSession && this.state !== 'qr' && this.state !== 'connecting'
          ? 'idle'
          : this.state;
    return {
      state,
      qr: state === 'qr' ? this.qr : null,
      accountId: this.accountId,
      // While pairing: 'connecting' with an explanation once a refusal lands.
      pairingError: hasSession ? null : this.pairingError,
    };
  }

  /**
   * Fully retire a Baileys socket BEFORE another is opened.
   *
   * Baileys' end() removes every listener from the WebSocket and then closes
   * it asynchronously — so callers that await end() and connect immediately
   * race the real TCP close, and for a few hundred ms TWO sockets share the
   * device id. WhatsApp flags that as a contested device and answers every
   * later attempt with 440 'replaced' ('connected as undefined'). That race
   * was the cause of every contested episode.
   *
   * This closes the WebSocket ourselves, waits for its ACTUAL close event
   * (bounded), then runs end() so Baileys' internal state is cleaned up.
   */
  private async retireSocket(sock: WASocket | null): Promise<void> {
    if (!sock) return;
    type WsLike = {
      readyState: number;
      CLOSED: number;
      on: (e: string, cb: () => void) => unknown;
      off: (e: string, cb: () => void) => unknown;
      close: () => void;
    };
    const ws = (sock as unknown as { ws?: WsLike }).ws;
    await new Promise<void>((resolve) => {
      if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        ws.off('close', finish);
        resolve();
      };
      ws.on('close', finish);
      setTimeout(finish, 3000).unref(); // bounded; never block forever
      try {
        ws.close();
      } catch {
        finish();
      }
    });
    try {
      await Promise.resolve(sock.end(undefined));
    } catch {
      /* already ended */
    }
  }

  async connect(): Promise<void> {
    if (this.sock) return; // already connecting/connected
    // Never overlap two sockets on one device id: if a previous Baileys
    // socket is still winding down, wait for it to finish closing first.
    // Overlap is what makes WhatsApp flag the device as contested and answer
    // every later attempt with 440 'conflict/replaced'.
    // Wait for any predecessor to be FULLY retired (its close landed, or the
    // bounded wait expired). This is the single guarantee that two sockets
    // never share the device id — the cause of every contested-device episode.
    if (this.retiringSock) {
      const dying = this.retiringSock;
      console.log('[whatsapp] waiting for previous socket to finish closing…');
      await new Promise<void>((resolve) => {
        const t0 = Date.now();
        const poll = () => {
          if (this.retiringSock !== dying || Date.now() - t0 > 10_000) return resolve();
          setTimeout(poll, 250);
        };
        poll();
      });
    }
    mkdirSync(sessionDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    // Cache the WA web version — fetching it on every connect adds a web
    // roundtrip to every reconnect burst. The fetcher itself is flaky (it has
    // returned a stale version that then got locked in for 24h and 405'd
    // every handshake for days), so: never cache a version OLDER than one
    // we've already seen, and a 405-invalidated cache is re-fetched but only
    // trusted if it moves forward.
    let version: [number, number, number] | undefined;
    const cachedVersion = getKv('whatsapp:wa_version');
    const cachedAt = Number(getKv('whatsapp:wa_version_ts') ?? '0');
    const parse = (v: string): [number, number, number] | null => {
      const parts = v.split('.').map(Number);
      return parts.length === 3 && parts.every((n) => Number.isFinite(n))
        ? (parts as [number, number, number])
        : null;
    };
    const cmp = (a: number[], b: number[]) =>
      a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    const cached = cachedVersion ? parse(cachedVersion) : null;
    if (cached && Date.now() - cachedAt < 24 * 3600_000 && !this.versionRejected) {
      version = cached;
    } else {
      try {
        const fetched = parse((await fetchLatestBaileysVersion()).version.join('.'));
        // Only trust the fetch if it's newer than what we had (a 405 means
        // the cached one is stale; re-caching the same stale value is the bug).
        if (fetched && (!cached || cmp(fetched, cached) > 0 || !this.versionRejected)) {
          version = fetched;
          setKv('whatsapp:wa_version', fetched.join('.'));
          setKv('whatsapp:wa_version_ts', String(Date.now()));
        } else if (this.versionRejected) {
          // Rejected version + a fetch that didn't move forward: the oracle is
          // stale. Pick the newest known-good version newer than the rejected
          // one; fall back to the newest known-good overall.
          const rejected = cached ?? [0, 0, 0];
          version =
            KNOWN_GOOD_VERSIONS.find((v) => cmp(v, rejected) > 0) ??
            KNOWN_GOOD_VERSIONS[0] ??
            cached ??
            undefined;
          if (version) {
            console.log(
              `[whatsapp] version ${rejected.join('.')} rejected and fetch is stale (${fetched?.join('.') ?? 'none'}) — using known-good ${version.join('.')}`
            );
            setKv('whatsapp:wa_version', version.join('.'));
            setKv('whatsapp:wa_version_ts', String(Date.now()));
          }
        } else if (cached) {
          version = cached; // fetch went backwards — keep what we had
        }
      } catch {
        version = cached ?? undefined; // Baileys falls back to its bundled default
      }
      this.versionRejected = false;
    }
    // Do NOT reset accountSyncCounter here. Missed messages arrive through the
    // offline queue (messages.upsert), not through history sync. Leaving the
    // counter alone lets Baileys skip the 20s "awaiting history sync" hold on
    // reconnect and flush the offline catch-up immediately; Baileys 7.2.0 also
    // drains every offline batch (see the reconnect fix below).
    this.state = 'connecting';
    this.qr = null;
    this.qrIssued = false;
    const sock = makeWASocket({
      version,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      logger,
      printQRInTerminal: false,
      browser: ['Universal Messenger', 'Chrome', '1.0'],
      syncFullHistory: false,
      // Never appear "online" just because the bridge is connected.
      markOnlineOnConnect: false,
    });
    this.sock = sock;
    // Baileys bug (#2627/#2789/#2553, unfixed in rc13/rc14): on any PARTIAL
    // creds.update (routine key churn, fires per message) `update.me` is
    // absent, so `creds.me?.name !== undefined` is true and Baileys sends a
    // bare <presence/> — read by WhatsApp as "available". The account then
    // looks continuously online, and WhatsApp stops pushing notifications to
    // the phone. Normalise the payload through the public event surface so the
    // comparison finds no change (survives npm install, unlike patching the
    // package). Real push-name updates still announce.
    const evUntyped = sock.ev as unknown as {
      emit: (event: string, data?: unknown) => boolean;
    };
    const passThrough = evUntyped.emit.bind(sock.ev);
    evUntyped.emit = (event: string, data?: unknown) => {
      if (
        event === 'creds.update' &&
        data &&
        typeof data === 'object' &&
        (data as { me?: unknown }).me === undefined &&
        state.creds.me
      ) {
        return passThrough(event, { ...(data as object), me: state.creds.me });
      }
      return passThrough(event, data);
    };
    // Hung-socket watchdog: if WhatsApp blackholes the handshake (accepts the
    // TCP connection, never sends open/close), we'd wait forever with no
    // reconnect scheduled — this actually happened (12.5h of silence).
    // Force-close after 60s without any connection.update event.
    if (this.connectWatchdog) clearTimeout(this.connectWatchdog);
    this.connectWatchdog = setTimeout(() => {
      if (this.sock === sock && this.state === 'connecting') {
        console.warn('[whatsapp] handshake watchdog: no events in 60s — force-closing stalled socket');
        try {
          sock.end(undefined);
        } catch {
          /* already dead */
        }
        this.sock = null;
        this.state = 'close';
        // Trigger the reconnect path manually (close event may never fire).
        void this.onConnection({ connection: 'close' });
      }
    }, 60_000);

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (u) => void this.onConnection(u, sock));
    // Zombie-socket liveness: WhatsApp sometimes leaves a connection 'open'
    // but silently stops pushing to it (seen after a 503/500 on a status ack:
    // 55 min of nothing, socket fine, backlog only on reconnect). Baileys'
    // keepalive gets pongs even in that state, so watch for the rarer case
    // where ALL frames stop; and separately, if the app has been 'open' with
    // no message traffic while the machine is awake for a long stretch, recycle.
    this.lastDataMono = osUptime();
    const markData = () => {
      this.lastDataMono = osUptime();
    };
    // Zombie-socket liveness: after a status-ack stream error (code 500) the
    // replacement socket sometimes registers as open but never receives
    // pushes — observed as 49+ min of silence on an active account while the
    // socket still answered requests and still got keepalive pongs. Only the
    // absence of real data events reveals it.
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.livenessTimer = setInterval(() => {
      if (this.sock !== sock || this.state !== 'open') return;
      const idle = (osUptime() - this.lastDataMono) * 1000;
      // A genuinely quiet hour has ~12 min between messages even with the app
      // open — a 3-min threshold (tried Dec 18–24) recycled healthy sockets
      // every ~4 min, which re-triggered connect/sweeps and turned the offline
      // catch-up into waves. Baileys 7.2.0 fixed the real stall (it now drains
      // all offline batches and acks <status>), so this is only a conservative
      // last-resort safety net. Never shorter than a plausible quiet gap.
      const threshold = 20 * 60_000;
      if (idle > threshold) {
        console.warn(`[whatsapp] zombie socket: no data events for ${Math.round(idle / 1000)}s awake while open (clients: ${clientCount()}) — recycling`);
        this.lastError = 'stale connection recycled (no data for a while)';
        this.sock = null;
        this.state = 'close';
        this.retiringSock = sock;
        void this.retireSocket(sock).finally(() => {
          if (this.retiringSock === sock) this.retiringSock = null;
        });
        void (async () => {
          // A resume/recycle usually coincides with the network coming back;
          // wait until it is verified instead of racing it into 408s.
          await this.retireSocket(sock);
          if (this.retiringSock === sock) this.retiringSock = null;
          await waitUntilOnline(45_000);
          if (this.sock) return; // someone already reconnected
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            void this.connect();
          }, 1000);
        })();
      }
    }, 60_000);
    sock.ev.on('messages.upsert', (p) => { markData(); return void this.onMessages(p.messages, p.type); });
    sock.ev.on('messages.update', (updates) => { markData(); return this.onMessageUpdates(updates); });
    sock.ev.on('messages.reaction', (items) => { markData(); return void this.onReactions(items); });
    sock.ev.on('messaging-history.set', (p) => {
      markData();
      return void this.onHistory(p.messages, p.chats, p.contacts);
    });
    // Offline catch-up visibility: Baileys logs this at info (suppressed by our
    // warn-level logger), but the counts tell us whether a backlog drained in
    // one pass or stalled. One line per connect.
    const wsRaw = sock.ws as unknown as {
      on: (event: string, cb: (node: { attrs?: Record<string, string> }) => void) => void;
    };
    wsRaw.on('CB:ib,,offline_preview', (node) =>
      console.log('[whatsapp] offline catch-up starts:', JSON.stringify(node.attrs ?? {}))
    );
    wsRaw.on('CB:ib,,offline', (node) =>
      console.log('[whatsapp] offline catch-up complete:', JSON.stringify(node.attrs ?? {}))
    );
    // Disappearing-messages setting changes (toggled on/off in a chat).
    // undefined = update doesn't mention the setting (leave as-is);
    // null = explicitly turned off; number = duration in seconds.
    const syncEphemeral = async (id: string | null | undefined, expiration: number | null | undefined) => {
      if (!this.accountId || !id || expiration === undefined) return;
      // u.id is a jid; our dm chats are keyed by normalized phone, not jid.
      const remoteId = id.endsWith('@g.us') ? id : await this.phoneFromJid(id);
      setChatEphemeral(`${this.accountId}:${remoteId}`, Number(expiration ?? 0));
    };
    sock.ev.on('chats.update', (updates) => {
      markData();
      for (const u of updates) void syncEphemeral(u.id, u.ephemeralExpiration);
    });
    sock.ev.on('chats.upsert', (chats) => {
      markData();
      for (const c of chats) void syncEphemeral(c.id, c.ephemeralExpiration);
    });
    // Read/delivery receipts for our outgoing messages.
    sock.ev.on('message-receipt.update', (updates) => {
      markData();
      if (!this.accountId) return;
      void (async () => {
        for (const { key, receipt } of updates) {
          try {
            if (!key.id) continue;
            const id = `${this.accountId}:${key.id}`;
            const chatId = `${this.accountId}:${key.remoteJid}`;
            const isGroup = Boolean(key.remoteJid?.endsWith('@g.us'));

            if (receipt.readTimestamp) {
              if (isGroup) {
                // Group blue = ALL recipients read. Track per-reader.
                const reader = receipt.userJid ? await this.phoneFromJid(receipt.userJid) : null;
                if (reader) addReceiptReader(id, reader);

                const selfPhone = this.accountId!.slice('whatsapp:'.length);
                let total = recipientCount(chatId, selfPhone);
                if (total === 0) {
                  // Participant list not fetched yet — fetch now.
                  const chat = getChat(chatId);
                  if (chat) {
                    const parts = await this.fetchParticipants(chat);
                    if (parts?.length) replaceChatParticipants(chatId, parts);
                    total = recipientCount(chatId, selfPhone);
                  }
                }
                const readers = countReceiptReaders(id);
                if (total > 0 && readers < total) {
                  // Partial: show delivered until everyone has read.
                  if (updateMessageReceipt(id, 'delivered')) this.broadcastUpdated(id);
                } else if (updateMessageReceipt(id, 'read')) {
                  this.broadcastUpdated(id);
                }
              } else if (updateMessageReceipt(id, 'read')) {
                this.broadcastUpdated(id);
              }
            } else if (receipt.deliveredDeviceJid?.length || receipt.receiptTimestamp) {
              if (updateMessageReceipt(id, 'delivered')) this.broadcastUpdated(id);
            }
          } catch {
            /* skip individual receipts */
          }
        }
      })();
    });
    sock.ev.on('presence.update', ({ id, presences }) => {
      if (!this.accountId) return;
      void (async () => {
        const isGroup = id.endsWith('@g.us');
        const chatRemoteId = isGroup ? id : await this.phoneFromJid(id);
        const chatId = `${this.accountId!}:${chatRemoteId}`;
        for (const [participant, p] of Object.entries(presences)) {
          const presence = (p as { lastKnownPresence?: string }).lastKnownPresence;
          if (presence !== 'composing' && presence !== 'recording') continue;
          // For groups, name the participant; for DMs the chat label suffices.
          let name: string | null = null;
          if (isGroup) {
            const phone = await this.phoneFromJid(participant);
            name = getName(phone) ?? phone;
          }
          broadcastTyping(chatId, name);
        }
      })();
    });
  }

  /** Unlink the device and wipe the local session. */
  async logout(): Promise<void> {
    try {
      await this.sock?.logout();
    } catch {
      /* already closed */
    }
    this.stop();
    this.state = 'idle';
    setProviderAccountsStatus('whatsapp', 'disconnected');
    this.accountId = null;
    this.qr = null;
    rmSync(sessionDir, { recursive: true, force: true });
    broadcast({ type: 'accounts', data: listAccounts() });
  }

  // ---------- connection ----------

  /** Human-readable reason for the most recent connection loss (shown in the
   *  status popover so a failed reconnect explains itself). */
  private lastError: string | null = null;
  /** Why the last pairing attempt failed (shown in the Accounts dialog). */
  private pairingError: string | null = null;
  /** Set when WhatsApp rejected our client version (405) — forces a refetch
   *  and refuses to re-cache the same value. */
  private versionRejected = false;
  /** A QR was issued during the current pairing attempt (distinguishes QR
   *  expiry — a normal restart of the flow — from a refusal before any QR). */
  private qrIssued = false;

  private async onConnection(u: Partial<ConnectionState>, originSock?: WASocket): Promise<void> {
    const err = u.lastDisconnect?.error as
      | { message?: string; output?: { statusCode?: number; payload?: unknown } }
      | undefined;
    const code = err?.output?.statusCode;
    if (u.connection === 'close') {
      // Retire the socket that just closed. After a network blip (408 on
      // wake-from-suspend) Baileys' own socket can re-handshake by itself the
      // moment the network returns — racing our retry and briefly putting TWO
      // sockets on one device id. WhatsApp then flags the device as contested
      // and answers every later connect with 440 'conflict/replaced'
      // ('connected as undefined', nothing works). end() marks it closed so
      // it cannot come back, and connect() waits for the retirement to land.
      if (originSock && originSock !== this.sock) {
        // A LATE close from a socket we already retired (its 'close' event
        // lands seconds after we recycled it). This is not a new
        // disconnection: it must not null the current (possibly fresh, healthy)
        // socket and must not schedule a second reconnect — doing both was what
        // overlapped two sockets and produced the contested-device 440 loop.
        console.log('[whatsapp] ignoring late close from an already-retired socket');
        return;
      }
      if (originSock && originSock === this.sock) {
        const dying = originSock;
        this.sock = null;
        this.retiringSock = dying;
        void this.retireSocket(dying).finally(() => {
          if (this.retiringSock === dying) this.retiringSock = null;
        });
      } else {
        this.sock = null;
      }
      const REASONS: Record<number, string> = {
        400: 'bad request',
        401: 'logged out — session invalid, re-link with QR',
        402: 'connection closed',
        403: 'forbidden',
        408: 'connection lost / timed out',
        411: 'multi-device mismatch — update needed',
        428: 'connection replaced by another session',
        440: 'replaced by another device',
        500: 'bad session — re-link may be needed',
        515: 'restart required (server-side)',
      };
      const detail =
        err?.message && !/closed connection/i.test(err.message) ? err.message : undefined;
      const payload = JSON.stringify(err?.output?.payload ?? '');
      this.lastError =
        (code !== undefined ? REASONS[code] ?? `code ${code}` : 'closed') +
        (detail ? ` (${detail.slice(0, 80)})` : '') +
        (payload && payload !== '""' && payload.length > 4 ? ` ${payload.slice(0, 100)}` : '');
    }
    if (u.qr) {
      this.state = 'qr';
      this.qr = u.qr;
      this.qrIssued = true;
      this.pairingError = null;
      console.log('[whatsapp] QR ready — scan with your phone');
    }
    if (u.connection === 'open') {
      this.state = 'open';
      this.lastError = null;
      this.openedAt = Date.now();
      this.recoveryFailures = 0;
      this.qr = null;
      this.wasPaired = true;
      // Backoff resets only after the connection is STABLE for 60s. Resetting
      // on open let post-suspend flapping (connect→open→die<1s→reconnect)
      // re-run at ~3s intervals — a burst of full login handshakes that looks
      // like a bot and got the account a temp ban.
      if (this.stableTimer) clearTimeout(this.stableTimer);
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        if (this.state === 'open') this.reconnectAttempts = 0;
      }, 60_000);
      const me = this.sock?.user;
      const phone = me?.id?.split(':')[0];
      this.accountId = phone ? `whatsapp:+${phone}` : null;
      if (this.accountId) {
        upsertAccount({
          id: this.accountId,
          provider: 'whatsapp',
          label: me?.name ? `${me.name} (+${phone})` : `+${phone}`,
        });
        setAccountStatus(this.accountId, 'active');
      }
      broadcast({ type: 'accounts', data: listAccounts() });
      console.log(`[whatsapp] connected as ${me?.name ?? phone}`);
      // Heavy sweeps (group metadata, lid merge, channel titles) run at most
      // every 6h — NOT on every reconnect. Message resync is incremental via
      // Baileys' app-state sync and doesn't need these.
      const lastSweep = Number(getKv('whatsapp:last_sweep') ?? '0');
      if (Date.now() - lastSweep > 6 * 3600_000) {
        setKv('whatsapp:last_sweep', String(Date.now()));
        void this.syncGroups();
        void this.mergeLidChats();
        void this.syncChannelTitles();
      }
    }
    if (u.connection === 'close') {
      this.sock = null;
      this.qr = null;
      // 515 = "restart required": after a QR scan WhatsApp registers the new
      // device and tells the client to reconnect with the fresh credentials.
      // Baileys leaves this to the app — treat it as success, reconnect now.
      if (code === DisconnectReason.restartRequired) {
        console.log('[whatsapp] restart required (515) — reconnecting with new registration');
        this.state = 'connecting';
        this.wasPaired = true;
        this.pairingError = null;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          void this.connect();
        }, 1500);
        broadcast({ type: 'accounts', data: listAccounts() });
        return;
      }
      if (code === DisconnectReason.loggedOut) {
        this.state = 'idle';
        if (this.accountId) setAccountStatus(this.accountId, 'disconnected');
        this.accountId = null;
        this.wasPaired = false;
        this.reconnectAttempts = 0;
        rmSync(sessionDir, { recursive: true, force: true });
        console.log('[whatsapp] logged out — session cleared');
      } else {
        this.state = 'close';
        // Log the unpaired case too — a fresh pairing being refused looked
        // exactly like a silent no-op before ("Connect does nothing").
        if (!this.wasPaired) {
          if (this.qrIssued && code === DisconnectReason.timedOut) {
            // QR expired — normal end of a pairing window. Restart the flow
            // so a fresh QR appears without the user clicking again.
            console.log('[whatsapp] pairing QR expired — fetching a new one');
            this.qr = null;
            this.sock = null;
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              void this.connect();
            }, 2000);
            broadcast({ type: 'accounts', data: listAccounts() });
            return;
          }
          this.pairingError =
            code === 408 || code === 405
              ? 'WhatsApp is refusing new links right now. This usually means the client version is stale or the number was linked too often — wait a few hours, then try again.'
              : `Pairing failed (code ${code ?? 'unknown'}). Try again.`;
          console.warn(
            `[whatsapp] pairing attempt closed (code ${code}) before a QR was issued — refusing new links; wait and retry`
          );
          broadcast({ type: 'accounts', data: listAccounts() });
          return;
        }
        if (this.wasPaired || code !== DisconnectReason.timedOut) {
          // Exponential backoff with proportional jitter (3s → 5min cap). The
          // high cap matters during flapping/outages: each attempt is a full
          // login handshake, and hammering gets the account flagged.
          this.reconnectAttempts++;
          // Sustained 405s = the session is being server-side rejected
          // (throttle/flag state). Keep knocking and it never lifts — after
          // 4 consecutive rejections, drop to a 30-minute cooldown cadence.
          // 405 can also mean WhatsApp stopped accepting the cached client
          // version — invalidate it so the next attempt fetches fresh.
          if (code === 405) {
            this.rejections405 += 1;
            this.versionRejected = true;
            setKv('whatsapp:wa_version_ts', '0');
          } else if (code === DisconnectReason.connectionReplaced) {
            // 440 'replaced': the device is contested. Retrying fast keeps it
            // contested (191 attempts / 3.5h observed). The calm period MUST be
            // the actual retry delay — the old code set nextRecoveryAt (which
            // only gates the recovery sweep) and then fell through to the
            // normal reconnect timer, so it reconnected seconds later anyway.
            this.replacedStreak += 1;
            this.reconnectAttempts = 0;
            this.replacedStreak >= 3
              ? console.log('[whatsapp] device contested x3 — full teardown (what a process restart does; proven to recover)')
              : console.log(`[whatsapp] device contested (replaced x${this.replacedStreak})`);
            // After 3 consecutive 'replaced', backing off longer does NOT help —
            // observed: 3h locked out with 30-min waits, while a fresh process
            // connected first try. The contested state lives in this process's
            // stale socket/key-store state, so tear everything down and start
            // completely clean after a short calm.
            const calm = this.replacedStreak >= 3 ? 10_000 : 30_000 * this.replacedStreak;
            this.nextRecoveryAt = Date.now() + calm;
            if (this.replacedStreak >= 3) this.fullTeardown();
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              void this.connect();
            }, calm);
            broadcast({ type: 'accounts', data: listAccounts() });
            return;
          } else {
            this.replacedStreak = 0;
            this.rejections405 = 0;
          }
          const cooldown = this.rejections405 >= 4;
          const delay = cooldown
            ? 30 * 60_000
            : Math.min(300_000, 3000 * 2 ** (this.reconnectAttempts - 1));
          const jitter = Math.floor(Math.random() * delay * 0.2);
          const scheduledAt = Date.now();
          console.log(
            `[whatsapp] connection closed (code ${code}) — reconnecting in ${Math.round((delay + jitter) / 1000)}s (attempt ${this.reconnectAttempts}${cooldown ? ', cooldown — server rejecting session' : ''})`
          );
          const fire = () => {
            this.reconnectTimer = null;
            // Suspend detection: if the timer fired much later than scheduled,
            // the machine slept — give the network 15s to settle first so the
            // first attempt isn't wasted on a half-up wifi/VPN.
            const slept = Date.now() - scheduledAt > delay + jitter + 5000;
            if (slept) {
              console.log('[whatsapp] resume detected — waiting 15s for network to settle');
              this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                void this.connect();
              }, 15_000);
              return;
            }
            void this.connect();
          };
          this.reconnectTimer = setTimeout(fire, delay + jitter);
        }
      }
      broadcast({ type: 'accounts', data: listAccounts() });
    }
  }

  /** Create chat rows (with subjects) for all groups we participate in. */
  private async syncGroups(): Promise<void> {
    if (!this.sock || !this.accountId) return;
    try {
      const groups = await this.sock.groupFetchAllParticipating();
      for (const g of Object.values(groups)) {
        getOrCreateChat(this.accountId, g.id, {
          type: 'group',
          title: g.subject,
          contactRaw: g.subject ?? g.id,
        });
        // Group metadata carries the disappearing-messages duration.
        setChatEphemeral(`${this.accountId}:${g.id}`, Number(g.ephemeralDuration ?? 0));
      }
      broadcast({ type: 'chats-updated' });
      console.log(`[whatsapp] synced ${Object.keys(groups).length} groups`);
    } catch (e) {
      console.error('[whatsapp] group sync failed:', (e as Error).message);
    }
  }

  // ---------- inbound ----------

  private async onMessages(messages: WAMessage[], type: string): Promise<void> {
    for (const msg of messages) {
      // Own-device edits (phone) arrive as an editedMessage wrapper, NOT a
      // MESSAGE_EDIT protocol message — Baileys normalizes the wrapper away
      // before its protocol dispatch, so no messages.update ever fires and
      // ingest would drop the wrapper as unparseable. Handle it here.
      const editedWrap = msg.message?.editedMessage?.message;
      if (editedWrap && msg.key.id && this.accountId) {
        console.log(`[whatsapp] editedMessage upsert: keyId=${msg.key.id} keys=${Object.keys(editedWrap).join('|')}`);
        const innerEdited = unwrap(editedWrap) ?? editedWrap;
        const newText = extractText(innerEdited);
        if (newText) {
          const id = `${this.accountId}:${msg.key.id}`;
          updateMessageBody(id, newText);
          const updated = getMessage(id);
          if (updated) {
            updated.reactions = getReactionsForMessage(id);
            broadcast({ type: 'message-updated', data: updated });
          }
        }
        continue; // never ingest an edit wrapper as a new message
      }
      // Diagnostic: protocol messages (edits, revokes) — what does a phone
      // edit actually deliver?
      const protoType = msg.message?.protocolMessage?.type;
      if (protoType !== undefined && protoType !== null) {
        console.log(
          `[whatsapp] protocol upsert: type=${protoType} upsertType=${type} fromMe=${Boolean(msg.key.fromMe)} keyId=${msg.key.id} targetId=${msg.message?.protocolMessage?.key?.id} editedKeys=${msg.message?.protocolMessage?.editedMessage ? Object.keys(msg.message.protocolMessage.editedMessage).join('|') : 'none'}`
        );
      }
      // Diagnostic: reactions arriving as plain upserts (LID mode may route
      // them here instead of messages.reaction).
      const rxn = msg.message?.reactionMessage;
      if (rxn) {
        console.log(
          `[whatsapp] reactionMessage upsert: emoji=${JSON.stringify(rxn.text)} targetId=${String(rxn.key?.id)} fromMe=${Boolean(msg.key.fromMe)}`
        );
      }
      try {
        await this.ingestWaMessage(msg, true, true);
      } catch (e) {
        console.error('[whatsapp] ingest failed:', (e as Error).message);
      }
    }
  }

  private async onHistory(
    messages: WAMessage[],
    chats: { id?: string | null; name?: string | null; ephemeralExpiration?: number | null }[],
    contacts?: { id?: string | null; name?: string | null; notify?: string | null }[]
  ): Promise<void> {
    const names = new Map(
      chats.filter((c): c is { id: string; name?: string | null } => Boolean(c.id)).map((c) => [c.id, c.name ?? undefined])
    );
    // Persist each chat's disappearing-messages duration for send-time use.
    if (this.accountId) {
      for (const c of chats) {
        if (c.id && c.ephemeralExpiration !== undefined && c.ephemeralExpiration !== null) {
          const remoteId = c.id.endsWith('@g.us') ? c.id : await this.phoneFromJid(c.id);
          setChatEphemeral(`${this.accountId}:${remoteId}`, Number(c.ephemeralExpiration));
        }
      }
    }
    // Contact pushnames from the phone → names table (drives sender display).
    for (const c of contacts ?? []) {
      if (!c.id) continue;
      const display = c.notify ?? c.name;
      if (display) setName(phoneFromJid(c.id), display);
    }
    // Keep only the most recent N messages per chat — history sync is for
    // context, not archival; older pages are fetched on demand when scrolling.
    const byChat = new Map<string, WAMessage[]>();
    for (const m of messages) {
      const jid = m.key?.remoteJid;
      if (!jid) continue;
      const arr = byChat.get(jid) ?? [];
      arr.push(m);
      byChat.set(jid, arr);
    }
    let n = 0;
    for (const [jid, arr] of byChat.entries()) {
      arr.sort((a, b) => Number(a.messageTimestamp ?? 0) - Number(b.messageTimestamp ?? 0));
      // Normalize async (jid/name resolution), then store the whole chat in
      // ONE SQLite transaction — per-message autocommits block the event
      // loop during big syncs and freeze the HTTP server.
      const normalized: NormalizedMessage[] = [];
      for (const msg of arr.slice(-HISTORY_PER_CHAT)) {
        try {
          // History: text only — downloading every old image would be slow and
          // WhatsApp's media retention may have expired anyway.
          const norm = await this.normalizeWaMessage(msg, false, names);
          if (norm) normalized.push(norm.msg);
        } catch {
          /* skip individual failures */
        }
      }
      n += ingestBatch(normalized);
      // Resolve a pending fetchOlder waiter with what this chat received
      // (received, not ingested — duplicates still mean history exists).
      const waiter = this.historyWaiters.get(jid);
      if (waiter) {
        this.historyWaiters.delete(jid);
        waiter(Math.min(arr.length, HISTORY_PER_CHAT));
      }
    }
    console.log(`[whatsapp] history sync: ${n} messages ingested`);
    broadcast({ type: 'chats-updated' });
  }

  /**
   * Ask WhatsApp for older messages in a chat (on-demand history sync). The
   * messages arrive asynchronously via messaging-history.set — we park a
   * waiter and resolve it with the actual ingested count, so scroll-back
   * pagination can tell when history is exhausted.
   */
  private historyWaiters = new Map<string, (n: number) => void>();

  async fetchOlder(chat: Chat, _beforeTs: number): Promise<number> {
    const sock = this.sock as (WASocket & {
      fetchMessageHistory?: (jid: string, count: number, oldestMsg?: WAMessage) => Promise<unknown>;
    }) | null;
    if (!sock || this.state !== 'open') return 0;
    if (typeof sock.fetchMessageHistory !== 'function') return 0;
    try {
      const oldest = getOldestMessage(chat.id);
      if (!oldest) return 0;
      const key = this.reconstructKey(oldest);
      const jid = this.jidForChat(chat);
      const countPromise = new Promise<number>((resolve) => {
        this.historyWaiters.set(jid, resolve);
        setTimeout(() => {
          // No response in time — resolve with "nothing new" only once.
          if (this.historyWaiters.get(jid) === resolve) {
            this.historyWaiters.delete(jid);
            resolve(0);
          }
        }, 20000);
      });
      await sock.fetchMessageHistory(jid, HISTORY_PER_CHAT, {
        key,
        message: { conversation: oldest.body },
      } as WAMessage);
      return await countPromise;
    } catch (e) {
      console.error('[whatsapp] fetchOlder failed:', (e as Error).message);
      return 0;
    }
  }

  /** Normalize a WAMessage and feed the ingest pipeline. Returns true if stored. */
  private async ingestWaMessage(
    msg: WAMessage,
    downloadMedia: boolean,
    notify: boolean,
    historyNames?: Map<string, string | undefined>
  ): Promise<boolean> {
    const norm = await this.normalizeWaMessage(msg, downloadMedia, historyNames);
    if (!norm) return false;
    // System lines (X added Y) shouldn't buzz the phone.
    const stored = await ingest(norm.msg, 'poll', notify && !norm.msg.system);
    // Already stored (re-sync) but missing its attachment payload — fill it
    // so the attachment can be fetched on demand.
    if (!stored && norm.msg.mediaPending && this.accountId) {
      fillMediaPending(`${this.accountId}:${norm.rawKeyId}`, norm.msg.mediaPending);
    }
    return stored;
  }

  /** WAMessage → NormalizedMessage (null = skip: reactions/protocol/status). */
  private async normalizeWaMessage(
    msg: WAMessage,
    downloadMedia: boolean,
    historyNames?: Map<string, string | undefined>
  ): Promise<{ msg: NormalizedMessage; rawKeyId: string } | null> {
    const key = msg.key;
    if (!key?.id || !key.remoteJid || key.remoteJid === 'status@broadcast') return null;
    if (!this.accountId) return null;

    // Group lifecycle events (X added Y, …) arrive as stub messages: no
    // content, a messageStubType, and actor/target JIDs in parameters.
    const stubType = Number(msg.messageStubType);
    if (stubType && key.remoteJid.endsWith('@g.us')) {
      const line = await this.describeGroupEvent(stubType, key, msg.messageStubParameters ?? []);
      if (!line) return null;
      const rawTs = Number(msg.messageTimestamp ?? 0);
      return {
        rawKeyId: key.id,
        msg: {
          id: key.id,
          accountId: this.accountId,
          chatRemoteId: key.remoteJid,
          chatType: 'group',
          sender:
            key.fromMe || !key.participant
              ? undefined
              : (await this.phoneFromJid(key.participant)) || undefined,
          ts: rawTs > 0 ? rawTs * 1000 : Date.now(),
          outgoing: false,
          body: line,
          system: true,
        },
      };
    }

    const content = unwrap(msg.message);
    if (!content) return null;

    const text = extractText(content);
    const mediaNode = extractMedia(content);
    const ctx = extractContext(content);
    // Contact cards (shared contacts) — capture the vCard for display.
    const contactVcard = content.contactMessage?.vcard ?? null;
    if (!text && !mediaNode && !contactVcard) return null; // reactions/protocol handled elsewhere

    const isGroup = key.remoteJid.endsWith('@g.us');
    const isChannel = key.remoteJid.endsWith('@newsletter');
    const chatRemoteId = isGroup || isChannel ? key.remoteJid : await this.phoneFromJid(key.remoteJid);
    // Newsletters: fetch the channel name once, in the background.
    if (isChannel) void this.ensureChannelTitle(key.remoteJid);
    // New groups: the subject isn't in the first message — fetch metadata in
    // the background (dedup'd) instead of waiting for the 6h group sweep.
    if (isGroup && this.sock && this.accountId) {
      const existing = getChat(`${this.accountId}:${key.remoteJid}`);
      if (!existing?.title && !this.pendingGroupTitle.has(key.remoteJid)) {
        this.pendingGroupTitle.add(key.remoteJid);
        void this.sock
          .groupMetadata(key.remoteJid)
          .then(async (md) => {
            if (!md || !this.accountId) return;
            if (md.subject) {
              getOrCreateChat(this.accountId, key.remoteJid!, {
                type: 'group',
                title: md.subject,
                contactRaw: md.subject,
              });
            }
            // Untitled groups: store participants (metadata carries real
            // phones + names in LID-mode groups — prefer those) so the
            // display layer can build a member-list title.
            if (md.participants?.length) {
              const out: { id: string; name: string }[] = [];
              for (const p of md.participants) {
                const phone = await this.phoneFromJid(p.phoneNumber ?? p.id);
                out.push({ id: phone, name: p.name ?? p.notify ?? getName(phone) ?? phone });
              }
              if (out.length) replaceChatParticipants(`${this.accountId}:${key.remoteJid}`, out);
            }
            broadcast({ type: 'chats-updated' });
          })
          .catch(() => {})
          .finally(() => this.pendingGroupTitle.delete(key.remoteJid!));
      }
    }

    // Ephemeral messages carry the chat's expiration in contextInfo — learn
    // the setting passively from incoming (and echoed) messages.
    const eph = (ctx as { ephemeralExpiration?: number | null } | null)?.ephemeralExpiration;
    if (eph) {
      setChatEphemeral(`${this.accountId}:${chatRemoteId}`, Number(eph));
    }
    // Recent Baileys exposes the real phone alongside lid participants.
    const keyAny = key as WAMessageKey & { participantPn?: string; senderPn?: string };
    const senderJid = keyAny.participantPn ?? keyAny.senderPn ?? key.participant ?? '';
    const sender = isGroup
      ? key.fromMe
        ? null
        : (await this.phoneFromJid(senderJid)) || null
      : null;
    // Diagnostic: group messages arriving without an identifiable sender.
    if (isGroup && !key.fromMe && !sender) {
      console.warn(
        `[whatsapp] group message without sender: id=${key.id} participant=${String(key.participant)} participantPn=${String(keyAny.participantPn)} senderPn=${String(keyAny.senderPn)} remoteJidAlt=${String((keyAny as { remoteJidAlt?: string }).remoteJidAlt)}`
      );
    }

    // Capture display names for the names table (drives sender display).
    // Lid-keyed too — migrated to the phone number when the lid resolves.
    if (msg.pushName && !key.fromMe) {
      if (!isGroup && !chatRemoteId.endsWith('@lid')) setName(chatRemoteId, msg.pushName);
      if (sender) setName(sender, msg.pushName);
    }

    // Rewrite @<number> mentions to @Name using everything we know.
    const body = await this.resolveMentions(text ?? mediaCaption(mediaNode) ?? '', ctx);

    let media;
    if (mediaNode && downloadMedia) {
      media = await this.download(msg);
    }
    // No media yet (history sync or a failed download) — stash the node so it
    // can be fetched on demand when the user views the chat.
    const mediaPending = mediaNode && !media ? encodeMediaNode(mediaNode) : undefined;

    // messageTimestamp (epoch seconds) is authoritative; when absent (replayed
    // events after connection flapping), warn loudly — we fall back to arrival
    // time, which misorders history (bit us with a 6h-off timestamp).
    const rawTs = Number(msg.messageTimestamp ?? 0);
    const ts = rawTs > 0 ? rawTs * 1000 : Date.now();
    if (rawTs <= 0) {
      console.warn(`[whatsapp] message without messageTimestamp (using arrival time): id=${key.id} chat=${chatRemoteId}`);
    }
    return {
      rawKeyId: key.id,
      msg: {
        id: key.id,
        accountId: this.accountId,
        chatRemoteId,
        chatType: isChannel ? 'channel' : isGroup ? 'group' : 'dm',
        chatTitle: isGroup ? historyNames?.get(key.remoteJid) : undefined,
        // pushName is the SENDER's name — on groups that would brand the chat
        // with a person. Only meaningful for DMs.
        contactRaw: isGroup || isChannel ? chatRemoteId : (msg.pushName ?? chatRemoteId),
        sender: sender ?? undefined,
        ts,
        outgoing: Boolean(key.fromMe),
        body,
        media,
        mediaPending,
        quotedRemoteId: ctx?.stanzaId ?? undefined,
        vcard: contactVcard ?? undefined,
        // WhatsApp marks forwards in contextInfo (isForwarded/forwardingScore).
        forwardedFrom: (ctx as { isForwarded?: boolean } | null)?.isForwarded ? 'incoming' : undefined,
      },
    };
  }

  /**
   * Replace WhatsApp's raw `@<number>` mentions with `@Name` using everything
   * we know. The mention digits in the text match the jid's user part (which
   * may itself be a lid, so resolve those too). Replacement is word-bounded —
   * a bare split/join mangles overlapping numbers ("@1708" inside "@17089…").
   */
  private async resolveMentions(body: string, ctx: proto.IContextInfo | null): Promise<string> {
    if (!body.includes('@') || !ctx?.mentionedJid?.length) return body;
    let out = body;
    const seen = new Set<string>();
    for (const jid of ctx.mentionedJid) {
      if (!jid) continue;
      const user = jid.split('@')[0];
      if (!user || user.length < 4 || seen.has(user)) continue;
      seen.add(user);
      const phone = await this.phoneFromJid(jid);
      const name = getName(phone) ?? getName(user);
      if (!name || name === user) continue;
      // Only replace the exact @<digits> token (never inside a longer number).
      const re = new RegExp(`@${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9])`, 'g');
      out = out.replace(re, `@${name}`);
    }
    return out;
  }

  // Max 3 concurrent media downloads (viewing a large backlog can trigger
  // dozens; WhatsApp throttles us otherwise).
  private dlSlots = 3;
  private dlWaiters: (() => void)[] = [];
  private async dlAcquire(): Promise<void> {
    if (this.dlSlots > 0) {
      this.dlSlots--;
      return;
    }
    await new Promise<void>((r) => this.dlWaiters.push(r));
  }
  private dlRelease(): void {
    const w = this.dlWaiters.shift();
    if (w) w();
    else this.dlSlots++;
  }

  /** Download the media payload of a message (if any) and cache it locally. */
  private async download(msg: WAMessage) {
    if (!this.sock) return undefined;
    await this.dlAcquire();
    try {
      const buf = (await downloadMediaMessage(
        msg,
        'buffer',
        {},
        { logger, reuploadRequest: this.sock.updateMediaMessage }
      )) as Buffer;
      const content = unwrap(msg.message);
      const node = content ? extractMedia(content) : null;
      const mime = node?.mimetype ?? 'application/octet-stream';
      const name = (node as { fileName?: string | null } | null)?.fileName ?? undefined;
      return [saveMediaBuffer(buf, mime, msg.key?.id ?? undefined, name)];
    } catch (e) {
      console.error('[whatsapp] media download failed:', (e as Error).message);
      return undefined;
    } finally {
      this.dlRelease();
    }
  }

  /**
   * Lazily download an attachment we skipped at ingest (history sync stores
   * the media node as media_pending). Rebuilds a minimal WAMessage from the
   * stored node and runs the normal download path.
   */
  async downloadPendingMedia(message: Message): Promise<boolean> {
    if (!this.sock || this.state !== 'open' || !this.accountId) return false;
    const raw = getMediaPending(message.id);
    if (!raw) return false;
    try {
      const { type, node } = decodeMediaNode(raw);
      const fake = {
        key: this.reconstructKey(message),
        message: { [`${type}Message`]: node },
      } as WAMessage;
      const media = await this.download(fake);
      if (!media) return false;
      updateMessageMedia(message.id, media);
      const updated = getMessage(message.id);
      if (updated) {
        updated.reactions = getReactionsForMessage(message.id);
        broadcast({ type: 'message-updated', data: updated });
      }
      return true;
    } catch (e) {
      console.error('[whatsapp] lazy media download failed:', (e as Error).message);
      return false;
    }
  }

  private onMessageUpdates(
    updates: { key: WAMessageKey; update: Partial<WAMessage> }[]
  ): void {
    if (!this.accountId) return;
    for (const { key, update } of updates) {
      // Diagnostic: any update carrying message content (edit or revoke).
      if (update.message) {
        const diagInner = unwrap(update.message);
        console.log(
          `[whatsapp] update-with-content: id=${String(key.id)} hasEdited=${Boolean(diagInner?.editedMessage)} stub=${String(update.messageStubType)} shape=${Object.keys(update.message).join('|').slice(0, 120)}`
        );
      }
      const innerEarly = update.message ? unwrap(update.message) : null;
      const editedEarly = innerEarly?.editedMessage?.message;
      if (!key.id) {
        // LID-addressed chats emit MESSAGE_EDIT updates with NO target id at
        // all (Baileys #2783). Recover the target heuristically: WA's edit
        // window is ~15min, and an edit is almost always the sender's newest
        // message in that chat.
        if (editedEarly) {
          const newText = extractText(unwrap(editedEarly) ?? editedEarly);
          if (newText) void this.applyHeuristicEdit(key, newText);
        }
        continue;
      }
      const id = `${this.accountId}:${key.id}`;

      // DM read/delivery receipts arrive as message status updates
      // (group receipts come via message-receipt.update instead).
      // Status enum: PENDING=1, SERVER_ACK=2, DELIVERY_ACK=3, READ=4, PLAYED=5.
      const st = Number(update.status);
      if (st >= 2) {
        const receiptStatus = st >= 4 ? 'read' : st === 3 ? 'delivered' : 'sent';
        if (updateMessageReceipt(id, receiptStatus)) {
          const updated = getMessage(id);
          if (updated) broadcast({ type: 'message-updated', data: updated });
        }
        continue;
      }

      // Delete-for-everyone: Baileys translates the REVOKE protocol message
      // into update.message = null + messageStubType = REVOKE, with key.id
      // already pointing at the TARGET message. Leave a tombstone behind.
      if (update.message === null || Number(update.messageStubType) === WAMessageStubType.REVOKE) {
        markMessageDeleted(id);
        const updated = getMessage(id);
        if (updated) broadcast({ type: 'message-updated', data: updated });
        broadcast({ type: 'chats-updated' });
        continue;
      }

      const inner = update.message ? unwrap(update.message) : null;

      // Edit: message.editedMessage.message carries the new content.
      const edited = inner?.editedMessage?.message;
      if (edited) {
        const newText = extractText(unwrap(edited) ?? edited);
        if (newText) {
          updateMessageBody(id, newText);
          const updated = getMessage(id);
          if (updated) {
            updated.reactions = getReactionsForMessage(id);
            broadcast({ type: 'message-updated', data: updated });
          }
        }
      }
    }
  }

  /**
   * Apply an edit whose update arrived WITHOUT a target id (Baileys #2783,
   * LID addressing). Best available match: the sender's newest message in the
   * chat within WhatsApp's ~15-minute edit window. Imperfect by nature — log
   * every application loudly so a mismatch can be traced.
   */
  private async applyHeuristicEdit(key: WAMessageKey, newText: string): Promise<void> {
    if (!this.accountId || !key.remoteJid) return;
    const isGroup = key.remoteJid.endsWith('@g.us');
    const chatRemoteId = isGroup ? key.remoteJid : await this.phoneFromJid(key.remoteJid);
    const chatId = `${this.accountId}:${chatRemoteId}`;
    const wantOutgoing = key.fromMe ? 1 : 0;
    // Group edits from others: constrain to the same participant if resolvable.
    const senderPhone =
      isGroup && !key.fromMe && key.participant
        ? (await this.phoneFromJid(key.participant)) || null
        : null;
    const WINDOW = 20 * 60_000;
    const candidates = getMessages(chatId, 30).filter(
      (m) =>
        m.outgoing === wantOutgoing &&
        (m.deleted ?? 0) === 0 &&
        Date.now() - m.ts < WINDOW &&
        (senderPhone ? m.sender === senderPhone : true)
    );
    const latest = candidates.at(-1); // getMessages is ascending — last = newest
    if (!latest) {
      console.warn(`[whatsapp] heuristic edit: no candidate in ${chatId} — edit not applied`);
      return;
    }
    if (latest.body === newText) return; // already applied — idempotent
    console.log(
      `[whatsapp] heuristic edit (id-less update): applying to ${latest.id} (was: ${JSON.stringify(latest.body.slice(0, 40))})`
    );
    updateMessageBody(latest.id, newText);
    const updated = getMessage(latest.id);
    if (updated) {
      updated.reactions = getReactionsForMessage(latest.id);
      broadcast({ type: 'message-updated', data: updated });
    }
  }

  private async onReactions(items: { key: WAMessageKey; reaction: proto.IReaction }[]): Promise<void> {
    if (!this.accountId) return;
    for (const { key, reaction } of items) {
      // Diagnostic: reaction events in LID-mode chats may lack key.id (same
      // family as Baileys #2783 edits) — log before the guard drops them.
      if (!key.id || !key.remoteJid) {
        console.warn(
          `[whatsapp] reaction dropped: id=${String(key.id)} remoteJid=${String(key.remoteJid)} emoji=${JSON.stringify(reaction.text)} fromMe=${Boolean(key.fromMe)}`
        );
        continue;
      }
      try {
        const targetId = `${this.accountId}:${key.id}`;
        const emoji = reaction.text ?? '';
        const isGroup = key.remoteJid.endsWith('@g.us');
        const chatRemoteId = isGroup ? key.remoteJid : await this.phoneFromJid(key.remoteJid);
        const chatId = `${this.accountId}:${chatRemoteId}`;
        // key.fromMe describes the TARGET message's author. The REACTOR is in
        // reaction.key (the outer message's key): fromMe = us, participant =
        // the reacting group member.
        const outer = (reaction as { key?: WAMessageKey }).key;
        const reactor = outer?.fromMe
          ? 'me'
          : outer?.participant
            ? (await this.phoneFromJid(outer.participant)) || 'others'
            : isGroup
              ? 'others'
              : chatRemoteId;
        const ts = Number(reaction.senderTimestampMs ?? Date.now());

        if (emoji) {
          addReaction({
            id: `${targetId}:${reactor}:${emoji}`,
            messageId: targetId,
            chatId,
            emoji,
            fromSender: reactor,
            ts,
          });
        } else {
          removeReactions(targetId, reactor);
        }
        const updated = getMessage(targetId);
        if (updated) {
          updated.reactions = getReactionsForMessage(targetId);
          broadcast({ type: 'message-updated', data: updated });
        }
      } catch (e) {
        console.error('[whatsapp] reaction failed:', (e as Error).message);
      }
    }
  }

  /**
   * '@lid' jids hide the phone number for privacy; resolve to E.164 via
   * Baileys' lid mapping (API first, on-disk mapping files as fallback) and
   * fold any lid-keyed chat into the phone-keyed one.
   */
  /** Best display label for a participant JID (DAV/captured name → phone). */
  private async jidLabel(jid: string | null | undefined): Promise<string> {
    if (!jid) return '';
    const phone = await this.phoneFromJid(jid);
    return getName(phone) ?? phone;
  }

  /**
   * Stub parameters aren't always bare JIDs — some Baileys builds deliver
   * participant entries as JSON objects ({id, phoneNumber, admin}). Prefer
   * the real phone number over the lid.
   */
  private parseStubParam(p: string): string {
    if (p.startsWith('{')) {
      try {
        const o = JSON.parse(p) as { id?: string; phoneNumber?: string; userJid?: string };
        return o.phoneNumber ?? o.userJid ?? o.id ?? '';
      } catch {
        /* fall through to raw */
      }
    }
    return p;
  }

  /** Human line for a WhatsApp group stub event (null = don't display). */
  private async describeGroupEvent(
    stub: number,
    key: WAMessageKey,
    params: string[]
  ): Promise<string | null> {
    const actor = key.fromMe ? 'You' : await this.jidLabel(key.participant);
    const jids = params.filter(Boolean).map((p) => this.parseStubParam(p)).filter(Boolean);
    const targets = await Promise.all(jids.map((j) => this.jidLabel(j)));
    const list = targets.join(', ');
    switch (stub) {
      case WAMessageStubType.GROUP_CREATE:
        return `${actor || 'Someone'} created the group`;
      case WAMessageStubType.GROUP_CHANGE_SUBJECT:
        return `${actor || 'Someone'} changed the group subject`;
      case WAMessageStubType.GROUP_CHANGE_ICON:
        return `${actor || 'Someone'} changed the group icon`;
      case WAMessageStubType.GROUP_PARTICIPANT_ADD:
        return list ? `${actor || 'Someone'} added ${list}` : null;
      case WAMessageStubType.GROUP_PARTICIPANT_REMOVE: {
        if (!list) return null;
        // Self-exit arrives as a remove where actor === sole target.
        if (targets.length === 1 && !key.fromMe && (await this.phoneFromJid(key.participant ?? '')) === (await this.phoneFromJid(jids[0] ?? ''))) {
          return `${list} left`;
        }
        return `${actor || 'Someone'} removed ${list}`;
      }
      case WAMessageStubType.GROUP_PARTICIPANT_PROMOTE:
        return list ? `${actor || 'Someone'} made ${list} admin` : null;
      default:
        return null; // ciphertext/verification/revoke stubs aren't group events
    }
  }

  private async phoneFromJid(jid: string): Promise<string> {
    if (!jid.endsWith('@lid')) return phoneFromJid(jid);
    const lidUser = jid.split('@')[0];
    let pn: string | null = null;
    try {
      const repo = this.sock?.signalRepository as
        | { lidMapping?: { getPNForLID?: (lid: string) => Promise<string | null> } }
        | undefined;
      pn = (await repo?.lidMapping?.getPNForLID?.(jid)) ?? null;
    } catch {
      /* fall through to file lookup */
    }
    if (!pn) {
      try {
        const raw = readFileSync(
          resolve(sessionDir, `lid-mapping-${lidUser}_reverse.json`),
          'utf-8'
        );
        pn = JSON.parse(raw) as string;
      } catch {
        /* no mapping on disk */
      }
    }
    if (!pn) return jid;
    const phone = phoneFromJid(`${pn}@s.whatsapp.net`);
    // Fold the lid-keyed chat (if any) into the phone-keyed one.
    if (this.accountId) {
      mergeChats(`${this.accountId}:${jid}`, `${this.accountId}:${phone}`);
      // Carry a lid-keyed pushname over to the phone number.
      const lidName = (
        getDb().prepare('SELECT name FROM names WHERE id = ?').get(jid) as
          | { name: string }
          | undefined
      )?.name;
      const phoneName = (
        getDb().prepare('SELECT name FROM names WHERE id = ?').get(phone) as
          | { name: string }
          | undefined
      )?.name;
      if (lidName && !phoneName) setName(phone, lidName);
    }
    return phone;
  }

  /** One-time sweep: merge all existing @lid chats we can resolve. */
  private async mergeLidChats(): Promise<void> {
    if (!this.accountId) return;
    try {
      const rows = getDb()
        .prepare(`SELECT remote_id FROM chats WHERE account_id = ? AND remote_id LIKE '%@lid'`)
        .all(this.accountId) as { remote_id: string }[];
      let n = 0;
      for (const { remote_id } of rows) {
        const resolved = await this.phoneFromJid(remote_id);
        if (resolved !== remote_id) n++;
      }

      // Rewrite group senders stored as lids so name resolution works on them.
      const lidSenders = getDb()
        .prepare(`SELECT DISTINCT sender FROM messages WHERE account_id = ? AND sender LIKE '%@lid'`)
        .all(this.accountId) as { sender: string }[];
      for (const { sender } of lidSenders) {
        const resolved = await this.phoneFromJid(sender);
        if (resolved !== sender) rewriteSender(this.accountId, sender, resolved);
      }

      // Rewrite raw @<liduser> mentions in stored bodies to @Name when we
      // know one (or at least to the real phone number's digits).
      const candidates = new Set<string>();
      const bodyRows = getDb()
        .prepare(`SELECT body FROM messages WHERE account_id = ? AND body LIKE '%@%'`)
        .all(this.accountId) as { body: string }[];
      for (const { body } of bodyRows) {
        for (const m of body.matchAll(/@(\d{8,20})\b/g)) candidates.add(m[1]);
      }
      for (const digits of candidates) {
        const resolved = await this.phoneFromJid(`${digits}@lid`);
        const phone = resolved.endsWith('@lid') ? `+${digits}` : resolved;
        const name = getName(phone) ?? getName(digits);
        if (name) rewriteMentionDigits(digits, name);
      }

      if (n) {
        console.log(`[whatsapp] merged ${n} lid chats`);
        broadcast({ type: 'chats-updated' });
      }
    } catch (e) {
      console.error('[whatsapp] lid sweep failed:', (e as Error).message);
    }
  }

  /** Broadcast a message refreshed with its current state. */
  private broadcastUpdated(id: string): void {
    const updated = getMessage(id);
    if (updated) broadcast({ type: 'message-updated', data: updated });
  }

  /** Fetch a newsletter's name and set it as the chat title (once). */
  private async ensureChannelTitle(jid: string): Promise<void> {
    if (!this.sock || !this.accountId) return;
    try {
      const md = (await this.sock.newsletterMetadata('jid', jid)) as {
        name?: string | null;
        thread_metadata?: { name?: string | { text?: string } | null } | null;
      } | null;
      // Actual payloads nest the name as thread_metadata.name.text.
      const raw = md?.thread_metadata?.name;
      const name = (typeof raw === 'object' ? raw?.text : raw) ?? md?.name ?? null;
      if (name) {
        setChatTitleIfBlank(`${this.accountId}:${jid}`, name);
        broadcast({ type: 'chats-updated' });
      }
    } catch {
      /* metadata unavailable */
    }
  }

  /** Backfill titles for all known channel chats missing them (boot sweep). */
  private async syncChannelTitles(): Promise<void> {
    if (!this.accountId) return;
    const rows = getDb()
      .prepare(
        `SELECT remote_id FROM chats WHERE account_id = ? AND type = 'channel'
         AND (title IS NULL OR title = '')`
      )
      .all(this.accountId) as { remote_id: string }[];
    for (const { remote_id } of rows) {
      await this.ensureChannelTitle(remote_id);
    }
    if (rows.length) console.log(`[whatsapp] titled ${rows.length} channels`);
  }

  // ---------- outbound ----------

  /** Mark the chat read on WhatsApp (clears the unread badge on the phone). */
  async markRead(chat: Chat): Promise<void> {
    if (!this.sock || this.state !== 'open') return;
    const latest = getMessages(chat.id, 50)
      .reverse()
      .find((m) => m.outgoing === 0);
    if (!latest) return;
    try {
      await this.sock.readMessages([this.reconstructKey(latest)]);
    } catch (e) {
      console.error('[whatsapp] markRead failed:', (e as Error).message);
    }
  }

  /** Is this phone number registered on WhatsApp? (null = can't check now) */
  async checkNumber(number: string): Promise<boolean | null> {
    if (!this.sock || this.state !== 'open') return null;
    try {
      const digits = number.replace(/\D/g, '');
      const res = (await this.sock.onWhatsApp(`${digits}@s.whatsapp.net`)) as
        | { exists: boolean }[]
        | undefined;
      return Boolean(res?.[0]?.exists);
    } catch {
      return null;
    }
  }

  /** Fetch the profile photo for a chat/contact (full-size, thumb fallback). */
  async fetchAvatar(chat: Chat): Promise<{ data: Buffer; contentType: string } | null> {
    if (!this.sock || this.state !== 'open') return null;
    const jid = this.jidForChat(chat);
    // WhatsApp Web loads thumbs via 'preview'; full 'image' fails more often
    // (privacy, missing photos). Try both before declaring "no photo".
    // profilePictureUrl HANGS for some contacts — bound each attempt.
    for (const kind of ['image', 'preview'] as const) {
      try {
        const url = await withTimeout(this.sock.profilePictureUrl(jid, kind), 8000);
        if (!url) continue;
        const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) continue;
        return {
          data: Buffer.from(await res.arrayBuffer()),
          contentType: res.headers.get('content-type')?.split(';')[0] ?? 'image/jpeg',
        };
      } catch {
        /* try the next kind */
      }
    }
    return null;
  }

  /** Group members for @mention autocomplete. */
  async fetchParticipants(chat: Chat): Promise<{ id: string; name: string }[] | null> {
    if (!this.sock || this.state !== 'open' || chat.type !== 'group') return null;
    try {
      const md = await this.sock.groupMetadata(chat.remoteId);
      const out: { id: string; name: string }[] = [];
      for (const p of md.participants) {
        // LID-mode groups: metadata carries the real phone + names directly —
        // prefer them over lid-jid resolution.
        const phone = await this.phoneFromJid(p.phoneNumber ?? p.id);
        out.push({ id: phone, name: p.name ?? p.notify ?? getName(phone) ?? phone });
      }
      return out;
    } catch {
      return null;
    }
  }

  /** Subscribe to presence for a chat (required to receive typing updates). */
  async subscribePresence(chat: Chat): Promise<void> {
    if (!this.sock || this.state !== 'open') return;
    try {
      await this.sock.presenceSubscribe(this.jidForChat(chat));
    } catch {
      /* non-fatal */
    }
  }

  /** Edit our own message (WhatsApp edit-for-everyone, ~15 min window). */
  async editMessage(chat: Chat, target: Message, newBody: string): Promise<void> {
    if (!this.sock || this.state !== 'open') throw new Error('whatsapp not connected');
    await this.sock.sendMessage(this.jidForChat(chat), {
      text: newBody,
      edit: this.reconstructKey(target),
    });
    updateMessageBody(target.id, newBody);
    const updated = getMessage(target.id);
    if (updated) broadcast({ type: 'message-updated', data: updated });
  }

  /** Delete-for-everyone (WhatsApp allows ~2 days; group admins may delete
   *  others' messages). The revoke echo arrives as messages.update — we
   *  tombstone immediately so the UI reflects it without waiting. */
  async deleteMessage(chat: Chat, target: Message): Promise<void> {
    if (!this.sock || this.state !== 'open') throw new Error('whatsapp not connected');
    await this.sock.sendMessage(this.jidForChat(chat), {
      delete: this.reconstructKey(target),
    });
    markMessageDeleted(target.id);
    const updated = getMessage(target.id);
    if (updated) broadcast({ type: 'message-updated', data: updated });
  }

  /** Tell the chat we're typing (WhatsApp shows "typing…" to the other side). */
  async sendTyping(chat: Chat): Promise<void> {
    if (!this.sock || this.state !== 'open') return;
    try {
      await this.sock.sendPresenceUpdate('composing', this.jidForChat(chat));
    } catch {
      /* non-fatal */
    }
  }

  /** WhatsApp jid for a chat (dm chats store the phone as remoteId). */
  private jidForChat(chat: Chat): string {
    // Groups and unresolved lid contacts already store a full jid.
    if (chat.type === 'group' || chat.remoteId.includes('@')) return chat.remoteId;
    return `${chat.remoteId.replace(/\D/g, '')}@s.whatsapp.net`;
  }

  /** Reconstruct a minimal WAMessage suitable for quoting/reacting. */
  private reconstructKey(target: Message): WAMessageKey {
    const chat = target.chatId.slice(`${target.accountId}:`.length);
    const isGroup = chat.endsWith('@g.us');
    return {
      id: target.id.slice(`${target.accountId}:`.length),
      remoteJid: isGroup ? chat : `${chat.replace(/\D/g, '')}@s.whatsapp.net`,
      fromMe: target.outgoing === 1,
      participant: isGroup && target.sender ? `${target.sender.replace(/\D/g, '')}@s.whatsapp.net` : undefined,
    };
  }

  async send(chat: Chat, payload: SendPayload): Promise<SendResult> {
    if (!this.sock || this.state !== 'open' || !this.accountId) {
      throw new Error('whatsapp not connected');
    }
    const jid = this.jidForChat(chat);

    const quotedTarget = payload.quotedId ? getMessage(payload.quotedId) : null;
    const quoted = quotedTarget
      ? ({
          key: this.reconstructKey(quotedTarget),
          message: { conversation: quotedTarget.body },
        } as WAMessage)
      : undefined;

    const m = payload.media?.[0];
    let text = payload.body;
    const mentionedJids: string[] = [];
    // WhatsApp renders mention text as @<number>; swap our @Name back to it.
    for (const mention of payload.mentions ?? []) {
      const digits = mention.memberId.replace(/\D/g, '');
      if (!digits) continue;
      const idx = text.indexOf(`@${mention.name}`);
      if (idx >= 0) {
        text = `${text.slice(0, idx)}@${digits}${text.slice(idx + mention.name.length + 1)}`;
      }
      const jid = `${digits}@s.whatsapp.net`;
      if (!mentionedJids.includes(jid)) mentionedJids.push(jid);
    }
    // Content by media kind: image / video / document (documents keep names).
    let content: AnyMessageContent;
    if (m) {
      const buf = Buffer.from(m.data, 'base64');
      if (m.contentType.startsWith('image/')) {
        content = {
          image: buf,
          caption: text || undefined,
          mimetype: m.contentType,
          mentions: mentionedJids.length ? mentionedJids : undefined,
        };
      } else if (m.contentType.startsWith('video/')) {
        content = {
          video: buf,
          caption: text || undefined,
          mimetype: m.contentType,
          mentions: mentionedJids.length ? mentionedJids : undefined,
        };
      } else {
        content = {
          document: buf,
          mimetype: m.contentType,
          fileName: m.name ?? 'attachment',
          caption: text || undefined,
          mentions: mentionedJids.length ? mentionedJids : undefined,
        };
      }
    } else {
      content = { text, mentions: mentionedJids.length ? mentionedJids : undefined };
    }

    // Respect the chat's disappearing-messages setting, if enabled.
    const sendOpts: Parameters<WASocket['sendMessage']>[2] = { quoted };
    if (chat.ephemeralSeconds && chat.ephemeralSeconds > 0) {
      sendOpts.ephemeralExpiration = chat.ephemeralSeconds;
    }

    const sent = await this.sock.sendMessage(jid, content, sendOpts);
    const localId = sent?.key.id ?? `local-${Date.now()}`;

    // Store the echo immediately (media prebuilt — a fake WAMessage wouldn't download).
    await ingest(
      {
        id: localId,
        accountId: this.accountId,
        chatRemoteId: chat.remoteId,
        chatType: chat.type,
        contactRaw: chat.contactRaw,
        ts: Date.now(),
        outgoing: true,
        body: payload.body,
        media: m ? [saveUploadedMedia(Buffer.from(m.data, 'base64'), m.contentType, m.name)] : undefined,
        quotedRemoteId: quotedTarget
          ? quotedTarget.id.slice(`${this.accountId}:`.length)
          : undefined,
        forwardedFrom: payload.forwardedFrom,
      },
      'send'
    );
    return { id: localId };
  }

  async react(chat: Chat, target: Message, emoji: string): Promise<void> {
    if (!this.sock || this.state !== 'open') throw new Error('whatsapp not connected');
    const jid = this.jidForChat(chat);
    await this.sock.sendMessage(jid, {
      react: { text: emoji, key: this.reconstructKey(target) },
    });
    if (emoji === '') {
      // '' = remove my reaction (WhatsApp convention); drop it locally too.
      removeReactions(target.id, 'me');
    } else addReaction({
      id: `${target.id}:me`,
      messageId: target.id,
      chatId: chat.id,
      emoji,
      fromSender: 'me',
      ts: Date.now(),
    });
    const updated = getMessage(target.id);
    if (updated) {
      updated.reactions = getReactionsForMessage(target.id);
      broadcast({ type: 'message-updated', data: updated });
    }
  }
}

// ---------- helpers ----------

/** Unwrap container messages (ephemeral, view-once, edited) to the real content. */
function unwrap(m: proto.IMessage | null | undefined): proto.IMessage | null {
  let cur = m;
  for (let i = 0; i < 4 && cur; i++) {
    if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
    else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
    else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
    else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
    else break;
  }
  return cur ?? null;
}

function extractText(m: proto.IMessage): string | null {
  return m.conversation ?? m.extendedTextMessage?.text ?? null;
}

/** The media-bearing sub-message (image/video/document/sticker/audio), if any. */
function extractMedia(m: proto.IMessage) {
  return m.imageMessage ?? m.videoMessage ?? m.documentMessage ?? m.stickerMessage ?? m.audioMessage ?? null;
}

/** Captions exist on image/video/document; stickers and audio have none. */
function mediaCaption(node: ReturnType<typeof extractMedia>): string | null {
  if (!node) return null;
  return (node as { caption?: string | null }).caption ?? null;
}

const BINARY_FIELDS = ['mediaKey', 'fileSha256', 'fileEncSha256', 'streamingSidecar', 'thumbnailDirectPath'];

/**
 * Serialize a Baileys media node for the media_pending column. Binary fields
 * (mediaKey etc.) are base64-wrapped; jpegThumbnail is dropped (big, unused).
 */
function encodeMediaNode(node: object): string {
  const kind = nodeKind(node);
  const clean = { ...(node as Record<string, unknown>) };
  delete clean.jpegThumbnail;
  for (const k of BINARY_FIELDS) {
    const v = clean[k];
    if (v instanceof Uint8Array) clean[k] = { __b64: Buffer.from(v).toString('base64') };
  }
  return JSON.stringify({ type: kind, node: clean });
}

function decodeMediaNode(raw: string): { type: string; node: Record<string, unknown> } {
  const parsed = JSON.parse(raw) as { type: string; node: Record<string, unknown> };
  for (const k of BINARY_FIELDS) {
    const v = parsed.node[k] as { __b64?: string } | undefined;
    if (v && typeof v === 'object' && v.__b64) parsed.node[k] = Buffer.from(v.__b64, 'base64');
  }
  return parsed;
}

/** Identify which `*Message` wrapper a media node belongs to. */
function nodeKind(node: object): string {
  const mime = String((node as { mimetype?: unknown }).mimetype ?? '');
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if ('isAnimated' in node || 'stickerSentTs' in node) return 'sticker';
  if (mime.startsWith('image/')) return 'image';
  return 'document';
}

function extractContext(m: proto.IMessage): proto.IContextInfo | null {
  return (
    m.extendedTextMessage?.contextInfo ??
    m.imageMessage?.contextInfo ??
    m.videoMessage?.contextInfo ??
    m.documentMessage?.contextInfo ??
    null
  );
}

/** '15551234567:12@s.whatsapp.net' -> '+15551234567'; non-phone jids pass through. */
function phoneFromJid(jid: string): string {
  const [user, domain] = jid.split('@');
  if (domain === 's.whatsapp.net') return `+${user.split(':')[0]}`;
  return jid;
}
