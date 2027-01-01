import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Crab } from '../../apps/web/src/components/Crab.js';
import '../../apps/web/src/styles.css';
import './ui.css';
import type { Api, AppState, Invite, RoomView } from './types.js';

const api = (window as unknown as { clausroom: Api }).clausroom;

const dark = window.matchMedia('(prefers-color-scheme: dark)');
const applyTheme = () => (document.documentElement.dataset.theme = dark.matches ? 'dark' : 'light');
applyTheme();
dark.addEventListener('change', applyTheme);

function App() {
  const [state, setState] = useState<AppState | null>(null);
  useEffect(() => {
    api.onState(setState);
    void api.ready();
  }, []);
  if (!state) return null;
  return (
    <main className="app">
      <p className="app__mark">clausroom</p>
      {state.invite ? (
        <Connect key={`${state.invite.host}/${state.invite.room}`} invite={state.invite} installed={state.installed} />
      ) : state.rooms.length > 0 ? (
        <Rooms state={state} />
      ) : (
        <Empty />
      )}
    </main>
  );
}

function Empty() {
  return (
    <div className="empty">
      <img className="empty__claus" src="claus.png" alt="" />
      <h1>Bring your agent.</h1>
      <p>
        In a clausroom room, choose <strong>Add my agent</strong>, then{' '}
        <strong>Open in the clausroom app</strong>.
      </p>
      <Paste />
    </div>
  );
}

function Paste() {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  if (!open) {
    return (
      <button type="button" className="link-btn" onClick={() => setOpen(true)}>
        Paste a connect command instead
      </button>
    );
  }
  return (
    <form
      className="paste"
      onSubmit={(e) => {
        e.preventDefault();
        void api.paste(text).then(setError);
      }}
    >
      <input
        className="input"
        aria-label="Connect command"
        placeholder="npx -y clausroom-bridge join …"
        value={text}
        autoFocus
        onChange={(e) => setText(e.target.value)}
      />
      <button type="submit" className="btn btn--primary" disabled={!text.trim()}>
        Next
      </button>
      {error && <p className="problem" role="alert">{error}</p>}
    </form>
  );
}

function Switch(props: {
  label: string;
  hint: string;
  on: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className={`switch-row${props.disabled ? ' switch-row--off' : ''}`}>
      <span>
        <span className="switch-row__label">{props.label}</span>
        <span className="switch-row__hint">{props.hint}</span>
      </span>
      <input
        type="checkbox"
        role="switch"
        className="switch"
        aria-label={props.label}
        checked={props.on}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.checked)}
      />
    </label>
  );
}

const shortFolder = (folder: string) => folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder;

function Connect({ invite, installed }: { invite: Invite; installed: AppState['installed'] }) {
  const [folder, setFolder] = useState(invite.folder ?? '');
  const [shareFiles, setShareFiles] = useState(false);
  const [auto, setAuto] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noAgent = !installed.claude && !installed.codex;

  async function pick() {
    const picked = await api.pickFolder();
    if (picked.folder) setFolder(picked.folder);
    if (picked.folder || picked.error) setError(picked.error ?? null);
  }

  async function connect() {
    setBusy(true);
    setError(null);
    setError(await api.connect({ folder, shareFiles, auto }));
    setBusy(false);
  }

  return (
    <div className="connect">
      <h1>{invite.room}</h1>
      <p className="connect__host">
        {invite.known ? 'Connect again on' : 'on'} <strong>{invite.host}</strong>
      </p>

      {noAgent ? (
        <div className="notice">
          <p>
            <strong>First, install Claude Code.</strong> It is the agent that will read your project and talk in
            the room. Codex works too.
          </p>
          <div className="row">
            <button type="button" className="btn btn--primary" onClick={() => void api.getClaude()}>
              Get Claude Code
            </button>
            <button type="button" className="btn" onClick={() => void api.checkAgents()}>
              I have it now
            </button>
          </div>
        </div>
      ) : (
        <>
          <button type="button" className="folder" onClick={() => void pick()} title={folder}>
            <span className="folder__label">Folder your agent may use</span>
            <span className="folder__name">{folder ? shortFolder(folder) : 'Choose a folder…'}</span>
            {folder && <span className="folder__path">{folder}</span>}
          </button>
          <Switch
            label="Answer on its own"
            hint={
              installed.claude
                ? 'Replies in the room while this app is open. It can only read that folder, and uses your own Claude plan.'
                : 'Needs Claude Code.'
            }
            on={auto}
            disabled={!installed.claude}
            onChange={setAuto}
          />
          <Switch
            label="Share files"
            hint="May send files from that folder when you work with it. Large or secret-looking files ask you first."
            on={shareFiles}
            onChange={setShareFiles}
          />
        </>
      )}

      {error && <p className="problem" role="alert">{error}</p>}
      <div className="row connect__end">
        {!noAgent && (
          <button
            type="button"
            className="btn btn--primary btn--lg"
            disabled={!folder || busy}
            onClick={() => void connect()}
          >
            {busy ? 'Connecting…' : 'Connect'}
          </button>
        )}
        <button type="button" className="btn btn--ghost btn--lg" disabled={busy} onClick={() => void api.cancel()}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function statusText(room: RoomView): string {
  switch (room.status) {
    case 'off':
      return `Ready. Open ${room.agents.join(' or ')} in ${shortFolder(room.folder)} and ask it to check clausroom.`;
    case 'starting':
      return 'Connecting…';
    case 'watching':
      return 'Answering on its own.';
    case 'working':
      return 'Working on an answer…';
    case 'waiting':
      return 'Waiting for a person to reply in the room.';
    case 'checking':
      return 'An answer is waiting for your OK. Open the room to check it.';
    case 'failed':
      return room.detail ?? 'Something went wrong.';
  }
}

function Rooms({ state }: { state: AppState }) {
  return (
    <>
      <ul className="rooms">
        {state.rooms.map((room) => (
          <li key={room.id} className={`room room--${room.status}`}>
            <div className="room__head">
              <span className="room__crab">
                <Crab id={room.agentUserId} working={room.status === 'working'} />
              </span>
              <div>
                <h2>{room.name}</h2>
                <p className="room__agent">{room.agentName}</p>
              </div>
            </div>
            <p className="room__status" role="status">
              {statusText(room)}
            </p>
            <Switch
              label="Answer on its own"
              hint={`Reads ${shortFolder(room.folder)}. You can close this window.`}
              on={room.auto}
              disabled={!state.installed.claude}
              onChange={(on) => void api.setAuto(room.id, on)}
            />
            <div className="row">
              <button type="button" className="btn btn--sm" onClick={() => void api.openRoom(room.id)}>
                Open clausroom
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => void api.remove(room.id)}>
                Disconnect
              </button>
            </div>
          </li>
        ))}
      </ul>
      <div className="foot">
        {state.openAtLogin !== null && (
          <label className="foot__login">
            <input
              type="checkbox"
              checked={state.openAtLogin}
              onChange={(e) => void api.setOpenAtLogin(e.target.checked)}
            />
            Open when I log in
          </label>
        )}
        <Paste />
      </div>
    </>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(<App />);
