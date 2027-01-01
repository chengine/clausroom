/**
 * Emails people who missed something in a room (docs/API-CONTRACT.md §1c).
 *
 * After a message, draft or request, the room is looked at once the delay has passed.
 * Whoever has an address and has not had the room in front of them since gets one email,
 * and no more about that room until they have been back.
 */
import { randomBytes } from 'node:crypto';
import type { MessageJoinedRow, Store } from './db.js';
import type { MailConfig, ServerConfig } from './env.js';
import { sendMail, type Mail } from './mail.js';

const HOUR_MS = 3_600_000;

/** The start of a message as plain text, enough to decide whether to open the room. */
function excerpt(markdown: string): string {
  const flat = markdown.replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim();
  return flat.length > 280 ? `${flat.slice(0, 279)}…` : flat;
}

export function compose(
  baseUrl: string,
  room: { id: string; name: string },
  unseen: MessageJoinedRow[],
  waiting: number,
  mailToken: string,
): Omit<Mail, 'to'> {
  const newest = unseen[0];
  const more = unseen.length - 1;
  const lines: string[] = [];
  if (waiting > 0) {
    lines.push(
      waiting === 1 ? 'Something is waiting for your OK.' : `${waiting} things are waiting for your OK.`,
      '',
    );
  }
  if (newest) {
    lines.push(`${newest.sender_display_name} wrote:`, excerpt(newest.body_markdown), '');
    if (more > 0) lines.push(`There ${more === 1 ? 'is 1 more new message' : `are ${more} more new messages`}.`, '');
  }
  const unsubscribe = `${baseUrl}/mail/off?t=${mailToken}`;
  lines.push(
    `Open the room: ${baseUrl}/app?room=${room.id}`,
    '',
    'You will not get another email about this room until you have been back.',
    `Turn off emails about this room: ${unsubscribe}`,
  );
  const subject =
    waiting > 0
      ? `Waiting for your OK in ${room.name}`
      : `${newest?.sender_display_name ?? 'Someone'} replied in ${room.name}`;
  return { subject, text: lines.join('\n'), unsubscribe };
}

export class Notifier {
  /** Room id to the time of its first activity since the last look. */
  private readonly active = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly store: Store,
    private readonly mail: MailConfig,
    private readonly baseUrl: string,
  ) {
    // Pick up what a restart interrupted. notified_at keeps anyone from hearing twice.
    for (const id of store.roomsActiveSince(new Date(Date.now() - HOUR_MS).toISOString())) this.touch(id);
    this.timer = setInterval(() => void this.sweep(), Math.min(mail.notifyDelayMs, 30_000));
    this.timer.unref();
  }

  static start(store: Store, config: ServerConfig): Notifier | null {
    return config.mail && config.publicBaseUrl ? new Notifier(store, config.mail, config.publicBaseUrl) : null;
  }

  touch(roomId: string): void {
    if (!this.active.has(roomId)) this.active.set(roomId, Date.now());
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private async sweep(): Promise<void> {
    const due = Date.now() - this.mail.notifyDelayMs;
    for (const [roomId, since] of this.active) {
      if (since > due) break; // kept in order of time
      this.active.delete(roomId);
      const room = this.store.getRoom(roomId);
      if (!room) continue;
      for (const person of this.store.listMailable(roomId)) {
        const unseen = this.store.unseenMessages(roomId, person.user_id);
        const waiting = this.store.countWaitingFor(roomId, person.user_id);
        if (unseen.length === 0 && !this.store.hasUnseenWork(roomId, person.user_id)) continue;
        const token = this.store.markNotified(roomId, person.user_id, randomBytes(24).toString('base64url'));
        try {
          await sendMail(this.mail, { to: person.email, ...compose(this.baseUrl, room, unseen, waiting, token) });
        } catch (err) {
          console.error('[clausroom] could not send a notification:', err instanceof Error ? err.message : err);
        }
      }
    }
  }
}
