import { contextBridge, ipcRenderer } from 'electron';
import type { Api, AppState } from './types.js';

const call =
  (name: string) =>
  (...args: unknown[]) =>
    ipcRenderer.invoke(name, ...args);

contextBridge.exposeInMainWorld('clausroom', {
  onState: (listener) => ipcRenderer.on('state', (_event, state: AppState) => listener(state)),
  ready: call('ready'),
  paste: call('paste'),
  cancel: call('cancel'),
  checkAgents: call('checkAgents'),
  pickFolder: call('pickFolder'),
  connect: call('connect'),
  setAuto: call('setAuto'),
  openRoom: call('openRoom'),
  remove: call('remove'),
  setOpenAtLogin: call('setOpenAtLogin'),
  getClaude: call('getClaude'),
} satisfies Api);
