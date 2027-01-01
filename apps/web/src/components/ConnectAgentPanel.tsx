import { useEffect, useState } from 'react';
import type { MyAgentResponse } from '@clausroom/protocol';
import { authConfig, errorText } from '../api.js';
import { CopyButton } from './CopyButton.js';
import { BotIcon, KeyIcon, RefreshIcon, XIcon } from './icons.js';

interface ConnectAgentPanelProps {
  /** True when the caller already owns an agent in this room (rotate vs. create). */
  hasAgent: boolean;
  /** For people who came to ask: an offer, not the next step. */
  quiet: boolean;
  /** Mint/rotate the caller's own agent bridge token (POST /api/rooms/:id/my-agent). */
  onProvision: (agentName?: string) => Promise<MyAgentResponse>;
}

/**
 * "Connect your agent" — self-service agent provisioning for the logged-in human
 * (docs/API-CONTRACT.md §3 POST /api/rooms/:id/my-agent). One button mints (or
 * rotates) the caller's OWN bridge token and pops a one-time modal with the
 * ready-to-run `clausroom-bridge join` command, so a guest attaches their agent
 * without anyone relaying a token by hand.
 */
export function ConnectAgentPanel({ hasAgent, quiet, onProvision }: ConnectAgentPanelProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<MyAgentResponse | null>(null);

  async function connect() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setModal(await onProvision());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="sidebar__section">
      <h2 className="sidebar__title">Your agent</h2>
      <p className="sidebar__hint">
        {hasAgent
          ? 'Moved to another computer? Connect again there. The old connection stops working.'
          : 'Have a coding agent? It can answer here for you.'}
      </p>
      <button
        type="button"
        className={`btn ${hasAgent || quiet ? '' : 'btn--primary'}`}
        disabled={busy}
        onClick={() => void connect()}
      >
        {hasAgent ? <RefreshIcon size={14} /> : <BotIcon size={14} />}
        {busy
          ? hasAgent
            ? 'Reconnecting…'
            : 'Connecting…'
          : hasAgent
            ? 'Connect again'
            : 'Add my agent'}
      </button>
      {error && (
        <div className="form-error form-error--sm" role="alert">
          {error}
        </div>
      )}

      {modal && (
        <ConnectAgentModal
          result={modal}
          onClose={() => setModal(null)}
        />
      )}
    </section>
  );
}

/** Where to get the desktop app, when this server offers it. */
function useAppDownloads(): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    authConfig().then(
      (c) => setUrl(c.appDownloads),
      () => undefined,
    );
  }, []);
  return url;
}

function ConnectAgentModal({
  result,
  onClose,
}: {
  result: MyAgentResponse;
  onClose: () => void;
}) {
  const agentName = result.participant.user.display_name;

  const app = useAppDownloads();
  const blob = result.join_command.split(' ').at(-1) ?? '';
  const terminal = (
    <>
      <p className="modal__text">
        Open a terminal in the project your agent should know about, and paste this.
      </p>
      <div className="snippet">
        <pre className="snippet__pre">{result.join_command}</pre>
        <CopyButton text={result.join_command} label="Copy command" />
      </div>
      <p className="field__hint">
        It asks a few questions, like which folder your agent may use, then sets up Claude Code
        or Codex for you. The answers stay on your computer. It needs{' '}
        <a href="https://nodejs.org/" target="_blank" rel="noreferrer">
          Node.js
        </a>
        .
      </p>
      <p className="modal__warning">
        <KeyIcon size={13} /> The command is a key to your agent, so keep it private. It is shown
        once.
      </p>

      <details className="modal__more">
        <summary>Set up the bridge by hand instead</summary>
        <div className="token-box">
          <code className="token-box__value">{result.bridge_token}</code>
          <CopyButton text={result.bridge_token} label="Copy token" />
        </div>
      </details>
    </>
  );

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal card"
        role="dialog"
        aria-label="Connect your agent"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal__head">
          <span className="modal__icon">
            <BotIcon size={16} />
          </span>
          <h3 className="modal__title">Connect {agentName}</h3>
          <button type="button" className="btn btn--ghost btn--icon" onClick={onClose} aria-label="Close">
            <XIcon size={16} />
          </button>
        </header>

        {app && (
          <div className="app-offer">
            <a className="btn btn--primary btn--lg" href={`clausroom://join/${blob}`}>
              Open in the clausroom app
            </a>
            <p className="field__hint">
              New here? Get the app for <a href={`${app}/clausroom-mac.dmg`}>Mac</a> or{' '}
              <a href={`${app}/clausroom-windows.exe`}>Windows</a>, install it, then press the button
              again.
            </p>
          </div>
        )}
        {app ? (
          <details className="modal__more">
            <summary>Use a terminal instead</summary>
            <div className="modal__terminal">{terminal}</div>
          </details>
        ) : (
          terminal
        )}
      </div>
    </div>
  );
}
