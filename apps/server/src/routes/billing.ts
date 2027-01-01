/**
 * Subscriptions through Paddle, the merchant of record (docs/API-CONTRACT.md §1b).
 *
 * POST /api/billing/webhook  — Paddle reports a subscription (signed, no session).
 * GET  /api/billing/paddle   — what the /pay page needs to open the checkout (no auth).
 * GET  /api/billing          — the caller's plan and usage.
 * POST /api/billing/checkout — address where the caller can subscribe.
 * POST /api/billing/portal   — address where the caller can change or cancel it.
 *
 * Only signed webhooks change a plan; nothing the browser says does.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { z } from 'zod';
import type { Billing } from '@clausroom/protocol';
import { getAuth } from '../auth.js';
import type { Store, SubscriptionRow, UserRow } from '../db.js';
import type { PaddleConfig, ServerConfig } from '../env.js';
import { HttpError, conflict, forbidden, notFound, unauthorized } from '../errors.js';
import { planOf, roomLimit } from '../plans.js';
import { h } from './util.js';

const SIGNATURE_MAX_AGE_S = 300;
const PADDLE_TIMEOUT_MS = 15_000;

const SubscriptionEventSchema = z.object({
  event_type: z.string(),
  occurred_at: z.string().datetime({ offset: true }),
  data: z.object({
    id: z.string().min(1),
    customer_id: z.string().min(1),
    status: z.string().min(1),
    custom_data: z.object({ user_id: z.string() }).partial().nullish(),
    scheduled_change: z.object({ action: z.string(), effective_at: z.string() }).nullish(),
  }),
});

/** `ts=…;h1=…`, with more than one h1 while a secret is being replaced. */
export function validSignature(header: string, body: Buffer, secret: string, nowMs = Date.now()): boolean {
  const parts = header.split(';').map((part) => part.trim().split('=', 2));
  const ts = parts.find(([key]) => key === 'ts')?.[1] ?? '';
  if (!/^\d+$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > SIGNATURE_MAX_AGE_S) return false;
  const expected = createHmac('sha256', secret).update(`${ts}:`).update(body).digest();
  return parts.some(([key, value]) => {
    if (key !== 'h1' || !value) return false;
    const given = Buffer.from(value, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

async function callPaddle(paddle: PaddleConfig, path: string, body: unknown): Promise<unknown> {
  try {
    const res = await fetch(`${paddle.apiUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${paddle.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PADDLE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 500)}`);
    return await res.json();
  } catch (err) {
    console.error(`[clausroom] Paddle ${path} failed:`, err instanceof Error ? err.message : err);
    throw new HttpError(502, 'conflict', 'Our payment provider did not answer. Try again in a minute.');
  }
}

/** Ends every live subscription now. Throws, changing nothing here, if Paddle refuses. */
export async function cancelSubscriptions(store: Store, config: ServerConfig, userId: string): Promise<void> {
  for (const sub of store.listSubscriptions(userId)) {
    if (sub.status === 'canceled') continue;
    if (!config.paddle) throw conflict('This account has a subscription. Cancel it before deleting the account.');
    await callPaddle(config.paddle, `/subscriptions/${sub.id}/cancel`, { effective_from: 'immediately' });
    store.saveSubscription({ ...sub, status: 'canceled', ends_at: null, occurred_at: new Date().toISOString() });
  }
}

/** Mount before the JSON parser: the signature covers the raw bytes. */
export function paddleRoutes(store: Store, { paddle }: ServerConfig): Router {
  const router = Router();
  if (!paddle) return router;

  router.get('/billing/paddle', (_req, res) => {
    res.status(200).json({ token: paddle.clientToken, sandbox: paddle.sandbox });
  });

  router.post(
    '/billing/webhook',
    express.raw({ type: () => true, limit: 1048576 }),
    h(async (req, res) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!validSignature(req.get('paddle-signature') ?? '', raw, paddle.webhookSecret)) {
        throw unauthorized('Bad webhook signature.');
      }
      const event: unknown = JSON.parse(raw.toString('utf8'));
      const type = z.object({ event_type: z.string() }).parse(event).event_type;
      if (type.startsWith('subscription.')) {
        const { data, occurred_at } = SubscriptionEventSchema.parse(event);
        const userId = data.custom_data?.user_id ?? store.getSubscription(data.id)?.user_id;
        if (userId && store.getUserById(userId)) {
          const change = data.scheduled_change;
          const row: SubscriptionRow = {
            id: data.id,
            user_id: userId,
            customer_id: data.customer_id,
            status: data.status,
            ends_at: change?.action === 'cancel' ? change.effective_at : null,
            // One format, so that events compare correctly as text.
            occurred_at: new Date(occurred_at).toISOString(),
          };
          store.saveSubscription(row);
        } else {
          console.error(`[clausroom] ${type} for ${data.id} names no known account`);
        }
      }
      res.status(200).json({ ok: true });
    }),
  );

  return router;
}

export function billingRoutes(store: Store, config: ServerConfig): Router {
  const router = Router();

  const human = (user: UserRow, tokenKind: string): UserRow => {
    if (tokenKind !== 'session' || user.kind !== 'human') throw forbidden('Only a signed-in person can do this.');
    return user;
  };
  const requirePaddle = (): PaddleConfig => {
    if (!config.paddle) throw notFound('This server does not take payments.');
    return config.paddle;
  };

  router.get(
    '/billing',
    h(async (req, res) => {
      const auth = getAuth(req);
      const user = human(auth.user, auth.tokenKind);
      const plan = planOf(store, config, user);
      const current = store.listSubscriptions(user.id).find((s) => s.status !== 'canceled');
      const body: Billing = {
        plan,
        rooms_used: store.countOwnedRooms(user.id),
        rooms_limit: roomLimit(config, plan),
        payments: config.paddle !== null,
        price: config.site?.price ?? null,
        status: current?.status ?? null,
        ends_at: current?.ends_at ?? null,
      };
      res.status(200).json(body);
    }),
  );

  router.post(
    '/billing/checkout',
    h(async (req, res) => {
      const auth = getAuth(req);
      const user = human(auth.user, auth.tokenKind);
      const paddle = requirePaddle();
      if (planOf(store, config, user) !== 'free') throw conflict('You are already subscribed.');
      const answer = await callPaddle(paddle, '/transactions', {
        items: [{ price_id: paddle.priceId, quantity: 1 }],
        custom_data: { user_id: user.id },
      });
      const { data } = z.object({ data: z.object({ id: z.string() }) }).parse(answer);
      res.status(200).json({ url: `${config.publicBaseUrl}/pay?_ptxn=${encodeURIComponent(data.id)}` });
    }),
  );

  router.post(
    '/billing/portal',
    h(async (req, res) => {
      const auth = getAuth(req);
      const user = human(auth.user, auth.tokenKind);
      const paddle = requirePaddle();
      const sub = store.listSubscriptions(user.id)[0];
      if (!sub) throw notFound('You have no subscription.');
      const answer = await callPaddle(paddle, `/customers/${sub.customer_id}/portal-sessions`, {
        subscription_ids: sub.status === 'canceled' ? [] : [sub.id],
      });
      const { data } = z
        .object({ data: z.object({ urls: z.object({ general: z.object({ overview: z.string().url() }) }) }) })
        .parse(answer);
      res.status(200).json({ url: data.urls.general.overview });
    }),
  );

  return router;
}
