import { useEffect, useState } from 'react';
import type { Billing } from '@clausroom/protocol';
import * as api from '../api.js';
import { fmtDate } from '../format.js';

/** Paddle tells the server about a payment a moment after the checkout closes. */
const POLL_MS = 2_000;
const POLLS = 15;

/** The caller's plan on a hosted server. Shows nothing where plans are off. */
export function PlanPanel({ token }: { token: string }) {
  const [billing, setBilling] = useState<Billing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(
    () => new URLSearchParams(window.location.search).has('subscribed'),
  );

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const load = async (left: number) => {
      try {
        const next = await api.getBilling(token);
        if (cancelled) return;
        setBilling(next);
        if (left > 0 && next.plan === 'free') {
          timer = window.setTimeout(() => void load(left - 1), POLL_MS);
          return;
        }
      } catch {
        // The rest of the page reports a dead session or server.
      }
      if (!cancelled) setWaiting(false);
    };
    void load(waiting ? POLLS : 0);
    if (waiting) window.history.replaceState(null, '', window.location.pathname);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  if (!billing || billing.plan === 'unlimited') return null;
  const paid = billing.plan === 'paid';
  const over = billing.rooms_limit !== null && billing.rooms_used > billing.rooms_limit;

  async function go(page: 'checkout' | 'portal') {
    setBusy(true);
    setError(null);
    try {
      await api.openBilling(token, page);
    } catch (err) {
      setError(api.errorText(err));
      setBusy(false);
    }
  }

  return (
    <section className="plan-panel">
      <div className="plan-panel__text">
        <h2 className="plan-panel__title">{paid ? 'Plus' : 'Free plan'}</h2>
        <p className="plan-panel__detail">
          {waiting
            ? 'Confirming your payment…'
            : over
              ? `You own ${billing.rooms_used} rooms and this plan covers ${billing.rooms_limit}. The newest are read-only.`
              : `${billing.rooms_used} of ${billing.rooms_limit} ${billing.rooms_limit === 1 ? 'room' : 'rooms'} used.`}
          {billing.ends_at && ` Plus ends on ${fmtDate(billing.ends_at)}.`}
        </p>
        {billing.status === 'past_due' && (
          <p className="form-error" role="alert">
            Your last payment failed. Update your card to keep Plus.
          </p>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      {billing.payments && !waiting && (
        <button
          type="button"
          className={`btn ${paid ? '' : 'btn--primary'}`}
          disabled={busy}
          onClick={() => void go(paid || billing.status !== null ? 'portal' : 'checkout')}
        >
          {paid ? 'Manage plan' : `Upgrade for ${billing.price} a month`}
        </button>
      )}
    </section>
  );
}
