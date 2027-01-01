import { useEffect, useRef, useState, type FormEvent } from 'react';
import { TOKEN_PREFIXES, type User } from '@clausroom/protocol';
import * as api from '../api.js';
import { getSessionToken, setSessionToken } from '../storage.js';
import type { RoomMembership } from '../api.js';
import { SignInOptions } from './SignInOptions.js';
import { SignInScreen } from './SignInScreen.js';
import { Wordmark } from './Wordmark.js';

interface JoinViewProps {
  /**
   * Credential accepted and the landing room resolved. `landingRoomId` is the
   * caller's most-recently created room, or null when they belong to none (route
   * to the rooms home).
   */
  onJoined: (sessionToken: string, user: User, landingRoomId: string | null) => void;
  /** Give up on the link and drop to the manual token-paste sign-in screen. */
  onFallback: () => void;
}

/** Most-recently created room (GET /api/me returns rooms ascending by created_at). */
function landingRoom(rooms: RoomMembership[]): string | null {
  const last = rooms[rooms.length - 1];
  return last ? last.room.id : null;
}

/**
 * /join route (docs/API-CONTRACT.md §1 "Web join links"). Reads its credential
 * from location.hash — never the query string — exchanges/stores it, strips the
 * fragment immediately, then routes into the caller's room. Two fragment shapes:
 * `#i=<arit_ invite>` (exchanged for a session at POST /api/auth/login) and
 * `#s=<arst_ session>` (stored directly; the first authenticated request
 * validates it). If both keys are present, `s` wins. `#r=<arrl_ room link>` joins
 * a room: at once when signed in, else with a name or by signing in. `#m=<token>`
 * comes from a sign-in email and waits for a button press, because mail scanners
 * open links too. `#e=` reports a failed sign-in.
 */
const SIGN_IN_ERRORS: Record<string, string> = {
  cancelled: 'You cancelled the sign-in.',
  not_invited:
    'Clausroom is invite-only for now. Ask someone in a room to send you its link, then open that link to sign up.',
};

export function JoinView({ onJoined, onFallback }: JoinViewProps) {
  const [error, setError] = useState<string | null>(null);
  /** A room link whose reader has no account here yet. */
  const [invitation, setInvitation] = useState<{ link: string; preview: api.InvitePreview } | null>(null);
  /** The token of an emailed sign-in link. */
  const [mailToken, setMailToken] = useState<string | null>(null);

  // StrictMode invokes effects twice in dev; without this guard a single-use
  // invite would be spent on the first run and rejected on the second.
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    // Read the fragment, then strip it from the URL *before* any await so the
    // bearer token never lingers in the address bar, history, or a later Referer.
    const rawHash = window.location.hash.replace(/^#/, '');
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch {
      // history unavailable (rare): the flow still works, the hash just stays.
    }

    const params = new URLSearchParams(rawHash);
    const invite = params.get('i')?.trim() ?? '';
    const session = params.get('s')?.trim() ?? '';
    const link = params.get('r')?.trim() ?? '';
    const failure = params.get('e');
    const mail = params.get('m');

    void (async () => {
      try {
        if (failure) {
          setError(SIGN_IN_ERRORS[failure] ?? 'Signing in did not work. Please try again.');
          return;
        }

        if (mail) {
          setMailToken(mail);
          return;
        }

        // `s` wins when both are present.
        if (session) {
          if (!session.startsWith(TOKEN_PREFIXES.session)) {
            setError(
              'This sign-in link looks malformed (its token is not a session token). Ask the room owner to resend it, or sign in with your token below.',
            );
            return;
          }
          // No dedicated auth call — GET /api/me is the first authenticated
          // request and validates the session token for us.
          const result = await api.me(session);
          setSessionToken(session);
          if (link) {
            const room = await api.acceptRoomInvite(session, link);
            onJoined(session, result.user, room.id);
            return;
          }
          // Signing in shows your rooms; a host's magic link has just one.
          onJoined(session, result.user, result.rooms.length === 1 ? landingRoom(result.rooms) : null);
          return;
        }

        if (invite) {
          if (!invite.startsWith(TOKEN_PREFIXES.invite)) {
            setError(
              'This join link looks malformed (its token is not an invite). Ask the room owner to resend it, or sign in with your token below.',
            );
            return;
          }
          const loginResult = await api.login(invite);
          setSessionToken(loginResult.session_token);
          // Resolve the landing room; if this follow-up read hiccups, still route
          // in (to the rooms home) — the session token is already valid.
          try {
            const meResult = await api.me(loginResult.session_token);
            onJoined(loginResult.session_token, meResult.user, landingRoom(meResult.rooms));
          } catch {
            onJoined(loginResult.session_token, loginResult.user, null);
          }
          return;
        }

        if (link) {
          const stored = getSessionToken();
          if (stored) {
            try {
              const { user } = await api.me(stored);
              const room = await api.acceptRoomInvite(stored, link);
              onJoined(stored, user, room.id);
              return;
            } catch (err) {
              if (!api.isUnauthorized(err)) throw err;
              setSessionToken(null);
            }
          }
          setInvitation({ link, preview: await api.previewInvite(link) });
          return;
        }

        // No credential in the link. If this browser already has a session,
        // treat /join as a plain entry point rather than an error.
        const stored = getSessionToken();
        if (stored) {
          const result = await api.me(stored);
          onJoined(stored, result.user, landingRoom(result.rooms));
          return;
        }

        setError(
          'This join link is missing its invite or session token. Ask the room owner to resend the link, or sign in with your token below.',
        );
      } catch (err) {
        if (api.isUnauthorized(err)) {
          setError(
            invite
              ? 'This invite link was not accepted — it may have already been used or been revoked. Ask the room owner for a fresh link.'
              : 'This sign-in link was not accepted — it may have expired or been revoked. Ask the room owner for a fresh link.',
          );
        } else {
          setError(api.errorText(err));
        }
      }
    })();
    // Run exactly once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (invitation) return <Invitation {...invitation} onJoined={onJoined} />;
  if (mailToken && !error) {
    return <FinishEmailSignIn token={mailToken} onJoined={onJoined} onError={setError} />;
  }

  if (!error) {
    return (
      <div className="boot-screen">
        <Wordmark size="lg" />
        <div className="spinner" />
        <p className="login-footnote">Signing you in…</p>
      </div>
    );
  }

  return (
    <SignInScreen title="That link didn’t work.">
      <div className="form-error" role="alert">
        {error}
      </div>
      <button type="button" className="btn btn--primary btn--lg" onClick={onFallback}>
        Go to the sign-in screen
      </button>
    </SignInScreen>
  );
}

/** What someone without an account sees when they open a room's link. */
function Invitation({
  link,
  preview,
  onJoined,
}: {
  link: string;
  preview: api.InvitePreview;
  onJoined: JoinViewProps['onJoined'];
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [config, setConfig] = useState<api.AuthConfig | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  useEffect(() => {
    void api.authConfig().then(setConfig, () => undefined);
  }, []);

  async function join(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { session_token, user, room } = await api.joinAsGuest(link, name.trim());
      setSessionToken(session_token);
      onJoined(session_token, user, room.id);
    } catch (err) {
      setError(api.errorText(err));
      setBusy(false);
    }
  }

  const agent = preview.agentNames.length === 1 ? preview.agentNames[0] : null;
  const accounts = config && (config.google || config.github || config.email);
  return (
    <SignInScreen
      title={`${preview.ownerName ?? 'Someone'} invited you to ${preview.roomName}`}
      footnote="Everyone in the room can read what you write there."
    >
      <p className="login-card__tag">
        Ask a question{agent ? ` and ${agent} answers` : ''}. No setup needed.
      </p>
      {signingIn && config ? (
        <SignInOptions config={config} roomInvite={link} />
      ) : (
        <form className="login-form" onSubmit={(e) => void join(e)}>
          <label className="field">
            <span className="field__label">Your name</span>
            <input
              className="input"
              type="text"
              autoComplete="name"
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </label>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button className="btn btn--primary btn--lg" type="submit" disabled={busy || !name.trim()}>
            {busy ? 'Joining…' : 'Join the room'}
          </button>
        </form>
      )}
      {accounts && (
        <button type="button" className="link-btn" onClick={() => setSigningIn(!signingIn)}>
          {signingIn ? 'Join with just a name' : 'I have an account'}
        </button>
      )}
    </SignInScreen>
  );
}

function FinishEmailSignIn({
  token,
  onJoined,
  onError,
}: {
  token: string;
  onJoined: JoinViewProps['onJoined'];
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function finish() {
    setBusy(true);
    try {
      const { session_token, user, room_invite } = await api.finishEmailSignIn(token);
      setSessionToken(session_token);
      const joined = room_invite ? await api.acceptRoomInvite(session_token, room_invite) : null;
      const { rooms } = await api.me(session_token);
      onJoined(session_token, user, joined?.id ?? (rooms.length === 1 ? landingRoom(rooms) : null));
    } catch (err) {
      onError(api.errorText(err));
    }
  }

  return (
    <SignInScreen title="You’re almost in.">
      <p className="login-card__tag">One press and you are signed in.</p>
      <button type="button" className="btn btn--primary btn--lg" disabled={busy} onClick={() => void finish()}>
        {busy ? 'Signing you in…' : 'Open clausroom'}
      </button>
    </SignInScreen>
  );
}
