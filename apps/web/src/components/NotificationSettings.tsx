import { useEffect, useState } from 'react';
import * as api from '../api.js';
import { Switch } from './Switch.js';

const canAlert = 'Notification' in window;

/** How this room reaches me when I am not looking at it. */
export function NotificationSettings({ token, roomId }: { token: string; roomId: string }) {
  const [emails, setEmails] = useState<api.RoomEmails | null>(null);
  const [alerts, setAlerts] = useState(canAlert ? Notification.permission : 'denied');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getRoomEmails(token, roomId).then(setEmails, () => undefined);
  }, [token, roomId]);

  const emailable = emails?.available && emails.address;
  if (!emailable && alerts === 'denied') return null;

  async function toggle(on: boolean) {
    if (!emails) return;
    setEmails({ ...emails, on });
    setError(null);
    try {
      await api.setRoomEmails(token, roomId, on);
    } catch (err) {
      setEmails(emails);
      setError(api.errorText(err));
    }
  }

  return (
    <section className="sidebar__section">
      <h2 className="sidebar__title">When you’re away</h2>
      {emailable && (
        <Switch
          label="Email me"
          hint={`To ${emails.address}, when something new waits here.`}
          on={emails.on}
          onChange={(on) => void toggle(on)}
        />
      )}
      {alerts === 'default' && (
        <button
          type="button"
          className="btn btn--sm sidebar__btn"
          onClick={() => void Notification.requestPermission().then(setAlerts)}
        >
          Show alerts on this device
        </button>
      )}
      {alerts === 'granted' && (
        <p className="sidebar__hint">Alerts show on this device while clausroom is open in a tab.</p>
      )}
      {error && <div className="form-error form-error--sm" role="alert">{error}</div>}
    </section>
  );
}
