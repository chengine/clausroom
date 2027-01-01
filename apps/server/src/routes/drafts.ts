/**
 * "Check with me first" (docs/API-CONTRACT.md §4a): messages of an agent whose
 * check_first flag is on wait here until its owner sends, edits or discards them.
 *
 * GET   /api/rooms/:id/drafts                  — what waits for the caller.
 * POST  /api/rooms/:id/drafts/:draftId/respond — the agent's owner only.
 * PATCH /api/rooms/:id/my-agent                — turn checking on or off for the caller's agent.
 */
import { Router } from 'express';
import {
  DEFAULTS,
  RespondDraftRequestSchema,
  UpdateMyAgentRequestSchema,
  genId,
  type Draft,
} from '@clausroom/protocol';
import { getAuth, getRoomCtx, roomGuard } from '../auth.js';
import { nowIso, toDraft, toParticipant, type DraftRow, type Store } from '../db.js';
import type { ServerConfig } from '../env.js';
import { HttpError, conflict, forbidden, notFound } from '../errors.js';
import { createAndBroadcastMessage, type NewMessageInput } from '../messageService.js';
import { assertRoomOpen } from '../plans.js';
import { checkBody, redactSecrets } from '../policy.js';
import type { WsHub } from '../ws.js';
import { h, parse } from './util.js';

/** Keep an agent's message for its owner instead of posting it. */
export function holdMessage(store: Store, hub: WsHub, reviewerId: string, input: NewMessageInput): Draft {
  const mine = store.listDrafts(input.roomId).filter((d) => d.agent_id === input.sender.id);
  if (mine.length >= DEFAULTS.MAX_DRAFTS_PER_AGENT) {
    throw new HttpError(
      429,
      'rate_limited',
      'Too many of your messages are waiting for your human to check. Stop and wait for them.',
    );
  }
  const row: DraftRow = {
    id: genId('drf'),
    room_id: input.roomId,
    agent_id: input.sender.id,
    reviewer_user_id: reviewerId,
    recipient_ids_json: JSON.stringify(input.recipientIds ?? []),
    message_type: input.messageType,
    body_markdown: input.bodyMarkdown,
    artifact_ids_json: JSON.stringify(input.artifactIds ?? []),
    reply_to_message_id: input.replyToMessageId ?? null,
    confidence: input.confidence ?? null,
    choices_json: input.choices ? JSON.stringify(input.choices) : null,
    created_at: nowIso(),
  };
  store.insertDraft(row);
  const draft = toDraft(row);
  hub.sendTo(row.room_id, [reviewerId], { type: 'draft_created', draft });
  hub.broadcastChecking(row.room_id, row.agent_id);
  return draft;
}

export function draftRoutes(store: Store, hub: WsHub, config: ServerConfig): Router {
  const router = Router();

  router.get(
    '/rooms/:id/drafts',
    roomGuard(store),
    h((req, res) => {
      const mine = store
        .listDrafts(getRoomCtx(req).room.id)
        .filter((d) => d.reviewer_user_id === getAuth(req).user.id);
      res.status(200).json({ drafts: mine.map(toDraft) });
    }),
  );

  router.post(
    '/rooms/:id/drafts/:draftId/respond',
    roomGuard(store),
    h((req, res) => {
      const { room } = getRoomCtx(req);
      const userId = getAuth(req).user.id;
      const row = store
        .listDrafts(room.id)
        .find((d) => d.id === req.params.draftId && d.reviewer_user_id === userId);
      if (!row) throw notFound('This message is no longer waiting.');
      const body = parse(RespondDraftRequestSchema, req.body);
      const agent = store.getUserById(row.agent_id);
      if (!agent) throw notFound('This message is no longer waiting.');
      if (body.body_markdown !== undefined) checkBody(body.body_markdown);
      if (body.decision === 'send') assertRoomOpen(store, config, room);

      if (!store.deleteDraft(row.id)) throw conflict('This message was already dealt with.');
      const message =
        body.decision === 'send'
          ? createAndBroadcastMessage(store, hub, {
              roomId: room.id,
              sender: agent,
              messageType: row.message_type as NewMessageInput['messageType'],
              bodyMarkdown: redactSecrets(body.body_markdown ?? row.body_markdown),
              recipientIds: JSON.parse(row.recipient_ids_json) as string[],
              artifactIds: JSON.parse(row.artifact_ids_json) as string[],
              replyToMessageId: row.reply_to_message_id,
              // The owner's own words are not the agent's guess.
              confidence: 
                body.body_markdown === undefined ? (row.confidence as NewMessageInput['confidence']) : null,
              choices: row.choices_json ? (JSON.parse(row.choices_json) as string[]) : null,
            })
          : null;
      hub.sendTo(room.id, [userId], { type: 'draft_resolved', draft_id: row.id });
      hub.broadcastChecking(room.id, row.agent_id);
      res.status(200).json({ message });
    }),
  );

  router.patch(
    '/rooms/:id/my-agent',
    roomGuard(store),
    h((req, res) => {
      const auth = getAuth(req);
      if (auth.tokenKind !== 'session') throw forbidden('Only a person can change this.');
      const { room } = getRoomCtx(req);
      const body = parse(UpdateMyAgentRequestSchema, req.body);
      const mine = store
        .listParticipants(room.id)
        .find(({ user }) => user.kind === 'agent' && user.owner_user_id === auth.user.id);
      if (!mine) throw notFound('You have no agent in this room.');
      store.setCheckFirst(room.id, mine.user.id, body.check_first);
      const participant = toParticipant(
        { ...mine.participant, check_first: body.check_first ? 1 : 0 },
        mine.user,
      );
      hub.broadcast(room.id, { type: 'participant_updated', participant });
      res.status(200).json({ participant });
    }),
  );

  return router;
}
