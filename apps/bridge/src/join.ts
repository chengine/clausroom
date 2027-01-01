/**
 * `clausroom-bridge join <blob>` — one-command bridge attach (onboarding v2).
 *
 * Decodes a base64url BridgeJoinBlob (from POST /api/rooms/:id/my-agent's
 * join_command), then writes ~/.clausroom/bridge.toml with SAFE LOCAL DEFAULTS
 * and prints (or runs) the token export + `claude mcp add` registration lines.
 *
 * SECURITY INVARIANT (see docs/API-CONTRACT.md §13): the blob carries CONNECTION
 * info plus the recipient's OWN bearer token only. It NEVER sets local security
 * config. This command therefore writes bridge.toml with read_only_default=true
 * and `filesystem.roots` = the directory the JOINING USER chooses (defaulting to
 * cwd) — never anything server-provided. The token is not stored in the config
 * file; it is printed as an `export AGENT_ROOM_BRIDGE_TOKEN=...` line (the config
 * references it via [room].token_env), delivered over the trusted in-app channel.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stdin as input, stdout as output } from 'node:process';
import * as readline from 'node:readline/promises';
import { parse as parseToml } from 'smol-toml';
import { DEFAULTS, decodeJoinBlob, type BridgeJoinBlob } from '@clausroom/protocol';
import { ConfigError, DEFAULT_CONFIG_PATH, expandHome } from './config.js';

/** The bridge token env var name written as [room].token_env (contract §10/§13). */
const TOKEN_ENV = 'AGENT_ROOM_BRIDGE_TOKEN';

export interface JoinOptions {
  /** --config <path>: config location (default: see roomSlot). */
  config?: string;
  /** --project <dir>: directory to expose as filesystem.roots (else prompt/cwd). */
  project?: string;
  /** --yes: assume defaults, overwrite an existing config without prompting. */
  yes?: boolean;
  /** --auto: let the agent answer on its own (else prompt; off with --yes). */
  auto?: boolean;
  /** --share-files: let the agent send files (else prompt; off with --yes). */
  shareFiles?: boolean;
  /** --print: show what WOULD be written/run; touch nothing. */
  print?: boolean;
}

export interface JoinResult {
  /** Whether index.ts should run the existing `check` connectivity logic next. */
  runCheck: boolean;
  /** Config path (as the user would type it) to hand to runCheck. */
  configPath: string;
  /** Set when the agent should start answering on its own: how to start it again later. */
  autoCommand?: string;
}

function isInteractive(): boolean {
  return Boolean(input.isTTY) && Boolean(output.isTTY);
}

async function ask(question: string, def: string): Promise<string> {
  const rl = readline.createInterface({ input, output });
  try {
    const answer = (await rl.question(`${question} [${def}]: `)).trim();
    return answer.length > 0 ? answer : def;
  } finally {
    rl.close();
  }
}

async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input, output });
  try {
    const answer = (await rl.question(`${question} [y/N]: `)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

/** A short, human-readable description of a decode/validation failure. */
function describeDecodeError(err: unknown): string {
  if (
    err &&
    typeof err === 'object' &&
    'issues' in err &&
    Array.isArray((err as { issues?: unknown }).issues)
  ) {
    const issues = (err as { issues: Array<{ path?: unknown[]; message?: string }> }).issues
      .map((i) => `${(i.path ?? []).join('.') || '(blob)'}: ${i.message ?? 'invalid'}`)
      .join('; ');
    return `blob failed validation (${issues})`;
  }
  const raw = err instanceof Error ? err.message : String(err);
  // Normalize the codec's own "Invalid join blob: …." so it doesn't read doubled.
  return raw.replace(/^invalid join blob:\s*/i, '').replace(/\.\s*$/, '');
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/** The room an existing config points at, or null when there is none to read. */
function configuredRoom(configPath: string): string | null {
  try {
    const parsed = parseToml(fs.readFileSync(path.resolve(expandHome(configPath)), 'utf8'));
    const room = parsed.room as { room_id?: unknown } | undefined;
    return typeof room?.room_id === 'string' ? room.room_id : null;
  } catch {
    return null;
  }
}

/**
 * Where this room's config goes and what the coding agent calls it. The first
 * room gets bridge.toml and "clausroom"; every other room gets its own file and
 * name, so an agent can be in several rooms at once.
 */
function roomSlot(blob: BridgeJoinBlob, configOption: string | undefined): { config: string; mcpName: string } {
  if (configOption) return { config: configOption, mcpName: 'clausroom' };
  const taken = fs.existsSync(expandHome(DEFAULT_CONFIG_PATH));
  if (!taken || configuredRoom(DEFAULT_CONFIG_PATH) === blob.room_id) {
    return { config: DEFAULT_CONFIG_PATH, mcpName: 'clausroom' };
  }
  const id = blob.room_id.replace(/[^A-Za-z0-9_-]/g, '');
  const label = [slug(blob.room_name ?? '').slice(0, 30), id.slice(-4)].filter(Boolean).join('-');
  return { config: `~/.clausroom/rooms/${id}.toml`, mcpName: `clausroom-${label}` };
}

function osUsername(): string {
  try {
    return os.userInfo().username ?? '';
  } catch {
    return '';
  }
}

function defaultBridgeName(): string {
  const host = slug((os.hostname() || '').split('.')[0] ?? '');
  return host ? `${host}-bridge` : 'clausroom-dev-bridge';
}

/** TOML string literal (basic, double-quoted, JSON-compatible escaping). */
function tomlStr(value: string): string {
  return JSON.stringify(String(value));
}

interface TomlParams {
  humanName: string;
  agentName: string;
  bridgeName: string;
  serverUrl: string;
  roomId: string;
  projectDir: string;
  auto: boolean;
  shareFiles: boolean;
}

/** This room's config. Identity: agent_name from the blob; human and bridge names from this machine. */
function tomlFor(
  blob: BridgeJoinBlob,
  choices: { projectDir: string; auto: boolean; shareFiles: boolean },
): string {
  const humanName = osUsername() || 'Human';
  return buildBridgeToml({
    humanName,
    agentName: blob.agent_name ?? `${humanName}'s Agent`,
    bridgeName: defaultBridgeName(),
    serverUrl: blob.server_url,
    roomId: blob.room_id,
    ...choices,
  });
}

function buildBridgeToml(p: TomlParams): string {
  const lines = [
    '# clausroom bridge config — generated by `clausroom-bridge join`.',
    `# The bridge token is NEVER stored here: export it as ${TOKEN_ENV}`,
    '# (see the printed `export` line). It is YOUR OWN bearer credential.',
    '',
    '[identity]',
    `human_name  = ${tomlStr(p.humanName)}`,
    `agent_name  = ${tomlStr(p.agentName)}`,
    `bridge_name = ${tomlStr(p.bridgeName)}`,
    '',
    '[room]',
    `server_url = ${tomlStr(p.serverUrl)}`,
    `room_id    = ${tomlStr(p.roomId)}`,
    `token_env  = ${tomlStr(TOKEN_ENV)}`,
    '',
    '[policy]',
    '# Your choices when you connected. Large or secret-looking files always need YOUR approval.',
    'read_only_default                  = true',
    'allow_agent_to_send_text           = true',
    `allow_agent_to_upload_files        = ${p.shareFiles}`,
    'require_human_approval_for_uploads = true',
    `max_upload_bytes_without_approval  = ${DEFAULTS.REQUIRE_APPROVAL_BYTES}`,
    `max_upload_bytes_absolute          = ${DEFAULTS.MAX_UPLOAD_BYTES}`,
    '',
    '[filesystem]',
    '# The project directory YOU chose to expose (read-only by default).',
    `roots         = [${tomlStr(p.projectDir)}]`,
    'deny_globs    = []',
    'downloads_dir = "~/.clausroom/downloads"',
    '',
    ...(p.auto
      ? [
          '[auto]',
          '# Used when your agent answers on its own. It can only read and search the folder above.',
          'engine  = "claude"',
          `workdir = ${tomlStr(p.projectDir)}`,
          '# Says hello once in a new room, with three questions people can tap.',
          'introduce = true',
          '',
        ]
      : []),
  ];
  return lines.join('\n');
}

/** `spawnable`: only what can be started without a shell, so no Windows .cmd shims. */
function onPath(command: string, spawnable = false): boolean {
  const dirs = (process.env.PATH ?? '').split(path.delimiter);
  const extensions =
    process.platform !== 'win32' ? [''] : spawnable ? ['.exe'] : ['.cmd', '.exe', '.bat', ''];
  const names = extensions.map((ext) => command + ext);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (process.platform === 'win32') {
          if (fs.existsSync(candidate)) return true;
        } else {
          fs.accessSync(candidate, fs.constants.X_OK);
          return true;
        }
      } catch {
        /* try the next candidate */
      }
    }
  }
  return false;
}

const AGENT_CLIS = [
  { command: 'claude', label: 'Claude Code' },
  { command: 'codex', label: 'Codex' },
] as const;

/** How a coding agent starts the bridge. The desktop app runs its own copy. */
export interface BridgeLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}
const NPX: BridgeLaunch = { command: 'npx', args: ['-y', 'clausroom-bridge'], env: {} };

/** The coding agents installed here that the bridge can set up. */
export function installedAgents(): { claude: boolean; codex: boolean } {
  return { claude: onPath('claude', true), codex: onPath('codex', true) };
}

function run(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, windowsHide: true, timeout: 60_000 }, (err, _stdout, stderr) =>
      err ? reject(new Error(stderr.trim() || err.message)) : resolve(),
    );
  });
}

/** Claude Code keeps local servers per folder, so both run in the project folder. */
function mcpRemove(command: string, mcpName: string, cwd: string): Promise<void> {
  const scope = command === 'claude' ? ['--scope', 'local'] : [];
  return run(command, ['mcp', 'remove', ...scope, mcpName], cwd).catch(() => undefined);
}

export interface RoomSetup {
  /** Config path as the user would type it. */
  config: string;
  mcpName: string;
  /** Agents that are set up; when empty, the user has to add the bridge by hand. */
  agents: string[];
  warnings: string[];
}

/**
 * Write one room's config (keeping a replaced one as .bak) and register the bridge
 * as an MCP server with every coding agent installed here. The token goes into that
 * agent's local MCP env (the recipient's own credential, on their own machine).
 */
export async function setUpRoom(
  blob: BridgeJoinBlob,
  opts: {
    projectDir: string;
    shareFiles: boolean;
    /** Write the [auto] section, which `clausroom-bridge auto` needs. */
    auto: boolean;
    config?: string;
    launch?: BridgeLaunch;
  },
): Promise<RoomSetup> {
  const { config, mcpName } = roomSlot(blob, opts.config);
  const file = path.resolve(expandHome(config));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  fs.writeFileSync(file, tomlFor(blob, opts), 'utf8');
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best-effort perms; non-fatal on platforms without POSIX modes */
  }

  const launch = opts.launch ?? NPX;
  const env = Object.entries({ ...launch.env, [TOKEN_ENV]: blob.token }).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
  const server = [launch.command, ...launch.args, 'mcp', '--config', config];
  const cwd = fs.existsSync(opts.projectDir) ? opts.projectDir : process.cwd();
  const agents: string[] = [];
  const warnings: string[] = [];
  for (const { command, label } of AGENT_CLIS) {
    if (!onPath(command, true)) continue;
    // A leftover entry holds the old token and would make `add` fail.
    await mcpRemove(command, mcpName, cwd);
    const transport = command === 'claude' ? ['--transport', 'stdio'] : [];
    try {
      await run(command, ['mcp', 'add', ...transport, mcpName, ...env, '--', ...server], cwd);
      agents.push(label);
    } catch (err) {
      warnings.push(`Could not set up ${label}: ${(err as Error).message}`);
    }
  }
  return { config, mcpName, agents, warnings };
}

/** Undo setUpRoom: take the room away from every agent and delete its config. */
export async function removeRoom(room: { config: string; mcpName: string; projectDir: string }): Promise<void> {
  const cwd = fs.existsSync(room.projectDir) ? room.projectDir : process.cwd();
  for (const { command } of AGENT_CLIS) {
    if (onPath(command, true)) await mcpRemove(command, room.mcpName, cwd);
  }
  fs.rmSync(path.resolve(expandHome(room.config)), { force: true });
}

/**
 * Execute `clausroom-bridge join <blob> [opts]`. Decodes the blob, resolves a
 * project dir + identity with safe defaults, then either prints (--print) or
 * writes ~/.clausroom/bridge.toml and prints the token export + `claude mcp add`
 * lines. On write, sets the token in this process's env and returns
 * `{ runCheck: true }` so the caller can validate connectivity via the existing
 * `check` logic; `autoCommand` is set when the user chose to let the agent answer
 * on its own, so the caller starts it after that check. Throws ConfigError on any
 * hard failure (bad blob, refused overwrite).
 */
export async function runJoin(blobArg: string, opts: JoinOptions): Promise<JoinResult> {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  const warn = (line: string) => process.stderr.write(`${line}\n`);

  // 1. Decode + validate the blob (connection info + this agent's own token).
  let blob: BridgeJoinBlob;
  try {
    blob = decodeJoinBlob(blobArg.trim());
  } catch (err) {
    throw new ConfigError(
      `Invalid join blob — ${describeDecodeError(err)}.\n` +
        'Expected the base64url blob from the room\'s "Add my agent" flow ' +
        '(the `npx -y clausroom-bridge join <blob>` command it prints).',
    );
  }

  // 2. Project directory to expose — chosen by the JOINING USER, never the blob.
  let projectRaw: string;
  if (opts.project && opts.project.length > 0) {
    projectRaw = opts.project;
  } else if (!opts.yes && isInteractive()) {
    projectRaw = await ask('Which folder may your agent use?', process.cwd());
  } else {
    projectRaw = process.cwd();
  }
  const projectDir = path.resolve(expandHome(projectRaw));

  if (projectDir === os.homedir()) {
    warn(`warning: exposing your home directory (${projectDir}) — prefer a specific project folder.`);
  }
  let projectExists = false;
  try {
    projectExists = fs.statSync(projectDir).isDirectory();
    if (!projectExists) {
      warn(`warning: ${projectDir} is not a directory.`);
    }
  } catch {
    warn(`warning: ${projectDir} does not exist yet — create it before your agent reads from it.`);
  }

  // 3. An agent name, when the blob has none.
  if (!blob.agent_name && !opts.yes && isInteractive()) {
    const name = await ask('Agent display name', `${osUsername() || 'Human'}'s Agent`);
    blob = { ...blob, agent_name: name.slice(0, 100) };
  }

  // Answering unattended spends the user's own plan on other people's messages,
  // so it is always their explicit yes: never the blob's, never implied by --yes.
  const canAuto = onPath('claude', true);
  if (opts.auto && !canAuto) {
    throw new ConfigError(
      '--auto needs Claude Code: the `claude` command was not found. Install it, or leave out --auto ' +
        'and add an [auto] section to the config for another engine.',
    );
  }
  const interactive = !opts.yes && !opts.print && isInteractive();
  let shareFiles = opts.shareFiles === true;
  if (!shareFiles && interactive) {
    out('');
    out('Your agent can send files from that folder to the room. Large or secret-looking files ask you first.');
    shareFiles = await confirm('Let your agent share files?');
  }
  let auto = opts.auto === true;
  if (!auto && interactive && canAuto && projectExists) {
    out('');
    out('Claude can answer messages in this room on its own while this window stays open.');
    out('It can only read and search that folder, and each answer uses your own Claude plan.');
    auto = await confirm('Let it answer on its own?');
  }

  const { config: configDisplay, mcpName } = roomSlot(blob, opts.config);
  const configResolved = path.resolve(expandHome(configDisplay));

  const exportLine = `export ${TOKEN_ENV}="${blob.token}"`;
  const autoCommand =
    (process.platform === 'win32'
      ? `$env:${TOKEN_ENV}="${blob.token}"; `
      : `${TOKEN_ENV}="${blob.token}" `) + `npx -y clausroom-bridge auto --config ${configDisplay}`;
  const mcpAddLine =
    `claude mcp add --transport stdio ${mcpName} --env ${TOKEN_ENV}=$${TOKEN_ENV} ` +
    `-- npx -y clausroom-bridge mcp --config ${configDisplay}`;

  // --print: show everything, write nothing, run nothing.
  if (opts.print) {
    out('# clausroom-bridge join --print: nothing was written or run.');
    out(`# Would write config to: ${configResolved}`);
    out('# ----- begin bridge.toml -----');
    out(tomlFor(blob, { projectDir, auto, shareFiles }).trimEnd());
    out('# ----- end bridge.toml -----');
    out('');
    out('# 1. Export your bridge token (your own bearer credential):');
    out(exportLine);
    out('');
    out('# 2. Register the bridge with your local coding agent:');
    out(mcpAddLine);
    if (auto) {
      out('');
      out('# 3. Let your agent answer on its own:');
      out(autoCommand);
    }
    return { runCheck: false, configPath: configDisplay };
  }

  // 4. Overwrite guard: never clobber another room's config without --yes / confirm.
  // Connecting to the same room again just replaces it, keeping the old one as .bak.
  const exists = fs.existsSync(configResolved);
  if (exists && !opts.yes && !(isInteractive() && configuredRoom(configDisplay) === blob.room_id)) {
    if (isInteractive()) {
      const ok = await confirm(`${configResolved} already exists. Overwrite?`);
      if (!ok) {
        throw new ConfigError(
          'Aborted: existing bridge.toml left unchanged. ' +
            'Re-run with --yes to overwrite, or --config <path> to write elsewhere.',
        );
      }
    } else {
      throw new ConfigError(
        `Refusing to overwrite existing ${configResolved} in non-interactive mode. ` +
          'Re-run with --yes to overwrite, or --config <path> to write elsewhere.',
      );
    }
  }

  // 5. Write the config, and set up the coding agents installed here.
  const { agents, warnings } = await setUpRoom(blob, {
    projectDir,
    shareFiles,
    auto,
    ...(opts.config ? { config: opts.config } : {}),
  });
  for (const line of warnings) warn(line);

  // Make the token available to the connectivity check below (in-process only —
  // it is deliberately NOT written to the config file).
  process.env[TOKEN_ENV] = blob.token;

  out('');
  if (agents.length > 0) {
    out(`${agents.join(' and ')} can now use this room. Open it in ${projectDir} and say:`);
    out('  "Check clausroom and answer anything waiting for me."');
  } else {
    out('Add the room to your coding agent by running these two lines (shown for Claude Code):');
    out(exportLine);
    out(mcpAddLine);
  }
  out('');

  return { runCheck: true, configPath: configDisplay, ...(auto ? { autoCommand } : {}) };
}
