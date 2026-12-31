import { useState } from 'react';
import { currentTheme, saveTheme, type Theme } from '../theme.js';
import { ThemeIcon } from './icons.js';

export function ThemeToggle({ className = '' }: { className?: string }) {
  const [theme, setTheme] = useState<Theme>(currentTheme);
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      type="button"
      className={`btn btn--ghost btn--icon ${className}`}
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      onClick={() => {
        saveTheme(next);
        setTheme(next);
      }}
    >
      <ThemeIcon size={17} />
    </button>
  );
}
