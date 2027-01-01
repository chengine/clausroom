/**
 * Environment parsing for the clausroom server (see docs/API-CONTRACT.md §10).
 * Every value comes from AGENT_ROOM_* variables and is validated with zod.
 */
import { z } from 'zod';
import { DEFAULTS } from '@clausroom/protocol';

const EnvSchema = z.object({
  AGENT_ROOM_HOST: z.string().min(1).default(DEFAULTS.HOST),
  AGENT_ROOM_PORT: z.coerce.number().int().min(0).max(65535).default(DEFAULTS.PORT),
  AGENT_ROOM_DB: z.string().min(1).default('./data/clausroom.sqlite'),
  AGENT_ROOM_ARTIFACT_DIR: z.string().min(1).default('./data/artifacts'),
  AGENT_ROOM_MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULTS.MAX_UPLOAD_BYTES),
  AGENT_ROOM_REQUIRE_APPROVAL_BYTES: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(DEFAULTS.REQUIRE_APPROVAL_BYTES),
  /**
   * Float days; 0 = immediate expiry (tests); negative or the literal string
   * 'off' disables retention (docs/API-CONTRACT.md §5).
   */
  AGENT_ROOM_ARTIFACT_RETENTION_DAYS: z
    .union([z.literal('off'), z.coerce.number()])
    .default(DEFAULTS.ARTIFACT_RETENTION_DAYS),
  AGENT_ROOM_ROOM_STORAGE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULTS.ROOM_STORAGE_BYTES),
  AGENT_ROOM_MAX_ROOM_STORAGE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULTS.MAX_ROOM_STORAGE_BYTES),
  /** Express `trust proxy`: 'off', a hop count, or a list of trusted addresses. */
  AGENT_ROOM_TRUST_PROXY: z.string().min(1).default('loopback'),
  /** Float days for the session-token sliding expiry (docs/API-CONTRACT.md §1). */
  AGENT_ROOM_SESSION_TTL_DAYS: z.coerce.number().positive().default(DEFAULTS.SESSION_TTL_DAYS),
  AGENT_ROOM_MAX_AUTO_TURNS: z.coerce.number().int().positive().default(DEFAULTS.MAX_AUTO_TURNS),
  AGENT_ROOM_WEB_DIST: z.string().min(1).optional(),
  AGENT_ROOM_PUBLIC_BASE_URL: z.string().min(1).optional(),
  AGENT_ROOM_GITHUB_CLIENT_ID: z.string().min(1).optional(),
  AGENT_ROOM_GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
  AGENT_ROOM_GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  AGENT_ROOM_GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  /** Stand-in for Google's three addresses, for tests. */
  AGENT_ROOM_GOOGLE_URL: z.string().url().optional(),
  RESEND_API_KEY: z.string().min(1).optional(),
  RESEND_API_URL: z.string().url().default('https://api.resend.com'),
  /** Sender of sign-in links and notifications, e.g. `clausroom <hello@example.com>`. */
  AGENT_ROOM_MAIL_FROM: z.string().min(3).optional(),
  AGENT_ROOM_NOTIFY_DELAY_SECONDS: z.coerce.number().positive().default(180),
  /** Answers visitors' own questions in the home page's sample room; billed to this key. */
  AGENT_ROOM_DEMO_API_KEY: z.string().min(1).optional(),
  AGENT_ROOM_DEMO_API_URL: z.string().url().optional(),
  AGENT_ROOM_DEMO_MODEL: z.string().min(1).default('claude-opus-5-6'),
  AGENT_ROOM_DEMO_DAILY_LIMIT: z.coerce.number().int().nonnegative().default(200),
  AGENT_ROOM_GITHUB_URL: z.string().url().default('https://github.com'),
  AGENT_ROOM_GITHUB_API_URL: z.string().url().default('https://api.github.com'),
  AGENT_ROOM_SIGNUPS: z.enum(['invited', 'open']).default('invited'),
  AGENT_ROOM_SIGNUP_EMAILS: z.string().default(''),
  AGENT_ROOM_FREE_ROOMS: z.coerce.number().int().min(1).optional(),
  AGENT_ROOM_SELLER_NAME: z.string().optional(),
  AGENT_ROOM_SUPPORT_EMAIL: z.string().email().optional(),
  AGENT_ROOM_PRICE: z.string().default('$15'),
  /** Folder holding clausroom-mac.dmg and clausroom-windows.exe. Unset = the app is not offered. */
  AGENT_ROOM_APP_DOWNLOADS: z.string().url().optional(),
  PADDLE_API_KEY: z.string().optional(),
  PADDLE_CLIENT_TOKEN: z.string().optional(),
  PADDLE_PRICE_ID: z.string().optional(),
  PADDLE_WEBHOOK_SECRET: z.string().optional(),
  PADDLE_SANDBOX: z.enum(['true', 'false']).default('false'),
  PADDLE_API_URL: z.string().url().optional(),
});

export interface GithubConfig {
  clientId: string;
  clientSecret: string;
  url: string;
  apiUrl: string;
}

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
}

export interface MailConfig {
  apiKey: string;
  apiUrl: string;
  from: string;
  /** How long something may stay unseen before its email goes out. */
  notifyDelayMs: number;
}

export interface DemoConfig {
  apiKey: string;
  apiUrl: string | undefined;
  model: string;
  dailyLimit: number;
}

export interface PaddleConfig {
  apiKey: string;
  clientToken: string;
  priceId: string;
  webhookSecret: string;
  sandbox: boolean;
  apiUrl: string;
}

/** Fills in the public pricing, terms, privacy and refund pages. */
export interface SiteConfig {
  seller: string;
  email: string;
  price: string;
}

export interface ServerConfig {
  host: string;
  port: number;
  dbPath: string;
  artifactDir: string;
  maxUploadBytes: number;
  requireApprovalBytes: number;
  /** Artifact retention in float days; null when disabled ('off' or negative). */
  artifactRetentionDays: number | null;
  /** Per-room quota on the sum of non-deleted artifact size_bytes. */
  roomStorageBytes: number;
  /** Ceiling on any room's effective quota (never below roomStorageBytes). */
  maxRoomStorageBytes: number;
  /** Which proxies may supply X-Forwarded-*; decides the client IP for login limits. */
  trustProxy: string | number | false;
  /** Session-token sliding expiry in float days. */
  sessionTtlDays: number;
  maxAutoTurns: number;
  webDist: string | undefined;
  publicBaseUrl: string | undefined;
  /** GitHub sign-in, or null when it is not configured. */
  github: GithubConfig | null;
  /** Google sign-in, or null when it is not configured. */
  google: GoogleConfig | null;
  /** Email sign-in and notifications, or null when they are not configured. */
  mail: MailConfig | null;
  /** Live answers in the home page's sample room, or null for the prepared ones only. */
  demo: DemoConfig | null;
  /** Who may create an account: anyone, or only invited people. */
  signups: 'invited' | 'open';
  /** Lowercased addresses that may sign up without a room link. */
  signupEmails: ReadonlySet<string>;
  /** Rooms a free account may own; null turns plan limits off. */
  freeRooms: number | null;
  /** Payments, or null when they are not configured. */
  paddle: PaddleConfig | null;
  /** Where the desktop app's installers are, or null when it is not offered. */
  appDownloads: string | null;
  /** Public pages, or null when this server is not a product. */
  site: SiteConfig | null;
}

function parseTrustProxy(value: string): string | number | false {
  if (value === 'off') return false;
  return /^\d+$/.test(value) ? Number(value) : value;
}

/** Parse process.env (empty strings are treated as unset). */
export function loadConfig(env: NodeJS.ProcessEnv): ServerConfig {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && value.trim() !== '') cleaned[key] = value;
  }
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid AGENT_ROOM_* environment: ${issues}`);
  }
  const e = parsed.data;
  const publicBaseUrl = e.AGENT_ROOM_PUBLIC_BASE_URL?.replace(/\/+$/, '');
  const clientId = e.AGENT_ROOM_GITHUB_CLIENT_ID;
  const clientSecret = e.AGENT_ROOM_GITHUB_CLIENT_SECRET;
  if ((clientId === undefined) !== (clientSecret === undefined)) {
    throw new Error('Set both AGENT_ROOM_GITHUB_CLIENT_ID and AGENT_ROOM_GITHUB_CLIENT_SECRET, or neither.');
  }
  if (clientId && !publicBaseUrl) {
    throw new Error('GitHub sign-in needs AGENT_ROOM_PUBLIC_BASE_URL.');
  }
  const googleId = e.AGENT_ROOM_GOOGLE_CLIENT_ID;
  const googleSecret = e.AGENT_ROOM_GOOGLE_CLIENT_SECRET;
  if ((googleId === undefined) !== (googleSecret === undefined)) {
    throw new Error('Set both AGENT_ROOM_GOOGLE_CLIENT_ID and AGENT_ROOM_GOOGLE_CLIENT_SECRET, or neither.');
  }
  const mailKey = e.RESEND_API_KEY;
  const mailFrom = e.AGENT_ROOM_MAIL_FROM;
  if ((mailKey === undefined) !== (mailFrom === undefined)) {
    throw new Error('Set both RESEND_API_KEY and AGENT_ROOM_MAIL_FROM, or neither.');
  }
  if ((googleId || mailKey) && !publicBaseUrl) {
    throw new Error('Google sign-in and email need AGENT_ROOM_PUBLIC_BASE_URL.');
  }
  const googleTest = e.AGENT_ROOM_GOOGLE_URL?.replace(/\/+$/, '');
  const { PADDLE_API_KEY, PADDLE_CLIENT_TOKEN, PADDLE_PRICE_ID, PADDLE_WEBHOOK_SECRET } = e;
  const paddleValues = [PADDLE_API_KEY, PADDLE_CLIENT_TOKEN, PADDLE_PRICE_ID, PADDLE_WEBHOOK_SECRET];
  if (paddleValues.some(Boolean) && !paddleValues.every(Boolean)) {
    throw new Error('Set all of PADDLE_API_KEY, _CLIENT_TOKEN, _PRICE_ID and _WEBHOOK_SECRET, or none.');
  }
  const site =
    e.AGENT_ROOM_SELLER_NAME && e.AGENT_ROOM_SUPPORT_EMAIL
      ? { seller: e.AGENT_ROOM_SELLER_NAME, email: e.AGENT_ROOM_SUPPORT_EMAIL, price: e.AGENT_ROOM_PRICE }
      : null;
  if (PADDLE_API_KEY && !(publicBaseUrl && site && e.AGENT_ROOM_FREE_ROOMS)) {
    throw new Error(
      'Payments need AGENT_ROOM_PUBLIC_BASE_URL, _FREE_ROOMS, _SELLER_NAME and _SUPPORT_EMAIL.',
    );
  }
  const sandbox = e.PADDLE_SANDBOX === 'true';
  const retention = e.AGENT_ROOM_ARTIFACT_RETENTION_DAYS;
  return {
    host: e.AGENT_ROOM_HOST,
    port: e.AGENT_ROOM_PORT,
    dbPath: e.AGENT_ROOM_DB,
    artifactDir: e.AGENT_ROOM_ARTIFACT_DIR,
    maxUploadBytes: e.AGENT_ROOM_MAX_UPLOAD_BYTES,
    requireApprovalBytes: e.AGENT_ROOM_REQUIRE_APPROVAL_BYTES,
    artifactRetentionDays: retention === 'off' || retention < 0 ? null : retention,
    roomStorageBytes: e.AGENT_ROOM_ROOM_STORAGE_BYTES,
    maxRoomStorageBytes: Math.max(
      e.AGENT_ROOM_MAX_ROOM_STORAGE_BYTES,
      e.AGENT_ROOM_ROOM_STORAGE_BYTES,
    ),
    trustProxy: parseTrustProxy(e.AGENT_ROOM_TRUST_PROXY),
    sessionTtlDays: e.AGENT_ROOM_SESSION_TTL_DAYS,
    maxAutoTurns: e.AGENT_ROOM_MAX_AUTO_TURNS,
    webDist: e.AGENT_ROOM_WEB_DIST,
    publicBaseUrl,
    github:
      clientId && clientSecret
        ? {
            clientId,
            clientSecret,
            url: e.AGENT_ROOM_GITHUB_URL.replace(/\/+$/, ''),
            apiUrl: e.AGENT_ROOM_GITHUB_API_URL.replace(/\/+$/, ''),
          }
        : null,
    google:
      googleId && googleSecret
        ? {
            clientId: googleId,
            clientSecret: googleSecret,
            authorizeUrl: googleTest ? `${googleTest}/auth` : 'https://accounts.google.com/o/oauth2/v2/auth',
            tokenUrl: googleTest ? `${googleTest}/token` : 'https://oauth2.googleapis.com/token',
            userInfoUrl: googleTest ? `${googleTest}/userinfo` : 'https://openidconnect.googleapis.com/v1/userinfo',
          }
        : null,
    mail:
      mailKey && mailFrom
        ? {
            apiKey: mailKey,
            apiUrl: e.RESEND_API_URL.replace(/\/+$/, ''),
            from: mailFrom,
            notifyDelayMs: e.AGENT_ROOM_NOTIFY_DELAY_SECONDS * 1000,
          }
        : null,
    demo: e.AGENT_ROOM_DEMO_API_KEY
      ? {
          apiKey: e.AGENT_ROOM_DEMO_API_KEY,
          apiUrl: e.AGENT_ROOM_DEMO_API_URL,
          model: e.AGENT_ROOM_DEMO_MODEL,
          dailyLimit: e.AGENT_ROOM_DEMO_DAILY_LIMIT,
        }
      : null,
    signups: e.AGENT_ROOM_SIGNUPS,
    signupEmails: new Set(
      e.AGENT_ROOM_SIGNUP_EMAILS.split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
    freeRooms: e.AGENT_ROOM_FREE_ROOMS ?? null,
    appDownloads: e.AGENT_ROOM_APP_DOWNLOADS?.replace(/\/+$/, '') ?? null,
    site,
    paddle:
      PADDLE_API_KEY && PADDLE_CLIENT_TOKEN && PADDLE_PRICE_ID && PADDLE_WEBHOOK_SECRET
        ? {
            apiKey: PADDLE_API_KEY,
            clientToken: PADDLE_CLIENT_TOKEN,
            priceId: PADDLE_PRICE_ID,
            webhookSecret: PADDLE_WEBHOOK_SECRET,
            sandbox,
            apiUrl:
              e.PADDLE_API_URL ?? (sandbox ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com'),
          }
        : null,
  };
}
