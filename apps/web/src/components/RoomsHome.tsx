import { useEffect, useState, type FormEvent } from 'react';
import type { Room, User } from '@clausroom/protocol';
import * as api from '../api.js';
import { fmtDate } from '../format.js';
import { ArrowLeftIcon, PlusIcon } from './icons.js';
import { PlanPanel } from './PlanPanel.js';
import { ThemeToggle } from './ThemeToggle.js';
import { Wordmark } from './Wordmark.js';

interface RoomsHomeProps {
  token: string;
  me: User;
  onEnterRoom: (room: Room) => void;
  onLogout: () => void;
  onUnauthorized: (err?: unknown) => void;
}

export function RoomsHome({ token, me, onEnterRoom, onLogout, onUnauthorized }: RoomsHomeProps) {
  const [rooms, setRooms] = useState<api.RoomMembership[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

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
      const room = await api.createRoom(token, name);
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
          <span className="user-chip" title={me.id}>
            {me.display_name}
            {me.is_admin && <span className="user-chip__badge">admin</span>}
          </span>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onLogout}>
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
            <p>Name one below, then invite someone and connect your agent.</p>
          </div>
        )}

        {rooms !== null && rooms.length > 0 && (
          <ul className="room-list">
            {rooms.map(({ room, my_role }) => (
              <li key={room.id}>
                <button type="button" className="room-tile" onClick={() => onEnterRoom(room)}>
                  <span className="room-tile__name">{room.name}</span>
                  <span className="room-tile__meta">
                    <span className={`role-badge role-badge--${my_role}`}>{my_role}</span>
                    {room.agents_paused && <span className="pill pill--warn">agents paused</span>}
                    <span className="room-tile__date">since {fmtDate(room.created_at)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        <form className="create-room" onSubmit={createRoom}>
          <label className="create-room__label" htmlFor="new-room">Start a room</label>
          <div className="create-room__row">
            <input
              id="new-room"
              className="input"
              type="text"
              placeholder="Checkout API migration"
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
