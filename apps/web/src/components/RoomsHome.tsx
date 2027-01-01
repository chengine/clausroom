import { useEffect, useState, type FormEvent } from 'react';
import type { Room, User } from '@clausroom/protocol';
import * as api from '../api.js';
import { preview, timeAgo } from '../format.js';
import { ArrowLeftIcon, PlusIcon } from './icons.js';
import { PlanPanel } from './PlanPanel.js';
import { EmailLinkForm } from './SignInOptions.js';
import { ThemeToggle } from './ThemeToggle.js';
import { Wordmark } from './Wordmark.js';

/** Starting points. The first one turns "Check with me first" on for its agents. */
const KINDS = [
  {
    title: 'Answer a client’s questions',
    text: 'They ask, your agent writes the answer, and you check it before they see it.',
    example: 'Bloom Bakery website',
    checkFirst: true,
  },
  {
    title: 'Solve something together',
    text: 'You and a colleague each bring an agent, and they answer right away.',
    example: 'Checkout bug',
    checkFirst: false,
  },
] as const;

interface RoomsHomeProps {
  token: string;
  me: User;
  onRenamed: (me: User) => void;
  onEnterRoom: (room: Room) => void;
  onLogout: () => void;
  onUnauthorized: (err?: unknown) => void;
}

export function RoomsHome({ token, me, onRenamed, onEnterRoom, onLogout, onUnauthorized }: RoomsHomeProps) {
  const [rooms, setRooms] = useState<api.RoomMembership[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [kind, setKind] = useState<(typeof KINDS)[number]>(KINDS[0]);
  const [config, setConfig] = useState<api.AuthConfig | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);

  // What waits for me first, then the latest activity.
  const sorted = [...(rooms ?? [])].sort(
    (a, b) =>
      Number(b.waiting > 0) - Number(a.waiting > 0) ||
      (b.last?.at ?? b.room.created_at).localeCompare(a.last?.at ?? a.room.created_at),
  );

  useEffect(() => {
    void api.authConfig().then(setConfig, () => undefined);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .me(token)
      .then((result) => {
        if (!cancelled) setRooms(result.rooms);
      })
      .catch((err) => {
        if (cancelled) return;
        if (api.isUnauthorized(err)) onUnauthorized(err);
        else setError(api.errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, [token, onUnauthorized]);

  async function rename() {
    const name = window.prompt('Your name, as others see it:', me.display_name)?.trim();
    if (!name || name === me.display_name) return;
    try {
      onRenamed(await api.renameMe(token, name));
    } catch (err) {
      setError(api.errorText(err));
    }
  }

  function signOut() {
    const warning =
      'You joined as a guest, without an email. If you sign out, you need a new invite link to get back. Sign out?';
    if (!me.guest || window.confirm(warning)) onLogout();
  }

  async function removeAccount() {
    if (
      !window.confirm(
        'Delete your account? Rooms you own are deleted for everyone in them. Messages you posted in other rooms stay, without your name. Any subscription is cancelled right away. This cannot be undone.',
      )
    ) {
      return;
    }
    try {
      await api.deleteAccount(token);
      onLogout();
    } catch (err) {
      if (api.isUnauthorized(err)) onUnauthorized(err);
      else setError(api.errorText(err));
    }
  }

  async function createRoom(event: FormEvent) {
    event.preventDefault();
    const name = newName.trim();
    if (!name || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const room = await api.createRoom(token, name, kind.checkFirst);
      setNewName('');
      onEnterRoom(room);
    } catch (err) {
      if (api.isUnauthorized(err)) onUnauthorized(err);
      else setCreateError(api.errorText(err));
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="home-screen">
      <header className="topbar">
        <Wordmark />
        <div className="topbar__right">
          <ThemeToggle />
          <button type="button" className="user-chip" title="Change your name" onClick={() => void rename()}>
            {me.display_name}
            {me.is_admin && <span className="user-chip__badge">admin</span>}
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={signOut}>
            <ArrowLeftIcon size={14} /> Sign out
          </button>
        </div>
      </header>

      <main className="home-main">
        <div className="home-head">
          <h1 className="home-title">Your rooms</h1>
        </div>

        {error && <div className="form-error" role="alert">{error}</div>}

        {rooms === null && !error && (
          <div className="empty-state">
            <div className="spinner" />
            <p>Loading rooms…</p>
          </div>
        )}

        {rooms !== null && rooms.length === 0 && (
          <div className="empty-state">
            <img src="/claus.png" width={96} height={96} alt="" />
            <p className="empty-state__title">No rooms yet</p>
            <p>Start one below, connect your agent, then send someone the link.</p>
          </div>
        )}

        {rooms !== null && rooms.length > 0 && (
          <ul className="room-list">
            {sorted.map(({ room, last, unread, waiting }) => (
              <li key={room.id}>
                <button type="button" className="room-tile" onClick={() => onEnterRoom(room)}>
                  <span className="room-tile__head">
                    <span className="room-tile__name">{room.name}</span>
                    {waiting > 0 ? (
                      <span className="pill pill--you">Needs your answer</span>
                    ) : (
                      unread > 0 && <span className="count-badge">{unread >= 50 ? '50+' : unread} new</span>
                    )}
                  </span>
                  <span className="room-tile__last">
                    {last ? `${last.sender}: ${preview(last.text)}` : 'Nothing said yet'}
                  </span>
                  <span className="room-tile__meta">{timeAgo(last?.at ?? room.created_at)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {me.guest ? (
          <div className="create-room">
            {config?.email ? (
              <EmailLinkForm
                label="Add your email to keep these rooms and start your own"
                button="Email me a link"
                token={token}
                sent="Open the link in the email to finish."
              />
            ) : (
              <p className="sidebar__hint">You joined as a guest, so your rooms stay in this browser.</p>
            )}
          </div>
        ) : (
          <form className="create-room" onSubmit={createRoom}>
            <h2 className="create-room__label">Start a room</h2>
            <div className="start-kinds" role="radiogroup" aria-label="What is it for?">
              {KINDS.map((k) => (
                <label key={k.title} className="start-kind">
                  <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} />
                  <span>
                    <strong>{k.title}</strong>
                    <span className="start-kind__text">{k.text}</span>
                  </span>
                </label>
              ))}
            </div>
            <div className="create-room__row">
              <input
                className="input"
                type="text"
                aria-label="Name of the room"
                placeholder={kind.example}
                value={newName}
                maxLength={200}
                onChange={(e) => setNewName(e.target.value)}
              />
              <button
                className="btn btn--primary"
                type="submit"
                disabled={creating || newName.trim().length === 0}
              >
                <PlusIcon size={15} /> {creating ? 'Creating…' : 'Create'}
              </button>
            </div>
            {createError && <div className="form-error" role="alert">{createError}</div>}
          </form>
        )}

        <PlanPanel token={token} />

        {!me.is_admin && (
          <button type="button" className="link-btn" onClick={() => void removeAccount()}>
            Delete my account
          </button>
        )}
      </main>
    </div>
  );
}
