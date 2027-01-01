/**
 * Accounts and shareable room links (docs/API-CONTRACT.md §1a).
 *
 * GET    /api/auth/config            — which sign-in methods this server offers (no auth).
 * POST   /api/auth/github/start      — begin GitHub sign-in (no auth).
 * GET    /api/auth/github/callback   — finish it; redirects to /join#s=<session>.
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
  RoomInviteRequestSchema,
  StartSignInRequestSchema,
  genId,
  newRoomInviteToken,
  newSessionToken,
  sha256Hex,
} from '@clausroom/protocol';
import { getAuth, getRoomCtx, roomGuard } from '../auth.js';
import {
  nowIso,
  toParticipant,
  toRoom,
  type RoomInviteRow,
  type Store,
  type UserRow,
} from '../db.js';
import type { GithubConfig, ServerConfig } from '../env.js';
import { conflict, forbidden, notFound } from '../errors.js';
import type { WsHub } from '../ws.js';
import { assertRoomHasSpace } from '../plans.js';
import { cancelSubscriptions } from './billing.js';
import { h, parse } from './util.js';

const FLOW_COOKIE = 'clausroom_signin';
const FLOW_TTL_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const GITHUB_TIMEOUT_MS = 10_000;

/** Kept in an HttpOnly cookie between start and callback, tying both to one browser. */
const FlowSchema = z.object({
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

const GithubTokenSchema = z.object({ access_token: z.string().min(1) });
const GithubUserSchema = z.object({
  id: z.number().int(),
  login: z.string().min(1),
  name: z.string().nullish(),
});
const GithubEmailsSchema = z.array(
  z.object({ email: z.string(), primary: z.boolean(), verified: z.boolean() }),
);

interface GithubProfile {
  id: string;
  displayName: string;
  /** Primary verified address, or null. */
  email: string | null;
  verifiedEmails: string[];
}

async function fetchGithubProfile(
  github: GithubConfig,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<GithubProfile> {
  const call = async (url: string, init: RequestInit): Promise<unknown> => {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${new URL(url).pathname}`);
    return res.json();
  };
  // A bad code comes back as 200 with an `error` field, so the schema rejects it.
  const { access_token } = GithubTokenSchema.parse(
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
    id: String(user.id),
    displayName: (user.name?.trim() || user.login).slice(0, 100),
    email: emails.find((e) => e.primary)?.email ?? null,
    verifiedEmails: emails.map((e) => e.email.toLowerCase()),
  };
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

/** Routes that must work without a session. Mount before authMiddleware. */
export function signInRoutes(store: Store, config: ServerConfig): Router {
  const router = Router();
  const { github, publicBaseUrl } = config;

  router.get('/auth/config', (_req, res) => {
    res.status(200).json({
      github: github !== null,
      signups: config.signups,
      site: config.site !== null,
      app_downloads: config.appDownloads,
    });
  });

  if (!github || !publicBaseUrl) return router;
  const redirectUri = `${publicBaseUrl}/api/auth/github/callback`;
  const cookie = {
    httpOnly: true,
    sameSite: 'lax',
    secure: publicBaseUrl.startsWith('https:'),
    path: '/api/auth/github',
  } as const;

  router.post(
    '/auth/github/start',
    h(async (req, res) => {
      const body = parse(StartSignInRequestSchema, req.body);
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const flow = { state, verifier, room_invite: body.room_invite };
      res.cookie(FLOW_COOKIE, Buffer.from(JSON.stringify(flow)).toString('base64url'), {
        ...cookie,
        maxAge: FLOW_TTL_MS,
      });
      const params = new URLSearchParams({
        client_id: github.clientId,
        redirect_uri: redirectUri,
        scope: 'read:user user:email',
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
      res.status(200).json({ url: `${github.url}/login/oauth/authorize?${params.toString()}` });
    }),
  );

  const finish = async (req: Request): Promise<{ session: string; invite?: string }> => {
    const flow = readFlow(req);
    const { state, code, error } = req.query;
    if (!flow || typeof state !== 'string' || !sameString(state, flow.state)) {
      throw new SignInFailure('failed');
    }
    if (error === 'access_denied') throw new SignInFailure('cancelled');
    if (typeof code !== 'string') throw new SignInFailure('failed');
    const profile = await fetchGithubProfile(github, code, flow.verifier, redirectUri);

    // No awaits from here on, so two callbacks cannot both create the account.
    let user = store.getUserByIdentity('github', profile.id);
    if (!user) {
      const allowed =
        config.signups === 'open' ||
        profile.verifiedEmails.some((e) => config.signupEmails.has(e)) ||
        (flow.room_invite !== undefined && liveInvite(store, flow.room_invite) !== undefined);
      if (!allowed) throw new SignInFailure('not_invited');
      const created: UserRow = {
        id: genId('user'),
        display_name: profile.displayName,
        email: profile.email,
        kind: 'human',
        is_admin: 0,
        owner_user_id: null,
        created_at: nowIso(),
      };
      store.transaction(() => {
        store.insertUser(created);
        store.insertIdentity('github', profile.id, created.id, created.created_at);
      });
      user = created;
    } else if (profile.email !== null && profile.email !== user.email) {
      store.setUserEmail(user.id, profile.email);
    }
    return { session: mintSession(store, user.id), invite: flow.room_invite };
  };

  router.get('/auth/github/callback', async (req: Request, res: Response) => {
    // Credentials travel in the fragment, like every other /join link.
    const fragment = new URLSearchParams();
    try {
      const { session, invite } = await finish(req);
      fragment.set('s', session);
      if (invite) fragment.set('r', invite);
    } catch (err) {
      const reason = err instanceof SignInFailure ? err.reason : 'failed';
      if (!(err instanceof SignInFailure)) {
        console.error('[clausroom] GitHub sign-in failed:', err instanceof Error ? err.message : err);
      }
      fragment.set('e', reason);
    }
    res.clearCookie(FLOW_COOKIE, cookie);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(303, `${publicBaseUrl}/join#${fragment.toString()}`);
  });

  return router;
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
        const participant = {
          room_id: room.id,
          user_id: user.id,
          role: invite.role,
          can_send: invite.role === 'observer' ? 0 : 1,
          can_upload: invite.role === 'observer' ? 0 : 1,
          paused: 0,
        };
        store.transaction(() => {
          store.insertParticipant(participant);
          store.countRoomInviteUse(invite.id);
        });
        hub.broadcast(room.id, {
          type: 'participant_updated',
          participant: toParticipant(participant, user),
        });
      }
      res.status(200).json({ room: toRoom(room, config) });
    }),
  );

  return router;
}

