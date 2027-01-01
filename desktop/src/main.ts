/**
 * The clausroom desktop app: connects your coding agent to rooms without a terminal.
 *
 * It does what `clausroom-bridge join` and `auto` do, with the same code. A link of
 * the form clausroom://join/<blob> opens it. Any web page can open such a link, so a
 * link only ever fills in the room: the person picks the folder and presses Connect.
 */
import { execFile, fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, shell, Tray } from 'electron';
import { decodeJoinBlob, type BridgeJoinBlob } from '@clausroom/protocol';
import type { AutoState } from '../../apps/bridge/src/auto.js';
import { ApiRequestError, RoomClient } from '../../apps/bridge/src/client.js';
import { installedAgents, removeRoom, setUpRoom, type BridgeLaunch } from '../../apps/bridge/src/join.js';
import type { AppState, Choices, RoomView } from './types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// Outside the app archive, because coding agents start it too.
const BRIDGE = app.isPackaged
  ? path.join(process.resourcesPath, 'bridge', 'cli.mjs')
  : path.join(here, 'bridge', 'cli.mjs');
/** Coding agents start the app's own copy of the bridge, so nobody needs Node.js. */
const LAUNCH: BridgeLaunch = {
  command: process.execPath,
  args: [BRIDGE],
  env: { ELECTRON_RUN_AS_NODE: '1' },
};

/** Windows passes these back when it opens the app at login. */
const LOGIN = { args: ['--hidden'] };

interface Room {
  id: string;
  name: string;
  serverUrl: string;
  agentName: string;
  agentUserId: string;
  token: string;
  projectDir: string;
  config: string;
  mcpName: string;
  agents: string[];
  auto: boolean;
}

/** Your agent answering in one room: a `clausroom-bridge auto` process. */
interface Runner {
  child: ChildProcess | null;
  status: RoomView['status'];
  detail?: string;
  retry?: NodeJS.Timeout;
}

const roomsFile = () => path.join(app.getPath('userData'), 'rooms.json');
let rooms: Room[] = [];
const runners = new Map<string, Runner>();
let invite: BridgeJoinBlob | null = null;
let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;

// --- rooms on disk ----------------------------------------------------------

function loadRooms(): Room[] {
  try {
    return JSON.parse(fs.readFileSync(roomsFile(), 'utf8')) as Room[];
  } catch {
    return [];
  }
}

function saveRooms(): void {
  // Holds each room's token, like the coding agent's own settings do: owner-only.
  const temporary = `${roomsFile()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(rooms, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, roomsFile());
}

// --- what the window shows --------------------------------------------------

function currentState(): AppState {
  const known = invite && rooms.find((r) => r.id === invite?.room_id);
  return {
    rooms: rooms.map((r) => {
      const runner = runners.get(r.id);
      return {
        id: r.id,
        name: r.name,
        host: new URL(r.serverUrl).host,
        agentName: r.agentName,
        agentUserId: r.agentUserId,
        folder: r.projectDir,
        agents: r.agents,
        auto: r.auto,
        status: runner?.status ?? 'off',
        ...(runner?.detail ? { detail: runner.detail } : {}),
      };
    }),
    invite: invite && {
      room: invite.room_name ?? 'a room',
      host: new URL(invite.server_url).host,
      agentName: invite.agent_name ?? 'Your agent',
      known: Boolean(known),
      ...(known ? { folder: known.projectDir } : {}),
    },
    installed: installedAgents(),
    openAtLogin:
      app.isPackaged && process.platform !== 'linux' ? app.getLoginItemSettings(LOGIN).openAtLogin : null,
  };
}

function update(): void {
  window?.webContents.send('state', currentState());
  tray?.setToolTip(rooms.some((r) => r.auto) ? 'clausroom: your agent is answering' : 'clausroom');
}

function showWindow(): void {
  if (!window) {
    window = new BrowserWindow({
      width: 480,
      height: 680,
      minWidth: 400,
      minHeight: 480,
      title: 'clausroom',
      backgroundColor: '#e4ecea',
      webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, spellcheck: false },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.on('closed', () => (window = null));
    void window.loadFile(path.join(here, 'ui', 'index.html'));
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

// --- links ------------------------------------------------------------------

/** Accepts a clausroom:// link, the terminal command, or the bare code. */
function readInvite(text: string): BridgeJoinBlob {
  const code = /([A-Za-z0-9_-]{40,})=*\/?\s*$/.exec(text.trim())?.[1];
  if (!code) throw new Error('no code');
  return decodeJoinBlob(code);
}

function openLink(text: string): boolean {
  try {
    invite = readInvite(text);
  } catch {
    return false;
  }
  showWindow();
  update();
  return true;
}

const linkIn = (argv: string[]) => argv.find((a) => a.startsWith('clausroom://'));

const openRoom = (room: Room) => shell.openExternal(`${room.serverUrl}/app?room=${room.id}`);

// --- answering on its own ---------------------------------------------------

function start(room: Room, delayMs = 5_000): void {
  const runner: Runner = { child: null, status: 'starting' };
  runners.set(room.id, runner);
  const child = fork(BRIDGE, ['auto', '--config', room.config], {
    execPath: process.execPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', AGENT_ROOM_BRIDGE_TOKEN: room.token },
    silent: true,
  });
  runner.child = child;
  let lastLine = '';
  let startedAt = 0;
  child.stdout?.resume();
  child.stderr?.on('data', (chunk: Buffer) => {
    lastLine = chunk.toString().trim().split('\n').at(-1) ?? lastLine;
  });
  child.on('message', (message) => {
    const { state, detail } = message as { state: AutoState; detail?: string };
    startedAt ||= Date.now();
    if (state === 'checking' && runner.status !== 'checking') {
      const note = new Notification({
        title: room.name,
        body: `${room.agentName} has an answer for you to check.`,
      });
      note.on('click', () => void openRoom(room));
      note.show();
    }
    runner.status = state;
    runner.detail = state === 'failed' ? `Claude could not answer (${detail}).` : undefined;
    update();
  });
  child.on('exit', () => {
    runner.child = null;
    if (quitting || runners.get(room.id) !== runner) return;
    // Lost the connection, or never had one. Try again, less often each time.
    runner.status = 'failed';
    runner.detail = `Could not connect, trying again. ${lastLine}`.trim();
    const next = startedAt ? 5_000 : Math.min(delayMs * 2, 300_000);
    runner.retry = setTimeout(() => start(room, next), delayMs);
    update();
  });
  update();
}

/** Resolves once the process has gone, so a config is never replaced under it. */
function stop(roomId: string): Promise<void> {
  const runner = runners.get(roomId);
  runners.delete(roomId);
  clearTimeout(runner?.retry);
  const child = runner?.child;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => child.kill('SIGKILL'), 8_000);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    if (child.connected) child.send('stop');
    else child.kill();
  });
}

// --- actions ----------------------------------------------------------------

function folderProblem(folder: string): string | null {
  const real = fs.realpathSync(folder);
  const home = fs.realpathSync(os.homedir());
  const holdsHome = real === home || home.startsWith(real.endsWith(path.sep) ? real : real + path.sep);
  return holdsHome ? 'That folder holds everything you have. Pick the folder of one project.' : null;
}

async function connect({ folder, shareFiles, auto }: Choices): Promise<string | null> {
  const blob = invite;
  if (!blob) return null;
  try {
    const problem = folderProblem(folder);
    if (problem) return problem;
  } catch {
    return 'That folder is gone. Pick another one.';
  }
  let info, me;
  try {
    const client = new RoomClient(blob.server_url, blob.room_id, blob.token);
    [info, me] = await Promise.all([client.getRoom(), client.me()]);
  } catch (err) {
    return err instanceof ApiRequestError && err.code !== 'network'
      ? 'This link no longer works. In the room, choose “Connect again” for a new one.'
      : `Could not reach ${new URL(blob.server_url).host}. Check your internet connection and try again.`;
  }
  const canAuto = installedAgents().claude;
  const old = rooms.find((r) => r.id === blob.room_id);
  await stop(blob.room_id);
  if (old && old.projectDir !== folder) await removeRoom(old);
  // The [auto] section is always written, so the switch can be turned on later.
  const setup = await setUpRoom(blob, { projectDir: folder, shareFiles, auto: canAuto, launch: LAUNCH });
  if (setup.agents.length === 0) {
    return setup.warnings[0] ?? 'Claude Code or Codex needs to be installed first.';
  }
  const room: Room = {
    id: blob.room_id,
    name: info.room.name,
    serverUrl: blob.server_url,
    agentName: me.display_name,
    agentUserId: me.id,
    token: blob.token,
    projectDir: folder,
    config: setup.config,
    mcpName: setup.mcpName,
    agents: setup.agents,
    auto: auto && canAuto,
  };
  rooms = [room, ...rooms.filter((r) => r.id !== room.id)];
  saveRooms();
  invite = null;
  if (room.auto) start(room);
  update();
  return null;
}

const byId = (id: unknown) => rooms.find((r) => r.id === id);

const actions: Record<string, (...args: never[]) => unknown> = {
  ready: update,
  paste: (text: string) => (openLink(String(text)) ? null : 'That is not a connect command from a clausroom room.'),
  cancel: () => {
    invite = null;
    update();
  },
  checkAgents: async () => {
    await findPrograms();
    update();
  },
  pickFolder: async () => {
    if (!window) return {};
    const picked = await dialog.showOpenDialog(window, {
      title: 'Which folder may your agent use?',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory'],
    });
    const folder = picked.filePaths[0];
    if (!folder) return {};
    const error = folderProblem(folder);
    return error ? { error } : { folder };
  },
  connect: async (choices: Choices) => {
    try {
      return await connect(choices);
    } catch (err) {
      return `Could not connect: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  setAuto: async (id: string, on: boolean) => {
    const room = byId(id);
    if (!room) return;
    room.auto = on;
    saveRooms();
    const stopped = stop(room.id);
    update();
    await stopped;
    // Flipped again while the process was stopping: the last one wins.
    if (room.auto && !runners.has(room.id)) start(room);
    update();
  },
  openRoom: (id: string) => {
    const room = byId(id);
    if (room) return openRoom(room);
  },
  remove: async (id: string) => {
    const room = byId(id);
    if (!room || !window) return;
    const { response } = await dialog.showMessageBox(window, {
      message: `Disconnect from “${room.name}”?`,
      detail: 'Your agent can no longer use the room from this computer. Its messages stay.',
      buttons: ['Disconnect', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;
    rooms = rooms.filter((r) => r !== room);
    saveRooms();
    update();
    await stop(room.id);
    await removeRoom(room);
  },
  setOpenAtLogin: (on: boolean) => {
    app.setLoginItemSettings({ openAtLogin: on, ...LOGIN });
    update();
  },
  getClaude: () => shell.openExternal('https://code.claude.com/docs/en/setup'),
};

// --- finding Claude Code and Codex ------------------------------------------

/** Apps do not get the terminal's PATH, so ask the login shell, and add the usual places. */
async function findPrograms(): Promise<void> {
  const home = os.homedir();
  const places = [process.env.PATH ?? ''];
  if (process.platform !== 'win32') {
    const shellPath = await new Promise<string>((resolve) => {
      const child = execFile(
        process.env.SHELL || '/bin/sh',
        ['-ilc', 'printf "\\n_PATH_%s\\n" "$PATH"'],
        { timeout: 5_000 },
        (_err, stdout) => resolve(/^_PATH_(.+)$/m.exec(stdout)?.[1] ?? ''),
      );
      child.stdin?.end();
    });
    places.push(shellPath, '/opt/homebrew/bin', '/usr/local/bin');
  }
  places.push(path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'));
  process.env.PATH = [...new Set(places.flatMap((p) => p.split(path.delimiter)).filter(Boolean))].join(path.delimiter);
}

// --- start ------------------------------------------------------------------

async function main(): Promise<void> {
  await app.whenReady();
  // Agents start the bridge from inside the app, so it has to stay where it is.
  if (app.isPackaged && process.platform === 'darwin' && !app.isInApplicationsFolder()) {
    const { response } = await dialog.showMessageBox({
      message: 'Move clausroom to your Applications folder?',
      detail: 'It has to stay in one place so your agent can find it.',
      buttons: ['Move and open', 'Quit'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0 || app.moveToApplicationsFolder()) return app.quit();
  }
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null,
  );
  for (const [name, action] of Object.entries(actions)) {
    ipcMain.handle(name, (_event, ...args) => action(...(args as never[])));
  }
  rooms = loadRooms();
  await findPrograms();
  for (const room of rooms) if (room.auto) start(room);

  tray = new Tray(nativeImage.createFromPath(path.join(here, 'ui', 'claus.png')).resize({ width: 18, height: 18 }));
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open clausroom', click: showWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
  tray.on('click', showWindow);

  const link = pendingLink ?? linkIn(process.argv);
  // Opened by the system at login: answer quietly, without a window.
  const atLogin = process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAtLogin;
  if (!(link && openLink(link)) && !atLogin) showWindow();
  update();
}

let pendingLink: string | undefined;
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (window || tray) openLink(url);
  else pendingLink = url;
});

if (app.requestSingleInstanceLock()) {
  if (app.isPackaged) app.setAsDefaultProtocolClient('clausroom');
  app.on('second-instance', (_event, argv) => {
    const link = linkIn(argv);
    if (!(link && openLink(link))) showWindow();
  });
  app.on('activate', showWindow);
  // Closing the window keeps answering; with nothing to answer, there is no reason to stay.
  app.on('window-all-closed', () => {
    if (!rooms.some((r) => r.auto)) app.quit();
  });
  app.on('before-quit', (event) => {
    if (quitting) return;
    quitting = true;
    if (![...runners.values()].some((r) => r.child)) return;
    event.preventDefault();
    void Promise.all([...runners.keys()].map(stop)).then(() => app.quit());
  });
  void main();
} else {
  app.quit();
}
