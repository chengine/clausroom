/**
 * Accounts and shareable room links (docs/API-CONTRACT.md §1a).
 *
 * GET    /api/auth/config            — which sign-in methods this server offers (no auth).
 * POST   /api/auth/<github|google>/start    — begin sign-in there (no auth).
 * GET    /api/auth/<github|google>/callback — finish it; redirects to /join#s=<session>.
 * POST   /api/auth/email/start       — email a sign-in link (no auth; a guest's session keeps their rooms).
 * POST   /api/auth/email/finish      — exchange the link's token for a session.
 * POST   /api/invites/preview        — what a room link leads to (no auth).
 * POST   /api/invites/guest          — join with a link and a name, without an account.
 * PATCH  /api/me                     — change the caller's name.
 * GET/PUT /api/rooms/:id/notifications — emails about this room.
 * POST   /api/auth/logout            — revoke the calling session.
 * DELETE /api/me                     — delete the calling account.
 * POST   /api/rooms/:id/invites      — mint a shareable room link (owner only).
 * DELETE /api/rooms/:id/invites      — turn off every link for the room (owner only).
 * POST   /api/invites/accept         — join a room as the calling account.
 * DELETE /api/rooms/:id              — delete a room and everything in it (owner only).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  DEFAULTS,
  EmailSignInRequestSchema,
  GuestJoinRequestSchema,
  RoomInviteRequestSchema,
  StartSignInRequestSchema,
  UpdateMeRequestSchema,
  genId,
  newRoomInviteToken,
  newSessionToken,
  sha256Hex,
} from '@clausroom/protocol';
import { getAuth, getRoomCtx, resolveApiToken, roomGuard } from '../auth.js';
import {
  nowIso,
  toParticipant,
  toRoom,
  toUser,
  type RoomInviteRow,
  type Store,
  type UserRow,
} from '../db.js';
import type { GithubConfig, GoogleConfig, ServerConfig } from '../env.js';
import { HttpError, conflict, forbidden, notFound } from '../errors.js';
import { sendMail } from '../mail.js';
import { FailedLoginLimiter } from '../policy.js';
import type { WsHub } from '../ws.js';
import { assertRoomHasSpace } from '../plans.js';
import { cancelSubscriptions } from './billing.js';
import { h, parse } from './util.js';

const FLOW_COOKIE = 'clausroom_signin';
const FLOW_TTL_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const PROVIDER_TIMEOUT_MS = 10_000;

/** Kept in an HttpOnly cookie between start and callback, tying both to one browser. */
const FlowSchema = z.object({
  provider: z.string(),
  state: z.string(),
  verifier: z.string(),
  room_invite: z.string().optional(),
});

/** Reasons shown by the web UI; carried as /join#e=<reason>. */
type SignInError = 'cancelled' | 'failed' | 'not_invited';

class SignInFailure extends Error {
  constructor(readonly reason: SignInError) {
    super(reason);
  }
}

/** What a sign-in proved about a person. */
interface Profile {
  provider: 'github' | 'google' | 'email';
  id: string;
  displayName: string;
  /** Proven address for notifications, lowercase, or null. */
  email: string | null;
  /** True if `email` may also open an account first made another way. */
  linkByEmail: boolean;
  verifiedEmails: string[];
}

/** One "Continue with …" service. */
interface Provider {
  authorizeUrl: string;
  clientId: string;
  scope: string;
  fetchProfile: (code: string, verifier: string, redirectUri: string) => Promise<Profile>;
}

const AccessTokenSchema = z.object({ access_token: z.string().min(1) });
const GithubUserSchema = z.object({
  id: z.number().int(),
  login: z.string().min(1),
  name: z.string().nullish(),
});
const GithubEmailsSchema = z.array(
  z.object({ email: z.string().toLowerCase(), primary: z.boolean(), verified: z.boolean() }),
);
const GoogleUserSchema = z.object({
  sub: z.string().min(1),
  name: z.string().optional(),
  email: z.string().toLowerCase().optional(),
  email_verified: z.boolean().optional(),
  hd: z.string().optional(),
});

async function call(url: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

function githubProvider(github: GithubConfig): Provider {
  return {
    authorizeUrl: `${github.url}/login/oauth/authorize`,
    clientId: github.clientId,
    scope: 'read:user user:email',
    fetchProfile: async (code, verifier, redirectUri) => {
      // A bad code comes back as 200 with an `error` field, so the schema rejects it.
      const { access_token } = AccessTokenSchema.parse(
        await call(`${github.url}/login/oauth/access_token`, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({
            client_id: github.clientId,
            client_secret: github.clientSecret,
            code,
            code_verifier: verifier,
            redirect_uri: redirectUri,
          }),
        }),
      );
      const headers = {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${access_token}`,
        'user-agent': 'clausroom',
      };
      const user = GithubUserSchema.parse(await call(`${github.apiUrl}/user`, { headers }));
      const emails = GithubEmailsSchema.parse(
        await call(`${github.apiUrl}/user/emails`, { headers }),
      ).filter((e) => e.verified);
      return {
        provider: 'github',
        id: String(user.id),
        displayName: (user.name?.trim() || user.login).slice(0, 100),
        email: emails.find((e) => e.primary)?.email ?? null,
        linkByEmail: true,
        verifiedEmails: emails.map((e) => e.email),
      };
    },
  };
}

function googleProvider(google: GoogleConfig): Provider {
  return {
    authorizeUrl: google.authorizeUrl,
    clientId: google.clientId,
    scope: 'openid email profile',
    fetchProfile: async (code, verifier, redirectUri) => {
      const { access_token } = AccessTokenSchema.parse(
        await call(google.tokenUrl, {
          method: 'POST',
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: google.clientId,
            client_secret: google.clientSecret,
            code,
            code_verifier: verifier,
            redirect_uri: redirectUri,
          }),
        }),
      );
      const user = GoogleUserSchema.parse(
        await call(google.userInfoUrl, { headers: { authorization: `Bearer ${access_token}` } }),
      );
      const email = user.email_verified === true ? (user.email ?? null) : null;
      return {
        provider: 'google',
        id: user.sub,
        displayName: (user.name?.trim() || nameFromEmail(email ?? 'guest')).slice(0, 100),
        email,
        // Google vouches for who holds an address today only for its own mail. Another
        // provider's address was checked once, and may have a new holder since.
        linkByEmail: email !== null && (email.endsWith('@gmail.com') || user.hd !== undefined),
        verifiedEmails: email ? [email] : [],
      };
    },
  };
}

/** dana.lee@example.com is probably Dana Lee. */
function nameFromEmail(email: string): string {
  const words = (email.split('@')[0] ?? '').replace(/\+.*/, '').split(/[._\-\d]+/).filter(Boolean);
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ').slice(0, 100) || 'Guest';
}

function readFlow(req: Request): z.infer<typeof FlowSchema> | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=', 2);
    if (name !== FLOW_COOKIE || !value) continue;
    try {
      return FlowSchema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
    } catch {
      return null;
    }
  }
  return null;
}

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function mintSession(store: Store, userId: string): string {
  const token = newSessionToken();
  store.insertToken({
    id: genId('tok'),
    kind: 'session',
    token_hash: sha256Hex(token),
    user_id: userId,
    room_id: null,
    name: 'session',
    created_at: nowIso(),
    last_used_at: null,
    used_at: null,
    revoked_at: null,
  });
  return token;
}

/** The room link for a raw token, or undefined when unknown, off, expired, or used up. */
function liveInvite(store: Store, rawToken: string): RoomInviteRow | undefined {
  const row = store.getRoomInviteByHash(sha256Hex(rawToken));
  if (!row || row.revoked_at !== null || row.expires_at <= nowIso()) return undefined;
  return row.uses < row.max_uses ? row : undefined;
}

function removeRoomFiles(config: ServerConfig, roomIds: string[]): void {
  for (const id of roomIds) {
    try {
      fs.rmSync(path.join(config.artifactDir, id), { recursive: true, force: true });
    } catch (err) {
      console.error(`[clausroom] could not delete the files of room ${id}:`, err);
    }
  }
}

/** The account a proven identity belongs to, made now if it may be. Has no awaits, so runs whole. */
function accountFor(
  store: Store,
  config: ServerConfig,
  profile: Profile,
  roomInvite: string | undefined,
  guest?: UserRow,
): UserRow {
  const byEmail = profile.linkByEmail ? profile.email : null;
  const now = nowIso();
  return store.transaction(() => {
    let user =
      store.getUserByIdentity(profile.provider, profile.id) ??
      (byEmail ? store.getUserByIdentity('email', byEmail) : undefined);
    if (user && guest && guest.id !== user.id) store.mergeGuest(guest.id, user.id);
    if (!user && guest) {
      user = guest;
      store.clearGuest(guest.id);
      // Whoever asked for the link may not be who opened it, so only the new session stays.
      for (const t of store.listUserAuthTokens(guest.id)) store.revokeToken(t.id, now);
    }
    if (!user) {
      const allowed =
        config.signups === 'open' ||
        profile.verifiedEmails.some((e) => config.signupEmails.has(e)) ||
        (roomInvite !== undefined && liveInvite(store, roomInvite) !== undefined);
      if (!allowed) throw new SignInFailure('not_invited');
      user = {
        id: genId('user'),
        display_name: profile.displayName,
        email: profile.email,
        kind: 'human',
        is_admin: 0,
        owner_user_id: null,
        is_guest: 0,
        created_at: now,
      };
      store.insertUser(user);
    }
    store.insertIdentity(profile.provider, profile.id, user.id, now);
    if (byEmail) store.insertIdentity('email', byEmail, user.id, now);
    if (profile.email && profile.email !== user.email) store.setUserEmail(user.id, profile.email);
    return store.getUserById(user.id) ?? user;
  });
}

/** Routes that must work without a session. Mount before authMiddleware. */
export function signInRoutes(store: Store, hub: WsHub, config: ServerConfig): Router {
  const router = Router();
  const { publicBaseUrl, mail } = config;
  const providers = new Map<string, Provider>();
  if (config.github) providers.set('github', githubProvider(config.github));
  if (config.google) providers.set('google', googleProvider(config.google));

  router.get('/auth/config', (_req, res) => {
    res.status(200).json({
      github: config.github !== null,
      google: config.google !== null,
      email: mail !== null,
      signups: config.signups,
      site: config.site !== null,
      app_downloads: config.appDownloads,
    });
  });

  // --- room links, for people without an account -------------------------------

  const guestJoins = new FailedLoginLimiter(30, 3_600_000);
  const limit = (limiter: FailedLoginLimiter, key: string, message: string): void => {
    if (limiter.retryAfterSeconds(key) > 0) throw new HttpError(429, 'rate_limited', message);
  };

  const inviteRoom = (rawToken: string) => {
    const invite = liveInvite(store, rawToken);
    const room = invite ? store.getRoom(invite.room_id) : undefined;
    if (!invite || !room) {
      throw notFound('This invite link is no longer valid. Ask the room owner for a new one.');
    }
    return { invite, room };
  };

  router.post(
    '/invites/preview',
    h((req, res) => {
      const { room } = inviteRoom(parse(z.object({ room_invite: z.string() }), req.body).room_invite);
      const people = store.listParticipants(room.id).map(({ user }) => user);
      res.status(200).json({
        room_name: room.name,
        owner_name: people.find((u) => u.id === room.created_by)?.display_name ?? null,
        agent_names: people.filter((u) => u.kind === 'agent').map((u) => u.display_name),
      });
    }),
  );

  router.post(
    '/invites/guest',
    h((req, res) => {
      const body = parse(GuestJoinRequestSchema, req.body);
      const ip = req.ip ?? 'unknown';
      limit(guestJoins, ip, 'Too many people joined from your network. Try again later.');
      guestJoins.recordFailure(ip);
      const { invite, room } = inviteRoom(body.room_invite);
      const taken = store
        .listParticipants(room.id)
        .some(({ user }) => user.display_name.toLowerCase() === body.display_name.toLowerCase());
      if (taken) throw conflict('Someone in the room already has that name. Add your last name.');
      assertRoomHasSpace(store, config, room);
      const user: UserRow = {
        id: genId('user'),
        display_name: body.display_name,
        email: null,
        kind: 'human',
        is_admin: 0,
        owner_user_id: null,
        is_guest: 1,
        created_at: nowIso(),
      };
      const session = store.transaction(() => {
        store.insertUser(user);
        joinThrough(store, invite, user.id);
        return mintSession(store, user.id);
      });
      announceJoin(store, hub, room.id, user);
      res.status(201).json({ session_token: session, user: toUser(user), room: toRoom(room, config) });
    }),
  );

  if (!publicBaseUrl) return router;

  // --- emailed links -------------------------------------------------------------

  if (mail) {
    const byIp = new FailedLoginLimiter(20, 3_600_000);
    const byAddress = new FailedLoginLimiter(5, 3_600_000);

    router.post(
      '/auth/email/start',
      h(async (req, res) => {
        const body = parse(EmailSignInRequestSchema, req.body);
        const ip = req.ip ?? 'unknown';
        const message = 'Too many sign-in emails. Use the newest one, or try again in an hour.';
        limit(byIp, ip, message);
        limit(byAddress, body.email, message);
        byIp.recordFailure(ip);
        byAddress.recordFailure(body.email);

        // A guest who gives an address keeps their rooms and messages.
        const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        const auth = resolveApiToken(store, bearer, config.sessionTtlDays);
        const guest = auth && auth !== 'expired' && auth.user.is_guest === 1 ? auth.user : null;

        const token = randomBytes(32).toString('base64url');
        store.insertEmailLink({
          token_hash: sha256Hex(token),
          email: body.email,
          room_invite: body.room_invite ?? null,
          user_id: guest?.id ?? null,
          expires_at: new Date(Date.now() + DEFAULTS.EMAIL_LINK_TTL_MINUTES * 60_000).toISOString(),
        });
        try {
          await sendMail(mail, {
            to: body.email,
            subject: 'Your sign-in link for clausroom',
            text: [
              'Open this link to sign in to clausroom:',
              `${publicBaseUrl}/join#m=${token}`,
              '',
              `It works once, for ${DEFAULTS.EMAIL_LINK_TTL_MINUTES} minutes. If you did not ask for it, ignore this email.`,
            ].join('\n'),
          });
        } catch (err) {
          console.error('[clausroom] could not send a sign-in link:', err instanceof Error ? err.message : err);
          throw new HttpError(502, 'validation', 'The email could not be sent. Try again in a minute.');
        }
        res.status(200).json({ ok: true });
      }),
    );

    router.post(
      '/auth/email/finish',
      h((req, res) => {
        const { token } = parse(z.object({ token: z.string().min(1) }), req.body);
        const link = store.takeEmailLink(sha256Hex(token));
        if (!link) throw notFound('This sign-in link was already used or is too old. Ask for a new one.');
        const asked = link.user_id ? store.getUserById(link.user_id) : undefined;
        const guest = asked?.is_guest === 1 ? asked : undefined;
        const rooms = guest ? store.listRoomsForUser(guest.id).map(({ room }) => room.id) : [];
        let user: UserRow;
        try {
          user = accountFor(
            store,
            config,
            {
              provider: 'email',
              id: link.email,
              displayName: nameFromEmail(link.email),
              email: link.email,
              linkByEmail: true,
              verifiedEmails: [link.email],
            },
            link.room_invite ?? undefined,
            guest,
          );
        } catch (err) {
          if (!(err instanceof SignInFailure)) throw err;
          throw forbidden('Clausroom is invite-only for now. Ask someone in a room to send you its link.');
        }
        if (guest) hub.disconnectUser(guest.id, null, 4001, 'signed in');
        for (const roomId of rooms) {
          if (guest && guest.id !== user.id) {
            hub.broadcast(roomId, { type: 'participant_removed', user_id: guest.id });
          }
          announceJoin(store, hub, roomId, user);
        }
        res.status(200).json({
          session_token: mintSession(store, user.id),
          user: toUser(user),
          room_invite: link.room_invite,
        });
      }),
    );
  }

  // --- GitHub and Google -----------------------------------------------------------

  const cookie = {
    httpOnly: true,
    sameSite: 'lax',
    secure: publicBaseUrl.startsWith('https:'),
    path: '/api/auth',
  } as const;
  const redirectUri = (name: string) => `${publicBaseUrl}/api/auth/${name}/callback`;

  for (const [name, provider] of providers) {
    router.post(
      `/auth/${name}/start`,
      h((req, res) => {
        const body = parse(StartSignInRequestSchema, req.body);
        const state = randomBytes(32).toString('base64url');
        const verifier = randomBytes(32).toString('base64url');
        const flow = { provider: name, state, verifier, room_invite: body.room_invite };
        res.cookie(FLOW_COOKIE, Buffer.from(JSON.stringify(flow)).toString('base64url'), {
          ...cookie,
          maxAge: FLOW_TTL_MS,
        });
        const params = new URLSearchParams({
          response_type: 'code',
          client_id: provider.clientId,
          redirect_uri: redirectUri(name),
          scope: provider.scope,
          state,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
        });
        res.status(200).json({ url: `${provider.authorizeUrl}?${params.toString()}` });
      }),
    );

    const finish = async (req: Request): Promise<{ session: string; invite?: string }> => {
      const flow = readFlow(req);
      const { state, code, error } = req.query;
      if (!flow || flow.provider !== name || typeof state !== 'string' || !sameString(state, flow.state)) {
        throw new SignInFailure('failed');
      }
      if (error === 'access_denied') throw new SignInFailure('cancelled');
      if (typeof code !== 'string') throw new SignInFailure('failed');
      const profile = await provider.fetchProfile(code, flow.verifier, redirectUri(name));
      const user = accountFor(store, config, profile, flow.room_invite);
      return { session: mintSession(store, user.id), invite: flow.room_invite };
    };

    router.get(`/auth/${name}/callback`, async (req: Request, res: Response) => {
      // Credentials travel in the fragment, like every other /join link.
      const fragment = new URLSearchParams();
      try {
        const { session, invite } = await finish(req);
        fragment.set('s', session);
        if (invite) fragment.set('r', invite);
      } catch (err) {
        const reason = err instanceof SignInFailure ? err.reason : 'failed';
        if (!(err instanceof SignInFailure)) {
          console.error(`[clausroom] ${name} sign-in failed:`, err instanceof Error ? err.message : err);
        }
        fragment.set('e', reason);
      }
      res.clearCookie(FLOW_COOKIE, cookie);
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(303, `${publicBaseUrl}/join#${fragment.toString()}`);
    });
  }

  return router;
}

function joinThrough(store: Store, invite: RoomInviteRow, userId: string): void {
  store.insertParticipant({
    room_id: invite.room_id,
    user_id: userId,
    role: invite.role,
    can_send: invite.role === 'observer' ? 0 : 1,
    can_upload: invite.role === 'observer' ? 0 : 1,
    paused: 0,
  });
  store.countRoomInviteUse(invite.id);
}

/** Show a person, and any agents of theirs, to everyone in the room. */
function announceJoin(store: Store, hub: WsHub, roomId: string, person: UserRow): void {
  for (const { participant, user } of store.listParticipants(roomId)) {
    if (user.id !== person.id && user.owner_user_id !== person.id) continue;
    hub.broadcast(roomId, { type: 'participant_updated', participant: toParticipant(participant, user) });
  }
}

export function accountRoutes(store: Store, hub: WsHub, config: ServerConfig): Router {
  const router = Router();

  /** The calling human; bridge tokens are refused. */
  const human = (req: Request): UserRow => {
    const auth = getAuth(req);
    if (auth.tokenKind !== 'session' || auth.user.kind !== 'human') {
      throw forbidden('Only a signed-in person can do this.');
    }
    return auth.user;
  };
  const requireOwner = (req: Request): string => {
    human(req);
    const { room, participant } = getRoomCtx(req);
    if (participant.role !== 'owner') throw forbidden('Only the room owner can do this.');
    return room.id;
  };

  router.post(
    '/auth/logout',
    h(async (req, res) => {
      human(req);
      const { tokenRow } = getAuth(req);
      store.revokeToken(tokenRow.id, nowIso());
      hub.disconnectToken(tokenRow.id, 4001, 'signed out');
      res.status(200).json({ ok: true });
    }),
  );

  router.patch(
    '/me',
    h(async (req, res) => {
      const user = human(req);
      const { display_name } = parse(UpdateMeRequestSchema, req.body);
      store.setDisplayName(user.id, display_name);
      const updated = { ...user, display_name };
      for (const { room } of store.listRoomsForUser(user.id)) announceJoin(store, hub, room.id, updated);
      res.status(200).json({ user: toUser(updated) });
    }),
  );

  router.get(
    '/rooms/:id/notifications',
    roomGuard(store),
    h(async (req, res) => {
      const user = human(req);
      res.status(200).json({
        available: config.mail !== null,
        address: user.email,
        on: store.getMailSetting(getRoomCtx(req).room.id, user.id),
      });
    }),
  );

  router.put(
    '/rooms/:id/notifications',
    roomGuard(store),
    h(async (req, res) => {
      const user = human(req);
      const { on } = parse(z.object({ on: z.boolean() }), req.body);
      store.setMailSetting(getRoomCtx(req).room.id, user.id, on);
      res.status(200).json({ on });
    }),
  );

  router.delete(
    '/me',
    h(async (req, res) => {
      const user = human(req);
      if (user.is_admin === 1) {
        throw conflict('The server admin account cannot be deleted here.');
      }
      await cancelSubscriptions(store, config, user.id);
      const now = nowIso();
      const rooms = store.listRoomsForUser(user.id);
      const owned = rooms.filter((r) => r.role === 'owner').map((r) => r.room.id);
      const joined = rooms.filter((r) => r.role !== 'owner').map((r) => r.room.id);
      const removed: Array<{ roomId: string; userId: string }> = [];
      store.transaction(() => {
        for (const id of owned) store.deleteRoom(id);
        for (const roomId of joined) {
          for (const { user: member } of store.listParticipants(roomId)) {
            if (member.id !== user.id && member.owner_user_id !== user.id) continue;
            store.removeParticipant(roomId, member.id);
            if (member.kind === 'agent') store.revokeBridgeTokens(member.id, roomId, now);
            removed.push({ roomId, userId: member.id });
          }
        }
        store.anonymizeAccount(user.id);
      });
      for (const id of owned) hub.disconnectRoom(id, 4004, 'room deleted');
      hub.disconnectUser(user.id, null, 4001, 'account deleted');
      for (const { roomId, userId } of removed) {
        hub.disconnectUser(userId, roomId, 4003, 'removed from this room');
        hub.broadcast(roomId, { type: 'participant_removed', user_id: userId });
      }
      removeRoomFiles(config, owned);
      res.status(200).json({ ok: true });
    }),
  );

  router.delete(
    '/rooms/:id',
    roomGuard(store),
    h(async (req, res) => {
      const roomId = requireOwner(req);
      store.transaction(() => store.deleteRoom(roomId));
      hub.disconnectRoom(roomId, 4004, 'room deleted');
      removeRoomFiles(config, [roomId]);
      res.status(200).json({ ok: true });
    }),
  );

  router.post(
    '/rooms/:id/invites',
    roomGuard(store),
    h(async (req, res) => {
      const roomId = requireOwner(req);
      const body = parse(RoomInviteRequestSchema, req.body);
      const token = newRoomInviteToken();
      const now = nowIso();
      const row: RoomInviteRow = {
        id: genId('tok'),
        room_id: roomId,
        token_hash: sha256Hex(token),
        role: body.role,
        created_by: getAuth(req).user.id,
        created_at: now,
        expires_at: new Date(Date.parse(now) + DEFAULTS.ROOM_INVITE_TTL_DAYS * DAY_MS).toISOString(),
        max_uses: DEFAULTS.ROOM_INVITE_MAX_USES,
        uses: 0,
        revoked_at: null,
      };
      store.insertRoomInvite(row);
      res.status(201).json({ room_invite: token, expires_at: row.expires_at, max_uses: row.max_uses });
    }),
  );

  router.delete(
    '/rooms/:id/invites',
    roomGuard(store),
    h(async (req, res) => {
      store.revokeRoomInvites(requireOwner(req), nowIso());
      res.status(200).json({ ok: true });
    }),
  );

  router.post(
    '/invites/accept',
    h(async (req, res) => {
      const user = human(req);
      const body = parse(z.object({ room_invite: z.string().min(1) }), req.body);
      const invite = liveInvite(store, body.room_invite);
      const room = invite ? store.getRoom(invite.room_id) : undefined;
      if (!invite || !room) {
        throw notFound('This invite link is no longer valid. Ask the room owner for a new one.');
      }
      if (!store.getParticipant(room.id, user.id)) {
        assertRoomHasSpace(store, config, room);
        store.transaction(() => joinThrough(store, invite, user.id));
        announceJoin(store, hub, room.id, user);
      }
      res.status(200).json({ room: toRoom(room, config) });
    }),
  );

  return router;
}

