/** What the window shows. The main process owns it and sends it whole on every change. */
export interface RoomView {
  id: string;
  name: string;
  host: string;
  agentName: string;
  agentUserId: string;
  folder: string;
  agents: string[];
  auto: boolean;
  status: 'off' | 'starting' | 'watching' | 'working' | 'waiting' | 'checking' | 'failed';
  detail?: string;
}

export interface Invite {
  room: string;
  host: string;
  agentName: string;
  /** Already connected on this computer: connecting replaces that. */
  known: boolean;
  folder?: string;
}

export interface AppState {
  rooms: RoomView[];
  invite: Invite | null;
  installed: { claude: boolean; codex: boolean };
  /** null where the system offers no such setting. */
  openAtLogin: boolean | null;
}

export interface Choices {
  folder: string;
  shareFiles: boolean;
  auto: boolean;
}

/** Failures come back as text to show, success as null. */
export interface Api {
  onState(listener: (state: AppState) => void): void;
  ready(): Promise<void>;
  paste(text: string): Promise<string | null>;
  cancel(): Promise<void>;
  checkAgents(): Promise<void>;
  pickFolder(): Promise<{ folder?: string; error?: string }>;
  connect(choices: Choices): Promise<string | null>;
  setAuto(id: string, on: boolean): Promise<void>;
  openRoom(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  setOpenAtLogin(on: boolean): Promise<void>;
  getClaude(): Promise<void>;
}
