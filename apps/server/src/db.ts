/**
 * SQLite storage layer (better-sqlite3): schema per docs/API-CONTRACT.md §11,
 * prepared-statement helpers, and row <-> protocol-type mappers.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  Approval,
  ApprovalStatus,
  Artifact,
  Draft,
  Message,
  Participant,
  Role,
  Room,
  RoomEffectiveSettings,
  User,
  UserKind,
} from '@clausroom/protocol';
import type { ServerConfig } from './env.js';

/** ISO-8601 UTC timestamp with milliseconds. */
export function nowIso(): string {
  return new Date().toISOString();
}

let lastMonotonicMs = 0;

/**
 * Strictly increasing ISO-8601 UTC timestamp (process-wide). Used for message
 * `created_at` so that the room's total order `(created_at, id)` never places
 * a later insert before an earlier one: two inserts in the same millisecond
 * with random ids would otherwise be ~50% likely to invert, making the newer
 * message permanently invisible to `after`-cursor pagination.
 */
export function monotonicNowIso(): string {
  const now = Date.now();
  lastMonotonicMs = now > lastMonotonicMs ? now : lastMonotonicMs + 1;
  return new Date(lastMonotonicMs).toISOString();
}

// ---------------------------------------------------------------------------
// Row shapes (exactly the SQLite column shapes; booleans are 0/1 INTEGERs)
// ---------------------------------------------------------------------------

export interface UserRow {
  id: string;
  display_name: string;
  email: string | null;
  kind: UserKind;
  is_admin: number;
  owner_user_id: string | null;
  /** 1 for someone who joined with a room link and a name only. */
  is_guest: number;
  created_at: string;
}

export interface RoomRow {
  id: string;
  name: string;
  created_by: string;
  created_at: string;
  agents_paused: number;
  /** Default for the check_first flag of agents that join. */
  check_first: number;
  archived_at: string | null;
  summary_markdown: string | null;
  summary_updated_by: string | null;
  summary_updated_at: string | null;
  /**
   * Tier-1 per-room setting OVERRIDES (docs/API-CONTRACT.md §3). NULL means
   * "fall back to the server global env default" for that setting; a number
   * pins the override for this room. Resolved per-request via
   * effectiveRoomSettings() — never cached, so PATCH takes effect with no restart.
   */
  max_auto_turns: number | null;
  retention_days: number | null;
  storage_bytes: number | null;
}

export interface ParticipantRow {
  room_id: string;
  user_id: string;
  role: Role;
  can_send: number;
  can_upload: number;
  paused: number;
  /** Agents: messages wait as drafts until the owner has checked them. */
  check_first: number;
}

/** An agent's message waiting for its owner. */
export interface DraftRow {
  id: string;
  room_id: string;
  agent_id: string;
  reviewer_user_id: string;
  recipient_ids_json: string;
  message_type: string;
  body_markdown: string;
  artifact_ids_json: string;
  reply_to_message_id: string | null;
  confidence: string | null;
  choices_json: string | null;
  created_at: string;
}

export interface EmailLinkRow {
  token_hash: string;
  email: string;
  room_invite: string | null;
  /** The guest who asked, so that the address is added to them. */
  user_id: string | null;
  expires_at: string;
}

export interface MessageRow {
  id: string;
  room_id: string;
  sender_id: string;
  recipient_ids_json: string;
  message_type: string;
  body_markdown: string;
  artifact_ids_json: string;
  reply_to_message_id: string | null;
  confidence: string | null;
  /** JSON string array of decision-card choices, or NULL when unset. */
  choices_json: string | null;
  created_at: string;
}

/** Message row joined with its sender's user row. */
export interface MessageJoinedRow extends MessageRow {
  sender_kind: UserKind;
  sender_display_name: string;
}

export interface ArtifactRow {
  id: string;
  room_id: string;
  uploaded_by: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  storage_path: string;
  approval_id: string | null;
  created_at: string;
  expires_at: string | null;
  /** Set by the retention sweep when the stored file is unlinked. */
  deleted_at: string | null;
}

export interface ApprovalRow {
  id: string;
  room_id: string;
  requested_by: string;
  reviewer_user_id: string;
  approval_type: string;
  payload_json: string;
  status: ApprovalStatus;
  created_at: string;
  resolved_at: string | null;
  expires_at: string | null;
  /** Set when an approved artifact_upload approval is used by an upload (single-use). */
  consumed_at: string | null;
  /** 1 when only the reviewer and the agent may see it (check_first agents). */
  private: number;
}

export interface TokenRow {
  id: string;
  kind: 'invite' | 'session' | 'bridge';
  token_hash: string;
  user_id: string;
  room_id: string | null;
  name: string;
  created_at: string;
  last_used_at: string | null;
  used_at: string | null;
  revoked_at: string | null;
}

/** Paddle's latest word on one subscription. */
export interface SubscriptionRow {
  id: string;
  user_id: string;
  customer_id: string;
  status: string;
  /** When a cancellation already requested takes effect. */
  ends_at: string | null;
  occurred_at: string;
}

export interface RoomInviteRow {
  id: string;
  room_id: string;
  token_hash: string;
  role: 'human' | 'observer';
  created_by: string;
  created_at: string;
  expires_at: string;
  max_uses: number;
  uses: number;
  revoked_at: string | null;
}

// ---------------------------------------------------------------------------
// Row -> protocol mappers
// ---------------------------------------------------------------------------

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    display_name: row.display_name,
    kind: row.kind,
    is_admin: row.is_admin === 1,
    owner_user_id: row.owner_user_id,
    guest: row.is_guest === 1,
    created_at: row.created_at,
  };
}

/**
 * Resolve the room's effective Tier-1 settings as `room override ?? global env
 * default`, computed fresh (never cached) so a live PATCH is honored per-request
 * with no restart (docs/API-CONTRACT.md §3). `??` (not `||`) means an override of
 * `0` (immediate-expiry retention) is respected rather than falling through.
 * `retention_days` is `number | null`: an override can only be a finite `>= 0`
 * value, so `null` here means the global default disables retention entirely.
 */
export function effectiveRoomSettings(row: RoomRow, config: ServerConfig): RoomEffectiveSettings {
  return {
    max_auto_turns: row.max_auto_turns ?? config.maxAutoTurns,
    retention_days: row.retention_days ?? config.artifactRetentionDays,
    // Capped here as well as in PATCH, so overrides stored before the ceiling
    // existed (or before it was lowered) cannot exceed it.
    storage_bytes: Math.min(
      row.storage_bytes ?? config.roomStorageBytes,
      config.maxRoomStorageBytes,
    ),
  };
}

export function toRoom(row: RoomRow, config: ServerConfig): Room {
  return {
    id: row.id,
    name: row.name,
    created_by: row.created_by,
    created_at: row.created_at,
    agents_paused: row.agents_paused === 1,
    check_first: row.check_first === 1,
    archived_at: row.archived_at,
    summary_markdown: row.summary_markdown,
    summary_updated_by: row.summary_updated_by,
    summary_updated_at: row.summary_updated_at,
    max_auto_turns: row.max_auto_turns,
    retention_days: row.retention_days,
    storage_bytes: row.storage_bytes,
    effective_settings: effectiveRoomSettings(row, config),
  };
}

export function toParticipant(row: ParticipantRow, user: UserRow): Participant {
  return {
    room_id: row.room_id,
    user_id: row.user_id,
    role: row.role,
    can_send: row.can_send === 1,
    can_upload: row.can_upload === 1,
    paused: row.paused === 1,
    check_first: row.check_first === 1,
    user: toUser(user),
  };
}

function parseJsonArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    // fall through
  }
  return [];
}

/** messages.choices_json: JSON string array, or NULL == "no choices" (wire null). */
function parseChoices(json: string | null): string[] | null {
  if (json === null) return null;
  const parsed = parseJsonArray(json);
  return parsed.length > 0 ? parsed : null;
}

export function toMessage(row: MessageJoinedRow): Message {
  return {
    id: row.id,
    room_id: row.room_id,
    sender: {
      id: row.sender_id,
      kind: row.sender_kind,
      display_name: row.sender_display_name,
    },
    recipient_ids: parseJsonArray(row.recipient_ids_json),
    message_type: row.message_type as Message['message_type'],
    body_markdown: row.body_markdown,
    artifact_ids: parseJsonArray(row.artifact_ids_json),
    reply_to_message_id: row.reply_to_message_id,
    confidence: (row.confidence as Message['confidence']) ?? null,
    choices: parseChoices(row.choices_json),
    created_at: row.created_at,
  };
}

export function toDraft(row: DraftRow): Draft {
  return {
    id: row.id,
    room_id: row.room_id,
    agent_user_id: row.agent_id,
    message_type: row.message_type as Draft['message_type'],
    body_markdown: row.body_markdown,
    reply_to_message_id: row.reply_to_message_id,
    choices: parseChoices(row.choices_json),
    created_at: row.created_at,
  };
}

export function toArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    room_id: row.room_id,
    uploaded_by: row.uploaded_by,
    filename: row.filename,
    mime_type: row.mime_type,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    approval_id: row.approval_id,
    created_at: row.created_at,
    expires_at: row.expires_at,
    deleted_at: row.deleted_at,
  };
}

export function toApproval(row: ApprovalRow): Approval {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.payload_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // keep {}
  }
  return {
    id: row.id,
    room_id: row.room_id,
    requested_by: row.requested_by,
    reviewer_user_id: row.reviewer_user_id,
    approval_type: row.approval_type as Approval['approval_type'],
    payload,
    status: row.status,
    created_at: row.created_at,
    resolved_at: row.resolved_at,
  };
}

// ---------------------------------------------------------------------------
// Schema (binding shape from docs/API-CONTRACT.md §11 + indexes)
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  email         TEXT,
  kind          TEXT NOT NULL CHECK (kind IN ('human','agent','bridge','system')),
  is_admin      INTEGER NOT NULL DEFAULT 0,
  owner_user_id TEXT REFERENCES users(id),
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  created_by         TEXT NOT NULL REFERENCES users(id),
  created_at         TEXT NOT NULL,
  agents_paused      INTEGER NOT NULL DEFAULT 0,
  archived_at        TEXT,
  summary_markdown   TEXT,
  summary_updated_by TEXT REFERENCES users(id),
  summary_updated_at TEXT
);

CREATE TABLE IF NOT EXISTS room_participants (
  room_id    TEXT NOT NULL REFERENCES rooms(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL CHECK (role IN ('owner','human','agent','observer')),
  can_send   INTEGER NOT NULL DEFAULT 1,
  can_upload INTEGER NOT NULL DEFAULT 1,
  paused     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id                  TEXT PRIMARY KEY,
  room_id             TEXT NOT NULL REFERENCES rooms(id),
  sender_id           TEXT NOT NULL REFERENCES users(id),
  recipient_ids_json  TEXT NOT NULL DEFAULT '[]',
  message_type        TEXT NOT NULL,
  body_markdown       TEXT NOT NULL,
  artifact_ids_json   TEXT NOT NULL DEFAULT '[]',
  reply_to_message_id TEXT REFERENCES messages(id),
  confidence          TEXT CHECK (confidence IN ('low','medium','high')),
  choices_json        TEXT,
  created_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id           TEXT PRIMARY KEY,
  room_id      TEXT NOT NULL REFERENCES rooms(id),
  uploaded_by  TEXT NOT NULL REFERENCES users(id),
  filename     TEXT NOT NULL,
  mime_type    TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  approval_id  TEXT REFERENCES approvals(id),
  created_at   TEXT NOT NULL,
  expires_at   TEXT,
  deleted_at   TEXT
);

CREATE TABLE IF NOT EXISTS approvals (
  id               TEXT PRIMARY KEY,
  room_id          TEXT NOT NULL REFERENCES rooms(id),
  requested_by     TEXT NOT NULL REFERENCES users(id),
  reviewer_user_id TEXT NOT NULL REFERENCES users(id),
  approval_type    TEXT NOT NULL CHECK (approval_type IN ('artifact_upload','shell_command','code_edit','other')),
  payload_json     TEXT NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL CHECK (status IN ('pending','approved','denied','expired')),
  created_at       TEXT NOT NULL,
  resolved_at      TEXT,
  expires_at       TEXT,
  consumed_at      TEXT
);

CREATE TABLE IF NOT EXISTS tokens (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('invite','session','bridge')),
  token_hash   TEXT NOT NULL UNIQUE,
  user_id      TEXT NOT NULL REFERENCES users(id),
  room_id      TEXT REFERENCES rooms(id),
  name         TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  used_at      TEXT,
  revoked_at   TEXT
);

CREATE TABLE IF NOT EXISTS identities (
  provider    TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL,
  PRIMARY KEY (provider, provider_id)
);

CREATE TABLE IF NOT EXISTS room_invites (
  id         TEXT PRIMARY KEY,
  room_id    TEXT NOT NULL REFERENCES rooms(id),
  token_hash TEXT NOT NULL UNIQUE,
  role       TEXT NOT NULL CHECK (role IN ('human','observer')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  max_uses   INTEGER NOT NULL,
  uses       INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  customer_id TEXT NOT NULL,
  status      TEXT NOT NULL,
  ends_at     TEXT,
  occurred_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
  id                  TEXT PRIMARY KEY,
  room_id             TEXT NOT NULL REFERENCES rooms(id),
  agent_id            TEXT NOT NULL REFERENCES users(id),
  reviewer_user_id    TEXT NOT NULL REFERENCES users(id),
  recipient_ids_json  TEXT NOT NULL,
  message_type        TEXT NOT NULL,
  body_markdown       TEXT NOT NULL,
  artifact_ids_json   TEXT NOT NULL,
  reply_to_message_id TEXT REFERENCES messages(id),
  confidence          TEXT,
  choices_json        TEXT,
  created_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS email_links (
  token_hash  TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  room_invite TEXT,
  user_id     TEXT REFERENCES users(id),
  expires_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drafts_room ON drafts(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_rooms_created_by ON rooms(created_by, created_at);
CREATE INDEX IF NOT EXISTS idx_identities_user ON identities(user_id);
CREATE INDEX IF NOT EXISTS idx_room_invites_room ON room_invites(room_id);
CREATE INDEX IF NOT EXISTS idx_users_owner ON users(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_messages_room_order ON messages(room_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_artifacts_room_order ON artifacts(room_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_approvals_room_order ON approvals(room_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_participants_user ON room_participants(user_id);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);
`;

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const MESSAGE_JOIN_SELECT = `
  SELECT m.*, u.kind AS sender_kind, u.display_name AS sender_display_name
  FROM messages m JOIN users u ON u.id = m.sender_id
`;

export class Store {
  private readonly db: Database.Database;
  private closed = false;

  constructor(dbPath: string) {
    const resolved = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    this.db = new Database(resolved);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA_SQL);
    // Migrations: columns added after the first release; CREATE TABLE IF NOT
    // EXISTS does not extend existing tables. All new columns are nullable, so
    // plain ADD COLUMN suffices and pre-existing rows read as NULL ("unset").
    this.addColumnIfMissing('approvals', 'consumed_at', 'TEXT');
    // v0.1: pinned room summary, decision-card choices, retention sweep marker.
    this.addColumnIfMissing('rooms', 'summary_markdown', 'TEXT');
    this.addColumnIfMissing('rooms', 'summary_updated_by', 'TEXT REFERENCES users(id)');
    this.addColumnIfMissing('rooms', 'summary_updated_at', 'TEXT');
    this.addColumnIfMissing('messages', 'choices_json', 'TEXT');
    this.addColumnIfMissing('artifacts', 'deleted_at', 'TEXT');
    // Tier-1 per-room setting overrides (docs/API-CONTRACT.md §3). All nullable;
    // NULL = "use the server global env default" for that setting.
    this.addColumnIfMissing('rooms', 'max_auto_turns', 'INTEGER');
    this.addColumnIfMissing('rooms', 'retention_days', 'REAL');
    this.addColumnIfMissing('rooms', 'storage_bytes', 'INTEGER');
    // Guests, "check with me first" (§4a) and notifications (§1c).
    this.addColumnIfMissing('users', 'is_guest', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('rooms', 'check_first', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('room_participants', 'check_first', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('room_participants', 'last_seen_at', 'TEXT');
    this.addColumnIfMissing('room_participants', 'notified_at', 'TEXT');
    this.addColumnIfMissing('room_participants', 'mail_off', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('room_participants', 'mail_token', 'TEXT');
    this.addColumnIfMissing('approvals', 'private', 'INTEGER NOT NULL DEFAULT 0');
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_participants_mail ON room_participants(mail_token) WHERE mail_token IS NOT NULL',
    );
  }

  /** Migration-safe ALTER TABLE … ADD COLUMN guarded by a pragma table_info check. */
  private addColumnIfMissing(table: string, column: string, definition: string): void {
    const cols = this.db.pragma(`table_info(${table})`) as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // --- users ---------------------------------------------------------------

  countUsers(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
    return row.n;
  }

  getUserById(id: string): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  }

  getSystemUser(): UserRow | undefined {
    return this.db
      .prepare("SELECT * FROM users WHERE kind = 'system' ORDER BY created_at ASC LIMIT 1")
      .get() as UserRow | undefined;
  }

  /** Admin humans (the bootstrap Host) — recipients of boot-time recovery invites. */
  getAdminHumans(): UserRow[] {
    return this.db
      .prepare(
        "SELECT * FROM users WHERE kind = 'human' AND is_admin = 1 ORDER BY created_at ASC, id ASC",
      )
      .all() as UserRow[];
  }

  insertUser(row: Omit<UserRow, 'is_guest'> & { is_guest?: number }): void {
    this.db
      .prepare(
        `INSERT INTO users (id, display_name, email, kind, is_admin, owner_user_id, is_guest, created_at)
         VALUES (@id, @display_name, @email, @kind, @is_admin, @owner_user_id, @is_guest, @created_at)`,
      )
      .run({ is_guest: 0, ...row });
  }

  // --- accounts --------------------------------------------------------------

  getUserByIdentity(provider: string, providerId: string): UserRow | undefined {
    return this.db
      .prepare(
        `SELECT u.* FROM identities i JOIN users u ON u.id = i.user_id
         WHERE i.provider = ? AND i.provider_id = ?`,
      )
      .get(provider, providerId) as UserRow | undefined;
  }

  /** Does nothing when someone already has that identity. */
  insertIdentity(provider: string, providerId: string, userId: string, ts: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO identities (provider, provider_id, user_id, created_at) VALUES (?, ?, ?, ?)')
      .run(provider, providerId, userId, ts);
  }

  /** True if the person signs in themselves, rather than with an owner's invite. */
  hasIdentity(userId: string): boolean {
    return (
      this.db.prepare('SELECT 1 FROM identities WHERE user_id = ? LIMIT 1').get(userId) !== undefined
    );
  }

  setUserEmail(userId: string, email: string): void {
    this.db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, userId);
  }

  setDisplayName(userId: string, name: string): void {
    this.db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name, userId);
  }

  /** A guest who added a way to sign in is an ordinary account from then on. */
  clearGuest(userId: string): void {
    this.db.prepare('UPDATE users SET is_guest = 0 WHERE id = ?').run(userId);
  }

  /**
   * Hand everything a guest has to the account they turned out to have already.
   * Run inside a transaction. The guest's row stays, nameless and without a login.
   */
  mergeGuest(guestId: string, accountId: string): void {
    const rooms = 'SELECT room_id FROM room_participants WHERE user_id = ?';
    for (const [table, column] of [
      ['messages', 'sender_id'],
      ['artifacts', 'uploaded_by'],
      ['approvals', 'reviewer_user_id'],
      ['drafts', 'reviewer_user_id'],
    ]) {
      this.db
        .prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ? AND room_id IN (${rooms})`)
        .run(accountId, guestId, guestId);
    }
    this.db.prepare('UPDATE users SET owner_user_id = ? WHERE owner_user_id = ?').run(accountId, guestId);
    this.db
      .prepare('UPDATE OR IGNORE room_participants SET user_id = ? WHERE user_id = ?')
      .run(accountId, guestId);
    this.db.prepare('DELETE FROM room_participants WHERE user_id = ?').run(guestId);
    this.anonymizeAccount(guestId);
  }

  // --- emailed sign-in links ---------------------------------------------------

  insertEmailLink(row: EmailLinkRow): void {
    this.db.prepare('DELETE FROM email_links WHERE expires_at < ?').run(nowIso());
    this.db
      .prepare(
        `INSERT INTO email_links (token_hash, email, room_invite, user_id, expires_at)
         VALUES (@token_hash, @email, @room_invite, @user_id, @expires_at)`,
      )
      .run(row);
  }

  /** The link for a token, which stops working now. */
  takeEmailLink(tokenHash: string): EmailLinkRow | undefined {
    return this.db
      .prepare('DELETE FROM email_links WHERE token_hash = ? AND expires_at >= ? RETURNING *')
      .get(tokenHash, nowIso()) as EmailLinkRow | undefined;
  }

  // --- drafts --------------------------------------------------------------------

  insertDraft(row: DraftRow): void {
    this.db
      .prepare(
        `INSERT INTO drafts (id, room_id, agent_id, reviewer_user_id, recipient_ids_json, message_type,
                             body_markdown, artifact_ids_json, reply_to_message_id, confidence, choices_json, created_at)
         VALUES (@id, @room_id, @agent_id, @reviewer_user_id, @recipient_ids_json, @message_type,
                 @body_markdown, @artifact_ids_json, @reply_to_message_id, @confidence, @choices_json, @created_at)`,
      )
      .run(row);
  }

  listDrafts(roomId: string): DraftRow[] {
    return this.db
      .prepare('SELECT * FROM drafts WHERE room_id = ? ORDER BY created_at ASC, id ASC')
      .all(roomId) as DraftRow[];
  }

  /** True if it was still there, so that two answers cannot both count. */
  deleteDraft(id: string): boolean {
    return this.db.prepare('DELETE FROM drafts WHERE id = ?').run(id).changes === 1;
  }

  // --- notifications ---------------------------------------------------------------

  markSeen(roomId: string, userId: string): void {
    this.db
      .prepare('UPDATE room_participants SET last_seen_at = ? WHERE room_id = ? AND user_id = ?')
      .run(nowIso(), roomId, userId);
  }

  /** What a person has not seen in a room; their own agents' messages do not count. */
  unseenMessages(roomId: string, userId: string): MessageJoinedRow[] {
    return this.db
      .prepare(
        `${MESSAGE_JOIN_SELECT}
         WHERE m.room_id = ? AND m.sender_id <> ? AND m.message_type <> 'system_event'
           AND (u.owner_user_id IS NULL OR u.owner_user_id <> ?)
           AND m.created_at > COALESCE((SELECT last_seen_at FROM room_participants
                                        WHERE room_id = m.room_id AND user_id = ?), '')
         ORDER BY m.created_at DESC, m.id DESC LIMIT 50`,
      )
      .all(roomId, userId, userId, userId) as MessageJoinedRow[];
  }

  /** Drafts and live approval requests that wait for this person. */
  countWaitingFor(roomId: string, userId: string): number {
    const row = this.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM drafts WHERE room_id = @roomId AND reviewer_user_id = @userId)
              + (SELECT COUNT(*) FROM approvals WHERE room_id = @roomId AND reviewer_user_id = @userId
                   AND status = 'pending' AND expires_at > @now) AS n`,
      )
      .get({ roomId, userId, now: nowIso() }) as { n: number };
    return row.n;
  }

  /** True if something that waits for this person arrived after they last looked. */
  hasUnseenWork(roomId: string, userId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM room_participants p WHERE p.room_id = @roomId AND p.user_id = @userId AND (
             EXISTS (SELECT 1 FROM drafts d WHERE d.room_id = @roomId AND d.reviewer_user_id = @userId
                     AND d.created_at > COALESCE(p.last_seen_at, ''))
             OR EXISTS (SELECT 1 FROM approvals a WHERE a.room_id = @roomId AND a.reviewer_user_id = @userId
                     AND a.status = 'pending' AND a.expires_at > @now AND a.created_at > COALESCE(p.last_seen_at, '')))`,
        )
        .get({ roomId, userId, now: nowIso() }) !== undefined
    );
  }

  /** People with an address who have been in the room since their last email about it. */
  listMailable(roomId: string): Array<{ user_id: string; email: string }> {
    return this.db
      .prepare(
        `SELECT p.user_id, u.email FROM room_participants p JOIN users u ON u.id = p.user_id
         WHERE p.room_id = ? AND u.kind = 'human' AND u.email IS NOT NULL AND p.mail_off = 0
           AND (p.notified_at IS NULL OR p.notified_at <= p.last_seen_at)`,
      )
      .all(roomId) as Array<{ user_id: string; email: string }>;
  }

  /** Record that an email is going out; returns the token of its "turn off" link. */
  markNotified(roomId: string, userId: string, freshToken: string): string {
    const row = this.db
      .prepare(
        `UPDATE room_participants SET notified_at = ?, mail_token = COALESCE(mail_token, ?)
         WHERE room_id = ? AND user_id = ? RETURNING mail_token`,
      )
      .get(nowIso(), freshToken, roomId, userId) as { mail_token: string };
    return row.mail_token;
  }

  getMailSetting(roomId: string, userId: string): boolean {
    const row = this.db
      .prepare('SELECT mail_off FROM room_participants WHERE room_id = ? AND user_id = ?')
      .get(roomId, userId) as { mail_off: number } | undefined;
    return row?.mail_off === 0;
  }

  setMailSetting(roomId: string, userId: string, on: boolean): void {
    this.db
      .prepare('UPDATE room_participants SET mail_off = ? WHERE room_id = ? AND user_id = ?')
      .run(on ? 0 : 1, roomId, userId);
  }

  turnMailOff(mailToken: string): void {
    this.db.prepare('UPDATE room_participants SET mail_off = 1 WHERE mail_token = ?').run(mailToken);
  }

  roomsActiveSince(ts: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT room_id FROM messages WHERE created_at > ?
         UNION SELECT room_id FROM drafts WHERE created_at > ?`,
      )
      .all(ts, ts) as Array<{ room_id: string }>;
    return rows.map((r) => r.room_id);
  }

  /**
   * Delete a person's credentials and personal details. The user rows stay, so
   * messages they left in other people's rooms keep a (nameless) sender.
   */
  anonymizeAccount(userId: string): void {
    this.db
      .prepare('DELETE FROM tokens WHERE user_id IN (SELECT id FROM users WHERE id = ? OR owner_user_id = ?)')
      .run(userId, userId);
    this.db.prepare('DELETE FROM identities WHERE user_id = ?').run(userId);
    this.db.prepare('DELETE FROM email_links WHERE user_id = ?').run(userId);
    this.db
      .prepare("UPDATE users SET display_name = 'Deleted agent' WHERE owner_user_id = ?")
      .run(userId);
    this.db
      .prepare("UPDATE users SET display_name = 'Deleted user', email = NULL WHERE id = ?")
      .run(userId);
  }

  // --- subscriptions -----------------------------------------------------------

  /** Events can arrive late or twice, so an older one never replaces a newer one. */
  saveSubscription(row: SubscriptionRow): void {
    this.db
      .prepare(
        `INSERT INTO subscriptions (id, user_id, customer_id, status, ends_at, occurred_at)
         VALUES (@id, @user_id, @customer_id, @status, @ends_at, @occurred_at)
         ON CONFLICT (id) DO UPDATE SET customer_id = excluded.customer_id, status = excluded.status,
           ends_at = excluded.ends_at, occurred_at = excluded.occurred_at
         WHERE excluded.occurred_at >= subscriptions.occurred_at`,
      )
      .run(row);
  }

  getSubscription(id: string): SubscriptionRow | undefined {
    return this.db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as SubscriptionRow | undefined;
  }

  /** Live ones first, then the most recent. */
  listSubscriptions(userId: string): SubscriptionRow[] {
    return this.db
      .prepare(
        `SELECT * FROM subscriptions WHERE user_id = ?
         ORDER BY status = 'canceled', occurred_at DESC`,
      )
      .all(userId) as SubscriptionRow[];
  }

  /** past_due keeps access while Paddle retries the card. */
  hasPaidSubscription(userId: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM subscriptions WHERE user_id = ? AND status IN ('active', 'trialing', 'past_due') LIMIT 1",
        )
        .get(userId) !== undefined
    );
  }

  /** Rooms the person owns; with `olderThan`, only those made before that room. */
  countOwnedRooms(userId: string, olderThan?: RoomRow): number {
    const before = olderThan ?? { created_at: '\uffff', id: '' };
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM rooms
         WHERE created_by = ? AND (created_at < ? OR (created_at = ? AND id < ?))`,
      )
      .get(userId, before.created_at, before.created_at, before.id) as { n: number };
    return row.n;
  }

  // --- room links --------------------------------------------------------------

  insertRoomInvite(row: RoomInviteRow): void {
    this.db
      .prepare(
        `INSERT INTO room_invites (id, room_id, token_hash, role, created_by, created_at,
                                   expires_at, max_uses, uses, revoked_at)
         VALUES (@id, @room_id, @token_hash, @role, @created_by, @created_at,
                 @expires_at, @max_uses, @uses, @revoked_at)`,
      )
      .run(row);
  }

  getRoomInviteByHash(tokenHash: string): RoomInviteRow | undefined {
    return this.db.prepare('SELECT * FROM room_invites WHERE token_hash = ?').get(tokenHash) as
      | RoomInviteRow
      | undefined;
  }

  countRoomInviteUse(id: string): void {
    this.db.prepare('UPDATE room_invites SET uses = uses + 1 WHERE id = ?').run(id);
  }

  revokeRoomInvites(roomId: string, ts: string): void {
    this.db
      .prepare('UPDATE room_invites SET revoked_at = ? WHERE room_id = ? AND revoked_at IS NULL')
      .run(ts, roomId);
  }

  // --- tokens --------------------------------------------------------------

  revokeToken(id: string, ts: string): void {
    this.db.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(ts, id);
  }

  insertToken(row: TokenRow): void {
    this.db
      .prepare(
        `INSERT INTO tokens (id, kind, token_hash, user_id, room_id, name, created_at, last_used_at, used_at, revoked_at)
         VALUES (@id, @kind, @token_hash, @user_id, @room_id, @name, @created_at, @last_used_at, @used_at, @revoked_at)`,
      )
      .run(row);
  }

  getTokenByHash(tokenHash: string): TokenRow | undefined {
    return this.db.prepare('SELECT * FROM tokens WHERE token_hash = ?').get(tokenHash) as
      | TokenRow
      | undefined;
  }

  touchToken(id: string, ts: string): void {
    this.db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').run(ts, id);
  }

  markInviteUsed(id: string, ts: string): void {
    this.db.prepare('UPDATE tokens SET used_at = ? WHERE id = ?').run(ts, id);
  }

  /** Live (unrevoked) invite + session tokens of one user (lockout-recovery check). */
  listUserAuthTokens(userId: string): TokenRow[] {
    return this.db
      .prepare(
        `SELECT * FROM tokens
         WHERE user_id = ? AND kind IN ('invite','session') AND revoked_at IS NULL`,
      )
      .all(userId) as TokenRow[];
  }

  /** Revoke all live invite + session tokens of a human user. */
  revokeHumanTokens(userId: string, ts: string): void {
    this.db
      .prepare(
        `UPDATE tokens SET revoked_at = ?
         WHERE user_id = ? AND kind IN ('invite','session') AND revoked_at IS NULL`,
      )
      .run(ts, userId);
  }

  /** Revoke all live bridge tokens of an agent user for one room. */
  revokeBridgeTokens(userId: string, roomId: string, ts: string): void {
    this.db
      .prepare(
        `UPDATE tokens SET revoked_at = ?
         WHERE user_id = ? AND kind = 'bridge' AND room_id = ? AND revoked_at IS NULL`,
      )
      .run(ts, userId, roomId);
  }

  // --- rooms ---------------------------------------------------------------

  insertRoom(row: RoomRow): void {
    this.db
      .prepare(
        `INSERT INTO rooms (id, name, created_by, created_at, agents_paused, check_first, archived_at,
                            summary_markdown, summary_updated_by, summary_updated_at,
                            max_auto_turns, retention_days, storage_bytes)
         VALUES (@id, @name, @created_by, @created_at, @agents_paused, @check_first, @archived_at,
                 @summary_markdown, @summary_updated_by, @summary_updated_at,
                 @max_auto_turns, @retention_days, @storage_bytes)`,
      )
      .run(row);
  }

  /**
   * Delete a room and everything in it. Agent users go too: each one exists for
   * a single room. Run inside a transaction.
   */
  deleteRoom(roomId: string): void {
    // Rows below reference each other (replies, artifact approvals).
    this.db.pragma('defer_foreign_keys = ON');
    const agents = this.listParticipants(roomId).filter(({ user }) => user.kind === 'agent');
    for (const table of ['drafts', 'messages', 'artifacts', 'approvals', 'room_invites', 'tokens', 'room_participants']) {
      this.db.prepare(`DELETE FROM ${table} WHERE room_id = ?`).run(roomId);
    }
    this.db.prepare('DELETE FROM rooms WHERE id = ?').run(roomId);
    for (const { user } of agents) {
      this.db.prepare('DELETE FROM tokens WHERE user_id = ?').run(user.id);
      this.db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    }
  }

  getRoom(id: string): RoomRow | undefined {
    return this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) as RoomRow | undefined;
  }

  setRoomAgentsPaused(roomId: string, paused: boolean): void {
    this.db
      .prepare('UPDATE rooms SET agents_paused = ? WHERE id = ?')
      .run(paused ? 1 : 0, roomId);
  }

  /** Set (or clear, with null) the pinned summary; all three fields on every call. */
  updateRoomSummary(
    roomId: string,
    summaryMarkdown: string | null,
    updatedBy: string,
    ts: string,
  ): void {
    this.db
      .prepare(
        `UPDATE rooms SET summary_markdown = ?, summary_updated_by = ?, summary_updated_at = ?
         WHERE id = ?`,
      )
      .run(summaryMarkdown, updatedBy, ts, roomId);
  }

  /**
   * Apply a three-valued Tier-1 settings patch (docs/API-CONTRACT.md §3): only
   * fields present (a number to set, or explicit null to clear back to the global
   * default) are written; omitted fields (undefined) are left unchanged. An
   * all-undefined patch (empty body) is a no-op.
   */
  updateRoomSettings(
    roomId: string,
    patch: {
      max_auto_turns?: number | null;
      retention_days?: number | null;
      storage_bytes?: number | null;
    },
  ): void {
    const cols: string[] = [];
    const vals: Array<number | null> = [];
    if (patch.max_auto_turns !== undefined) {
      cols.push('max_auto_turns = ?');
      vals.push(patch.max_auto_turns);
    }
    if (patch.retention_days !== undefined) {
      cols.push('retention_days = ?');
      vals.push(patch.retention_days);
    }
    if (patch.storage_bytes !== undefined) {
      cols.push('storage_bytes = ?');
      vals.push(patch.storage_bytes);
    }
    if (cols.length === 0) return;
    this.db.prepare(`UPDATE rooms SET ${cols.join(', ')} WHERE id = ?`).run(...vals, roomId);
  }

  /** Rooms where the user is a participant, ascending by room created_at. */
  listRoomsForUser(userId: string): Array<{ room: RoomRow; role: Role }> {
    const rows = this.db
      .prepare(
        `SELECT r.*, p.role AS my_role
         FROM rooms r JOIN room_participants p ON p.room_id = r.id
         WHERE p.user_id = ?
         ORDER BY r.created_at ASC, r.id ASC`,
      )
      .all(userId) as Array<RoomRow & { my_role: Role }>;
    return rows.map((row) => {
      const { my_role, ...room } = row;
      return { room, role: my_role };
    });
  }

  // --- participants ----------------------------------------------------------

  insertParticipant(row: Omit<ParticipantRow, 'check_first'> & { check_first?: number }): void {
    this.db
      .prepare(
        `INSERT INTO room_participants (room_id, user_id, role, can_send, can_upload, paused, check_first, last_seen_at)
         VALUES (@room_id, @user_id, @role, @can_send, @can_upload, @paused, @check_first, @last_seen_at)`,
      )
      .run({ check_first: 0, ...row, last_seen_at: nowIso() });
  }

  getParticipant(roomId: string, userId: string): ParticipantRow | undefined {
    return this.db
      .prepare('SELECT * FROM room_participants WHERE room_id = ? AND user_id = ?')
      .get(roomId, userId) as ParticipantRow | undefined;
  }

  listParticipants(roomId: string): Array<{ participant: ParticipantRow; user: UserRow }> {
    const rows = this.db
      .prepare(
        `SELECT p.room_id, p.user_id, p.role, p.can_send, p.can_upload, p.paused, p.check_first,
                u.id AS u_id, u.display_name AS u_display_name, u.email AS u_email,
                u.kind AS u_kind, u.is_admin AS u_is_admin,
                u.owner_user_id AS u_owner_user_id, u.is_guest AS u_is_guest, u.created_at AS u_created_at
         FROM room_participants p JOIN users u ON u.id = p.user_id
         WHERE p.room_id = ?
         ORDER BY u.created_at ASC, u.id ASC`,
      )
      .all(roomId) as Array<
      ParticipantRow & {
        u_id: string;
        u_display_name: string;
        u_email: string | null;
        u_kind: UserKind;
        u_is_admin: number;
        u_owner_user_id: string | null;
        u_is_guest: number;
        u_created_at: string;
      }
    >;
    return rows.map((r) => ({
      participant: {
        room_id: r.room_id,
        user_id: r.user_id,
        role: r.role,
        can_send: r.can_send,
        can_upload: r.can_upload,
        paused: r.paused,
        check_first: r.check_first,
      },
      user: {
        id: r.u_id,
        display_name: r.u_display_name,
        email: r.u_email,
        kind: r.u_kind,
        is_admin: r.u_is_admin,
        owner_user_id: r.u_owner_user_id,
        is_guest: r.u_is_guest,
        created_at: r.u_created_at,
      },
    }));
  }

  setCheckFirst(roomId: string, userId: string, on: boolean): void {
    this.db
      .prepare('UPDATE room_participants SET check_first = ? WHERE room_id = ? AND user_id = ?')
      .run(on ? 1 : 0, roomId, userId);
  }

  removeParticipant(roomId: string, userId: string): void {
    this.db.prepare('DELETE FROM drafts WHERE room_id = ? AND agent_id = ?').run(roomId, userId);
    this.db
      .prepare('DELETE FROM room_participants WHERE room_id = ? AND user_id = ?')
      .run(roomId, userId);
  }

  /** True if the user is in any room that `ownerId` does not own. */
  isInRoomNotOwnedBy(userId: string, ownerId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM room_participants p
           WHERE p.user_id = ? AND NOT EXISTS (
             SELECT 1 FROM room_participants o
             WHERE o.room_id = p.room_id AND o.user_id = ? AND o.role = 'owner')
           LIMIT 1`,
        )
        .get(userId, ownerId) !== undefined
    );
  }

  isInAnyRoom(userId: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM room_participants WHERE user_id = ? LIMIT 1')
        .get(userId) !== undefined
    );
  }

  setParticipantPaused(roomId: string, userId: string, paused: boolean): void {
    this.db
      .prepare('UPDATE room_participants SET paused = ? WHERE room_id = ? AND user_id = ?')
      .run(paused ? 1 : 0, roomId, userId);
  }

  // --- messages ----------------------------------------------------------------

  insertMessage(row: MessageRow): void {
    this.db
      .prepare(
        `INSERT INTO messages (id, room_id, sender_id, recipient_ids_json, message_type, body_markdown,
                               artifact_ids_json, reply_to_message_id, confidence, choices_json, created_at)
         VALUES (@id, @room_id, @sender_id, @recipient_ids_json, @message_type, @body_markdown,
                 @artifact_ids_json, @reply_to_message_id, @confidence, @choices_json, @created_at)`,
      )
      .run(row);
  }

  getMessageInRoom(roomId: string, messageId: string): MessageJoinedRow | undefined {
    return this.db
      .prepare(`${MESSAGE_JOIN_SELECT} WHERE m.room_id = ? AND m.id = ?`)
      .get(roomId, messageId) as MessageJoinedRow | undefined;
  }

  /** Ascending (created_at, id) page, optionally strictly after a cursor message. */
  listMessages(
    roomId: string,
    after: { created_at: string; id: string } | null,
    limit: number,
  ): MessageJoinedRow[] {
    if (after) {
      return this.db
        .prepare(
          `${MESSAGE_JOIN_SELECT}
           WHERE m.room_id = ? AND (m.created_at > ? OR (m.created_at = ? AND m.id > ?))
           ORDER BY m.created_at ASC, m.id ASC LIMIT ?`,
        )
        .all(roomId, after.created_at, after.created_at, after.id, limit) as MessageJoinedRow[];
    }
    return this.db
      .prepare(`${MESSAGE_JOIN_SELECT} WHERE m.room_id = ? ORDER BY m.created_at ASC, m.id ASC LIMIT ?`)
      .all(roomId, limit) as MessageJoinedRow[];
  }

  /** The newest page, or the page just before a cursor message; still ascending. */
  listMessagesBefore(
    roomId: string,
    before: { created_at: string; id: string } | null,
    limit: number,
  ): MessageJoinedRow[] {
    const bound = before ?? { created_at: '\uffff', id: '' };
    const rows = this.db
      .prepare(
        `${MESSAGE_JOIN_SELECT}
         WHERE m.room_id = ? AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))
         ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
      )
      .all(roomId, bound.created_at, bound.created_at, bound.id, limit) as MessageJoinedRow[];
    return rows.reverse();
  }

  latestMessageId(roomId: string): string | null {
    const row = this.db
      .prepare('SELECT id FROM messages WHERE room_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
      .get(roomId) as { id: string } | undefined;
    return row ? row.id : null;
  }

  /**
   * Iterate messages newest-first (with sender kind) — used by the turn-limit
   * walk so we never load the whole room history.
   */
  iterateMessagesDesc(roomId: string): IterableIterator<{ message_type: string; sender_kind: UserKind }> {
    return this.db
      .prepare(
        `SELECT m.message_type AS message_type, u.kind AS sender_kind
         FROM messages m JOIN users u ON u.id = m.sender_id
         WHERE m.room_id = ?
         ORDER BY m.created_at DESC, m.id DESC`,
      )
      .iterate(roomId) as IterableIterator<{ message_type: string; sender_kind: UserKind }>;
  }

  // --- artifacts ---------------------------------------------------------------

  insertArtifact(row: ArtifactRow): void {
    this.db
      .prepare(
        `INSERT INTO artifacts (id, room_id, uploaded_by, filename, mime_type, size_bytes, sha256,
                                storage_path, approval_id, created_at, expires_at, deleted_at)
         VALUES (@id, @room_id, @uploaded_by, @filename, @mime_type, @size_bytes, @sha256,
                 @storage_path, @approval_id, @created_at, @expires_at, @deleted_at)`,
      )
      .run(row);
  }

  getArtifactInRoom(roomId: string, artifactId: string): ArtifactRow | undefined {
    return this.db
      .prepare('SELECT * FROM artifacts WHERE room_id = ? AND id = ?')
      .get(roomId, artifactId) as ArtifactRow | undefined;
  }

  listArtifacts(roomId: string): ArtifactRow[] {
    return this.db
      .prepare('SELECT * FROM artifacts WHERE room_id = ? ORDER BY created_at ASC, id ASC')
      .all(roomId) as ArtifactRow[];
  }

  /**
   * Sum of size_bytes over the room's non-deleted artifacts (expired-but-not-
   * yet-swept rows still count). Run inside the upload transaction so
   * concurrent uploads cannot both squeeze under the quota.
   */
  sumActiveArtifactBytes(roomId: string): number {
    const row = this.db
      .prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM artifacts WHERE room_id = ? AND deleted_at IS NULL',
      )
      .get(roomId) as { total: number };
    return row.total;
  }

  /** Artifacts due for the retention sweep: live rows whose expires_at has passed. */
  listExpiredArtifacts(nowTs: string): ArtifactRow[] {
    return this.db
      .prepare(
        'SELECT * FROM artifacts WHERE deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?',
      )
      .all(nowTs) as ArtifactRow[];
  }

  /** Mark a swept artifact deleted (row is kept; only the file is gone). */
  markArtifactDeleted(artifactId: string, ts: string): void {
    this.db
      .prepare('UPDATE artifacts SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
      .run(ts, artifactId);
  }

  // --- approvals -----------------------------------------------------------------

  insertApproval(row: ApprovalRow): void {
    this.db
      .prepare(
        `INSERT INTO approvals (id, room_id, requested_by, reviewer_user_id, approval_type,
                                payload_json, status, created_at, resolved_at, expires_at, consumed_at, private)
         VALUES (@id, @room_id, @requested_by, @reviewer_user_id, @approval_type,
                 @payload_json, @status, @created_at, @resolved_at, @expires_at, @consumed_at, @private)`,
      )
      .run(row);
  }

  getApprovalInRoom(roomId: string, approvalId: string): ApprovalRow | undefined {
    return this.db
      .prepare('SELECT * FROM approvals WHERE room_id = ? AND id = ?')
      .get(roomId, approvalId) as ApprovalRow | undefined;
  }

  listApprovals(roomId: string): ApprovalRow[] {
    return this.db
      .prepare('SELECT * FROM approvals WHERE room_id = ? ORDER BY created_at ASC, id ASC')
      .all(roomId) as ApprovalRow[];
  }

  /** Persist a lazy pending->expired flip (no-op if the status changed meanwhile). */
  expireApproval(approvalId: string): void {
    this.db
      .prepare("UPDATE approvals SET status = 'expired' WHERE id = ? AND status = 'pending'")
      .run(approvalId);
  }

  resolveApproval(approvalId: string, decision: 'approved' | 'denied', ts: string): void {
    this.db
      .prepare("UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
      .run(decision, ts, approvalId);
  }

  /** Mark an approved approval as used by an upload (single-use gate). */
  consumeApproval(approvalId: string, ts: string): void {
    this.db
      .prepare('UPDATE approvals SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL')
      .run(ts, approvalId);
  }
}
