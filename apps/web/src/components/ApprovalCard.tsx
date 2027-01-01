import { useState } from 'react';
import { DEFAULTS, type Approval } from '@clausroom/protocol';
import { errorText } from '../api.js';
import { humanSize } from '../format.js';

/** Client-side mirror of the server's lazy expiry, purely for display. */
export function effectiveStatus(approval: Approval): Approval['status'] {
  const age = Date.now() - new Date(approval.created_at).getTime();
  return approval.status === 'pending' && age > DEFAULTS.APPROVAL_TTL_MS ? 'expired' : approval.status;
}

const text = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);

/** What is being asked for, to follow "wants to" or "asked to". */
export function requestText(approval: Approval): string {
  const { payload } = approval;
  switch (approval.approval_type) {
    case 'artifact_upload': {
      const size = typeof payload.size_bytes === 'number' ? ` (${humanSize(payload.size_bytes)})` : '';
      return `share ${text(payload.filename) ?? 'a file'}${size}`;
    }
    case 'shell_command':
      return 'run a command on your computer';
    case 'code_edit':
      return 'change files on your computer';
    case 'other':
      return 'go ahead with something';
  }
}

/** A request from my agent that waits for my decision. */
export function ApprovalCard({
  approval,
  agentName,
  onRespond,
}: {
  approval: Approval;
  agentName: string;
  onRespond: (approvalId: string, decision: 'approved' | 'denied') => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { payload } = approval;
  const isFile = approval.approval_type === 'artifact_upload';
  const reason = text(payload.description) ?? text(payload.reason);
  const command = text(payload.command);
  const details = Object.entries({
    Folder: text(payload.cwd),
    Location: text(payload.path),
    'Fingerprint (SHA-256)': text(payload.sha256),
  }).filter((entry): entry is [string, string] => entry[1] !== null);

  async function respond(decision: 'approved' | 'denied') {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onRespond(approval.id, decision);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <section className="ask-card" data-approval-id={approval.id}>
      <p className="ask-card__title">
        <strong>{agentName}</strong> wants to {requestText(approval)}
        {isFile ? ' with everyone here.' : '.'}
      </p>
      {command && <pre className="snippet__pre">{command}</pre>}
      {reason && <p className="ask-card__why">{reason}</p>}
      {details.length > 0 && (
        <details className="ask-card__details">
          <summary>Details</summary>
          <dl>
            {details.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd className="mono">{value}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      <div className="ask-card__actions">
        <button type="button" className="btn btn--approve" disabled={busy} onClick={() => void respond('approved')}>
          {isFile ? 'Share' : 'Allow'}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => void respond('denied')}>
          {isFile ? 'Don’t share' : 'Don’t allow'}
        </button>
      </div>
      {error && <div className="form-error form-error--sm" role="alert">{error}</div>}
    </section>
  );
}
