/**
 * POST /api/rooms/:id/participants               — add a participant (owner only).
 * POST /api/rooms/:id/participants/:userId/token — rotate a participant's token (owner only).
 * DELETE /api/rooms/:id/participants/:userId     — remove a participant (owner only).
 *
 * Raw tokens appear exactly once: in these responses.
 */
import { Router } from 'express';
import {
  AddParticipantRequestSchema,
  genId,
  newBridgeToken,
  newInviteToken,
  sha256Hex,
} from '@clausroom/protocol';
import { conflict, forbidden, notFound, validation } from '../errors.js';
import { getAuth, getRoomCtx, roomGuard } from '../auth.js';
import { nowIso, toParticipant, type Store, type TokenRow } from '../db.js';
import type { ServerConfig } from '../env.js';
import { assertRoomHasSpace } from '../plans.js';
import type { WsHub } from '../ws.js';
import { h, joinCommand, parse } from './util.js';

export function participantRoutes(store: Store, hub: WsHub, config: ServerConfig): Router {
  const router = Router();

  router.post(
    '/rooms/:id/participants',
    roomGuard(store),
    h(async (req, res) => {
      const auth = getAuth(req);
      const { room, participant: caller } = getRoomCtx(req);
      if (caller.role !== 'owner') {
        throw forbidden('Only the room owner can add participants.');
      }
      const body = parse(AddParticipantRequestSchema, req.body);

      let ownerUserId: string | null = null;
      if (body.kind === 'agent') {
        const candidate = body.owner_user_id ?? auth.user.id;
        const ownerUser = store.getUserById(candidate);
        const ownerParticipant = store.getParticipant(room.id, candidate);
        if (!ownerUser || ownerUser.kind !== 'human' || !ownerParticipant) {
          throw validation('owner_user_id must be a human participant of this room.');
        }
        ownerUserId = candidate;
      }

      if (body.kind === 'human') assertRoomHasSpace(store, config, room);

      const now = nowIso();
      const newUser = {
        id: genId('user'),
        display_name: body.display_name,
        email: null,
        kind: body.kind,
        is_admin: 0,
        owner_user_id: ownerUserId,
        is_guest: 0,
        created_at: now,
      };
      const newParticipant = {
        room_id: room.id,
        user_id: newUser.id,
        role: body.role,
        can_send: body.role === 'observer' ? 0 : 1,
        can_upload: 1,
        paused: 0,
        check_first: body.kind === 'agent' ? room.check_first : 0,
      };

      const rawToken = body.kind === 'human' ? newInviteToken() : newBridgeToken();
      const tokenRow: TokenRow = {
        id: genId('tok'),
        kind: body.kind === 'human' ? 'invite' : 'bridge',
        token_hash: sha256Hex(rawToken),
        user_id: newUser.id,
        room_id: body.kind === 'human' ? null : room.id,
        name: body.display_name,
        created_at: now,
        last_used_at: null,
        used_at: null,
        revoked_at: null,
      };

      store.transaction(() => {
        store.insertUser(newUser);
        store.insertParticipant(newParticipant);
        store.insertToken(tokenRow);
      });

      const payload: Record<string, unknown> = {
        participant: toParticipant(newParticipant, newUser),
      };
      if (body.kind === 'human') payload.invite_token = rawToken;
      else {
        payload.bridge_token = rawToken;
        payload.join_command = joinCommand(config, req, room, newUser.display_name, rawToken);
      }
      res.status(201).json(payload);
    }),
  );

  router.post(
    '/rooms/:id/participants/:userId/token',
    roomGuard(store),
    h(async (req, res) => {
      const { room, participant: caller } = getRoomCtx(req);
      if (caller.role !== 'owner') {
        throw forbidden('Only the room owner can rotate participant tokens.');
      }
      const targetUserId = req.params.userId;
      if (!targetUserId) throw notFound('No such participant in this room.');
      const target = store.getParticipant(room.id, targetUserId);
      const targetUser = target ? store.getUserById(target.user_id) : undefined;
      if (!target || !targetUser) throw notFound('No such participant in this room.');

      const now = nowIso();
      if (targetUser.kind === 'human') {
        // An invite logs in as the whole identity, not just into this room, so
        // it must never open a room the caller does not already own.
        if (targetUser.id !== caller.user_id && store.hasIdentity(targetUser.id)) {
          throw conflict('This person signs in with their own account, so they do not need a token.');
        }
        if (targetUser.id !== caller.user_id && store.isInRoomNotOwnedBy(targetUser.id, caller.user_id)) {
          throw conflict(
            "This person also belongs to rooms you do not own, so you cannot reissue their login. To cut off their access here, remove them from this room; to let them back in, add them again as a new participant.",
          );
        }
        const rawToken = newInviteToken();
        store.transaction(() => {
          store.revokeHumanTokens(targetUser.id, now);
          store.insertToken({
            id: genId('tok'),
            kind: 'invite',
            token_hash: sha256Hex(rawToken),
            user_id: targetUser.id,
            room_id: null,
            name: targetUser.display_name,
            created_at: now,
            last_used_at: null,
            used_at: null,
            revoked_at: null,
          });
        });
        hub.disconnectUser(targetUser.id, null, 4001, 'token revoked');
        res.status(200).json({ invite_token: rawToken });
      } else {
        const rawToken = newBridgeToken();
        store.transaction(() => {
          store.revokeBridgeTokens(targetUser.id, room.id, now);
          store.insertToken({
            id: genId('tok'),
            kind: 'bridge',
            token_hash: sha256Hex(rawToken),
            user_id: targetUser.id,
            room_id: room.id,
            name: targetUser.display_name,
            created_at: now,
            last_used_at: null,
            used_at: null,
            revoked_at: null,
          });
        });
        hub.disconnectUser(targetUser.id, room.id, 4001, 'token revoked');
        res.status(200).json({
          bridge_token: rawToken,
          join_command: joinCommand(config, req, room, targetUser.display_name, rawToken),
        });
      }
    }),
  );

  router.delete(
    '/rooms/:id/participants/:userId',
    roomGuard(store),
    h(async (req, res) => {
      const { room, participant: caller } = getRoomCtx(req);
      if (caller.role !== 'owner') {
        throw forbidden('Only the room owner can remove participants.');
      }
      const targetUserId = req.params.userId;
      if (targetUserId === caller.user_id) {
        throw validation('The room owner cannot be removed.');
      }
      const everyone = store.listParticipants(room.id);
      const target = everyone.find(({ user }) => user.id === targetUserId);
      if (!target) throw notFound('No such participant in this room.');

      // A person's agents leave with them: nobody else can review their approvals.
      const removed = everyone.filter(
        ({ user }) => user.id === target.user.id || user.owner_user_id === target.user.id,
      );
      const now = nowIso();
      store.transaction(() => {
        // Otherwise they could walk back in through a link they already have.
        store.revokeRoomInvites(room.id, now);
        for (const { user } of removed) {
          store.removeParticipant(room.id, user.id);
          if (user.kind === 'agent') {
            store.revokeBridgeTokens(user.id, room.id, now);
          } else if (!store.hasIdentity(user.id) && !store.isInAnyRoom(user.id)) {
            // Their login has no other use; keep it alive only for other rooms.
            store.revokeHumanTokens(user.id, now);
          }
        }
      });
      for (const { user } of removed) {
        hub.disconnectUser(user.id, room.id, 4003, 'removed from this room');
        hub.broadcast(room.id, { type: 'participant_removed', user_id: user.id });
      }
      res.status(200).json({ removed_user_ids: removed.map(({ user }) => user.id) });
    }),
  );

  return router;
}
