/**
 * Tells the server while a person has the room in front of them, so that it does
 * not email them, and tells the person about news while they look elsewhere.
 */
import { useEffect, useRef } from 'react';

/** Without a sign of life for this long, an open window counts as unattended. */
const IDLE_MS = 2 * 60_000;
const SEEN_EVERY_MS = 20_000;

export interface News {
  id: string;
  title: string;
  text: string;
}

/** `newest`: the latest thing from someone else. `ready`: history has loaded. */
export function useAttention(opts: {
  ready: boolean;
  roomName: string;
  newest: News | null;
  markSeen: () => void;
}): void {
  const { ready, roomName, newest, markSeen } = opts;
  const lastActive = useRef(Date.now());
  const lastSent = useRef(0);
  const announced = useRef<string | null>(null);
  const missed = useRef(0);

  useEffect(() => {
    if (!ready) return;
    const sign = () => {
      if (document.hidden) return;
      lastActive.current = Date.now();
      missed.current = 0;
      document.title = `${roomName} | clausroom`;
      if (Date.now() - lastSent.current < SEEN_EVERY_MS) return;
      lastSent.current = Date.now();
      markSeen();
    };
    sign();
    const events = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'focus'] as const;
    for (const e of events) window.addEventListener(e, sign, { passive: true });
    document.addEventListener('visibilitychange', sign);
    return () => {
      for (const e of events) window.removeEventListener(e, sign);
      document.removeEventListener('visibilitychange', sign);
      document.title = 'clausroom';
    };
  }, [ready, roomName, markSeen]);

  useEffect(() => {
    if (!ready || !newest || announced.current === newest.id) return;
    const first = announced.current === null;
    announced.current = newest.id;
    if (!document.hidden) {
      if (Date.now() - lastActive.current < IDLE_MS) {
        lastSent.current = Date.now();
        markSeen();
      }
      return;
    }
    if (first) return;
    missed.current += 1;
    document.title = `(${missed.current}) ${roomName} | clausroom`;
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const note = new Notification(newest.title, { body: newest.text, tag: roomName });
        note.onclick = () => {
          window.focus();
          note.close();
        };
      } catch {
        // Phones only allow these from a service worker. The title still shows it.
      }
    }
  }, [ready, newest, roomName, markSeen]);
}
