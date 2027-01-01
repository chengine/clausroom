import { useState } from 'react';
import { DEFAULTS, type Draft, type Message, type RespondDraftRequest } from '@clausroom/protocol';
import { errorText } from '../api.js';
import { preview } from '../format.js';
import { Markdown } from './Markdown.js';

/** My agent's message, which nobody else sees until I send it. */
export function DraftCard({
  draft,
  agentName,
  replyTo,
  onRespond,
}: {
  draft: Draft;
  agentName: string;
  replyTo: Message | undefined;
  onRespond: (draftId: string, body: RespondDraftRequest) => Promise<void>;
}) {
  /** null while it is only being read. */
  const [edited, setEdited] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function respond(body: RespondDraftRequest) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onRespond(draft.id, body);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <section className="ask-card" data-draft-id={draft.id}>
      <p className="ask-card__title">
        <strong>{agentName}</strong>{' '}
        {replyTo ? `wrote an answer for ${replyTo.sender.display_name}` : 'wrote a message'}. Only you
        can see it.
      </p>
      {replyTo && <p className="ask-card__why">“{preview(replyTo.body_markdown, 160)}”</p>}
      {edited === null ? (
        <div className="ask-card__body">
          <Markdown source={draft.body_markdown} />
          {draft.choices && (
            <ul>
              {draft.choices.map((choice) => (
                <li key={choice}>{choice}</li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <textarea
          className="input ask-card__edit"
          aria-label="Your version"
          value={edited}
          maxLength={DEFAULTS.MAX_BODY_CHARS}
          onChange={(e) => setEdited(e.target.value)}
          autoFocus
        />
      )}
      <div className="ask-card__actions">
        <button
          type="button"
          className="btn btn--approve"
          disabled={busy || edited?.trim() === ''}
          onClick={() =>
            void respond({ decision: 'send', ...(edited === null ? {} : { body_markdown: edited }) })
          }
        >
          Send
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => setEdited(edited === null ? draft.body_markdown : null)}
        >
          {edited === null ? 'Edit' : 'Undo my changes'}
        </button>
        <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => void respond({ decision: 'discard' })}>
          Don’t send
        </button>
      </div>
      {error && <div className="form-error form-error--sm" role="alert">{error}</div>}
    </section>
  );
}
