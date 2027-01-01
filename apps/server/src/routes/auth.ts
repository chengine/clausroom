/**
 * POST /api/auth/login — exchange a single-use invite token for a session token.
 * GET  /api/me         — caller identity + rooms they participate in.
 */
import { Router } from 'express';
import { LoginRequestSchema, sha256Hex } from '@clausroom/protocol';
import { HttpError, unauthorized } from '../errors.js';
import { authMiddleware, getAuth } from '../auth.js';
import { nowIso, toRoom, toUser, type Store } from '../db.js';
import type { ServerConfig } from '../env.js';
import { FailedLoginLimiter } from '../policy.js';
import { mintSession } from './accounts.js';
import { h, parse } from './util.js';

export function authRoutes(store: Store, config: ServerConfig): Router {
  const router = Router();
  const failedLogins = new FailedLoginLimiter();

  // No Authorization header required.
  router.post(
    '/auth/login',
    h(async (req, res) => {
      const body = parse(LoginRequestSchema, req.body);
      const ip = req.ip ?? 'unknown';
      const retryAfter = failedLogins.retryAfterSeconds(ip);
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter));
        throw new HttpError(
          429,
          'rate_limited',
          `Too many failed login attempts. Try again in ${retryAfter} seconds.`,
        );
      }
      const row = store.getTokenByHash(sha256Hex(body.invite_token));
      if (!row || row.kind !== 'invite' || row.revoked_at !== null || row.used_at !== null) {
        failedLogins.recordFailure(ip);
        throw unauthorized('Unknown, revoked, or already-used invite token.');
      }
      const user = store.getUserById(row.user_id);
      if (!user) throw unauthorized('Unknown, revoked, or already-used invite token.');

      const sessionToken = store.transaction(() => {
        store.markInviteUsed(row.id, nowIso());
        return mintSession(store, user.id);
      });
      res.status(200).json({ session_token: sessionToken, user: toUser(user) });
    }),
  );

  router.get(
    '/me',
    authMiddleware(store, config.sessionTtlDays),
    h(async (req, res) => {
      const auth = getAuth(req);
      const rooms = store.listRoomsForUser(auth.user.id);
      res.status(200).json({
        user: toUser(auth.user),
        rooms: rooms.map(({ room, role }) => {
          const last = store.listMessagesBefore(room.id, null, 1)[0];
          return {
            room: toRoom(room, config),
            my_role: role,
            last_message: last
              ? {
                  sender_name: last.sender_display_name,
                  text: last.body_markdown.slice(0, 200),
                  created_at: last.created_at,
                }
              : null,
            unread: store.unseenMessages(room.id, auth.user.id).length,
            waiting: store.countWaitingFor(room.id, auth.user.id),
          };
        }),
      });
    }),
  );

  return router;
}
