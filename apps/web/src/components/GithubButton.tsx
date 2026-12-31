import { GithubIcon } from './icons.js';

export function GithubButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <button type="button" className="btn btn--primary btn--lg" disabled={busy} onClick={onClick}>
      <GithubIcon size={18} /> {busy ? 'Opening GitHub…' : 'Continue with GitHub'}
    </button>
  );
}
