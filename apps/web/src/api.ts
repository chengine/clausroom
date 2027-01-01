/**
 * Small typed REST client for the clausroom server (docs/API-CONTRACT.md).
 * Every response body is validated with the shared zod schemas from
 * @clausroom/protocol before it reaches app state.
 */
import {
  ApiErrorSchema,
  ApprovalSchema,
  ArtifactSchema,
  BillingSchema,
  DraftSchema,
  MessageSchema,
  MyAgentResponseSchema,
  ParticipantSchema,
  RoleSchema,
  RoomSchema,
  UserSchema,
  type AddParticipantRequest,
  type Approval,
  type ApprovalStatus,
  type Artifact,
  type Billing,
  type Draft,
  type Message,
  type MyAgentResponse,
  type Participant,
  type PostMessageRequest,
  type RespondDraftRequest,
  type Role,
  type Room,
  type RoomSettingsPatchRequest,
  type UpdateSummaryRequest,
  type User,
} from '@clausroom/protocol';
import { getServerBase } from './storage.js';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.status = status;
  }
}

export function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiClientError && err.status === 401;
}

/**
 * True for a 401 whose message mentions expiry (the sliding session TTL,
 * docs/API-CONTRACT.md §1 rule 4) — the stored session is dead for good and
 * the user needs a fresh invite token.
 */
export function isSessionExpired(err: unknown): boolean {
  return err instanceof ApiClientError && err.status === 401 && /expir/i.test(err.message);
}

export function errorText(err: unknown): string {
  if (err instanceof ApiClientError) return err.message;
  if (err instanceof Error) {
    if (err.name === 'TypeError' || /fetch/i.test(err.message)) {
      return 'Could not reach the server. Check your connection (and the server URL).';
    }
    return err.message;
  }
  return 'Something went wrong.';
}

// ---------------------------------------------------------------------------
// Response parsing helpers (wrappers checked by hand, entities via zod)
// ---------------------------------------------------------------------------

const MessagesArraySchema = MessageSchema.array();
const ParticipantsArraySchema = ParticipantSchema.array();
const ApprovalsArraySchema = ApprovalSchema.array();
const ArtifactsArraySchema = ArtifactSchema.array();

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiClientError('bad_response', `Malformed server response (${what}).`, 0);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, what: string): string {
  if (typeof value !== 'string') {
    throw new ApiClientError('bad_response', `Malformed server response (${what}).`, 0);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// ---------------------------------------------------------------------------
// Low-level fetch
// ---------------------------------------------------------------------------

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  token?: string | null;
  body?: unknown;
}

async function request(path: string, opts: RequestOptions = {}): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(`${getServerBase()}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiClientError(
      'network',
      'Could not reach the server. Check your connection (and the server URL).',
      0,
    );
  }

  if (!res.ok) {
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      // Non-JSON error body; fall through to the generic error below.
    }
    const parsed = ApiErrorSchema.safeParse(payload);
    if (parsed.success) {
      throw new ApiClientError(parsed.data.error.code, parsed.data.error.message, res.status);
    }
    throw new ApiClientError('http_error', `Request failed (HTTP ${res.status}).`, res.status);
  }

  try {
    return await res.json();
  } catch {
    throw new ApiClientError('bad_response', 'Server returned invalid JSON.', res.status);
  }
}

// ---------------------------------------------------------------------------
// Typed endpoints
// ---------------------------------------------------------------------------

export interface LoginResponse {
  session_token: string;
  user: User;
}

export async function login(inviteToken: string): Promise<LoginResponse> {
  const data = asRecord(
    await request('/api/auth/login', { method: 'POST', body: { invite_token: inviteToken } }),
    'login',
  );
  return {
    session_token: asString(data.session_token, 'session_token'),
    user: UserSchema.parse(data.user),
  };
}

export interface AuthConfig {
  /** Ways to sign in that the server offers. */
  github: boolean;
  google: boolean;
  email: boolean;
  /** The server has public pricing and terms pages. */
  site: boolean;
  /** Folder holding the desktop app's installers, when the app is offered. */
  appDownloads?: string;
}

export async function authConfig(): Promise<AuthConfig> {
  const data = asRecord(await request('/api/auth/config'), 'auth config');
  return {
    github: data.github === true,
    google: data.google === true,
    email: data.email === true,
    site: data.site === true,
    appDownloads: optionalString(data.app_downloads),
  };
}

export async function getBilling(token: string): Promise<Billing> {
  return BillingSchema.parse(await request('/api/billing', { token }));
}

/** Leave for the checkout, or for the page where a subscription is managed. */
export async function openBilling(token: string, page: 'checkout' | 'portal'): Promise<void> {
  const data = asRecord(
    await request(`/api/billing/${page}`, { method: 'POST', token, body: {} }),
    'billing',
  );
  window.location.assign(String(data.url));
}

/** Leave for GitHub or Google. The room link, if any, is handed back after sign-in. */
export async function startSignIn(provider: 'github' | 'google', roomInvite?: string): Promise<void> {
  const data = asRecord(
    await request(`/api/auth/${provider}/start`, {
      method: 'POST',
      body: roomInvite ? { room_invite: roomInvite } : {},
    }),
    'sign-in',
  );
  window.location.assign(asString(data.url, 'url'));
}

/** Email a sign-in link. A guest's `token` ties the address to what they have so far. */
export async function emailSignInLink(
  email: string,
  opts: { token?: string | null; roomInvite?: string } = {},
): Promise<void> {
  await request('/api/auth/email/start', {
    method: 'POST',
    token: opts.token,
    body: { email, ...(opts.roomInvite ? { room_invite: opts.roomInvite } : {}) },
  });
}

export async function finishEmailSignIn(
  token: string,
): Promise<LoginResponse & { room_invite?: string }> {
  const data = asRecord(
    await request('/api/auth/email/finish', { method: 'POST', body: { token } }),
    'sign-in',
  );
  return {
    session_token: asString(data.session_token, 'session_token'),
    user: UserSchema.parse(data.user),
    room_invite: optionalString(data.room_invite),
  };
}

export interface InvitePreview {
  roomName: string;
  ownerName?: string;
  agentNames: string[];
}

export async function previewInvite(roomInvite: string): Promise<InvitePreview> {
  const data = asRecord(
    await request('/api/invites/preview', { method: 'POST', body: { room_invite: roomInvite } }),
    'invite',
  );
  return {
    roomName: asString(data.room_name, 'room_name'),
    ownerName: optionalString(data.owner_name),
    agentNames: Array.isArray(data.agent_names) ? data.agent_names.map(String) : [],
  };
}

/** Join a room with its link and a name, without an account. */
export async function joinAsGuest(
  roomInvite: string,
  displayName: string,
): Promise<LoginResponse & { room: Room }> {
  const data = asRecord(
    await request('/api/invites/guest', {
      method: 'POST',
      body: { room_invite: roomInvite, display_name: displayName },
    }),
    'join room',
  );
  return {
    session_token: asString(data.session_token, 'session_token'),
    user: UserSchema.parse(data.user),
    room: RoomSchema.parse(data.room),
  };
}

export async function renameMe(token: string, displayName: string): Promise<User> {
  const data = asRecord(
    await request('/api/me', { method: 'PATCH', token, body: { display_name: displayName } }),
    'name',
  );
  return UserSchema.parse(data.user);
}

/** Emails about one room. */
export interface RoomEmails {
  available: boolean;
  address?: string;
  on: boolean;
}

export async function getRoomEmails(token: string, roomId: string): Promise<RoomEmails> {
  const data = asRecord(await request(`/api/rooms/${roomId}/notifications`, { token }), 'emails');
  return { available: data.available === true, address: optionalString(data.address), on: data.on === true };
}

export async function setRoomEmails(token: string, roomId: string, on: boolean): Promise<void> {
  await request(`/api/rooms/${roomId}/notifications`, { method: 'PUT', token, body: { on } });
}

// --- messages of my agent that wait for me (contract §4a) ---

export async function getDrafts(token: string, roomId: string): Promise<Draft[]> {
  const data = asRecord(await request(`/api/rooms/${roomId}/drafts`, { token }), 'drafts');
  return DraftSchema.array().parse(data.drafts);
}

export async function respondDraft(
  token: string,
  roomId: string,
  draftId: string,
  body: RespondDraftRequest,
): Promise<void> {
  await request(`/api/rooms/${roomId}/drafts/${draftId}/respond`, { method: 'POST', token, body });
}

export async function setCheckFirst(
  token: string,
  roomId: string,
  checkFirst: boolean,
): Promise<Participant> {
  const data = asRecord(
    await request(`/api/rooms/${roomId}/my-agent`, {
      method: 'PATCH',
      token,
      body: { check_first: checkFirst },
    }),
    'agent',
  );
  return ParticipantSchema.parse(data.participant);
}

/** Revoke this session on the server. */
export async function logout(token: string): Promise<void> {
  await request('/api/auth/logout', { method: 'POST', token });
}

export async function deleteAccount(token: string): Promise<void> {
  await request('/api/me', { method: 'DELETE', token });
}

export async function deleteRoom(token: string, roomId: string): Promise<void> {
  await request(`/api/rooms/${roomId}`, { method: 'DELETE', token });
}

/** Mint a shareable room link token (owner only). */
export async function createRoomInvite(
  token: string,
  roomId: string,
): Promise<{ room_invite: string; expires_at: string }> {
  const data = asRecord(
    await request(`/api/rooms/${roomId}/invites`, { method: 'POST', token, body: {} }),
    'room link',
  );
  return {
    room_invite: asString(data.room_invite, 'room_invite'),
    expires_at: asString(data.expires_at, 'expires_at'),
  };
}

/** Turn off every link for the room (owner only). */
export async function revokeRoomInvites(token: string, roomId: string): Promise<void> {
  await request(`/api/rooms/${roomId}/invites`, { method: 'DELETE', token });
}

export async function acceptRoomInvite(token: string, roomInvite: string): Promise<Room> {
  const data = asRecord(
    await request('/api/invites/accept', { method: 'POST', token, body: { room_invite: roomInvite } }),
    'join room',
  );
  return RoomSchema.parse(data.room);
}

export interface RoomMembership {
  room: Room;
  my_role: Role;
  last?: { sender: string; text: string; at: string };
  unread: number;
  /** Things in the room that wait for the caller's decision. */
  waiting: number;
}

export interface MeResponse {
  user: User;
  rooms: RoomMembership[];
}

export async function me(token: string): Promise<MeResponse> {
  const data = asRecord(await request('/api/me', { token }), 'me');
  const roomsRaw = Array.isArray(data.rooms) ? data.rooms : [];
  return {
    user: UserSchema.parse(data.user),
    rooms: roomsRaw.map((entry) => {
      const rec = asRecord(entry, 'rooms[]');
      const last = rec.last_message ? asRecord(rec.last_message, 'last_message') : null;
      return {
        room: RoomSchema.parse(rec.room),
        my_role: RoleSchema.parse(rec.my_role),
        ...(last
          ? { last: { sender: String(last.sender_name), text: String(last.text), at: String(last.created_at) } }
          : {}),
        unread: optionalNumber(rec.unread) ?? 0,
        waiting: optionalNumber(rec.waiting) ?? 0,
      };
    }),
  };
}

export async function createRoom(token: string, name: string, checkFirst: boolean): Promise<Room> {
  const data = asRecord(
    await request('/api/rooms', { method: 'POST', token, body: { name, check_first: checkFirst } }),
    'create room',
  );
  return RoomSchema.parse(data.room);
}

export interface RoomDetail {
  room: Room;
  participants: Participant[];
  my_role: Role;
  /** Optional: servers may expose AGENT_ROOM_PUBLIC_BASE_URL for UI snippets. */
  public_base_url?: string;
  /** Effective AGENT_ROOM_MAX_AUTO_TURNS (agents stop after this many). */
  max_auto_turns?: number;
}

export async function getRoom(token: string, roomId: string): Promise<RoomDetail> {
  const data = asRecord(await request(`/api/rooms/${roomId}`, { token }), 'room');
  return {
    room: RoomSchema.parse(data.room),
    participants: ParticipantsArraySchema.parse(data.participants),
    my_role: RoleSchema.parse(data.my_role),
    public_base_url: optionalString(data.public_base_url),
    max_auto_turns: optionalNumber(data.max_auto_turns),
  };
}

/**
 * PUT /api/rooms/:id/summary — set (or clear, with null) the pinned room
 * summary. Returns the updated Room (summary_* fields included).
 */
export async function updateSummary(
  token: string,
  roomId: string,
  summaryMarkdown: string | null,
): Promise<Room> {
  const body: UpdateSummaryRequest = { summary_markdown: summaryMarkdown };
  const data = asRecord(
    await request(`/api/rooms/${roomId}/summary`, { method: 'PUT', token, body }),
    'update summary',
  );
  return RoomSchema.parse(data.room);
}

/**
 * PATCH /api/rooms/:id/settings — update this room's Tier-1 per-room setting
 * overrides live (OWNER only; docs/API-CONTRACT.md §3). Each field is optional
 * and three-valued: omit = leave unchanged, `null` = clear back to the server
 * global default, a number = set the override. Returns the updated Room with the
 * recomputed `effective_settings`; the server also broadcasts `room_updated`.
 */
export async function patchRoomSettings(
  token: string,
  roomId: string,
  patch: RoomSettingsPatchRequest,
): Promise<Room> {
  const data = asRecord(
    await request(`/api/rooms/${roomId}/settings`, { method: 'PATCH', token, body: patch }),
    'room settings',
  );
  return RoomSchema.parse(data.room);
}

export async function getMessages(
  token: string,
  roomId: string,
  page: { after: string } | { before: string } | { latest: 'true' },
  limit: number,
): Promise<Message[]> {
  const qs = new URLSearchParams({ ...page, limit: String(limit) }).toString();
  const data = asRecord(
    await request(`/api/rooms/${roomId}/messages?${qs}`, { token }),
    'messages',
  );
  return MessagesArraySchema.parse(data.messages);
}

export async function postMessage(
  token: string,
  roomId: string,
  body: PostMessageRequest,
): Promise<Message> {
  const data = asRecord(
    await request(`/api/rooms/${roomId}/messages`, { method: 'POST', token, body }),
    'post message',
  );
  return MessageSchema.parse(data.message);
}

export async function getApprovals(
  token: string,
  roomId: string,
  status?: ApprovalStatus,
): Promise<Approval[]> {
  const qs = status ? `?status=${status}` : '';
  const data = asRecord(await request(`/api/rooms/${roomId}/approvals${qs}`, { token }), 'approvals');
  return ApprovalsArraySchema.parse(data.approvals);
}

export async function respondApproval(
  token: string,
  roomId: string,
  approvalId: string,
  decision: 'approved' | 'denied',
): Promise<Approval> {
  const data = asRecord(
    await request(`/api/rooms/${roomId}/approvals/${approvalId}/respond`, {
      method: 'POST',
      token,
      body: { decision },
    }),
    'respond approval',
  );
  return ApprovalSchema.parse(data.approval);
}

export async function getArtifacts(token: string, roomId: string): Promise<Artifact[]> {
  const data = asRecord(await request(`/api/rooms/${roomId}/artifacts`, { token }), 'artifacts');
  return ArtifactsArraySchema.parse(data.artifacts);
}

export async function getArtifact(
  token: string,
  roomId: string,
  artifactId: string,
): Promise<Artifact> {
  const data = asRecord(
    await request(`/api/rooms/${roomId}/artifacts/${artifactId}`, { token }),
    'artifact',
  );
  return ArtifactSchema.parse(data.artifact);
}

export interface PauseResult {
  room?: Room;
  participant?: Participant;
}

export async function pause(
  token: string,
  roomId: string,
  target: 'all_agents' | string,
  paused: boolean,
): Promise<PauseResult> {
  const data = asRecord(
    await request(`/api/rooms/${roomId}/pause`, { method: 'POST', token, body: { target, paused } }),
    'pause',
  );
  const result: PauseResult = {};
  if (data.room !== undefined && data.room !== null) result.room = RoomSchema.parse(data.room);
  if (data.participant !== undefined && data.participant !== null) {
    result.participant = ParticipantSchema.parse(data.participant);
  }
  return result;
}

export interface AddParticipantResult {
  participant: Participant;
  invite_token?: string;
  bridge_token?: string;
  join_command?: string;
}

export async function addParticipant(
  token: string,
  roomId: string,
  body: AddParticipantRequest,
): Promise<AddParticipantResult> {
  const data = asRecord(
    await request(`/api/rooms/${roomId}/participants`, { method: 'POST', token, body }),
    'add participant',
  );
  return {
    participant: ParticipantSchema.parse(data.participant),
    invite_token: optionalString(data.invite_token),
    bridge_token: optionalString(data.bridge_token),
    join_command: optionalString(data.join_command),
  };
}

/**
 * POST /api/rooms/:id/my-agent — self-service agent provisioning for a logged-in
 * human participant (docs/API-CONTRACT.md §3). Creates the caller's agent (or
 * rotates its bridge token if one already exists) and returns the raw bridge
 * token plus a ready-to-run `join_command` — both shown exactly once. The guest
 * runs the one command locally to attach their agent, so no token is relayed by
 * hand.
 */
export async function provisionMyAgent(
  token: string,
  roomId: string,
  agentName?: string,
): Promise<MyAgentResponse> {
  const body = agentName ? { agent_name: agentName, role: 'agent' } : { role: 'agent' };
  const data = await request(`/api/rooms/${roomId}/my-agent`, { method: 'POST', token, body });
  return MyAgentResponseSchema.parse(data);
}

export interface RotateTokenResult {
  invite_token?: string;
  bridge_token?: string;
  join_command?: string;
}

/** Remove a participant, and any agents they own, from the room (owner only). */
export async function removeParticipant(
  token: string,
  roomId: string,
  userId: string,
): Promise<void> {
  await request(`/api/rooms/${roomId}/participants/${userId}`, { method: 'DELETE', token });
}

export async function rotateParticipantToken(
  token: string,
  roomId: string,
  userId: string,
): Promise<RotateTokenResult> {
  const data = asRecord(
    await request(`/api/rooms/${roomId}/participants/${userId}/token`, { method: 'POST', token }),
    'rotate token',
  );
  return {
    invite_token: optionalString(data.invite_token),
    bridge_token: optionalString(data.bridge_token),
    join_command: optionalString(data.join_command),
  };
}

// ---------------------------------------------------------------------------
// Authenticated file downloads (Authorization header, so no plain <a href>)
// ---------------------------------------------------------------------------

async function downloadBlob(token: string, path: string, filename: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${getServerBase()}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    throw new ApiClientError('network', 'Could not reach the server for the download.', 0);
  }
  if (!res.ok) {
    // Surface the server's exact error message (e.g. "Artifact expired or
    // deleted.") instead of a bare HTTP status.
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      // Non-JSON error body; fall through to the generic error below.
    }
    const parsed = ApiErrorSchema.safeParse(payload);
    if (parsed.success) {
      throw new ApiClientError(parsed.data.error.code, parsed.data.error.message, res.status);
    }
    throw new ApiClientError('http_error', `Download failed (HTTP ${res.status}).`, res.status);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function downloadTranscript(token: string, roomId: string): Promise<void> {
  return downloadBlob(token, `/api/rooms/${roomId}/export.md`, `${roomId}-transcript.md`);
}

export function downloadArtifact(token: string, artifact: Artifact): Promise<void> {
  return downloadBlob(
    token,
    `/api/rooms/${artifact.room_id}/artifacts/${artifact.id}/download`,
    artifact.filename,
  );
}
