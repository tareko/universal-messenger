import { memo, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useStore, type StoreState } from '../store';
import type { Chat, Contact, Message, Person } from '../types';
import { Avatar } from './Avatar';
import { providerBadge } from './AccountSwitcher';
import { formatTime } from './Thread';

interface SearchHit {
  message: Message;
  chatId: string;
  chatName: string | null;
}

export function ChatList() {
  const allChats = useStore((s) => s.chats);
  const people = useStore((s) => s.people);
  const accounts = useStore((s) => s.accounts);
  const typing = useStore((s) => s.typing);
  const selectedChat = useStore((s) => s.selectedChat);
  const selectedAccount = useStore((s) => s.selectedAccount);
  const selectChat = useStore((s) => s.selectChat);
  const openNewChat = useStore((s) => s.openNewChat);
  const backfillHistory = useStore((s) => s.backfillHistory);
  const closeChat = useStore((s) => s.closeChat);

  /** Hard-delete a chat (messages + media) after an explicit confirm. */
  async function onDelete(chatId: string, name: string, selId: string) {
    const label = name || 'this chat';
    if (!window.confirm(`Delete “${label}” and ALL its messages and media?\nThis cannot be undone.`)) return;
    try {
      await api.deleteChat(chatId);
      if (useStore.getState().selectedChat === selId) closeChat();
    } catch {
      /* the SSE chats-updated broadcast refreshes the list regardless */
    }
  }
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Contact[]>([]);
  const [msgHits, setMsgHits] = useState<SearchHit[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [tagFilter, setTagFilter] = useState<number | null>(null);
  // Sidebar tabs: main chats (dms + pinned groups), groups, channels, hidden.
  const [tab, setTab] = useState<'chats' | 'groups' | 'channels' | 'hidden'>(
    () => (localStorage.getItem('um-tab') as 'chats' | 'groups' | 'channels' | 'hidden') || 'chats'
  );

  const hasVoipMs = accounts.some((a) => a.provider === 'voipms');
  // The voip.ms 90-day backfill only applies to SMS accounts (other providers
  // page back via thread scroll). Show it only on the main tab when relevant.
  const showSmsBackfill =
    hasVoipMs && tab === 'chats' && (selectedAccount === 'all' || selectedAccount.startsWith('voipms:'));
  const channelCount = allChats.filter((c) => c.type === 'channel' && !c.hidden).length;
  const groupCount = allChats.filter((c) => c.type === 'group' && !c.hidden).length;
  const hiddenCount = allChats.filter((c) => c.hidden).length;

  // Services that can start a brand-new conversation from a raw phone number.
  const isPhoneQuery = query.replace(/\D/g, '').length >= 7;
  const startableAccounts = isPhoneQuery
    ? accounts.filter(
        (a) => ['voipms', 'whatsapp', 'signal'].includes(a.provider) && a.status === 'active'
      )
    : [];

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setResults([]);
      setMsgHits([]);
      return;
    }
    let active = true;
    const t = setTimeout(async () => {
      try {
        const r = await api.contacts(q);
        if (active) setResults(r);
      } catch {
        /* ignore */
      }
      try {
        const h = await api.search(q);
        if (active) setMsgHits(h);
      } catch {
        /* ignore */
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [query]);

  const filteredChats = useMemo(() => {
    const byTab = allChats.filter((c) => {
      if (tab === 'hidden') return Boolean(c.hidden);
      if (c.hidden) return false; // hidden conversations leave the other tabs
      if (tab === 'channels') return c.type === 'channel';
      if (tab === 'groups') return c.type === 'group';
      // Main: dms + pinned groups (groups default to the Groups tab).
      return c.type === 'dm' || (c.type === 'group' && Boolean(c.pinned));
    });
    const q = query.trim().toLowerCase();
    let rows = byTab;
    if (tagFilter !== null) {
      rows = rows.filter((c) => c.tags?.some((t) => t.id === tagFilter));
    }
    if (!q) return rows;
    return rows.filter(
      (c) =>
        c.name?.toLowerCase().includes(q) ||
        c.title?.toLowerCase().includes(q) ||
        c.contactRaw.toLowerCase().includes(q) ||
        c.remoteId.includes(q) ||
        (c.personId != null &&
          people.find((p) => p.id === c.personId)?.name.toLowerCase().includes(q))
    );
  }, [allChats, query, tab, people, tagFilter]);

  // Unique tags present across visible chats (for the filter chip row).
  const presentTags = useMemo(() => {
    const map = new Map<number, { id: number; name: string; color: string }>();
    for (const c of allChats) {
      for (const t of c.tags ?? []) map.set(t.id, t);
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [allChats]);

  /** Person-grouped rows: linked chats collapse into one row per person. */
interface Row {
  selId: string;
  /** Real chat id (absent for person rows) — enables the pin toggles. */
  pinChatId?: string;
  name: string;
  subtitle: string;
  subtitleTyping: boolean;
  ts: number;
  unread: number;
  badges: string[];
  linked: boolean;
  group?: boolean;
  channel?: boolean;
  /** Group promoted into the Main tab. */
  pinned?: boolean;
  /** Floated to the top of its list (any chat type). */
  topPinned?: boolean;
  tags?: { id: number; name: string; color: string }[];
}

const displayRowsFn = (
  filteredChats: Chat[],
  allChats: Chat[],
  people: Person[],
  typing: StoreState['typing'],
  selectedAccount: string
): Row[] => {
    const rows: Row[] = [];
    const seenPeople = new Set<number>();
    for (const c of filteredChats) {
      const typingHere = typing[c.id] && typing[c.id].expiresAt > Date.now();
      if (c.personId != null) {
        if (seenPeople.has(c.personId)) continue;
        seenPeople.add(c.personId);
        const person = people.find((p) => p.id === c.personId);
        const members = allChats.filter((x) => x.personId === c.personId);
        const latest = members.reduce((a, b) =>
          (b.lastMessage?.ts ?? b.ts) > (a.lastMessage?.ts ?? a.ts) ? b : a
        );
        const anyTyping = members.some((m) => typing[m.id] && typing[m.id].expiresAt > Date.now());
        rows.push({
          selId: `person:${c.personId}`,
          name: person?.name ?? c.name ?? c.contactRaw ?? '?',
          subtitle: anyTyping ? 'typing…' : chatPreview(latest.type, latest.lastMessage),
          subtitleTyping: anyTyping,
          ts: latest.lastMessage?.ts ?? latest.ts,
          unread: members.reduce((sum, x) => sum + x.unread, 0),
          badges: members.map((x) => providerBadge(x.provider)),
          linked: true,
          group: latest.type === 'group',
          channel: latest.type === 'channel',
          tags: [...new Map(members.flatMap((x) => x.tags ?? []).map((t) => [t.id, t])).values()],
        });
      } else {
        const sub = chatSubtitle(c);
        rows.push({
          selId: c.id,
          pinChatId: c.id,
          name: c.name ?? c.title ?? c.contactRaw ?? c.remoteId,
          subtitle: typingHere ? sub.text : sub.text,
          subtitleTyping: sub.typing,
          ts: c.lastMessage?.ts ?? c.ts,
          unread: c.unread,
          badges: selectedAccount === 'all' ? [providerBadge(c.provider)] : [],
          linked: false,
          group: c.type === 'group',
          channel: c.type === 'channel',
          pinned: Boolean(c.pinned),
          topPinned: Boolean(c.topPinned),
          tags: c.tags,
        });
      }
    }
    return rows.sort(
      (a, b) =>
        Number(Boolean(b.topPinned)) - Number(Boolean(a.topPinned)) || b.ts - a.ts
    );
  };

  const displayRows = useMemo(
    () => displayRowsFn(filteredChats, allChats, people, typing, selectedAccount),
    [filteredChats, people, allChats, typing, selectedAccount]
  );

  function switchTab(t: 'chats' | 'groups' | 'channels' | 'hidden') {
    setTab(t);
    localStorage.setItem('um-tab', t);
  }

  const showingSearch = query.trim().length > 0;

  function chatSubtitle(c: Chat): { text: string; typing: boolean } {
    const t = typing[c.id];
    if (t && t.expiresAt > Date.now()) {
      return { text: c.type === 'group' && t.name ? `${t.name} is typing…` : 'typing…', typing: true };
    }
    return { text: chatPreview(c.type, c.lastMessage), typing: false };
  }

  async function loadOlder() {
    if (loadingMore || exhausted) return;
    setLoadingMore(true);
    try {
      const r = await backfillHistory();
      if (r.reachedLimit && r.newMessages === 0) setExhausted(true);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="contact-list">
      {(channelCount > 0 || groupCount > 0 || hiddenCount > 0) && (
        <div className="chat-tabs">
          <button
            className={`chat-tab${tab === 'chats' ? ' active' : ''}`}
            onClick={() => switchTab('chats')}
          >
            Chats
          </button>
          {groupCount > 0 && (
            <button
              className={`chat-tab${tab === 'groups' ? ' active' : ''}`}
              onClick={() => switchTab('groups')}
            >
              👥 Groups ({groupCount})
            </button>
          )}
          {channelCount > 0 && (
            <button
              className={`chat-tab${tab === 'channels' ? ' active' : ''}`}
              onClick={() => switchTab('channels')}
            >
              📢 Channels ({channelCount})
            </button>
          )}
          {hiddenCount > 0 && (
            <button
              className={`chat-tab${tab === 'hidden' ? ' active' : ''}`}
              onClick={() => switchTab('hidden')}
            >
              📦 ({hiddenCount})
            </button>
          )}
        </div>
      )}
      <div className="search-bar">
        <input
          type="search"
          placeholder="Search chats or start a new one"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && (
          <button className="search-clear" title="Clear search" onClick={() => setQuery('')}>
            ✕
          </button>
        )}
      </div>
      {presentTags.length > 0 && (
        <div className="tag-filter-row">
          {presentTags.map((t) => (
            <button
              key={t.id}
              className={`tag-chip${tagFilter === t.id ? ' active' : ''}`}
              style={{ borderColor: t.color, color: tagFilter === t.id ? '#fff' : t.color, background: tagFilter === t.id ? t.color : 'transparent' }}
              title={`Filter by ${t.name}`}
              onClick={() => setTagFilter(tagFilter === t.id ? null : t.id)}
            >
              {t.name}
            </button>
          ))}
        </div>
      )}

      <div className="contact-list-scroll">
        {showingSearch ? (
          <>
            {displayRows.length > 0 &&
              displayRows.map((r) => (
                <MemoChatRow
                  key={r.selId}
                  name={r.name}
                  subtitle={r.subtitle}
                  subtitleTyping={r.subtitleTyping}
                  ts={r.ts}
                  unread={r.unread}
                  active={selectedChat === r.selId}
                  badges={r.badges}
                  linked={r.linked}
                  group={r.group}
                  channel={r.channel}
                  pinned={r.pinned}
                  topPinned={r.topPinned}
                  tags={r.tags}
                  selId={r.selId}
                  onClick={() => void selectChat(r.selId)}
                  onTopPin={r.pinChatId ? (p) => void api.topPinChat(r.pinChatId!, p) : undefined}
                  onSurfacePin={r.pinChatId && r.group ? (p) => void api.pinChat(r.pinChatId!, p) : undefined}
                  onDelete={r.pinChatId ? () => onDelete(r.pinChatId!, r.name, r.selId) : undefined}
                />
              ))}
            {results.map((c) => (
              <MemoChatRow
                key={c.tel}
                name={c.name}
                subtitle={c.rawTel || c.tel}
                unread={0}
                active={false}
                onClick={() => void openNewChat(c.tel)}
              />
            ))}
            {msgHits.length > 0 && (
              <>
                <div className="search-section">Messages</div>
                {msgHits.map((h) => (
                  <MemoChatRow
                    key={h.message.id}
                    name={h.chatName ?? h.chatId}
                    subtitle={h.message.body}
                    ts={h.message.ts}
                    unread={0}
                    active={false}
                    onClick={() => void selectChat(h.chatId)}
                  />
                ))}
              </>
            )}
            {displayRows.length === 0 && results.length === 0 && msgHits.length === 0 && (
              <>
                {/* Phone-like query: offer to start the chat on each attached
                    phone-capable service (SMS, WhatsApp, Signal). */}
                {startableAccounts.length > 0 ? (
                  <>
                    <div className="search-section">Start a new chat with {query.trim()}</div>
                    {startableAccounts.map((a) => (
                      <button
                        key={a.id}
                        className="contact-row"
                        onClick={() => void openNewChat(query.trim(), a.id)}
                      >
                        <span className="provider-badge">{providerBadge(a.provider)}</span>
                        <div className="contact-row-main">
                          <div className="contact-row-top">
                            <span className="contact-name">
                              {STARTABLE_LABELS[a.provider] ?? a.provider} — {query.trim()}
                            </span>
                          </div>
                          <div className="contact-row-bottom">
                            <span className="contact-preview">New conversation</span>
                          </div>
                        </div>
                      </button>
                    ))}
                  </>
                ) : (
                  <div className="empty-hint">No matches for “{query}”.</div>
                )}
              </>
            )}
          </>
        ) : (
          displayRows.map((r) => (
            <MemoChatRow
              key={r.selId}
              name={r.name}
              subtitle={r.subtitle}
              subtitleTyping={r.subtitleTyping}
              ts={r.ts}
              unread={r.unread}
              active={selectedChat === r.selId}
              badges={r.badges}
              linked={r.linked}
              group={r.group}
              channel={r.channel}
              pinned={r.pinned}
              topPinned={r.topPinned}
              tags={r.tags}
              selId={r.selId}
              onClick={() => void selectChat(r.selId)}
              onTopPin={r.pinChatId ? (p) => void api.topPinChat(r.pinChatId!, p) : undefined}
              onSurfacePin={r.pinChatId && r.group ? (p) => void api.pinChat(r.pinChatId!, p) : undefined}
              onDelete={r.pinChatId ? () => onDelete(r.pinChatId!, r.name, r.selId) : undefined}
            />
          ))
        )}

        {!showingSearch && allChats.length === 0 && (
          <div className="empty-hint">No chats yet. Search a contact to start one.</div>
        )}

        {!showingSearch && showSmsBackfill && (
          <button
            className="load-more-btn"
            disabled={loadingMore || exhausted}
            onClick={() => void loadOlder()}
          >
            {exhausted
              ? 'No older history'
              : loadingMore
                ? 'Loading older…'
                : 'Load older SMS history'}
          </button>
        )}
      </div>
    </div>
  );
}

function previewText(
  m: { body: string; media?: { contentType: string }[]; deleted?: number } | undefined
): string {
  if (!m) return '';
  if (m.deleted) return '🚫 This message was deleted';
  if (m.body) return m.body;
  const ct = m.media?.[0]?.contentType ?? '';
  if (ct.startsWith('image/')) return '📷 Photo';
  if (ct.startsWith('video/')) return '📹 Video';
  if (ct.startsWith('audio/')) return '🎧 Audio';
  if (ct) return '📎 File';
  return '';
}

/** Phone formatting for unnamed group senders (same scheme as the thread). */
function formatSenderNumber(d: string | null): string {
  if (!d) return '';
  const digits = d.replace(/\D/g, '');
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  if (digits.length === 11 && digits.startsWith('1'))
    return `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  return d;
}

/** Chat-list preview; in groups, WhatsApp-style "Sender: message". */
function chatPreview(
  type: string | undefined,
  m:
    | {
        body: string;
        media?: { contentType: string }[];
        deleted?: number;
        outgoing?: number;
        sender?: string | null;
        senderName?: string | null;
        system?: number;
      }
    | undefined
): string {
  if (!m) return '';
  if (m.system) return m.body; // "X added Y" already reads as a line
  const text = previewText(m);
  if (type !== 'group' && type !== 'channel') return text;
  if (!text) return text;
  const who =
    m.outgoing === 1
      ? 'You'
      : m.senderName ?? (m.sender ? formatSenderNumber(m.sender) : '');
  return who ? `${who}: ${text}` : text;
}

/** Content comparison for ChatRow memoization (ignores the onClick handler). */
function chatRowEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>
): boolean {
  return (
    a.name === b.name &&
    a.subtitle === b.subtitle &&
    a.subtitleTyping === b.subtitleTyping &&
    a.ts === b.ts &&
    a.unread === b.unread &&
    a.active === b.active &&
    a.badge === b.badge &&
    a.linked === b.linked &&
    a.group === b.group &&
    a.channel === b.channel &&
    a.pinned === b.pinned &&
    a.topPinned === b.topPinned &&
    a.selId === b.selId &&
    JSON.stringify(a.badges) === JSON.stringify(b.badges) &&
    JSON.stringify(a.tags) === JSON.stringify(b.tags)
  );
}

// Services that can start a brand-new conversation from a raw phone number.
const STARTABLE_LABELS: Record<string, string> = {
  voipms: 'SMS',
  whatsapp: 'WhatsApp',
  signal: 'Signal',
};

const MemoChatRow = memo(ChatRow, chatRowEqual);

/** Content comparison for ChatRow memoization (ignores the onClick handler). */
function avatarChatId(selId: string | undefined): string | undefined {
  if (!selId) return undefined;
  if (!selId.startsWith('person:')) return selId;
  const person = useStore.getState().people.find((p) => `person:${p.id}` === selId);
  return person?.defaultChatId ?? person?.chatIds[0];
}

function ChatRow({
  name,
  subtitle,
  subtitleTyping,
  ts,
  unread,
  active,
  badge,
  badges,
  linked,
  group,
  channel,
  selId,
  pinned,
  topPinned,
  tags,
  onClick,
  onTopPin,
  onSurfacePin,
  onDelete,
}: {
  name: string;
  subtitle: string;
  subtitleTyping?: boolean;
  ts?: number;
  unread: number;
  active: boolean;
  badge?: string;
  badges?: string[];
  linked?: boolean;
  group?: boolean;
  channel?: boolean;
  pinned?: boolean;
  topPinned?: boolean;
  tags?: { id: number; name: string; color: string }[];
  selId?: string;
  onClick: () => void;
  onTopPin?: (pinned: boolean) => void;
  onSurfacePin?: (pinned: boolean) => void;
  onDelete?: () => void;
}) {
  const allBadges = badges ?? (badge ? [badge] : []);
  return (
    <button className={`contact-row${active ? ' active' : ''}`} onClick={onClick}>
      <Avatar key={selId ?? name} name={name} chatId={avatarChatId(selId)} />
      <div className="contact-row-main">
        <div className="contact-row-top">
          <span className="contact-name">
            {group ? '👥 ' : channel ? '📢 ' : ''}
            {linked ? '🔗 ' : ''}
            {pinned && group ? '⭐ ' : ''}
            {topPinned ? '📌 ' : ''}
            {name}
            {allBadges.map((b, i) => (
              <span key={i} className="provider-badge">{b}</span>
            ))}
          </span>
          <span className="contact-row-actions">
            {onSurfacePin ? (
              <span
                className={`contact-pin surface${pinned ? ' on' : ''}`}
                role="button"
                title={pinned ? 'Remove from Main chat list' : 'Show in Main chat list'}
                onClick={(e) => {
                  e.stopPropagation();
                  onSurfacePin(!pinned);
                }}
              >
                {pinned ? '★' : '☆'}
              </span>
            ) : null}
            {onTopPin ? (
              <span
                className={`contact-pin${topPinned ? ' pinned' : ''}`}
                role="button"
                title={topPinned ? 'Unpin from top' : 'Pin to top'}
                onClick={(e) => {
                  e.stopPropagation();
                  onTopPin(!topPinned);
                }}
              >
                {topPinned ? '📍' : '📌'}
              </span>
            ) : null}
            {onDelete ? (
              <span
                className="contact-pin delete"
                role="button"
                title="Delete chat and all its messages"
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete();
                }}
              >
                🗑
              </span>
            ) : null}
          </span>
          {ts ? <span className="contact-time">{formatTime(ts)}</span> : null}
        </div>
        <div className="contact-row-bottom">
          <span className={`contact-preview${subtitleTyping ? ' typing' : ''}`} dir="auto">{subtitle}</span>
          {tags && tags.length > 0 && (
            <span className="tag-chip-row">
              {tags.map((t) => (
                <span key={t.id} className="tag-mini" style={{ borderColor: t.color, color: t.color }}>
                  {t.name}
                </span>
              ))}
            </span>
          )}
          {unread > 0 ? <span className="unread-badge">{unread}</span> : null}
        </div>
      </div>
    </button>
  );
}
