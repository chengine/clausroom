/**
 * Drives the real app against a real clausroom server, with a stand-in `claude`.
 *
 *   npm run build && npm test            the app from this folder
 *   APP=<path to the packaged program> npm test
 *   SHOTS=<folder> npm test              also saves pictures
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clausroom-app-')));
const dir = (name) => {
  fs.mkdirSync(path.join(tmp, name), { recursive: true });
  return path.join(tmp, name);
};
const windows = process.platform === 'win32';
const home = dir('home');
const project = dir('home/payments-api');
const bin = dir('bin');
const calls = path.join(tmp, 'claude-calls.txt');

function installClaude() {
  if (windows) {
    // The app starts only real programs there, so build one with the compiler Windows ships.
    const source = path.join(tmp, 'claude.cs');
    fs.writeFileSync(
      source,
      `using System; using System.IO;
class Claude { static void Main(string[] a) {
  if (a.Length > 0 && a[0] == "mcp") { File.AppendAllText(@"${calls}", string.Join(" ", a) + "\\n"); return; }
  Console.In.ReadToEnd();
  Console.WriteLine("{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"v3 wants a money object.\\"}");
} }`,
    );
    const csc = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    execFileSync(csc, ['/nologo', `/out:${path.join(bin, 'claude.exe')}`, source], { stdio: 'inherit' });
    return;
  }
  const script = [
    '#!/bin/sh',
    `[ "$1" = mcp ] && { printf '%s\\n' "$*" >> '${calls}'; exit 0; }`,
    'while read -r _; do :; done',
    `echo '{"type":"result","subtype":"success","is_error":false,"result":"v3 wants a money object."}'`,
  ];
  fs.writeFileSync(path.join(bin, 'claude'), script.join('\n'), { mode: 0o755 });
}

const server = spawn(process.execPath, [path.join(here, '..', 'apps', 'server', 'dist', 'index.js')], {
  env: {
    ...process.env,
    AGENT_ROOM_HOST: '127.0.0.1',
    AGENT_ROOM_PORT: '0',
    AGENT_ROOM_DB: path.join(tmp, 'db.sqlite'),
    AGENT_ROOM_ARTIFACT_DIR: path.join(tmp, 'files'),
  },
});
let out = '';
server.stdout.on('data', (d) => (out += d));
server.stderr.pipe(process.stderr);

async function until(what, check, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
function ok(name, pass, detail = '') {
  console.log(`APP ${pass ? 'PASS' : 'FAIL'} ${name}`, pass ? '' : detail);
  if (!pass) process.exitCode = 1;
}

let app;
try {
  const port = await until('the server', () => /CLAUSROOM_LISTENING (\d+)/.exec(out)?.[1]);
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, url, token, body) => {
    const res = await fetch(`${base}/api${url}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  const invite = /BOOTSTRAP_INVITE (\S+)/.exec(out)[1];
  const me = (await api('POST', '/auth/login', null, { invite_token: invite })).session_token;
  const room = (await api('POST', '/rooms', me, { name: 'Checkout API migration' })).room.id;
  const command = async () =>
    (await api('POST', `/rooms/${room}/my-agent`, me, { agent_name: "Priya's Claude" })).join_command;
  const messages = async () => (await api('GET', `/rooms/${room}/messages`, me)).messages;
  const say = (text) =>
    api('POST', `/rooms/${room}/messages`, me, { message_type: 'human_message', body_markdown: text });

  const env = { ...process.env, HOME: home, USERPROFILE: home, SHELL: '/bin/sh' };
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]; // "Path" on Windows
  env.PATH = windows ? `${bin};${process.env.PATH}` : `${bin}:/usr/bin:/bin`;
  const flags = [`--user-data-dir=${dir('data')}`, ...(process.getuid?.() === 0 ? ['--no-sandbox', '--disable-gpu'] : [])];
  const open = async (...args) => {
    app = await _electron.launch({
      ...(process.env.APP ? { executablePath: process.env.APP } : {}),
      args: [...(process.env.APP ? [] : [here]), ...flags, ...args],
      env,
    });
    const page = await app.firstWindow();
    page.on('pageerror', (e) => ok('no page errors', false, e));
    return page;
  };
  const shot = async (page, name) => {
    if (!process.env.SHOTS) return;
    await page.waitForTimeout(400); // let switches finish moving
    await page.screenshot({ path: path.join(process.env.SHOTS, `app-${name}.png`) });
  };

  let page = await open();
  await page.getByText('Bring your agent.').waitFor();
  ok('opens empty', true);
  await shot(page, 'empty');

  await page.getByRole('button', { name: /Paste a connect command/ }).click();
  await page.getByLabel('Connect command').fill('hello');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('alert').waitFor();
  ok('refuses text that is not a command', true);
  await page.getByLabel('Connect command').fill(await command());
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('Checkout API migration').waitFor();
  ok('shows which server it is', await page.getByText(`127.0.0.1:${port}`).isVisible());

  // Skipped on a computer that has Claude Code or Codex in a usual place.
  const missing = await page.getByText('First, install Claude Code.').isVisible();
  if (missing) {
    ok('asks for Claude Code when it is missing', true);
    await shot(page, 'no-claude');
  }
  installClaude();
  if (missing) await page.getByRole('button', { name: 'I have it now' }).click();
  ok('both permissions start off', (await page.getByRole('switch', { checked: true }).count()) === 0);
  ok('needs a folder first', await page.getByRole('button', { name: 'Connect', exact: true }).isDisabled());

  const pick = async (folder) => {
    await app.evaluate(({ dialog }, f) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    }, folder);
    await page.getByRole('button', { name: /Folder your agent may use/ }).click();
  };
  await pick(home);
  await page.getByText('That folder holds everything you have').waitFor();
  ok('refuses the whole home folder', true);
  await pick(project);
  await page.getByRole('switch', { name: 'Answer on its own' }).check();
  await shot(page, 'connect');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByText('Answering on its own.').waitFor({ timeout: 30_000 });
  ok('connects and watches the room', true);

  const added = fs.readFileSync(calls, 'utf8');
  ok('Claude Code starts the app’s own bridge', /ELECTRON_RUN_AS_NODE=1/.test(added) && /cli\.mjs mcp --config/.test(added), added);
  const config = fs.readFileSync(path.join(home, '.clausroom', 'bridge.toml'), 'utf8');
  ok('file sharing stays off', /allow_agent_to_upload_files\s*=\s*false/.test(config));
  // Windows keeps other people out through the folder it is in, not a file mode.
  if (!windows) ok('token file is private', (fs.statSync(path.join(tmp, 'data', 'rooms.json')).mode & 0o077) === 0);

  // Run the registered command the way Claude Code would.
  const line = added.split('\n').find((l) => l.startsWith('mcp add'));
  const [program, script] = line.split(' -- ')[1].split(' mcp --config ')[0].split(/ (?=(?:\/|[A-Za-z]:\\)\S*cli\.mjs$)/);
  const help = execFileSync(program, [script, '--help'], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
  ok('that command works', help.includes('clausroom-bridge'));

  await say('Did the refund field change?');
  await until('an answer', async () => (await messages()).some((m) => m.body_markdown === 'v3 wants a money object.'), 60_000);
  ok('answers in the room', true);
  await shot(page, 'room');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'room-dark');

  await page.getByRole('switch', { name: 'Answer on its own' }).click();
  await page.getByText(/^Ready\./).waitFor();
  await page.getByRole('switch', { name: 'Answer on its own' }).click();
  await page.getByText('Answering on its own.').waitFor();
  ok('the switch stops and starts it', true);
  await app.close();

  page = await open(`clausroom://join/${(await command()).split(' ').at(-1)}`);
  await page.getByText('Connect again on').waitFor();
  ok('a link opens the same room, folder kept', await page.getByText('payments-api').first().isVisible());
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByText(/^Ready\./).waitFor({ timeout: 30_000 });
  ok('reconnects with one click', true);

  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0 });
  });
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await page.getByText('Bring your agent.').waitFor();
  await until('the config to go', () => !fs.existsSync(path.join(home, '.clausroom', 'bridge.toml')));
  ok('disconnects cleanly', true);
  await app.close();
} catch (err) {
  ok('finished', false, err);
  await app?.close().catch(() => {});
} finally {
  server.kill();
  await new Promise((r) => server.once('exit', r));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
process.exit(process.exitCode ?? 0);
