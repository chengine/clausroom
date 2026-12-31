/**
 * What an account may use on a hosted server. Limits apply only when
 * AGENT_ROOM_FREE_ROOMS is set; without it every account is unlimited.
 * The room's owner pays, so a room's limits come from its owner's plan.
 */
import type { RoomRow, Store, UserRow } from './db.js';
import type { ServerConfig } from './env.js';
import { HttpError } from './errors.js';

export const PAID_ROOMS = 25;
export const FREE_PEOPLE = 5;
export const PAID_PEOPLE = 50;

export type Plan = 'free' | 'paid' | 'unlimited';

export function planOf(store: Store, config: ServerConfig, user: UserRow): Plan {
  if (config.freeRooms === null || user.is_admin === 1) return 'unlimited';
  return store.hasPaidSubscription(user.id) ? 'paid' : 'free';
}

/** Rooms the plan covers, or null for no limit. */
export function roomLimit(config: ServerConfig, plan: Plan): number | null {
  if (plan === 'unlimited') return null;
  return plan === 'paid' ? PAID_ROOMS : config.freeRooms;
}

const overPlan = (message: string) => new HttpError(402, 'plan_limit', message);

function ownerPlan(store: Store, config: ServerConfig, room: RoomRow): Plan {
  const owner = store.getUserById(room.created_by);
  return owner ? planOf(store, config, owner) : 'free';
}

export function assertCanCreateRoom(store: Store, config: ServerConfig, user: UserRow): void {
  const plan = planOf(store, config, user);
  const limit = roomLimit(config, plan);
  if (limit === null || store.countOwnedRooms(user.id) < limit) return;
  throw overPlan(
    plan === 'free'
      ? `The free plan includes ${limit === 1 ? 'one room' : `${limit} rooms`}. Upgrade to open more, or delete one you no longer need.`
      : `Your plan includes ${limit} rooms. Delete one you no longer need to open another.`,
  );
}

/**
 * After a downgrade the owner's oldest rooms stay open, up to the plan's limit.
 * The rest can be read and exported, but nothing can be posted there.
 */
export function assertRoomOpen(store: Store, config: ServerConfig, room: RoomRow): void {
  if (config.freeRooms === null) return;
  const limit = roomLimit(config, ownerPlan(store, config, room));
  if (limit === null || store.countOwnedRooms(room.created_by, room) < limit) return;
  throw overPlan("This room is read-only: it is over the limit of its owner's plan.");
}

export function assertRoomHasSpace(store: Store, config: ServerConfig, room: RoomRow): void {
  const plan = ownerPlan(store, config, room);
  if (plan === 'unlimited') return;
  const limit = plan === 'paid' ? PAID_PEOPLE : FREE_PEOPLE;
  const people = store.listParticipants(room.id).filter(({ user }) => user.kind === 'human').length;
  if (people < limit) return;
  throw overPlan(`This room is full: its owner's plan allows ${limit} people.`);
}

export function maxStorageFor(store: Store, config: ServerConfig, room: RoomRow): number {
  return ownerPlan(store, config, room) === 'free' ? config.roomStorageBytes : config.maxRoomStorageBytes;
}
