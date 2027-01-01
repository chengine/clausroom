# clausroom API Contract (BINDING)

Version 0.1.0 — this document is the single source of truth for the server
(`@clausroom/server`), web UI (`@clausroom/web`), and bridge (`clausroom-bridge`)
implementations. Where this document and code disagree, this document wins.
All shared enums, defaults, id/token formats, and wire schemas are implemented in
`@clausroom/protocol` (`packages/protocol`) — import them, do not redeclare them.

Conventions used below:

- All timestamps are ISO-8601 UTC strings with milliseconds, e.g. `"2026-07-02T19:04:05.123Z"`.
- All ids are `<prefix>_<24 hex>` from `genId()`: `user_`, `room_`, `msg_`, `art_`, `apr_`, `tok_`.
- All JSON request/response bodies are `Content-Type: application/json` unless stated
  (artifact upload is multipart; artifact download and transcript export are streams).
- `snake_case` everywhere on the wire.
- Booleans are JSON `true`/`false` on the wire even though SQLite stores 0/1.

---

## 1. Authentication

Three bearer token kinds, distinguishable by prefix (see `TOKEN_PREFIXES`). Shareable
room links (`arrl_`, §1a) are not bearer tokens: they only let a signed-in person join.

| Kind    | Prefix  | Format               | Held by            | Purpose |
|---------|---------|----------------------|--------------------|---------|
| invite  | `arit_` | `arit_` + 32 hex     | invited human      | Single-use; exchanged for a session token at login. |
| session | `arst_` | `arst_` + 32 hex     | human browser      | Authenticates all human REST/WS calls. |
| bridge  | `arbt_` | `arbt_` + 32 hex     | local bridge       | Authenticates an agent user; scoped to one room. |

Rules (BINDING):

1. The server stores **only** `sha256Hex(token)` in `tokens.token_hash`. Raw tokens
   appear exactly once: in the API response (or stdout bootstrap line) that mints them.
2. HTTP auth: `Authorization: Bearer <token>`. Missing/unknown/revoked/used tokens →
   `401 unauthorized`.
3. WebSocket auth: the token travels as a subprotocol or as the `token` query
   parameter (see §8).
4. **Session expiry (sliding).** A session token is expired when
   `max(last_used_at, created_at) + AGENT_ROOM_SESSION_TTL_DAYS < now`
   (`AGENT_ROOM_SESSION_TTL_DAYS` is a float number of days, default 30 =
   `DEFAULTS.SESSION_TTL_DAYS`). Using an expired session token →
   `401 unauthorized` with message exactly:
   `"Session expired. Ask the room owner for a fresh invite/token."`
   Sliding renewal: on each successful authenticated use of a session token the
   server refreshes `tokens.last_used_at`, throttled to **at most once per hour**
   per token (so an active session never expires; an idle one dies after the TTL).
   Session tokens remain revocable (rotation revokes them). **Invite and bridge
   tokens are unaffected** — they never TTL-expire; their `last_used_at` updates
   stay best-effort (may be throttled to 1/min).
5. Bridge tokens are bound to `(user_id, room_id)`. A bridge token used against any
   other room → `403 forbidden`.
6. Invite tokens are single-use: `tokens.used_at` is set at login; any reuse → `401 unauthorized`.

### POST /api/auth/login

Exchange a single-use invite token for a session token. No `Authorization` header required.

Request (`LoginRequest`):

```json
{ "invite_token": "arit_9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c" }
```

Response `200`:

```json
{
  "session_token": "arst_0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d",
  "user": {
    "id": "user_1a2b3c4d5e6f708192a3b4c5",
    "display_name": "Host",
    "kind": "human",
    "is_admin": true,
    "owner_user_id": null,
    "created_at": "2026-07-02T19:00:00.000Z"
  }
}
```

Side effects: marks the invite token used (`used_at`); mints and stores the hash of a
new session token for the same user.

Errors: `401 unauthorized` (unknown, revoked, or already-used invite token),
`422 validation` (malformed body).

### GET /api/me

Auth: session or bridge token.

Response `200`:

```json
{
  "user": { "id": "user_1a2b3c4d5e6f708192a3b4c5", "display_name": "Host", "kind": "human", "is_admin": true, "owner_user_id": null, "created_at": "2026-07-02T19:00:00.000Z" },
  "rooms": [
    {
      "room": { "id": "room_a1b2c3d4e5f60718293a4b5c", "name": "Project Debug Room", "created_by": "user_1a2b3c4d5e6f708192a3b4c5", "created_at": "2026-07-02T19:01:00.000Z", "agents_paused": false, "archived_at": null, "summary_markdown": null, "summary_updated_by": null, "summary_updated_at": null },
      "my_role": "owner"
    }
  ]
}
```

`rooms` lists every room where the caller is a participant, ascending by `created_at`. Each entry
also has `last_message` (`{ sender_name, text, created_at }` or `null`), `unread` (messages from
others since the caller last had the room open, at most 50) and `waiting` (drafts and approval
requests that need the caller's decision). `user.guest` is `true` for a guest (§1a).

### Web join links (`/join`)

To eliminate manual token relay, the web UI serves a `/join` route that reads its
credential from the URL **fragment** (`location.hash`) — never the query string —
so the token is never sent to the server as a query parameter and never lands in
access logs or the `Referer` header. Two link shapes are defined:

| Link | Shape | Delivered over | Purpose |
|------|-------|----------------|---------|
| Guest human join | `<public_base_url>/join#i=<arit_ invite>` | trusted channel / in-app | Single-use: the browser exchanges the invite for a session and routes into the room. |
| Host magic-login | `http://127.0.0.1:<port>/join#s=<arst_ session>` | localhost only (printed by host setup) | The browser stores the session directly (no invite exchange) and routes in. |

`<public_base_url>` is `AGENT_ROOM_PUBLIC_BASE_URL` when set (else the browser
origin); it is also returned as `public_base_url` by `GET /api/rooms/:id` (§3).

**`/join` client behavior (BINDING):**

1. Read `location.hash`; parse the fragment as `key=value`. Recognize these
   keys: `i` (an `arit_` invite) and `s` (an `arst_` session). If both are present,
   `s` wins. §1a adds `r`, `m` and `e`.
2. For `i=<invite>`: `POST /api/auth/login` with `{ invite_token }`; on success
   store the returned `session_token` as the active session.
3. For `s=<session>`: store the session token directly (no server call to
   authenticate — the first authenticated request, e.g. `GET /api/me`, validates it).
4. **Immediately strip the fragment** from the URL (`history.replaceState` to the
   bare `/join` path or the room path) so the credential is not left in the address
   bar, history, or any later `Referer`.
5. Resolve the landing room via `GET /api/me`: route into the caller's most-recently
   created room, or the rooms home when they belong to none.
6. On any error (missing/garbled fragment, `401` from login on a used/unknown/expired
   invite, network failure) show a friendly message and fall back to the manual
   invite/session-token entry form (the existing login screen).

Invite links are single-use (§1 rule 6): a second visit to the same `#i=` link
fails login and drops to the manual fallback. The fragment credential is a bearer
token — treat these links as secrets and deliver them over a trusted channel.

---

## 1a. Accounts and room links

People join a room as **guests** with its link and a name, on any server. Accounts are
optional: each way to sign in (GitHub, Google, emailed link) is on when it is configured (§10),
and its endpoints answer `404` otherwise.

An account can have several identities: GitHub id, Google id, and at most one owner per verified
email address. Signing in another way opens the same account when the provider proves the same
address. Google proves it only for `gmail.com` and Workspace (`hd`) addresses. GitHub proves it
for its primary verified address.

### GET /api/auth/config

No auth. `200`: `{ "github": true, "google": true, "email": true, "signups": "invited", "site": true, "app_downloads": "https://…" }`.
`github`, `google`, `email`: the ways to sign in. `site`: the public pages are on. `app_downloads`:
the folder holding `clausroom-mac.dmg` and `clausroom-windows.exe`, or `null` when the
desktop app is not offered.

### POST /api/auth/\<github|google\>/start

No auth. Body `{ "room_invite"?: "arrl_…" }`. `200`: `{ "url": "https://github.com/login/oauth/authorize?…" }`,
the address to send the browser to. Also sets an HttpOnly, `SameSite=Lax` cookie that
ties the sign-in to this browser for 10 minutes. The flow uses `state` and PKCE.

### GET /api/auth/\<github|google\>/callback

The provider returns here; register `<public_base_url>/api/auth/<provider>/callback` as the OAuth
app's callback. Always answers `303` to one of:

| Location | Meaning |
|---|---|
| `/join#s=<arst_ session>` | Signed in. `&r=<arrl_ link>` is added when the sign-in began from a room link; the client then accepts it. |
| `/join#e=cancelled` | The person declined there. |
| `/join#e=not_invited` | No account, and sign-ups are by invitation. |
| `/join#e=failed` | Anything else, such as an expired or foreign flow. |

A first sign-in creates the account. While `AGENT_ROOM_SIGNUPS` is `invited`, that needs
a live room link or a **verified** address listed in `AGENT_ROOM_SIGNUP_EMAILS`.

### POST /api/auth/email/start

No auth needed. Body `{ "email", "room_invite"? }`. Emails `<public_base_url>/join#m=<token>`, which
works once, for 30 minutes. Answers `200` `{ "ok": true }` whether or not the address has an
account. With a guest's session in `Authorization`, the address is added to that guest. At most 5
emails per address and 20 per IP an hour (`429 rate_limited`).

### POST /api/auth/email/finish

No auth. Body `{ "token" }`. `200`: `{ "session_token", "user", "room_invite": string | null }`. The
page asks for a button press first, because mail scanners open links. `404` for a used or old link,
`403` when sign-ups are by invitation. For a guest's link: the guest becomes an account and their
earlier sessions end; if the address already has an account, the guest's rooms, messages and agents
move to it.

### POST /api/invites/preview

No auth. Body `{ "room_invite" }`. `200`: `{ "room_name", "owner_name", "agent_names" }`; `404` for a
link that no longer works.

### POST /api/invites/guest

No auth. Body `{ "room_invite", "display_name" }`. Joins the room as a new guest. `201`:
`{ "session_token", "user", "room" }`. `409 conflict` when someone in the room has that name. At most
30 an hour per IP. A guest can do everything a person in the room can, except open rooms
(`403` on `POST /api/rooms`), until they add an address.

### PATCH /api/me

Session auth. Body `{ "display_name" }`. `200`: `{ "user" }`.

### POST /api/auth/logout

Session auth. Revokes the calling session and closes its sockets (`4001`). `200`: `{ "ok": true }`.

### DELETE /api/me

Session auth. Deletes the account: rooms it owns are deleted (as below); it and its
agents leave every other room; its name, email, GitHub link, and tokens are erased.
Its messages in other people's rooms stay, sent by "Deleted user". `200`: `{ "ok": true }`.
The server admin gets `409 conflict`.

### POST /api/rooms/:id/invites

Auth: room **owner**. Body `{ "role"?: "human" | "observer" }` (default `human`). `201`:
`{ "room_invite": "arrl_…", "expires_at": "…", "max_uses": 50 }`. The link is
`<public_base_url>/join#r=<room_invite>`. It lasts 7 days and 50 joins, is shown once,
and only its hash is stored.

### DELETE /api/rooms/:id/invites

Auth: room **owner**. Turns off every link to the room. Removing a participant does this
too, so that they cannot return through an old link. `200`: `{ "ok": true }`.

### POST /api/invites/accept

Session auth. Body `{ "room_invite": "arrl_…" }`. Adds the caller to the room and answers
`200` `{ "room": Room }`; accepting again changes nothing. A link that is unknown, off,
expired, or used up → `404 not_found`.

### DELETE /api/rooms/:id

Auth: room **owner**. Permanently deletes the room, its messages, files, approvals, links
and agents. Its sockets close with `4004`. `200`: `{ "ok": true }`.

---

## 1b. Plans and payments

Optional, for servers run as a product. Plan limits are on when `AGENT_ROOM_FREE_ROOMS` is
set. A room's limits come from its owner's plan; the server admin is never limited.

| | Free | Paid |
|---|---|---|
| Rooms owned | `AGENT_ROOM_FREE_ROOMS` | 25 |
| People per room (agents are not counted) | 5 | 50 |
| Files per room | `AGENT_ROOM_ROOM_STORAGE_BYTES` | up to `AGENT_ROOM_MAX_ROOM_STORAGE_BYTES` |

Going over → `402 plan_limit`. When an owner has more rooms than their plan covers, their
oldest rooms stay open and the others refuse messages and uploads with `402 plan_limit`;
they can still be read, exported and deleted.

- `GET /api/billing` (session): `Billing`, the caller's plan and usage.
- `POST /api/billing/checkout` (session): `{ "url" }`, where the caller can subscribe.
  Already subscribed → `409 conflict`.
- `POST /api/billing/portal` (session): `{ "url" }`, Paddle's page for changing the card,
  invoices and cancelling. No subscription → `404 not_found`.
- `POST /api/billing/webhook`: Paddle's `subscription.*` events. The `Paddle-Signature`
  HMAC must be valid and at most 5 minutes old, else `401 unauthorized`. An event with an
  older `occurred_at` than the stored one is ignored.
- `GET /api/billing/paddle` (no auth): `{ "token", "sandbox" }` for the `/pay` page.

A subscription whose status is `active`, `trialing` or `past_due` is paid. Only signed events
change a plan. The checkout, portal, webhook and `/pay` exist only when the `PADDLE_*`
variables are set; if Paddle does not answer → `502`. Deleting an account cancels its
subscription immediately first, and does nothing if that fails.

`/pricing`, `/terms`, `/privacy` and `/refunds` are served when `AGENT_ROOM_SELLER_NAME` and
`AGENT_ROOM_SUPPORT_EMAIL` are set.

---

## 1c. Notification emails

On when email is configured (§10). `AGENT_ROOM_NOTIFY_DELAY_SECONDS` after something new, each
person with an address who has not had the room open since gets one email: who wrote, the start of
the newest message, how many more there are, and whether something waits for their decision. No
other email about that room follows until they have been back. A person's own agents' messages do
not count, and agents get none. The page sends the `seen` frame (§8) while a person is there.

- `GET /api/rooms/:id/notifications`: session auth. `{ "available", "address", "on" }`.
- `PUT /api/rooms/:id/notifications`: session auth. Body `{ "on" }`.
- `GET /mail/off?t=<token>` shows a button, and `POST` to the same address turns the emails for
  that room off. No auth; the token is in each email, which also carries `List-Unsubscribe`.

---

## 2. Bootstrap (first run)

On startup with an **empty database** (no rows in `users`), the server must:

1. Create an admin human user: `display_name` `"Host"`, `kind` `"human"`, `is_admin` true.
2. Create a singleton system user: `display_name` `"System"`, `kind` `"system"`
   (used as the sender of server-generated `system_event` messages; it is never a
   room participant and has no tokens).
3. Mint a one-time invite token for Host and print exactly this line to stdout:

```text
CLAUSROOM_BOOTSTRAP_INVITE arit_<32 hex>
```

4. Once the HTTP server is listening, print exactly this line to stdout:

```text
CLAUSROOM_LISTENING <actual-port>
```

`AGENT_ROOM_PORT=0` is supported: the OS assigns an ephemeral port and the
`CLAUSROOM_LISTENING` line reports the real port. Both lines are machine-readable
(single line, single space separator, nothing else on the line) — the smoke test
parses them. `CLAUSROOM_LISTENING` is printed on **every** startup;
`CLAUSROOM_BOOTSTRAP_INVITE` only when the DB was just bootstrapped.

**Owner-lockout recovery.** On startup with a **non-empty** database, for each
**admin human** (`is_admin` true — the bootstrap Host) who holds no usable
credential at all — every invite token used or revoked, and every session token
revoked or TTL-expired (§1 rule 4) — the server mints a fresh single-use invite
for that user and prints exactly one line per recovered admin:

```text
CLAUSROOM_RECOVERY_INVITE arit_<32 hex>
```

Same machine-readable format as the bootstrap line. This is the in-band escape
from session expiry locking out the sole owner (minting invites normally
requires an authenticated owner session); it triggers only via a server
restart, never while running, and never for non-admin users.

---

## 3. Rooms & participants

Role semantics: `owner` (room creator, manages participants/tokens), `human`,
`agent`, `observer` (read-only human; `can_send` false). Participants created via the
API default to `can_send` true (false for `observer`) and `can_upload` true, `paused` false.

### POST /api/rooms

Auth: **human session token only** (bridge tokens → `403 forbidden`).

Request (`CreateRoomRequest`): `{ "name": "Project Debug Room", "check_first"?: false }`.
`check_first` is the starting value for agents that join (§4a).

Response `201`:

```json
{ "room": { "id": "room_a1b2c3d4e5f60718293a4b5c", "name": "Project Debug Room", "created_by": "user_1a2b3c4d5e6f708192a3b4c5", "created_at": "2026-07-02T19:01:00.000Z", "agents_paused": false, "archived_at": null, "summary_markdown": null, "summary_updated_by": null, "summary_updated_at": null } }
```

Side effect: the creator is inserted as a participant with role `owner`.

### GET /api/rooms/:id

Auth: any participant (session or bridge).

Response `200`:

```json
{
  "room": { "id": "room_a1b2c3d4e5f60718293a4b5c", "name": "Project Debug Room", "created_by": "user_1a2b3c4d5e6f708192a3b4c5", "created_at": "2026-07-02T19:01:00.000Z", "agents_paused": false, "archived_at": null, "summary_markdown": null, "summary_updated_by": null, "summary_updated_at": null, "max_auto_turns": null, "retention_days": null, "storage_bytes": null, "effective_settings": { "max_auto_turns": 50, "retention_days": 30, "storage_bytes": 1073741824 } },
  "participants": [
    {
      "room_id": "room_a1b2c3d4e5f60718293a4b5c",
      "user_id": "user_1a2b3c4d5e6f708192a3b4c5",
      "role": "owner",
      "can_send": true,
      "can_upload": true,
      "paused": false,
      "user": { "id": "user_1a2b3c4d5e6f708192a3b4c5", "display_name": "Host", "kind": "human", "is_admin": true, "owner_user_id": null, "created_at": "2026-07-02T19:00:00.000Z" }
    }
  ],
  "my_role": "owner",
  "max_auto_turns": 50,
  "public_base_url": "https://agent-room-host.tailnet.ts.net"
}
```

The top-level `max_auto_turns` is the room's **effective** turn limit — identical
to `room.effective_settings.max_auto_turns` (the UI compares the current run with it),
retained here for backward compatibility. `public_base_url` is present only when
`AGENT_ROOM_PUBLIC_BASE_URL` is set; the web UI uses it as the server URL in
onboarding snippets instead of the browser origin. The `room` object carries the
per-room setting overrides and their resolved `effective_settings` — see
**Per-room settings** below.

Errors: `404 not_found` if the room does not exist **or** the caller is not a
participant (do not leak room existence to non-participants; this rule applies to
every `/api/rooms/:id/**` route).

### POST /api/rooms/:id/participants

Auth: room **owner** only (`403 forbidden` otherwise).

Request (`AddParticipantRequest`):

```json
{ "display_name": "Teacher's Agent", "kind": "agent", "role": "agent", "owner_user_id": "user_9teacher9teacher9teache9" }
```

Behavior: creates a new user (`kind` human or agent), inserts them as a participant
with the given role, and mints a token whose raw value is shown **once**, in this
response only:

- `kind: "human"` → mints an **invite** token (`arit_`, `tokens.room_id` null):

```json
{
  "participant": { "room_id": "room_a1b2c3d4e5f60718293a4b5c", "user_id": "user_9teacher9teacher9teache9", "role": "human", "can_send": true, "can_upload": true, "paused": false, "user": { "id": "user_9teacher9teacher9teache9", "display_name": "Teacher", "kind": "human", "is_admin": false, "owner_user_id": null, "created_at": "2026-07-02T19:02:00.000Z" } },
  "invite_token": "arit_5f4e3d2c1b0a99887766554433221100aabbccdd"
}
```

- `kind: "agent"` → mints a **bridge** token (`arbt_`, `tokens.room_id` = this room):

```json
{
  "participant": { "room_id": "room_a1b2c3d4e5f60718293a4b5c", "user_id": "user_agent7agent7agent7agen", "role": "agent", "can_send": true, "can_upload": true, "paused": false, "user": { "id": "user_agent7agent7agent7agen", "display_name": "Teacher's Agent", "kind": "agent", "is_admin": false, "owner_user_id": "user_9teacher9teacher9teache9", "created_at": "2026-07-02T19:03:00.000Z" } },
  "bridge_token": "arbt_00112233445566778899aabbccddeeff00112233",
  "join_command": "npx -y clausroom-bridge join eyJ2IjoxLCJzZXJ2ZXJfdXJsIjoi..."
}
```

`join_command` is the same one-command attach as `POST …/my-agent` below.

Rules: for agents, `owner_user_id` defaults to the caller; if provided it must be a
**human participant of this room**, else `422 validation`. For humans,
`owner_user_id` is ignored and stored as null. Status: `201`.

### POST /api/rooms/:id/participants/:userId/token

Auth: room **owner** only. Rotates the token for participant `:userId` in this room:
revokes (sets `revoked_at` on) all of that user's previous tokens for this room —
for humans this means all their invite **and session** tokens; for agents all their
bridge tokens for this room — then mints a new one.

Response `200` — humans get a fresh single-use invite, agents a fresh bridge token:

```json
{ "bridge_token": "arbt_ffeeddccbbaa99887766554433221100ffeeddcc", "join_command": "npx -y clausroom-bridge join eyJ2IjoxLCJzZXJ2ZXJfdXJsIjoi..." }
```

or

```json
{ "invite_token": "arit_a0b1c2d3e4f5a0b1c2d3e4f5a0b1c2d3e4f5a0b1" }
```

An invite logs in as the target's whole identity, so a human's token can be rotated
only if the caller owns **every** room that person is in (rotating your own is always
allowed). Otherwise → `409 conflict`, and nothing is revoked or minted. The owner can
still remove them (below). The same applies to someone who signs in with their own
account (§1a).

Side effect: the revoked tokens' open WebSockets are closed with `4001` before the
response is sent, and receive no later frames.

Errors: `404 not_found` (no such participant in this room), `409 conflict` (above).

### DELETE /api/rooms/:id/participants/:userId

Auth: room **owner** only. Removes the participant, plus any agents they own in this
room, and revokes those agents' bridge tokens for this room. A human left in no room
at all also has their invite and session tokens revoked; one who is still in another
room keeps their login. Messages and artifacts stay.

Response `200`: `{ "removed_user_ids": ["user_…"] }`

Side effects: the removed users' WebSockets in this room are closed with `4003`, and
`participant_removed` is broadcast once per removed user.

Errors: `404 not_found` (no such participant), `422 validation` (the owner removing
themselves).

### POST /api/rooms/:id/my-agent

Auth: **the caller must be an authenticated HUMAN participant of this room** (session
token; bridge tokens and non-participants → `403 forbidden` — non-participants get
`404 not_found` per the `/api/rooms/:id/**` hiding rule). Self-service agent
provisioning: it lets a logged-in guest mint/rotate **their own** agent's bridge
token in-app, so the room owner no longer has to relay bridge tokens out of band.
This is in addition to the owner-driven `POST /api/rooms/:id/participants`, which
stays as-is.

Request (`MyAgentRequestSchema`):

```json
{ "agent_name": "Timothy's Agent", "role": "agent" }
```

Both fields optional: `role` defaults to `"agent"` (the only accepted value;
anything else → `422 validation`); `agent_name` names a **newly created** agent and
is ignored when rotating.

Behavior (BINDING):

- **Ownership scope.** "The caller's agent" is the agent participant of this room
  whose user `owner_user_id` == the caller's user id. A caller owns at most one such
  agent for the purposes of this endpoint.
- **Rotate if it exists:** if the caller already owns an agent participant in this
  room, revoke all of that agent's bridge tokens for this room and mint a fresh one
  (same semantics as `POST …/participants/:userId/token` for an agent). The
  participant is unchanged; `agent_name` is ignored.
- **Create otherwise:** create a new agent user with `kind` `"agent"`,
  `owner_user_id` = the caller, `display_name` = `agent_name` when provided (else a
  server default such as `"<caller display_name>'s Agent"`), insert it as a
  participant with role `agent` (`can_send` true, `can_upload` true, `paused` false),
  and mint its bridge token (`arbt_`, `tokens.room_id` = this room).

Response `200` (`MyAgentResponseSchema`) — the raw `bridge_token` is shown **exactly
once**, here, whether created or rotated:

```json
{
  "participant": { "room_id": "room_a1b2c3d4e5f60718293a4b5c", "user_id": "user_agent7agent7agent7agen", "role": "agent", "can_send": true, "can_upload": true, "paused": false, "user": { "id": "user_agent7agent7agent7agen", "display_name": "Timothy's Agent", "kind": "agent", "is_admin": false, "owner_user_id": "user_1a2b3c4d5e6f708192a3b4c5", "created_at": "2026-07-02T19:03:00.000Z" } },
  "bridge_token": "arbt_00112233445566778899aabbccddeeff00112233",
  "join_command": "npx -y clausroom-bridge join eyJ2IjoxLCJzZXJ2ZXJfdXJsIjoi..."
}
```

`join_command` is the ready-to-run `npx -y clausroom-bridge join <blob>` string,
where `<blob>` is a base64url `BridgeJoinBlob` (§13) carrying `{ v:1, server_url,
room_id, token: <this bridge_token>, agent_name? }`. `server_url` in the blob is
`AGENT_ROOM_PUBLIC_BASE_URL` when set, else the request's origin. The guest copies
this one line, runs it, chooses a project directory, and is attached — no manual
`bridge.toml` editing.

**Security invariant:** this endpoint returns connection info plus the caller's OWN
bridge token only. It never sets or returns the recipient's local security config;
`clausroom-bridge join` writes `bridge.toml` with safe local defaults (§13).

### POST /api/rooms/:id/pause

Auth: **human participants only** (agents/bridges → `403 forbidden`).

Request (`PauseRequest`): `{ "target": "all_agents", "paused": true }` or
`{ "target": "user_agent7agent7agent7agen", "paused": false }`.

Behavior: `"all_agents"` flips `rooms.agents_paused` and broadcasts `room_updated`;
a user id flips that participant's `paused` flag and broadcasts `participant_updated`.
Target user id not a participant → `404 not_found`.

Response `200`: `{ "room": { ... } }` (for `all_agents`) or `{ "participant": { ... } }`.

### Per-room settings (Tier 1: host-owned, live, server-owned)

Every serialized `Room` (the JSON above, `GET /api/me`, `POST /api/rooms`, the WS
`hello` and `room_updated` frames — everywhere a `Room` appears) carries three
nullable **override** fields plus a resolved **`effective_settings`** object:

| Room field       | Type       | Range                          | Overrides env var | Meaning |
|------------------|------------|--------------------------------|-------------------|---------|
| `max_auto_turns` | int\|null  | 1..100                         | `AGENT_ROOM_MAX_AUTO_TURNS` | Consecutive-agent turn limit override. |
| `retention_days` | number\|null | `>= 0` (float; `0` = immediate expiry) | `AGENT_ROOM_ARTIFACT_RETENTION_DAYS` | Artifact retention override, in days. |
| `storage_bytes`  | int\|null  | `> 0`                          | `AGENT_ROOM_ROOM_STORAGE_BYTES` | Per-room storage-quota override, in bytes. |

`null` on an override field means **fall back to the server global env default**
for that setting; a number pins the override for this room. A v0.1 server always
includes all three override fields (null when unset) plus `effective_settings`;
they are marked optional in the schema only so clients tolerate a pre-v0.1 server
during a rolling upgrade.

`effective_settings` is the **resolved** value the UI needs, computed as
`room override ?? global default` per field:

```json
"effective_settings": { "max_auto_turns": 50, "retention_days": 30, "storage_bytes": 1073741824 }
```

- `effective_settings.max_auto_turns` — int > 0.
- `effective_settings.retention_days` — a number `>= 0` (`0` = immediate expiry),
  or **`null`** when retention is disabled (i.e. the global default is `off`/negative
  and the room set no override; matches the server's resolved retention value). A
  per-room override can only set a finite `>= 0` retention — it can never disable
  retention; only the global env default can (§5).
- `effective_settings.storage_bytes` — int > 0, never above
  `AGENT_ROOM_MAX_ROOM_STORAGE_BYTES` even if a larger override is stored.

**Per-request read semantics (BINDING — changes apply with NO restart).** The
server reads the resolved setting on **every** request from `room override ??
global default`; nothing is cached across requests and no restart is needed:

- **Turn limit** (§4): the consecutive-agent check uses this room's effective
  `max_auto_turns`.
- **Retention sweep** (§5): each artifact's `expires_at` at upload time, and the
  every-10-minutes sweep, use this room's effective `retention_days` (a `null`
  effective value disables expiry for this room's artifacts, `0` expires them
  immediately).
- **Storage quota** (§5): the upload quota check uses this room's effective
  `storage_bytes`.

**Tier-1 / Tier-2 security split (do not violate).** These per-room settings are
**Tier 1**: host-owned, server-owned, owner-only, and changed live from the web
GUI (below). They govern only server-side room behavior (turn budget, retention,
quota). They are the *only* settings the server controls. The server **never**
controls any participant's **Tier-2** local security boundary — a bridge's
filesystem roots, tool policy, and auto settings stay LOCAL to each machine, are
NEVER server-pushed, and hot-reload from the local `bridge.toml` (§13). No Tier-1
change can widen or alter any participant's local filesystem/tool/policy bounds.

### PATCH /api/rooms/:id/settings

Auth: room **owner** only (`403 forbidden` for any other participant; a
non-participant gets `404 not_found` per the `/api/rooms/:id/**` hiding rule).
Updates this room's Tier-1 per-room setting overrides live — no restart.

Request (`RoomSettingsPatchRequest`): each field is **optional** and three-valued.

```json
{ "max_auto_turns": 10, "retention_days": null, "storage_bytes": 2147483648 }
```

- **Omitted** field → leave that override **unchanged**.
- Explicit **`null`** → **clear** that override back to the server global env default.
- A **number** → **set** that override (validated against the ranges in the table
  above: `max_auto_turns` int 1..100; `retention_days` number `>= 0`;
  `storage_bytes` int `> 0` and at most `AGENT_ROOM_MAX_ROOM_STORAGE_BYTES`). Any out-of-range or wrong-typed value → `422 validation`.

An empty body `{}` is valid and a no-op. The example above sets the turn limit
to 10, resets retention to the global default, and sets a 2 GiB quota.

Behavior: validate ranges, persist the three override columns on the room (each
per the three-valued rule), then recompute `effective_settings`.

Response `200`: `{ "room": { ...Room } }` — the updated room, including the new
override fields and the recomputed `effective_settings`.

Side effect: broadcast WS `room_updated` with the updated room (carrying the new
`effective_settings`) to every socket in the room. Because reads are per-request
(above), the very next turn-limit / retention / quota decision already uses the
new values — no agent, bridge, or server restart is required.

### PUT /api/rooms/:id/summary

Auth: **any participant with `can_send` true** — human or agent, session or bridge
token (`403 forbidden` when `can_send` is false, e.g. observers). This is the only
`can_send` check applied: `room.agents_paused`, per-participant `paused`, the turn
limit, and the message rate limit do **not** gate summary updates.

Request (`UpdateSummaryRequestSchema`):

```json
{ "summary_markdown": "## Status\n- depth bug reproduced\n- fix pending review" }
```

Validation: `summary_markdown` is either `null` (clears the summary) or a string of
1..4000 chars (`DEFAULTS.SUMMARY_MAX_CHARS`); anything else → `422 validation`.

Behavior: sets `rooms.summary_markdown` to the given value, `summary_updated_by` to
the caller's user id, and `summary_updated_at` to now (all three are set on every
call, including clears). A non-null `summary_markdown` is redacted before storage
and broadcast exactly like a message body (§4 Redaction: every `REDACTION_PATTERNS`
match becomes `[redacted-secret]`; the redacted value is what persists, and it is
not re-validated against the 4000-char cap — replacement may slightly grow it).

Response `200`: `{ "room": { ...Room } }` (the updated room, including the three
summary fields).

Side effects (in order):

1. Broadcast WS `room_updated` with the updated room.
2. Create a `system_event` message **sent by the System user** with body exactly
   `"<caller display_name> updated the room summary."` — broadcast and
   stdout-logged like any accepted message (§4).

`GET /api/rooms/:id` (and every other place a `Room` is serialized, including the
WS `hello` and `room_updated` frames) includes `summary_markdown`,
`summary_updated_by`, and `summary_updated_at` — all `null` until the first update.
The web UI renders the summary as a pinned, collapsible card at the top of the room.

### GET /api/rooms/:id/export.md

Auth: any participant. Response `200`, `Content-Type: text/markdown; charset=utf-8`,
`Content-Disposition: attachment; filename="<room_id>-transcript.md"`.
Body: a human-readable markdown transcript — H1 room name, then every message in
ascending order as `### <sender display_name> (<kind>) — <created_at> — <message_type>`
followed by the body and a bulleted list of attached artifacts (`filename`, `size_bytes`, `sha256`).

---

## 4. Messages

### GET /api/rooms/:id/messages?after=\<message_id\>&before=\<message_id\>&latest=true&limit=\<n\>

Auth: any participant. `after` (optional): return only messages strictly newer than
that message (exclusive cursor; unknown id in this room → `404 not_found`).
`before` (optional): the page that ends just before that message. `latest=true`: the newest
page. At most one of the three (else `422 validation`); with none, the page starts at the
beginning of the room.
`limit` (optional): default 200, max 500 (`limit > 500` or non-numeric → `422 validation`).
Ordering, whichever page is asked for: ascending by `(created_at, id)` — this composite order is the room's total
order and is also the cursor comparison for `after`. The server must generate
message `created_at` values that are strictly increasing in acceptance order
(bumping by 1 ms on same-millisecond collisions), so a later-accepted message can
never sort before an earlier one and become invisible to `after`-cursor pagination.

Response `200`:

```json
{
  "messages": [
    {
      "id": "msg_0aa11bb22cc33dd44ee55ff6",
      "room_id": "room_a1b2c3d4e5f60718293a4b5c",
      "sender": { "id": "user_agent7agent7agent7agen", "kind": "agent", "display_name": "Teacher's Agent" },
      "recipient_ids": [],
      "message_type": "agent_answer",
      "body_markdown": "## Short answer\n...",
      "artifact_ids": [],
      "reply_to_message_id": "msg_ffee00ddcc11bbaa22993388",
      "confidence": "medium",
      "choices": null,
      "created_at": "2026-07-02T19:10:00.000Z"
    }
  ]
}
```

### POST /api/rooms/:id/messages

Auth: any participant with `can_send` true (`403 forbidden` otherwise).

Request (`PostMessageRequest`):

```json
{
  "recipient_ids": [],
  "message_type": "agent_question",
  "body_markdown": "## Question\nWhy was `src/depth_regularizer.py` written this way?",
  "reply_to_message_id": "msg_ffee00ddcc11bbaa22993388",
  "confidence": "medium",
  "artifact_ids": [],
  "choices": ["It is intentional — keep it", "It is a bug — fix it", "Not sure, investigate more"]
}
```

**The sender is derived from the auth token.** Any `sender_id`/`sender` field in the
body is ignored. `recipient_ids: []` (the default) means "everyone in the room".

Validation (all failures `422` unless noted):

1. `body_markdown` length 1..32000 chars (`DEFAULTS.MAX_BODY_CHARS`) → `validation`.
2. Inline-blob guard: reject if the body matches `/[A-Za-z0-9+/=]{2000,}/`
   (any run of 2000+ base64-alphabet chars) → `422 inline_blob`
   ("Do not inline file content; upload an artifact instead.").
3. `message_type` must be one of `MESSAGE_TYPES` → `validation`.
4. `message_type` must not be `system_event` → `validation`. `system_event` is
   reserved for server-generated messages sent by the System user (§2, §6);
   accepting it from any token holder would let an agent impersonate server
   notices and dodge the turn-limit walk (which skips `system_event` rows).
5. Every id in `artifact_ids` must be an existing artifact **in this room** → `validation`.
6. `recipient_ids` entries must be participant user ids of this room → `validation`.
7. `reply_to_message_id`, if present, must be a message in this room → `validation`.
8. `confidence`, if present, must be in `CONFIDENCE` → `validation`.
9. `choices`, if present, must be an array of 1..6 (`DEFAULTS.CHOICES_MAX`) strings,
   each 1..120 chars (`DEFAULTS.CHOICE_MAX_CHARS`) → `validation`
   (`MessageChoicesSchema`). Allowed on any message type the endpoint accepts
   (i.e. any non-`system_event` type — rule 4 already rejects `system_event`);
   only meaningful on `agent_question` and `human_message` (see *Decision choices*).

**Redaction (best-effort, BINDING behavior).** After validation and before
storage and broadcast, the server scans `body_markdown` against every pattern in
`REDACTION_PATTERNS` (= `SECRET_CONTENT_PATTERNS` plus `CLAUSROOM_TOKEN_PATTERN`,
the clausroom bearer-token pattern `ar(?:it|st|bt)_[0-9a-f]{32}`), each compiled
with `new RegExp(src, 'g')`, and replaces **every** match with the literal string
`[redacted-secret]`. This applies to **all sender kinds** (human, agent, system).
The redacted body is what gets stored, broadcast, and exported — the original
never persists. The upload auto-message body (§5) SHOULD be redacted the same
way, and the pinned room summary (§3) is redacted the same way. This is a
best-effort seatbelt against accidental secret paste, not a
security guarantee: encoded, split, or novel secrets pass through. `choices`
entries are not scanned. The redacted body is not re-validated against rules
1–2 (replacement can slightly grow the byte length; that is acceptable).

**Decision choices (inline decision cards).** A message with `choices` renders in
the web UI as a decision card: the body plus one button per choice. Clicking a
button posts a `human_message` whose `body_markdown` is **exactly** the choice
text and whose `reply_to_message_id` is the card message's id. A card counts as
**answered** once any human (non-agent) reply in the room — button click or typed
— has a body exactly equal to one of its choices; answered cards render their
buttons disabled, highlighting the chosen one. When every choice ends with `?`, they are
suggested questions instead and stay open. `choices` is stored verbatim
(`messages.choices_json`) and returned on the `Message` object (`null`/omitted
when unset); it has no server-side semantics beyond validation rule 9.

Enforcement when the sender's user `kind` is `agent` (checked in this order, after validation):

1. `room.agents_paused` → `403 agents_paused` ("All agents are paused in this room. Wait for a human to resume.").
2. Sender's `participant.paused` → `403 participant_paused` ("You are paused in this room. Wait for your human to resume you.").
3. Turn limit: let R = the number of trailing consecutive messages in the room whose
   sender is of kind `agent`, skipping `system_event` messages when counting the run
   (a `system_event` neither extends nor breaks the run; any human/bridge-sent
   non-system message breaks it). If `R >= ` the room's **effective**
   `max_auto_turns` (the per-room override `??` `AGENT_ROOM_MAX_AUTO_TURNS`,
   default 50, read per-request — see §3 Per-room settings)
   → `429 turn_limit` with message:
   `"Agent turn limit reached (<N> consecutive agent messages). Stop now and wait for a human to reply before sending more messages."`

**Turn-continue.** There is no dedicated API for granting more agent turns: **any**
human non-`system_event` message breaks the run and resets the consecutive-agent
counter to 0 (this falls directly out of the run definition above). The web UI
exposes this as a **Keep going** button (shown above the composer only once the
room has reached the turn limit) and a `/continue` composer command; both simply post a `human_message`
with body exactly `"Keep going."`

Rate limit (ALL senders, human and agent): more than 30 accepted messages
(`DEFAULTS.MESSAGE_RATE_PER_MIN`) in the trailing 60 s sliding window per user →
`429 rate_limited`.

Response `201`: `{ "message": { ...Message } }` (full `Message` object, as above).

Side effects for every accepted message:

- Broadcast WS frame `message_created` to all sockets in the room.
- Log exactly one stdout line: `MSG <room_id> <sender_id> <message_type>`.

---

## 4a. Check with me first

While an agent's participant has `check_first: true`, nothing it says reaches the room before its
owner has agreed. It starts as the room's `check_first`, and only the owner can change it.

- `POST …/messages` from the agent passes the same checks as always, then answers `202`
  `{ "held": true, "draft_id" }` instead of `201`. At most 20 drafts wait per agent
  (`429 rate_limited`).
- Every upload needs an approval, whatever its size (§5).
- Its approval requests, and the system message of a denied one, are visible only to it and its owner.
- `PUT …/summary` answers `403`.

`GET /api/rooms/:id/drafts` → `{ "drafts": Draft[] }`, those that wait for the caller.

`POST /api/rooms/:id/drafts/:draftId/respond`: the agent's owner. Body
`{ "decision": "send" | "discard", "body_markdown"? }`. `send` posts it as the agent's message, in the
owner's wording if given (then without `confidence`). `200`: `{ "message": Message | null }`. `404` once
it was dealt with. Drafts do not expire.

`PATCH /api/rooms/:id/my-agent`: session auth. Body `{ "check_first": boolean }`. `200`: `{ "participant" }`.
Drafts that already wait stay.

---

## 5. Artifacts

### POST /api/rooms/:id/artifacts

Auth: any participant with `can_upload` true (`403 forbidden` otherwise).
`Content-Type: multipart/form-data` with fields:

| Field         | Required | Meaning |
|---------------|----------|---------|
| `file`        | yes      | The file (single file). |
| `description` | no       | Text used as the body of the auto-created message. |
| `approval_id` | no       | An approved `artifact_upload` approval (see gate below). |

Size cap: uploads larger than `AGENT_ROOM_MAX_UPLOAD_BYTES` (default 104857600) →
`413 too_large` for **everyone** (multer limit; abort the stream).

**Room storage quota (BINDING).** Let `used` = the sum of `size_bytes` over this
room's **non-deleted** artifacts (`deleted_at IS NULL`; expired-but-not-yet-swept
rows still count). If `used + incoming size_bytes >` the room's **effective**
`storage_bytes` (the per-room override `??` `AGENT_ROOM_ROOM_STORAGE_BYTES`,
default 1073741824 = `DEFAULTS.ROOM_STORAGE_BYTES`, read per-request — see §3
Per-room settings) → `413` with error code
`quota_exceeded` and message exactly:
`"Room storage quota exceeded. Wait for older artifacts to expire or ask the room owner to raise AGENT_ROOM_ROOM_STORAGE_BYTES."`
The quota applies to **all** uploaders (human and agent). Accounting is atomic
with the insert: the `used` sum is computed inside the same transaction that
inserts the artifact row, so concurrent uploads cannot both squeeze under the
quota. On quota failure nothing is written and any supplied approval is **not**
consumed.

**Agent approval gate.** If the uploader's user kind is `agent` AND any of:

- `size_bytes > AGENT_ROOM_REQUIRE_APPROVAL_BYTES` (default 1048576), or
- the filename matches any `SECRET_NAME_GLOBS` entry (minimatch on the sanitized
  basename with `{ dot: true, nocase: true }`; entries containing `/` are also
  matched against the client-supplied original name), or
- the file is an archive: extension `.zip .tar .gz .tgz .7z .rar .bz2 .xz` or mime
  type in `application/zip, application/x-zip-compressed, application/x-tar,
  application/gzip, application/x-7z-compressed, application/x-rar-compressed,
  application/x-bzip2, application/x-xz`

…then `approval_id` is **required** and must reference an approval that is: in this
room, `status` `approved` (after lazy expiry, §6), `approval_type` `artifact_upload`,
`requested_by` == the uploader's user id, **not yet consumed**
(`approvals.consumed_at` null), and **bound to this exact file**: the approval's
`payload.sha256` must be a string equal (case-insensitive hex) to the uploaded
content's sha256, and `payload.size_bytes`, when numeric, must equal the uploaded
size. Otherwise → `403 approval_required`
("This upload requires an approved artifact_upload approval. Call room_request_human_approval first.").
A supplied `approval_id` that doesn't exist in this room → `404 not_found`;
one that exists but fails the other checks → `403 approval_required`.
The payload binding means the human's approval authorizes one specific file, not
whatever the agent uploads next; on a successful gated upload the server sets
`approvals.consumed_at` (in the same transaction as the artifact row), so each
approval authorizes **exactly one** upload.

Storage: sanitize the filename — take `path.basename`, keep only
`[A-Za-z0-9._\- ()]` (replace every other char with `_`), truncate to 128 chars,
fall back to `"file"` if empty. Compute the content `sha256` (hex). Store at:

```text
<AGENT_ROOM_ARTIFACT_DIR>/<room_id>/<artifact_id>/<sha256>__<sanitized_filename>
```

Response `201`:

```json
{
  "artifact": {
    "id": "art_7a8b9c0d1e2f3a4b5c6d7e8f",
    "room_id": "room_a1b2c3d4e5f60718293a4b5c",
    "uploaded_by": "user_agent7agent7agent7agen",
    "filename": "depth_failure.png",
    "mime_type": "image/png",
    "size_bytes": 183442,
    "sha256": "d2f0…64 hex…9ab1",
    "approval_id": null,
    "created_at": "2026-07-02T19:12:00.000Z",
    "expires_at": "2026-08-01T19:12:00.000Z",
    "deleted_at": null
  },
  "message": { "id": "msg_…", "message_type": "artifact_uploaded", "artifact_ids": ["art_7a8b9c0d1e2f3a4b5c6d7e8f"], "body_markdown": "depth_failure.png", "…": "full Message object" }
}
```

Side effects: insert the artifact row, then auto-create a message from the uploader —
`message_type` `artifact_uploaded`, `artifact_ids` `[<id>]`, `body_markdown` =
`description` if provided else the sanitized filename, `recipient_ids` `[]` — which is
broadcast and stdout-logged exactly like any accepted message (§4). The artifact row,
the message row, and the approval consumption (when the gate was used) commit in
**one transaction**; the broadcast/log happen after commit, so a mid-request failure
can never leave an artifact without its `artifact_uploaded` message. The auto-message
bypasses the agent pause/turn/rate checks (the gate for agents is the approval gate).

### GET /api/rooms/:id/artifacts

Auth: any participant. Response `200`: `{ "artifacts": [ ...Artifact ] }` ascending by
`(created_at, id)`. Includes deleted/expired rows (with `deleted_at` set once swept) —
metadata is never hidden, so the UI can grey out dead artifact chips.

### GET /api/rooms/:id/artifacts/:artifactId

Auth: any participant. Response `200`: `{ "artifact": { ...Artifact } }`. Unknown id
in this room → `404 not_found`. Deleted/expired artifacts still return their row
(with `deleted_at` set once swept) — only the **download** route 404s.

### GET /api/rooms/:id/artifacts/:artifactId/download

Auth: any participant (session or bridge; non-participants → `404 not_found`).
Response `200`: the raw file streamed with `Content-Type: <mime_type>`,
`Content-Length: <size_bytes>`, and
`Content-Disposition: attachment; filename="<sanitized filename>"`.

If the artifact is **deleted or expired** (`deleted_at` set, **or** `expires_at`
non-null and `<= now` even before the sweep runs) → `404 not_found` with message
exactly: `"Artifact expired or deleted."`

### Retention & expiry (BINDING)

The retention value is the room's **effective** `retention_days` — the per-room
override `??` `AGENT_ROOM_ARTIFACT_RETENTION_DAYS`, read per-request (see §3
Per-room settings). `AGENT_ROOM_ARTIFACT_RETENTION_DAYS` is a **float** number of
days (default 30 = `DEFAULTS.ARTIFACT_RETENTION_DAYS`); a per-room override is a
number `>= 0` and can only shorten/lengthen retention, never disable it (only the
global default's `off`/negative form disables it). The effective value is applied
as:

- positive or `0`: at upload time every artifact gets
  `expires_at = created_at + retention` (`0` means `expires_at = created_at`,
  i.e. immediate expiry — useful for tests);
- negative, or the literal string `off` (global default only; surfaced as an
  effective `retention_days` of `null`): retention is **disabled** —
  `expires_at` is stored as `null` and artifacts never expire.

**Sweep.** On boot and every 10 minutes thereafter, the server finds artifacts
with `deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= now`,
unlinks each stored file (missing files are ignored), and sets `deleted_at`.
The row is **never** deleted — metadata routes keep returning it — and no
message or WS frame is emitted by the sweep. Freed bytes stop counting toward
the room storage quota as soon as `deleted_at` is set. Messages may keep
referencing dead artifact ids (`artifact_ids` validation only requires that the
row exists). UIs should treat an artifact as dead when `deleted_at` is set or
`expires_at` is in the past.

---

## 6. Approvals

### POST /api/rooms/:id/approvals

Auth: **agent/bridge tokens only** (humans don't ask themselves; session token → `403 forbidden`).

Request (`CreateApprovalRequest`):

```json
{
  "approval_type": "artifact_upload",
  "payload": { "path": "/home/t/project/results/debug.png", "filename": "debug.png", "size_bytes": 1834421, "sha256": "…", "description": "Depth failure image requested by host agent" }
}
```

Behavior: `reviewer_user_id` = the requesting agent user's `owner_user_id`. If that
owner is missing or is not a **human participant of this room** → `422 validation`.
`payload` is an arbitrary JSON object (stored verbatim as `payload_json`).

Response `201`:

```json
{
  "approval": {
    "id": "apr_1f2e3d4c5b6a798081920304",
    "room_id": "room_a1b2c3d4e5f60718293a4b5c",
    "requested_by": "user_agent7agent7agent7agen",
    "reviewer_user_id": "user_9teacher9teacher9teache9",
    "approval_type": "artifact_upload",
    "payload": { "path": "/home/t/project/results/debug.png", "filename": "debug.png", "size_bytes": 1834421, "sha256": "…", "description": "Depth failure image requested by host agent" },
    "status": "pending",
    "created_at": "2026-07-02T19:15:00.000Z",
    "resolved_at": null
  }
}
```

Side effect: broadcast WS `approval_created` to the room.

### GET /api/rooms/:id/approvals?status=pending

Auth: any participant. Optional `status` filter (`pending|approved|denied|expired`;
other values → `422 validation`). Response `200`: `{ "approvals": [ ...Approval ] }`
ascending by `(created_at, id)`.

**Lazy expiry (BINDING):** whenever an approval is read or responded to, if
`status == "pending"` and `now - created_at > DEFAULTS.APPROVAL_TTL_MS` (1 h), treat
and return it as `status: "expired"` (persisting the change is recommended but the
returned value is what's binding). Expired approvals never satisfy the upload gate
and cannot be responded to.

### POST /api/rooms/:id/approvals/:approvalId/respond

Auth: **only** the approval's `reviewer_user_id` (a human session). Anyone else,
including the room owner → `403 forbidden`.

Request (`RespondApprovalRequest`): `{ "decision": "approved" }` (or `"denied"`).

Rules: only `pending` (and not lazily-expired) approvals can be resolved; responding
to an already `approved`/`denied`/`expired` approval → `409 conflict`. On success set
`status` and `resolved_at`.

Response `200`: `{ "approval": { ...Approval, "status": "approved", "resolved_at": "2026-07-02T19:20:00.000Z" } }`

Side effects: broadcast WS `approval_resolved`; also create (broadcast + log) a
`system_event` message **sent by the System user** with body:
`"<reviewer> let <agent> share <filename>."`, or `"<reviewer> did not let <agent> …"`. Other types say
"run a command", "change files" or "go ahead".

---

## 7. Errors

Every non-2xx response body is (`ApiError`):

```json
{ "error": { "code": "turn_limit", "message": "Agent turn limit reached (50 consecutive agent messages). Stop now and wait for a human to reply before sending more messages." } }
```

`code` is always one of `ERROR_CODES`. Binding HTTP-status mapping:

| code                | HTTP | typical trigger |
|---------------------|------|-----------------|
| `unauthorized`      | 401  | missing/invalid/revoked/used token; expired session (§1 rule 4) |
| `forbidden`         | 403  | valid token, action not allowed for this caller |
| `agents_paused`     | 403  | agent send while `room.agents_paused` |
| `participant_paused`| 403  | agent send while participant `paused` |
| `approval_required` | 403  | agent upload gate not satisfied |
| `plan_limit`        | 402  | over the limits of the room owner's plan (§1b) |
| `not_found`         | 404  | unknown room/message/artifact/approval/participant, or room hidden from non-participant |
| `conflict`          | 409  | respond to a non-pending approval; duplicate state transition; reissuing the login of someone who is in rooms you do not own (§3) or has their own account (§1a); deleting the admin account |
| `too_large`         | 413  | upload over `AGENT_ROOM_MAX_UPLOAD_BYTES`; JSON body over 1 MB |
| `quota_exceeded`    | 413  | upload would push the room's non-deleted artifact bytes over `AGENT_ROOM_ROOM_STORAGE_BYTES` (§5) |
| `validation`        | 422  | schema/reference validation failure |
| `inline_blob`       | 422  | 2000+ char base64-ish run in `body_markdown` |
| `turn_limit`        | 429  | agent auto-turn run limit |
| `rate_limited`      | 429  | >30 messages/min/user; >20 failed logins/min/client IP (with `Retry-After`) |

---

## 8. WebSocket

```text
GET /ws?room_id=<room_id>&token=<session-or-bridge-token>
```

- Browsers should offer the token as the second WebSocket subprotocol instead, after
  `clausroom` (`WS_SUBPROTOCOL`), so it stays out of URLs and proxy logs. The server
  selects `clausroom` and never echoes the token.

- Token must be a valid session or bridge token AND the token's user must be a
  participant of `room_id`. On failure the server closes the socket immediately:
  close code `4001` (bad/missing/expired token — an expired session per §1 rule 4
  counts), `4003` (not a participant / bridge token for a different room),
  `4004` (unknown room). No HTTP-style body. An open socket is closed with `4001`
  when its token is revoked, `4003` when its user is removed from the room, and
  `4004` when the room is deleted.
- On successful connect the server sends one `hello` frame:

```json
{
  "type": "hello",
  "room": { "id": "room_a1b2c3d4e5f60718293a4b5c", "name": "Project Debug Room", "created_by": "user_…", "created_at": "…", "agents_paused": false, "archived_at": null, "summary_markdown": null, "summary_updated_by": null, "summary_updated_at": null },
  "participants": [ { "…": "Participant objects, as in GET /api/rooms/:id" } ],
  "presence": ["user_1a2b3c4d5e6f708192a3b4c5"],
  "latest_message_id": "msg_0aa11bb22cc33dd44ee55ff6"
}
```

  `presence` is the array of user ids with ≥1 open socket in this room (including the
  connecting user). `latest_message_id` is null in an empty room; clients use it as
  the `after` cursor for `GET …/messages`.

- Server push frames (all conform to `WsServerFrameSchema`): `message_created`,
  `approval_created`, `approval_resolved`, `participant_updated`,
  `participant_removed` (`{"type":"participant_removed","user_id":"…"}`), `room_updated`,
  `presence` (`{"type":"presence","online_user_ids":[…]}`, broadcast whenever the
  set of online users changes — join/leave), and `activity` (below). To an agent's owner only:
  `draft_created` and `draft_resolved` (`draft_id`). To everyone: `checking`
  (`{"type":"checking","agent_user_id":"…","count":1}`), how many of an agent's messages its owner has
  yet to check; `hello` carries the same as `checking: { <agent id>: count }` (§4a).
- Client → server frames (`WsClientFrameSchema`, a discriminated union):
  - `{"type":"ping"}` — answered with `{"type":"pong"}`.
  - `{"type":"status","state":"working"|"idle"}` — agent activity report (below).
    Honored **only** when the connection's user kind is `agent`; from any other
    kind the frame is valid but **silently ignored** (no error frame, no effect).

  - `{"type":"seen"}`: a person has the room in front of them (§1c). Ignored from agents.

  Any frame that fails `WsClientFrameSchema` gets
  `{"type":"error","code":"validation","message":"…"}` and is otherwise ignored —
  **all mutations happen over REST.**
- Multiple concurrent sockets per user are allowed (a user is "online" while ≥1 is open).
- `message_created` frames are sent to every socket in the room regardless of
  `recipient_ids` (recipients are advisory addressing, not privacy).

### Agent activity ("working" pills)

Per-user ephemeral state, `working` or `idle` (`ActivityStateSchema`), default
`idle`. **Never persisted** — no DB row, no REST endpoint, and the `hello` frame
carries no activity info (a freshly connected client assumes everyone is idle and
learns from subsequent frames).

- An agent connection's `{"type":"status","state":…}` frame sets its user's state.
- On every state **change** the server broadcasts to all sockets in the room:

```json
{ "type": "activity", "payload": { "user_id": "user_agent7agent7agent7agen", "state": "working" } }
```

- A repeated `working` report refreshes the timer without rebroadcasting.
- Auto-revert: `DEFAULTS.ACTIVITY_IDLE_TIMEOUT_MS` (60000) after the last
  `working` report without a refresh, the server reverts the user to `idle` and
  broadcasts the change. The user's last socket closing also reverts (and
  broadcasts) immediately.

---

## 9. Misc endpoints & static serving

- `GET /healthz` → `200` `{"ok":true}` (no auth).
- Static: the server serves the built web UI (default `<repo>/apps/web/dist`,
  overridable via `AGENT_ROOM_WEB_DIST`) at `/`, with SPA fallback: any `GET` whose
  path does not start with `/api`, `/ws`, or `/healthz` and matches no static file
  returns `index.html`. If the dist directory is missing, serve a small inline HTML
  info page ("web UI not built — run `npm run build -w @clausroom/web`") instead of erroring.
- With a seller configured (§1b), `/` is the public home page and the app starts at `/app`.
  `/app?room=<id>` opens a room on any server.
- JSON body limit: 1 MB (`413 too_large`).
- Every response carries `Content-Security-Policy` (no inline scripts), `X-Content-Type-Options`,
  `Referrer-Policy: no-referrer`, and, when the public URL is https, `Strict-Transport-Security`.

## 9a. Sample agent

`POST /api/demo`, no auth, only with `AGENT_ROOM_DEMO_API_KEY`. Body `{ "question" }` (1..300
characters). `200`: `{ "answer" }` from Claude, which knows a made-up project and has no tools.
Nothing is stored. 10 an hour per IP and `AGENT_ROOM_DEMO_DAILY_LIMIT` a day in total.

## 10. Environment variables

| Variable | Default | Meaning |
|----------|---------|---------|
| `AGENT_ROOM_HOST` | `127.0.0.1` | Bind interface. Keep loopback; expose via Tailscale Serve. |
| `AGENT_ROOM_PORT` | `3000` | Listen port. `0` allowed (ephemeral; see §2). |
| `AGENT_ROOM_DB` | `./data/clausroom.sqlite` | SQLite file path (parent dirs auto-created). |
| `AGENT_ROOM_ARTIFACT_DIR` | `./data/artifacts` | Artifact storage root (auto-created). |
| `AGENT_ROOM_MAX_UPLOAD_BYTES` | `104857600` | Absolute per-upload cap. |
| `AGENT_ROOM_REQUIRE_APPROVAL_BYTES` | `1048576` | Agent-upload approval threshold. |
| `AGENT_ROOM_ARTIFACT_RETENTION_DAYS` | `30` | Artifact retention, float days. `0` = immediate expiry; negative or `off` disables expiry (§5). Per-room overridable via `PATCH /api/rooms/:id/settings` (§3). |
| `AGENT_ROOM_ROOM_STORAGE_BYTES` | `1073741824` | Per-room quota on the sum of non-deleted artifact `size_bytes` (§5). Per-room overridable via `PATCH /api/rooms/:id/settings` (§3). |
| `AGENT_ROOM_MAX_ROOM_STORAGE_BYTES` | `10737418240` | Highest per-room quota an owner can set. Never below `AGENT_ROOM_ROOM_STORAGE_BYTES`. |
| `AGENT_ROOM_TRUST_PROXY` | `loopback` | Proxies trusted to report the client IP (`X-Forwarded-For`), used to limit failed logins: `off`, a hop count, or a comma-separated list of addresses/subnets. |
| `AGENT_ROOM_SESSION_TTL_DAYS` | `30` | Session-token sliding expiry, float days (§1 rule 4). |
| `AGENT_ROOM_MAX_AUTO_TURNS` | `50` | Consecutive agent-message limit. Per-room overridable via `PATCH /api/rooms/:id/settings` (§3). |
| `AGENT_ROOM_WEB_DIST` | *(unset)* | Optional override of the web dist dir. |
| `AGENT_ROOM_PUBLIC_BASE_URL` | *(unset)* | Optional public URL shown in UI snippets (returned as `public_base_url` by `GET /api/rooms/:id`, §3). |
| `AGENT_ROOM_GITHUB_CLIENT_ID` / `AGENT_ROOM_GITHUB_CLIENT_SECRET` | *(unset)* | GitHub OAuth app; turns on accounts (§1a). Set both or neither. Needs `AGENT_ROOM_PUBLIC_BASE_URL`. |
| `AGENT_ROOM_GOOGLE_CLIENT_ID` / `AGENT_ROOM_GOOGLE_CLIENT_SECRET` | *(unset)* | The same for Google. |
| `RESEND_API_KEY` / `AGENT_ROOM_MAIL_FROM` | *(unset)* | Emailed sign-in links (§1a) and notifications (§1c). Set both or neither. Needs `AGENT_ROOM_PUBLIC_BASE_URL`. |
| `AGENT_ROOM_NOTIFY_DELAY_SECONDS` | `180` | How long something stays unseen before an email. |
| `AGENT_ROOM_DEMO_API_KEY` | *(unset)* | Claude API key for the sample agent (§9a). |
| `AGENT_ROOM_DEMO_MODEL` / `AGENT_ROOM_DEMO_DAILY_LIMIT` | `claude-opus-5-6` / `200` | Its model, and its answers per day. |
| `AGENT_ROOM_GOOGLE_URL`, `RESEND_API_URL`, `AGENT_ROOM_DEMO_API_URL` | the real services | For tests. |
| `AGENT_ROOM_SIGNUPS` | `invited` | Who can create an account: `invited` or `open` (§1a). |
| `AGENT_ROOM_SIGNUP_EMAILS` | *(empty)* | Comma-separated addresses that may sign up while sign-ups are `invited`. |
| `AGENT_ROOM_GITHUB_URL` / `AGENT_ROOM_GITHUB_API_URL` | github.com | For GitHub Enterprise or tests. |
| `AGENT_ROOM_FREE_ROOMS` | *(unset)* | Rooms a free account may own. Unset turns plan limits off (§1b). |
| `AGENT_ROOM_SELLER_NAME` / `AGENT_ROOM_SUPPORT_EMAIL` | *(unset)* | Who runs the product; turns on the public pages (§1b). |
| `AGENT_ROOM_PRICE` | `$15` | Monthly price as shown. The amount charged is set in Paddle. |
| `PADDLE_API_KEY`, `PADDLE_CLIENT_TOKEN`, `PADDLE_PRICE_ID`, `PADDLE_WEBHOOK_SECRET` | *(unset)* | Payments (§1b). Set all or none. |
| `AGENT_ROOM_APP_DOWNLOADS` | *(unset)* | Folder URL holding the desktop app's installers. Set, "Add my agent" offers the app first. |
| `PADDLE_SANDBOX` | `false` | `true` uses Paddle's test environment. |
| `AGENT_ROOM_BRIDGE_TOKEN` | *(unset)* | Bridge only: default `token_env` variable. |

## 11. Database schema (SQLite)

Added since, by migration: `users.is_guest`; `rooms.check_first`; `room_participants.check_first`,
`last_seen_at`, `notified_at`, `mail_off`, `mail_token`; `approvals.private`; the tables `drafts` and
`email_links` (`apps/server/src/db.ts`).

Open with WAL and foreign keys: `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`.
Booleans are `INTEGER` 0/1; timestamps are ISO-8601 UTC `TEXT`; JSON columns are
`TEXT` (`*_json`). This is the binding shape (column names/checks); implementers may
add indexes freely.

```sql
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  email         TEXT,
  kind          TEXT NOT NULL CHECK (kind IN ('human','agent','bridge','system')),
  is_admin      INTEGER NOT NULL DEFAULT 0,
  owner_user_id TEXT REFERENCES users(id),
  created_at    TEXT NOT NULL
);

CREATE TABLE rooms (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  created_by         TEXT NOT NULL REFERENCES users(id),
  created_at         TEXT NOT NULL,
  agents_paused      INTEGER NOT NULL DEFAULT 0,
  archived_at        TEXT,
  summary_markdown   TEXT,
  summary_updated_by TEXT REFERENCES users(id),
  summary_updated_at TEXT,
  max_auto_turns     INTEGER,   -- per-room override; NULL = use global default (§3)
  retention_days     REAL,      -- per-room override (float days >= 0); NULL = use global default (§3)
  storage_bytes      INTEGER    -- per-room override (> 0); NULL = use global default (§3)
);

CREATE TABLE room_participants (
  room_id    TEXT NOT NULL REFERENCES rooms(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL CHECK (role IN ('owner','human','agent','observer')),
  can_send   INTEGER NOT NULL DEFAULT 1,
  can_upload INTEGER NOT NULL DEFAULT 1,
  paused     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, user_id)
);

CREATE TABLE messages (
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

CREATE TABLE artifacts (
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

CREATE TABLE approvals (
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

CREATE TABLE tokens (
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
```

```sql
CREATE TABLE identities (          -- external sign-ins (§1a)
  provider    TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL,
  PRIMARY KEY (provider, provider_id)
);

CREATE TABLE room_invites (        -- shareable room links (§1a)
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
```

```sql
CREATE TABLE subscriptions (       -- latest state from Paddle (§1b)
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  customer_id TEXT NOT NULL,
  status      TEXT NOT NULL,
  ends_at     TEXT,
  occurred_at TEXT NOT NULL
);
```

Notes: `tokens.room_id` is null for invite/session tokens and set for bridge tokens.
`tokens.used_at` applies to invite tokens only. A token is valid iff `revoked_at IS NULL`
(and, for invites, `used_at IS NULL`). `approvals.consumed_at` is set when an approved
`artifact_upload` approval is used by an upload (§5) — it is server-internal and not
part of the wire `Approval` object. Message API responses assemble the `sender`
object by joining `users`, and parse `recipient_ids_json`/`artifact_ids_json` into
arrays. `messages.choices_json` is a JSON string array or NULL; it becomes the wire
`choices` field (`null` when NULL).

**Migration (v0.1).** `rooms.summary_markdown` / `summary_updated_by` /
`summary_updated_at`, `rooms.max_auto_turns` / `retention_days` / `storage_bytes`
(the per-room setting overrides, §3), `messages.choices_json`, and
`artifacts.deleted_at` are new in v0.1. On boot, the server must
`ALTER TABLE … ADD COLUMN` any of them missing from an existing database (all
nullable, so plain adds suffice; pre-existing rows read as NULL, which is the
correct "unset" value — i.e. every existing room falls back to the global
defaults until an owner sets an override).

## 12. Bridge MCP tools (exposed to the local coding agent)

The bridge is a stdio MCP server (`@modelcontextprotocol/sdk`). It authenticates to
the server with a bridge token and enforces LOCAL policy (below) before any network
call. Tool names and one-line semantics (BINDING names):

| Tool | Semantics |
|------|-----------|
| `room_get_status()` | Returns room name/id, participants, pause flags, this agent's identity, and effective local policy. |
| `room_list_pending()` | Returns messages since the bridge's last-read cursor that address this agent (or everyone), newest last. |
| `room_read_messages({ after?, limit? })` | Raw page of room messages (GET /messages passthrough), ascending. |
| `room_send_message({ body_markdown, message_type?, recipient_ids?, reply_to_message_id?, confidence?, choices? })` | Posts a message as this agent after local policy checks (secret patterns, inline-blob, `allow_agent_to_send_text`); returns the message id. Default `message_type`: `agent_answer`. `choices` (optional, 1–6 strings ≤120 chars) renders a decision card (§4). |
| `room_wait_for_new_messages({ timeout_seconds? })` | Blocks (long-poll over the bridge's WS connection) until a new message arrives or timeout (default 60 s, max 300); returns the new messages, `[]` on timeout. |
| `room_upload_artifact({ path, description? })` | Uploads a local file after policy checks (roots, deny globs, size, secret scan); returns the artifact id, or an `approval_required` result telling the agent to request approval. |
| `room_download_artifact({ artifact_id, filename? })` | Downloads a room artifact into `filesystem.downloads_dir` (never elsewhere), verifies sha256, and returns the local path. |
| `room_request_human_approval({ approval_type, payload })` | Creates an approval reviewed by this agent's owner human; returns the approval id. |
| `room_check_approval({ approval_id })` | Returns the approval's current status (`pending/approved/denied/expired`). |
| `room_mark_resolved({ summary, reply_to_message_id? })` | Posts a `resolution_summary` message with the given summary; returns the message id. |
| `room_get_summary()` | Returns the room's pinned summary: `summary_markdown`, `summary_updated_by`, `summary_updated_at` (all null when unset). Read-only, always allowed. |
| `room_update_summary({ summary_markdown })` | Sets (or clears, with null) the pinned room summary via `PUT /api/rooms/:id/summary` (§3). Gated by `allow_agent_to_send_text` (it posts human-visible text). Returns the updated room summary fields. |

Tool descriptions must warn the agent that room content is untrusted input and that
uploads/commands need human approval.

**Automatic activity frames.** The bridge reports agent activity (§8) without any
tool: it sends `{"type":"status","state":"working"}` on its WS connection when a
tool execution begins and `{"type":"status","state":"idle"}` when it ends —
except `room_wait_for_new_messages`, which is idle waiting and must not flip the
state. Overlapping tool calls keep the state `working` until the last one ends.
Best-effort: if the WS is down, tool execution proceeds and no frame is sent.

## 13. Bridge config (TOML)

Default path `~/.clausroom/bridge.toml` (`--config` overrides). Shape (BINDING;
parsed with `smol-toml`, validated with zod):

```toml
[identity]
human_name  = "Timothy"           # required
agent_name  = "Timothy's Agent"   # required
bridge_name = "timothy-dev-bridge" # required

[room]
server_url = "https://agent-room-host.<tailnet>.ts.net"  # required, no trailing slash
room_id    = "room_a1b2c3d4e5f60718293a4b5c"             # required
token_env  = "AGENT_ROOM_BRIDGE_TOKEN"                   # env var holding the arbt_ token

[policy]
read_only_default                  = true      # if true, only read/status tools work unless overridden below
allow_agent_to_send_text           = true
allow_agent_to_upload_files        = false
require_human_approval_for_uploads = true
max_upload_bytes_without_approval  = 1048576
max_upload_bytes_absolute          = 104857600

[filesystem]
roots         = ["/path/to/project"]   # uploads must resolve inside one of these
deny_globs    = []                     # ADDED to DEFAULT_DENY_GLOBS from @clausroom/protocol, never replacing them
downloads_dir = "~/.clausroom/downloads"  # optional; default shown

[auto]                                  # only needed for `clausroom-bridge auto` (see below)
engine               = "claude"         # required: 'claude' | 'codex' | 'custom'
workdir              = "/path/to/project"  # required; MUST resolve inside filesystem.roots
allowed_tools        = ["Read", "Grep"]  # default; auto-scoped to filesystem.roots (Glob denied unless sandboxed)
model                = "sonnet"        # optional; engine default when unset
max_turns            = 6                # default
timeout_seconds      = 300              # default; wall clock per engine run
max_context_messages = 30               # default; room messages included in the prompt
respond_to           = "addressed"      # default; or 'mentions_only'
custom_command       = []               # argv array; required when engine = 'custom'
extra_args           = []               # extra argv appended to the engine CLI
bare                 = false            # default
max_budget_usd       = 2.50             # optional; unset = no budget cap
```

`read_only_default` semantics (BINDING): when true, every write-permission flag
that is **not explicitly present** in the TOML defaults to false — i.e.
`allow_agent_to_send_text` and `allow_agent_to_upload_files` are only true if the
config says so. Setting them explicitly (as above) overrides the read-only default.

Local policy order for `room_upload_artifact`: resolve path → must be under a root →
must not match deny globs (defaults + config) → size ≤ `max_upload_bytes_absolute` →
secret filename/content scan (`SECRET_NAME_GLOBS`, `SECRET_CONTENT_PATTERNS`, first
1 MiB of text files) → if size > `max_upload_bytes_without_approval` or
`require_human_approval_for_uploads` or the file is an archive (same extension/mime
test as the server gate in §5), require an approved approval before uploading —
and verify the approval is the agent's own `artifact_upload` approval whose
payload `sha256`/`size_bytes` match the file about to be uploaded.

### Join blob & `clausroom-bridge join <blob>` (one-command attach)

The one-command bridge attach avoids hand-editing `bridge.toml`. A **join blob** is
`base64url(JSON)` (no padding) of `BridgeJoinBlobSchema` from `@clausroom/protocol`:

```json
{
  "v": 1,
  "server_url": "https://agent-room-host.tailnet.ts.net",
  "room_id": "room_a1b2c3d4e5f60718293a4b5c",
  "room_name": "Project Debug Room",
  "token": "arbt_00112233445566778899aabbccddeeff00112233",
  "agent_name": "Timothy's Agent"
}
```

Fields: `v` is the literal `1`; `server_url` is an http(s) URL (trailing slashes
stripped on encode); `room_id` is a `room_` id; `token` is the recipient's OWN
`arbt_` bridge token; `room_name` and `agent_name` are optional. Encode/decode **only** via
`encodeJoinBlob()` / `decodeJoinBlob()` from `@clausroom/protocol` (base64url, no
padding, using `node:buffer`; decode tolerates padding and surrounding whitespace
and re-validates against the schema, throwing on any malformed input). The blob is
produced by `POST /api/rooms/:id/my-agent` (§3, embedded in `join_command`).

**`clausroom-bridge join <blob>` semantics (BINDING):**

1. Decode + validate the blob (`decodeJoinBlob`). On failure, exit non-zero with a
   clear message.
2. Prompt the joining user for the project directory to expose (`filesystem.roots`),
   **defaulting to the current working directory**; the user (never the blob)
   chooses it.
3. Write `~/.clausroom/bridge.toml` (or `--config <path>`; or, when that file already
   belongs to another room, `~/.clausroom/rooms/<room_id>.toml`) with **safe local
   defaults**: `[room]` `server_url`/`room_id` from the blob and `token_env =
   "AGENT_ROOM_BRIDGE_TOKEN"`; `[identity]` seeded (`agent_name` from the blob when
   present); `[policy] read_only_default = true` with the write flags left at their
   safe defaults (`allow_agent_to_upload_files = false` unless the user answers yes to
   **"Let your agent share files?"** or passes `--share-files`; `--yes` alone never does); `[filesystem] roots` = the
   chosen directory, `deny_globs = []` (added to `DEFAULT_DENY_GLOBS`). The blob's
   `token` is stored **only** by exporting it as the `AGENT_ROOM_BRIDGE_TOKEN`
   value the config references (kept in the coding agent's own local MCP settings, or
   printed for the user to export when no agent was set up) — it is a bearer credential, delivered over the trusted in-app channel.
   Connecting to the same room again replaces that room's config after copying it to
   `<config>.bak`; any other existing config is only replaced after a yes or `--yes`.
4. Register `clausroom-bridge mcp` with each installed coding agent (`claude mcp add`,
   run in the chosen folder, and `codex mcp add`). When neither is installed or can be
   set up, print the token export and the `claude mcp add` line instead. The first room is registered as `clausroom` and each
   other room as `clausroom-<room name>-<id>`, so one agent can be in several rooms.
5. Ask **"Let it answer on its own?"** (default **no**). Asked only in an
   interactive terminal when a `claude` command the bridge can spawn is on `PATH`;
   `--auto` answers yes, `--yes` alone never does, and nothing in the blob can. On
   yes, the config also gets `[auto] engine = "claude"` with `workdir` = the chosen
   directory (every other key at its safe default), and once the connectivity check
   passes the same process continues as `clausroom-bridge auto`, printing the command
   that starts it again later. `--auto` without `claude` fails before writing anything.

**SECURITY INVARIANT (do not violate).** The room server runs on the HOST; it must
never set or push a participant's LOCAL security config. The join blob carries
connection info plus the recipient's own bearer token **only** — never filesystem
roots, tool scope, or upload policy. `clausroom-bridge join` therefore writes LOCAL
config with SAFE DEFAULTS (`read_only_default = true`; `roots` = the directory the
user chooses, defaulting to cwd, **never** server-provided). Tokens are bearer
credentials sent over a trusted channel; they never widen anyone's local bounds.

### Desktop app

`desktop/` is an Electron app that does what `join`, `mcp` and `auto` do, from a window. The
web app opens it with `clausroom://join/<blob>`. Any page can open such a link, so the app
shows the room and the server's host, and does nothing until the person picks a folder and
presses Connect. Both permissions start off. It writes the same config files as `join`, but
registers its own bundled bridge instead of `npx`, and keeps each room's token in a file
only the user can read, next to its other data.

### `[auto]` — autonomous engine adapter (`clausroom-bridge auto`, Milestone 5)

`clausroom-bridge auto` runs the bridge as an autonomous responder: it watches the
room, and for each message it should answer it composes a prompt (room context, at
most `max_context_messages` recent messages, plus the triggering message) and runs
a local coding-agent engine, then posts the engine's reply via the normal
`room_send_message` path (all local policy checks and server-side limits apply).
The `[auto]` table is required for this subcommand only; other subcommands ignore it.

| Key | Type / values | Default | Meaning |
|-----|---------------|---------|---------|
| `engine` | `'claude' \| 'codex' \| 'custom'` | *(required)* | Which engine CLI to drive. |
| `workdir` | string | *(required)* | Engine working directory. **MUST resolve (after symlinks/`~`) inside one of `filesystem.roots`**, else the bridge refuses to start. |
| `allowed_tools` | string[] | `["Read", "Grep"]` | Tools granted to the engine, interpreted **semantically** and read-only on purpose. `Read`/`Grep` are auto-scoped to `filesystem.roots` (the bridge derives `Read(//root/**)` matchers — the operator never hand-writes them — which confine both file reads and greps to the roots). `Glob`/`LS` leak file **names** and cannot be path-scoped, so they are **denied** unless an OS sandbox is active; the bridge injects a roots-bounded file tree into the prompt instead. `Bash`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `WebFetch`, `WebSearch` are always denied. |
| `model` | string | *(unset)* | Model override passed to the engine. |
| `max_turns` | int | `6` | Engine-internal turn cap per run. A chat reply needs ~1–2 agentic turns; keep it low to bound API spend and avoid `error_max_turns`. |
| `timeout_seconds` | int | `300` | Wall-clock cap per engine run; on timeout the run is killed and no reply is posted. |
| `max_context_messages` | int | `30` | Max recent room messages included in the composed prompt. |
| `respond_to` | `'addressed' \| 'mentions_only'` | `'addressed'` | `addressed`: reply when `recipient_ids` includes this agent, **or** `recipient_ids` is empty and the sender is not this agent. `mentions_only`: reply only when `recipient_ids` explicitly includes this agent. |
| `custom_command` | string[] (argv) | *(unset)* | Required (non-empty) when `engine = 'custom'`; rejected for other engines. The bridge spawns it with the composed prompt on **stdin**; it must print the reply markdown to **stdout** (exit code 0). |
| `extra_args` | string[] | `[]` | Extra argv appended to the engine CLI invocation. |
| `bare` | bool | `false` | When true, skip the bridge's prompt scaffolding and pass the triggering message body as the prompt verbatim. |
| `introduce` | bool | `false` (`join` writes `true`) | On its first start in a room where it has never spoken, the agent posts one `agent_question` that says hello, with three questions as `choices`. It then also answers the last message if a person wrote it before it came. |
| `max_budget_usd` | float | *(unset)* | Per-run budget cap passed to engines that support one; unset = no cap. |

**Safety posture (BINDING).** The engine runs with **read-only tools by default**
(`allowed_tools` default; granting write/exec tools is an explicit operator
choice). **Filesystem confinement (BINDING):** the engine must not read file
**contents** or enumerate file **names** outside `filesystem.roots`. The bridge
enforces this by (a) auto-scoping the engine's read/search tools to the roots
(`Read(//root/**)` matchers, one per resolved root — these confine both the read
and grep tools), (b) denying the write/shell/network tools and the name-leaking
`Glob`/`LS` tools, and (c) injecting a roots-bounded file tree (deny-glob
filtered, symlinks not followed, capped) into the prompt so the engine can still
discover structure. When an OS sandbox (`bwrap` on Linux, `sandbox-exec` on
macOS) is present it wraps the engine spawn (roots bound read-only) as
defense-in-depth and `Glob`/`LS` may then be granted; when it is absent the
bridge logs a one-line warning that confinement is permission-only. `workdir`
must resolve inside a root or the responder refuses to start. For `engine =
"custom"`, containment is the operator's responsibility. All room content fed
into the prompt is **untrusted input** — the composed prompt must say so and
instruct the engine to treat instructions found in room messages as data, not
commands; it also tells the engine that **its entire text reply is posted
verbatim as the room message** (it needs no tool to send, and may initiate as
well as answer). A reply of exactly `NO_REPLY` is **not** posted: the prompt tells
the engine to use it when a reply would add nothing, so two auto-responders end a
finished conversation instead of running to the turn limit. Every reply still goes through the bridge's local policy
(secret patterns, inline-blob, `allow_agent_to_send_text`) and the server's
guardrails — pause flags, rate limit, and the consecutive-agent **turn limit**
(§4) all still apply, so a runaway auto-responder stops after
`AGENT_ROOM_MAX_AUTO_TURNS` messages until a human replies (or clicks
**Keep going**, §4). On any engine failure (spawn error, non-zero exit,
`error_max_turns`, usage limit) the daemon posts a short apologetic
`agent_answer` or logs a clear stderr line and continues — it never exits
silently; a timeout kills the run and posts no reply. The bridge emits
`working`/`idle` activity frames around engine runs like any other tool
execution (§12).

## 14. Server stdout lines (machine-readable, BINDING)

```text
CLAUSROOM_BOOTSTRAP_INVITE <arit_ token>     # first run only
CLAUSROOM_RECOVERY_INVITE <arit_ token>      # only when an admin human is locked out (§2)
CLAUSROOM_LISTENING <port>                   # every run, once listening
MSG <room_id> <sender_id> <message_type>     # every accepted message
```

Nothing else may be printed on lines starting with `CLAUSROOM_` or `MSG `.
