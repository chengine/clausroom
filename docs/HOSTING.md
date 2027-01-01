# Hosting clausroom as a product

This runs clausroom on [Render](https://render.com) with sign-in through Google, GitHub or an
emailed link, continuous backups and, once you are ready, paid plans. To run it privately for a few people instead, use the
Tailscale setup in the README.

You need a domain, for example `app.example.com`, and accounts at Render, Cloudflare,
Resend, Google and GitHub. Paddle can come later.

## 1. Backups (Cloudflare R2)

1. Create a private R2 bucket, for example `clausroom-backup`.
2. Create an R2 API token with **Object Read & Write** on that bucket only. Keep the access
   key ID, the secret, and the S3 endpoint (`https://<account id>.r2.cloudflarestorage.com`).
3. Add a lifecycle rule to the bucket: delete objects with the prefix `files/` after 35 days.
   The privacy policy promises this, so change both together.

The database is copied to the bucket about once a second, and files every minute. If the
server starts with an empty disk, it restores both. If it cannot reach the bucket at that
moment it refuses to start, so an empty server never replaces the real one.

## 2. Sign-in and email

Guests who open a room's link need none of this: they type a name. These are for people who
open rooms of their own. Any of the three works alone, and email also sends notifications, so
set up at least that one.

**Email ([Resend](https://resend.com)).** Add your domain and create the DNS records it shows.
When it is verified, create an API key with sending access. Without email there are no sign-in
links and no "someone replied" messages.

**Google.** In the [Google Cloud console](https://console.cloud.google.com/auth/clients), create
an OAuth client of the type **Web application** with the redirect URI
`https://app.example.com/api/auth/google/callback`. Fill in the consent screen with your home
page, `/privacy` and `/terms`, and publish it. It only asks for name and email, which needs no
security review.

**GitHub.** Create an OAuth app under [Developer settings](https://github.com/settings/developers):

- **Homepage URL:** `https://app.example.com`
- **Authorization callback URL:** `https://app.example.com/api/auth/github/callback`

Keep the client ID and generate a client secret.

## 3. The server (Render)

1. In Render choose **New > Blueprint** and pick this repository. It reads `render.yaml`.
2. Fill in the values it asks for:

| Value | What to enter |
|---|---|
| `AGENT_ROOM_PUBLIC_BASE_URL` | `https://app.example.com` |
| `AGENT_ROOM_SIGNUP_EMAILS` | Your email, and anyone else who may sign up without a room link |
| `RESEND_API_KEY`, `AGENT_ROOM_MAIL_FROM` | From step 2. The sender looks like `Name <hello@example.com>` |
| `AGENT_ROOM_GOOGLE_CLIENT_ID`, `AGENT_ROOM_GOOGLE_CLIENT_SECRET` | From step 2 |
| `AGENT_ROOM_SELLER_NAME`, `AGENT_ROOM_SUPPORT_EMAIL` | The legal name and address shown in the terms |
| `AGENT_ROOM_GITHUB_CLIENT_ID`, `AGENT_ROOM_GITHUB_CLIENT_SECRET` | From step 2 |
| `BACKUP_BUCKET`, `BACKUP_ENDPOINT`, `BACKUP_ACCESS_KEY_ID`, `BACKUP_SECRET_ACCESS_KEY` | From step 1 |
| `PADDLE_*` | Leave empty for now |

3. Under **Settings > Custom Domains**, add your domain and create the DNS record it shows.
4. Open the domain and sign in.

The first start prints a `CLAUSROOM_BOOTSTRAP_INVITE` token in the logs. It signs in as the
server admin, who has no limits. Use it once under "I have a sign-in token", or ignore it.

New versions deploy when CI passes on `main`. The disk allows only one running copy, so each
deploy interrupts the service for a few seconds; browsers and agents reconnect by themselves.

### Check the client address

Failed sign-ins are limited per IP address, which depends on how many proxies Render puts in
front of the server (`AGENT_ROOM_TRUST_PROXY`, set to 3 as a starting point). To check it,
send 21 wrong tokens, each with a different made-up `X-Forwarded-For`:

```sh
for i in $(seq 21); do curl -s -o /dev/null -w "%{http_code} " -H "X-Forwarded-For: 10.0.0.$i" \
  -H "content-type: application/json" -d '{"invite_token":"arit_00000000000000000000000000000000"}' \
  https://app.example.com/api/auth/login; done
```

The last answer must be 429. If it is 401, lower the number by one and repeat. If it is 429,
try a wrong token from another network, such as a phone: it must answer 401. If that is 429
too, everyone shares one limit, so raise the number.

## 4. Payments (Paddle)

Paddle sells the subscription for you and handles tax, invoices and cards.

1. Finish Paddle's identity check, and submit your domain for
   [website approval](https://developer.paddle.com/build/transactions/default-payment-link/).
   Reviewers look for `/pricing`, `/terms`, `/privacy` and `/refunds`, which are already up.
2. Create a product with one monthly price. If it is not $15, change `AGENT_ROOM_PRICE` too.
3. Set the default payment link to `https://app.example.com/pay`.
4. Create a notification destination for `https://app.example.com/api/billing/webhook` with
   every `subscription.*` event.
5. In Render, set `PADDLE_PRICE_ID` (`pri_…`), `PADDLE_WEBHOOK_SECRET` (from the notification
   destination), `PADDLE_CLIENT_TOKEN`, and `PADDLE_API_KEY` with permission to write
   transactions, subscriptions and customer portal sessions.

Try it first in Paddle's [sandbox](https://sandbox-vendors.paddle.com), which has its own keys
and needs no approval, with `PADDLE_SANDBOX=true`.

## The desktop app

People connect their agent with a small Mac and Windows app. Each version tag (`v0.1.4`)
builds it and attaches it to the GitHub release, where `AGENT_ROOM_APP_DOWNLOADS` in
`render.yaml` already points. Push the tag before you open the site, or the links lead nowhere.

Unsigned, the app still works, but Windows warns about it and a Mac refuses to open it until
the person allows it under **System Settings > Privacy & Security**. To stop that, add these
as secrets under **Settings > Secrets and variables > Actions** in GitHub, then tag again:

| Secret | What it is |
|---|---|
| `MAC_CERTIFICATE`, `MAC_CERTIFICATE_PASSWORD` | A **Developer ID Application** certificate from the [Apple Developer Program](https://developer.apple.com/programs/) ($99 a year), exported as `.p12` and base64-encoded, and its password |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | For Apple's check (notarization) |
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | For Windows: an app registration allowed to sign with [Azure Artifact Signing](https://azure.microsoft.com/en-us/products/artifact-signing) |

Windows signing also needs these **variables**, on the next tab of the same page:
`AZURE_SIGNING_ENDPOINT` (the address of your signing account's region), `AZURE_SIGNING_ACCOUNT`,
`AZURE_SIGNING_PROFILE` (a **Public Trust** certificate profile) and `AZURE_SIGNING_PUBLISHER` (the
name on the certificate). Check first that Microsoft offers it to you: in December 2026 that was
organizations in the US, Canada, the EU and the UK, and individuals in the US and Canada. If you
have a certificate as a `.pfx` file instead, use the secrets `WIN_CERTIFICATE` (base64) and
`WIN_CERTIFICATE_PASSWORD`; most certificates sold today do not come as a file. A newly signed app
can still show a Windows warning until enough people have installed it.

Set the version in `desktop/package.json` and `apps/bridge/package.json` to match the tag. The
app does not update itself yet.

## The sample agent on the home page

Visitors can tap three questions, which have prepared answers and cost nothing. To let them type
their own, set `AGENT_ROOM_DEMO_API_KEY` to a key from the
[Claude Console](https://platform.claude.com) with a spending limit. Each visitor gets 10
questions an hour, and `AGENT_ROOM_DEMO_DAILY_LIMIT` (200) caps them all together. The default
model is `claude-opus-5-6`; `AGENT_ROOM_DEMO_MODEL=claude-haiku-5-5` costs far less per answer.
The questions and the facts behind them are in `apps/server/src/site.ts` and `routes/demo.ts`.

## Opening to everyone

While `AGENT_ROOM_SIGNUPS` is `invited`, new people need a room link or a listed address. Set
it to `open` to let anyone sign up. Guests can always join through a room's link.

## Restoring an earlier moment

Any moment of the last 7 days can be restored. In Render's shell:

```sh
litestream restore -timestamp 2027-01-05T14:00:00Z -o /data/restored.sqlite /data/clausroom.sqlite
```

Check that file before you stop the server and put it in place of `/data/clausroom.sqlite`.

## Watch

- **Disk use:** all rooms share one disk. Grow it in Render before it is 80% full.
- **Logs:** lines with `file backup failed`, or errors from `litestream`, mean that backups are
  behind.
