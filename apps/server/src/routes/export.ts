/**
 * GET /api/rooms/:id/export.md — human-readable markdown transcript.
 * H1 room name, then every message ascending as
 * `### <sender display_name> (<kind>) — <created_at> — <message_type>`
 * followed by the body and a bulleted list of attached artifacts.
 */
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { Router } from 'express';
import type { Message } from '@clausroom/protocol';
import { getRoomCtx, roomGuard } from '../auth.js';
import { toMessage, type MessageJoinedRow, type RoomRow, type Store } from '../db.js';
import { h } from './util.js';

const PAGE = 200;

function render(store: Store, roomId: string, message: Message): string {
  const lines = [
    `### ${message.sender.display_name} (${message.sender.kind}) — ${message.created_at} — ${message.message_type}`,
    '',
    message.body_markdown,
    '',
  ];
  for (const artifactId of message.artifact_ids) {
    const artifact = store.getArtifactInRoom(roomId, artifactId);
    lines.push(
      artifact
        ? `- ${artifact.filename} (${artifact.size_bytes} bytes, sha256 ${artifact.sha256})`
        : `- ${artifactId} (artifact metadata unavailable)`,
    );
  }
  if (message.artifact_ids.length > 0) lines.push('');
  return lines.join('\n') + '\n';
}

/**
 * Page by page, giving other requests a turn in between: a long room must not
 * stall everyone else, nor sit in memory whole.
 */
async function* transcript(store: Store, room: RoomRow): AsyncGenerator<string> {
  yield `# ${room.name}\n`;
  let cursor: MessageJoinedRow | null = null;
  for (;;) {
    const rows: MessageJoinedRow[] = store.listMessages(room.id, cursor, PAGE);
    if (rows.length > 0) yield rows.map((row) => '\n' + render(store, room.id, toMessage(row))).join('');
    if (rows.length < PAGE) return;
    cursor = rows.at(-1) ?? null;
    await setImmediate();
  }
}

export function exportRoutes(store: Store): Router {
  const router = Router();

  router.get(
    '/rooms/:id/export.md',
    roomGuard(store),
    h(async (req, res) => {
      const { room } = getRoomCtx(req);
      res.status(200);
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${room.id}-transcript.md"`);
      // pipeline waits for slow readers and stops when one leaves.
      await pipeline(Readable.from(transcript(store, room)), res).catch((err: unknown) => {
        if (!res.destroyed) throw err;
      });
    }),
  );

  return router;
}
