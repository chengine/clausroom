import { useState, type FormEvent } from 'react';
import * as api from '../api.js';
import { GithubIcon, GoogleIcon } from './icons.js';

/** Asks for an address and emails it a sign-in link. */
export function EmailLinkForm({
  label,
  button,
  token,
  roomInvite,
  sent,
}: {
  label: string;
  button: string;
  /** A guest's session, so that the address is added to them. */
  token?: string;
  roomInvite?: string;
  /** Shown once the email is on its way. */
  sent: string;
}) {
  const [email, setEmail] = useState('');
  const [state, setState] = useState<'idle' | 'busy' | 'sent'>('idle');
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (state !== 'idle' || !email.trim()) return;
    setState('busy');
    setError(null);
    try {
      await api.emailSignInLink(email.trim(), { token, roomInvite });
      setState('sent');
    } catch (err) {
      setError(api.errorText(err));
      setState('idle');
    }
  }

  if (state === 'sent') {
    return (
      <p className="email-form__sent" role="status">
        <strong>Check your inbox.</strong> {sent}
      </p>
    );
  }
  return (
    <form className="email-form" onSubmit={(e) => void submit(e)}>
      <label className="field email-form__field">
        <span className="field__label">{label}</span>
        <input
          className="input"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      <button className="btn" type="submit" disabled={state === 'busy'}>
        {state === 'busy' ? 'Sending…' : button}
      </button>
      {error && <p className="form-error form-error--sm" role="alert">{error}</p>}
    </form>
  );
}

/** Every way to sign in that this server offers. */
export function SignInOptions({ config, roomInvite }: { config: api.AuthConfig; roomInvite?: string }) {
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function leave(provider: 'github' | 'google') {
    setLeaving(true);
    setError(null);
    try {
      await api.startSignIn(provider, roomInvite);
    } catch (err) {
      setError(api.errorText(err));
      setLeaving(false);
    }
  }

  return (
    <div className="login-form">
      {error && <div className="form-error" role="alert">{error}</div>}
      {config.google && (
        <button type="button" className="btn btn--lg btn--outline" disabled={leaving} onClick={() => void leave('google')}>
          <GoogleIcon size={18} /> Continue with Google
        </button>
      )}
      {config.github && (
        <button type="button" className="btn btn--lg btn--outline" disabled={leaving} onClick={() => void leave('github')}>
          <GithubIcon size={18} /> Continue with GitHub
        </button>
      )}
      {config.email && (
        <EmailLinkForm
          label="Or use your email"
          button="Email me a link"
          roomInvite={roomInvite}
          sent="Open the link in the email to sign in. No password needed."
        />
      )}
    </div>
  );
}
