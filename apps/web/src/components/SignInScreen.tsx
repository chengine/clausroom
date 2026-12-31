import type { ReactNode } from 'react';
import { ThemeToggle } from './ThemeToggle.js';
import { Wordmark } from './Wordmark.js';

/** The coral page with Claus standing on the card; used by every signed-out view. */
export function SignInScreen({
  title,
  footnote,
  children,
}: {
  title: string;
  footnote?: string;
  children: ReactNode;
}) {
  return (
    <div className="login-screen">
      <header className="login-screen__bar">
        <Wordmark size="lg" />
        <ThemeToggle />
      </header>
      <main className="login-stage">
        <img className="login-claus" src="/claus.png" width={196} height={196} alt="" />
        <div className="login-card">
          <h1 className="login-card__title">{title}</h1>
          {children}
        </div>
        {footnote && <p className="login-footnote">{footnote}</p>}
      </main>
    </div>
  );
}
