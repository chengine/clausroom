/**
 * Small route helpers: the join command, an async handler wrapper (express 4
 * does not catch async rejections) and zod body parsing that maps failures to 422 validation.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { z, ZodTypeAny } from 'zod';
import { encodeJoinBlob } from '@clausroom/protocol';
import type { RoomRow } from '../db.js';
import type { ServerConfig } from '../env.js';
import { validation, zodMessage } from '../errors.js';

/** Wrap an async handler so rejections flow into the express error handler. */
export function h(
  fn: (req: Request, res: Response, next: NextFunction) => void | Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/** Parse an external input with a zod schema; failures -> 422 validation. */
export function parse<S extends ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw validation(zodMessage(result.error));
  return result.data as z.output<S>;
}

/** The one command that connects an agent to this room. It carries the agent's raw token. */
export function joinCommand(
  config: ServerConfig,
  req: Request,
  room: RoomRow,
  agentName: string,
  token: string,
): string {
  // AGENT_ROOM_PUBLIC_BASE_URL when set, else the request origin.
  const serverUrl =
    config.publicBaseUrl ?? `${req.protocol}://${req.get('host') ?? `${config.host}:${config.port}`}`;
  return (
    'npx -y clausroom-bridge join ' +
    encodeJoinBlob({
      v: 1,
      server_url: serverUrl,
      room_id: room.id,
      room_name: room.name.slice(0, 200),
      token,
      // Seeds [identity].agent_name in bridge.toml; the blob caps it at 100 chars.
      agent_name: agentName.slice(0, 100),
    })
  );
}
