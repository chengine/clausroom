#!/usr/bin/env node
/**
 * clausroom end-to-end smoke test.
 *
 * Boots the built server on an ephemeral port with a throwaway DB/artifact dir,
 * exercises the full contract surface (auth, rooms, participants, WS, turn
 * limit, pause, bridge MCP tools, artifact policy, export, static web), and
 * prints one "SMOKE <step> PASS|FAIL" line per step. Exits 0 only if every
 * step passed. All child processes are killed even on failure.
 *
 * No dependencies beyond the workspace node_modules (ws, @modelcontextprotocol/sdk).
 */

import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { decodeJoinBlob, encodeJoinBlob } from '@clausroom/protocol';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'apps', 'server', 'dist', 'index.js');
const BRIDGE_ENTRY = path.join(REPO_ROOT, 'apps', 'bridge', 'dist', 'index.js');
const BUNDLE_ENTRY = path.join(REPO_ROOT, 'apps', 'bridge', 'dist-npm', 'cli.mjs');
const RELOAD_MODULE = path.join(REPO_ROOT, 'apps', 'bridge', 'dist', 'reload.js');

const EXPECTED_TOOLS = [
  'room_get_status',
  'room_list_pending',
  'room_read_messages',
  'room_send_message',
  'room_wait_for_new_messages',
  'room_upload_artifact',
  'room_download_artifact',
  'room_request_human_approval',
  'room_check_approval',
  'room_mark_resolved',
  'room_get_summary',
  'room_update_summary',
];

// ---------------------------------------------------------------------------
// tiny assertion + step harness
// ---------------------------------------------------------------------------

class SmokeFailure extends Error {}

function assert(cond, message) {
  if (!cond) throw new SmokeFailure(message);
}

function assertEq(actual, expected, label) {
  if (actual !== expected) {
    throw new SmokeFailure(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`SMOKE ${name} PASS`);
  } catch (err) {
    results.push({ name, passed: false, error: err });
    console.log(`SMOKE ${name} FAIL — ${err && err.message ? err.message : String(err)}`);
    if (!(err instanceof SmokeFailure) && err && err.stack) console.error(err.stack);
    throw new AbortRun(name);
  }
}
class AbortRun extends Error {
  constructor(stepName) {
    super(`aborted after failed step ${stepName}`);
  }
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Quote a string for a TOML basic string. JSON string escaping is a strict
 * subset of TOML basic-string escaping, so this is safe for Windows paths
 * (backslashes) and quotes alike.
 */
function tomlStr(value) {
  return JSON.stringify(String(value));
}

/**
 * Kill a child process cross-platform and wait for it to exit. Does not rely
 * on POSIX signal semantics: SIGTERM first (plain terminate on Windows), then
 * SIGKILL after a grace period. Safe to call on an already-dead child.
 */
async function killChild(proc, timeoutMs = 10_000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  try {
    proc.kill('SIGTERM');
  } catch {
    /* already dead */
  }
  if ((await Promise.race([exited, sleep(timeoutMs).then(() => 'timeout')])) === 'timeout') {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* already dead */
    }
    await Promise.race([exited, sleep(5000)]);
  }
}

/** Line-buffered watcher over a child's stderr/stdout stream. */
class LineWatcher {
  constructor(stream, echoPrefix) {
    this.lines = [];
    this.waiters = new Set();
    this.closed = false;
    const rl = readline.createInterface({ input: stream });
    rl.on('line', (line) => {
      if (echoPrefix) process.stderr.write(`${echoPrefix} ${line}\n`);
      this.lines.push(line);
      for (const w of [...this.waiters]) w();
    });
    rl.on('close', () => {
      this.closed = true;
      for (const w of [...this.waiters]) w();
    });
  }

  /** Resolve with the first line (whole buffer) matching `regex`, waiting up to timeoutMs. */
  waitForLine(regex, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const hit = this.lines.find((l) => regex.test(l));
        if (hit) {
          cleanup();
          resolve(hit);
        } else if (this.closed) {
          cleanup();
          reject(new SmokeFailure(`stream closed while waiting for ${label}`));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new SmokeFailure(`timed out after ${timeoutMs}ms waiting for ${label}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
      };
      this.waiters.add(check);
      check();
    });
  }
}

/**
 * Spawn a clausroom server on an ephemeral port with the given env overrides
 * and wait for CLAUSROOM_LISTENING. Returns { proc, port, invite }.
 */
async function spawnServerProc(envOverrides, label) {
  const proc = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      AGENT_ROOM_HOST: '127.0.0.1',
      AGENT_ROOM_PORT: '0',
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write(`[${label}] ${d}`));
  const rl = readline.createInterface({ input: proc.stdout });
  const result = { proc, port: null, invite: null };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new SmokeFailure(`timed out waiting for CLAUSROOM_LISTENING (${label})`)),
      30_000,
    );
    rl.on('line', (line) => {
      const invite = line.match(/^CLAUSROOM_BOOTSTRAP_INVITE (arit_[0-9a-f]{32})$/);
      if (invite) result.invite = invite[1];
      const listening = line.match(/^CLAUSROOM_LISTENING (\d+)$/);
      if (listening) {
        result.port = Number(listening[1]);
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new SmokeFailure(`${label} exited early with code ${code}`));
    });
  });
  return result;
}

/** Build a single-file multipart/form-data body. */
function multipartBody(filename, content, extraFields = {}) {
  const boundary = `----clausroomsmoke${randomBytes(8).toString('hex')}`;
  const parts = [];
  for (const [name, value] of Object.entries(extraFields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        'Content-Type: text/plain\r\n\r\n',
    ),
    Buffer.isBuffer(content) ? content : Buffer.from(content),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/**
 * Env vars a spawned node child needs to work on all three CI platforms
 * (Windows children in particular misbehave without SYSTEMROOT/TEMP).
 */
function inheritedChildEnv() {
  const env = {};
  for (const key of [
    'PATH',
    'Path',
    'SYSTEMROOT',
    'SystemRoot',
    'WINDIR',
    'windir',
    'COMSPEC',
    'ComSpec',
    'TEMP',
    'TMP',
    'NODE_OPTIONS',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/**
 * Spawn `node <args>` with the given env, capture stdout/stderr, and resolve
 * { code, stdout, stderr } when the child exits. Rejects on timeout (killing the
 * child) or spawn error. No shell (shell:true) — cross-platform and injection-safe.
 */
function runNodeCli(args, env, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already dead */
      }
      reject(new SmokeFailure(`node ${args.slice(1).join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Strip the `npx -y clausroom-bridge join ` prefix from a join_command line. */
const JOIN_CMD_PREFIX = 'npx -y clausroom-bridge join ';
function blobFromJoinCommand(joinCommand) {
  return joinCommand.slice(JOIN_CMD_PREFIX.length).trim();
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

let baseUrl = '';

async function api(method, apiPath, { token, json, body, headers = {}, raw = false, base } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let payload = body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(json);
  }
  const res = await fetch(`${base ?? baseUrl}${apiPath}`, {
    method,
    headers: h,
    body: payload,
    signal: AbortSignal.timeout(15_000),
  });
  if (raw) {
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, buffer: buf };
  }
  const text = await res.text();
  let data = null;
  try {
    data = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, headers: res.headers, data };
}

function expectStatus(res, status, label) {
  if (res.status !== status) {
    throw new SmokeFailure(
      `${label}: expected HTTP ${status}, got ${res.status} (${JSON.stringify(res.data).slice(0, 300)})`,
    );
  }
  return res;
}

function expectError(res, status, code, label) {
  expectStatus(res, status, label);
  const got = res.data && res.data.error && res.data.error.code;
  assertEq(got, code, `${label} error code`);
  return res;
}

// ---------------------------------------------------------------------------
// WebSocket probe
// ---------------------------------------------------------------------------

class WsProbe {
  constructor(ws) {
    this.ws = ws;
    this.frames = [];
    this.waiters = new Set();
    this.closed = null;
    ws.on('message', (raw) => {
      let frame;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      this.frames.push(frame);
      for (const w of [...this.waiters]) w();
    });
    ws.on('close', (code) => {
      this.closed = code;
      for (const w of [...this.waiters]) w();
    });
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const probe = new WsProbe(ws);
      const timer = setTimeout(() => reject(new SmokeFailure(`WS connect timeout: ${url}`)), 8000);
      ws.on('open', () => {
        clearTimeout(timer);
        resolve(probe);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /** Resolve with the first frame (from the whole buffer) matching pred, waiting up to timeoutMs. */
  waitFor(pred, timeoutMs, label) {
    const found = this.frames.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const check = () => {
        const hit = this.frames.find(pred);
        if (hit) {
          cleanup();
          resolve(hit);
        } else if (this.closed !== null) {
          cleanup();
          reject(new SmokeFailure(`WS closed (${this.closed}) while waiting for ${label}`));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new SmokeFailure(`timed out after ${timeoutMs}ms waiting for ${label}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
      };
      this.waiters.add(check);
      check();
    });
  }

  /** Send a client frame (JSON) on the underlying socket. */
  send(frame) {
    this.ws.send(JSON.stringify(frame));
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// MCP helpers
// ---------------------------------------------------------------------------

function toolText(result) {
  return (result.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'clausroom-smoke-'));
  const artifactDir = path.join(tmpRoot, 'artifacts');
  const projectDir = path.join(tmpRoot, 'project');
  const downloadsDir = path.join(tmpRoot, 'downloads');
  const bridgeHome = path.join(tmpRoot, 'home');
  await fsp.mkdir(projectDir, { recursive: true });
  await fsp.mkdir(bridgeHome, { recursive: true });

  let serverProc = null;
  let mcp = null;
  const probes = [];
  const serverStdoutLines = [];
  /** Extra child processes (secondary servers, auto daemon) killed in finally. */
  const extraProcs = [];

  // state shared across steps
  let bootstrapInvite = null;
  let port = null;
  let student = null; // { token, user }
  let teacher = null;
  let room = null;
  let teacherUserId = null;
  let studentAgentId = null;
  let teacherAgentId = null;
  let studentAgentBridgeToken = null;
  let teacherAgentBridgeToken = null;
  let studentProbe = null;
  let teacherProbe = null;
  let notesArtifactId = null;
  let notesSha256 = null;
  let bigApprovalId = null;
  let indexHtml = '';

  try {
    // -- a. boot the server ------------------------------------------------
    await step('server-boot', async () => {
      assert(fs.existsSync(SERVER_ENTRY), `server not built: ${SERVER_ENTRY} missing (run npm run build)`);
      assert(fs.existsSync(BRIDGE_ENTRY), `bridge not built: ${BRIDGE_ENTRY} missing (run npm run build)`);
      serverProc = spawn(process.execPath, [SERVER_ENTRY], {
        env: {
          ...process.env,
          AGENT_ROOM_HOST: '127.0.0.1',
          AGENT_ROOM_PORT: '0',
          AGENT_ROOM_DB: path.join(tmpRoot, 'clausroom.sqlite'),
          AGENT_ROOM_MAX_AUTO_TURNS: '3', // the shipped default (50) would make these steps slow
          AGENT_ROOM_ARTIFACT_DIR: artifactDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      serverProc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
      const rl = readline.createInterface({ input: serverProc.stdout });

      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new SmokeFailure('timed out waiting for CLAUSROOM_LISTENING on server stdout')),
          15_000,
        );
        rl.on('line', (line) => {
          serverStdoutLines.push(line);
          const invite = line.match(/^CLAUSROOM_BOOTSTRAP_INVITE (arit_[0-9a-f]{32})$/);
          if (invite) bootstrapInvite = invite[1];
          const listening = line.match(/^CLAUSROOM_LISTENING (\d+)$/);
          if (listening) {
            port = Number(listening[1]);
            clearTimeout(timer);
            resolve();
          }
        });
        serverProc.on('exit', (code) => {
          clearTimeout(timer);
          reject(new SmokeFailure(`server exited early with code ${code}`));
        });
      });
      assert(bootstrapInvite, 'no CLAUSROOM_BOOTSTRAP_INVITE line on first run');
      assert(Number.isInteger(port) && port > 0, `bad port: ${port}`);
      baseUrl = `http://127.0.0.1:${port}`;
    });

    // -- b. bootstrap login + room ------------------------------------------
    await step('bootstrap-login', async () => {
      const res = expectStatus(
        await api('POST', '/api/auth/login', { json: { invite_token: bootstrapInvite } }),
        200,
        'login',
      );
      assert(typeof res.data.session_token === 'string' && res.data.session_token.startsWith('arst_'), 'no session token');
      assertEq(res.data.user.kind, 'human', 'bootstrap user kind');
      assertEq(res.data.user.is_admin, true, 'bootstrap user is_admin');
      student = { token: res.data.session_token, user: res.data.user };
      // invite is single-use: reuse must 401
      expectError(
        await api('POST', '/api/auth/login', { json: { invite_token: bootstrapInvite } }),
        401,
        'unauthorized',
        'invite reuse',
      );
    });

    await step('create-room', async () => {
      const res = expectStatus(
        await api('POST', '/api/rooms', { token: student.token, json: { name: 'Depth Regularizer Debug' } }),
        201,
        'create room',
      );
      room = res.data.room;
      assertEq(room.name, 'Depth Regularizer Debug', 'room name');
      assertEq(room.agents_paused, false, 'room agents_paused');
    });

    // -- c. participants -----------------------------------------------------
    await step('add-participants', async () => {
      const teacherRes = expectStatus(
        await api('POST', `/api/rooms/${room.id}/participants`, {
          token: student.token,
          json: { display_name: 'Teacher', kind: 'human', role: 'human' },
        }),
        201,
        'add Teacher',
      );
      const teacherInvite = teacherRes.data.invite_token;
      assert(typeof teacherInvite === 'string' && teacherInvite.startsWith('arit_'), 'Teacher invite token missing');
      teacherUserId = teacherRes.data.participant.user_id;

      const studentAgentRes = expectStatus(
        await api('POST', `/api/rooms/${room.id}/participants`, {
          token: student.token,
          json: { display_name: 'Student Agent', kind: 'agent', role: 'agent' },
        }),
        201,
        'add Student Agent',
      );
      studentAgentBridgeToken = studentAgentRes.data.bridge_token;
      assert(studentAgentBridgeToken && studentAgentBridgeToken.startsWith('arbt_'), 'Student Agent bridge token missing');
      studentAgentId = studentAgentRes.data.participant.user_id;
      assertEq(studentAgentRes.data.participant.user.owner_user_id, student.user.id, 'Student Agent owner');

      const teacherAgentRes = expectStatus(
        await api('POST', `/api/rooms/${room.id}/participants`, {
          token: student.token,
          json: {
            display_name: 'Teacher Agent',
            kind: 'agent',
            role: 'agent',
            owner_user_id: teacherUserId,
          },
        }),
        201,
        'add Teacher Agent',
      );
      teacherAgentBridgeToken = teacherAgentRes.data.bridge_token;
      assertEq(
        decodeJoinBlob(teacherAgentRes.data.join_command.split(' ').pop()).token,
        teacherAgentBridgeToken,
        'adding an agent returns its join command',
      );
      assert(teacherAgentBridgeToken && teacherAgentBridgeToken.startsWith('arbt_'), 'Teacher Agent bridge token missing');
      teacherAgentId = teacherAgentRes.data.participant.user_id;
      assertEq(teacherAgentRes.data.participant.user.owner_user_id, teacherUserId, 'Teacher Agent owner');

      const teacherLogin = expectStatus(
        await api('POST', '/api/auth/login', { json: { invite_token: teacherInvite } }),
        200,
        'teacher login',
      );
      teacher = { token: teacherLogin.data.session_token, user: teacherLogin.data.user };
      assertEq(teacher.user.id, teacherUserId, 'teacher login user id');
    });

    // -- d. WS hello + broadcast ---------------------------------------------
    await step('ws-hello', async () => {
      const wsBase = `ws://127.0.0.1:${port}/ws?room_id=${room.id}`;
      studentProbe = await WsProbe.connect(`${wsBase}&token=${student.token}`);
      probes.push(studentProbe);
      teacherProbe = await WsProbe.connect(`${wsBase}&token=${teacher.token}`);
      probes.push(teacherProbe);

      for (const [label, probe, userId] of [
        ['student', studentProbe, student.user.id],
        ['teacher', teacherProbe, teacher.user.id],
      ]) {
        const hello = await probe.waitFor((f) => f.type === 'hello', 5000, `${label} hello`);
        assertEq(hello.room.id, room.id, `${label} hello room id`);
        const ids = hello.participants.map((p) => p.user_id).sort();
        const expected = [student.user.id, teacherUserId, studentAgentId, teacherAgentId].sort();
        assertEq(JSON.stringify(ids), JSON.stringify(expected), `${label} hello participants`);
        assert(hello.presence.includes(userId), `${label} hello presence should include self`);
        const owner = hello.participants.find((p) => p.user_id === student.user.id);
        assertEq(owner.role, 'owner', `${label} hello owner role`);
      }
    });

    await step('message-broadcast', async () => {
      const res = expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: student.token,
          json: {
            recipient_ids: [],
            message_type: 'human_message',
            body_markdown: 'Why does `depth_regularizer.py` blow up on batch 3?',
          },
        }),
        201,
        'post human message',
      );
      const msgId = res.data.message.id;
      assertEq(res.data.message.sender.id, student.user.id, 'sender derived from token');
      for (const [label, probe] of [
        ['student', studentProbe],
        ['teacher', teacherProbe],
      ]) {
        const frame = await probe.waitFor(
          (f) => f.type === 'message_created' && f.message.id === msgId,
          5000,
          `${label} message_created`,
        );
        assertEq(frame.message.body_markdown, res.data.message.body_markdown, `${label} broadcast body`);
      }
    });

    // -- e. turn limit ---------------------------------------------------------
    await step('turn-limit', async () => {
      for (let i = 1; i <= 3; i += 1) {
        expectStatus(
          await api('POST', `/api/rooms/${room.id}/messages`, {
            token: studentAgentBridgeToken,
            json: { message_type: 'agent_answer', body_markdown: `Agent finding #${i}: still digging.` },
          }),
          201,
          `agent message ${i}`,
        );
      }
      const fourth = expectError(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: studentAgentBridgeToken,
          json: { message_type: 'agent_answer', body_markdown: 'Agent finding #4: should be blocked.' },
        }),
        429,
        'turn_limit',
        '4th consecutive agent message',
      );
      assertEq(
        fourth.data.error.message,
        'Agent turn limit reached (3 consecutive agent messages). Stop now and wait for a human to reply before sending more messages.',
        'turn_limit message',
      );
      // a human message resets the run
      expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: student.token,
          json: { message_type: 'human_message', body_markdown: 'Thanks — keep going.' },
        }),
        201,
        'human reset message',
      );
      expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: studentAgentBridgeToken,
          json: { message_type: 'agent_answer', body_markdown: 'Back on it after the human reply.' },
        }),
        201,
        'agent message after reset',
      );
    });

    // -- f. pause ----------------------------------------------------------------
    await step('pause-agents', async () => {
      const pauseRes = expectStatus(
        await api('POST', `/api/rooms/${room.id}/pause`, {
          token: student.token,
          json: { target: 'all_agents', paused: true },
        }),
        200,
        'pause all agents',
      );
      assertEq(pauseRes.data.room.agents_paused, true, 'agents_paused after pause');
      expectError(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: studentAgentBridgeToken,
          json: { message_type: 'agent_answer', body_markdown: 'Should be paused.' },
        }),
        403,
        'agents_paused',
        'agent message while paused',
      );
      const resumeRes = expectStatus(
        await api('POST', `/api/rooms/${room.id}/pause`, {
          token: student.token,
          json: { target: 'all_agents', paused: false },
        }),
        200,
        'unpause all agents',
      );
      assertEq(resumeRes.data.room.agents_paused, false, 'agents_paused after resume');
    });

    // -- g. bridge over MCP stdio -----------------------------------------------
    await step('mcp-connect-tools', async () => {
      await fsp.writeFile(
        path.join(projectDir, 'notes.md'),
        '# Debug notes\n\nThe depth regularizer overflows when lambda > 10.\n',
      );
      await fsp.writeFile(path.join(projectDir, '.env'), 'OPENAI_API_KEY=sk-test1234567890\n');
      await fsp.writeFile(path.join(projectDir, 'big.bin'), randomBytes(2 * 1024 * 1024));
      notesSha256 = sha256Hex(await fsp.readFile(path.join(projectDir, 'notes.md')));

      const bridgeConfigPath = path.join(tmpRoot, 'bridge.toml');
      await fsp.writeFile(
        bridgeConfigPath,
        [
          '[identity]',
          'human_name  = "Student"',
          'agent_name  = "Student Agent"',
          'bridge_name = "smoke-bridge"',
          '',
          '[room]',
          `server_url = ${tomlStr(baseUrl)}`,
          `room_id    = ${tomlStr(room.id)}`,
          'token_env  = "AGENT_ROOM_BRIDGE_TOKEN"',
          '',
          '[policy]',
          'read_only_default                  = false',
          'allow_agent_to_send_text           = true',
          'allow_agent_to_upload_files        = true',
          'require_human_approval_for_uploads = false',
          'max_upload_bytes_without_approval  = 1048576',
          'max_upload_bytes_absolute          = 104857600',
          '',
          '[filesystem]',
          `roots         = [${tomlStr(projectDir)}]`,
          `downloads_dir = ${tomlStr(downloadsDir)}`,
          '',
        ].join('\n'),
      );

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [BRIDGE_ENTRY, 'mcp', '--config', bridgeConfigPath],
        env: {
          ...inheritedChildEnv(),
          HOME: bridgeHome,
          USERPROFILE: bridgeHome,
          AGENT_ROOM_BRIDGE_TOKEN: studentAgentBridgeToken,
        },
        stderr: 'pipe',
      });
      mcp = new Client({ name: 'clausroom-smoke', version: '0.1.0' });
      await mcp.connect(transport);
      if (transport.stderr) {
        transport.stderr.on('data', (d) => process.stderr.write(`[bridge] ${d}`));
      }

      const tools = (await mcp.listTools()).tools.map((t) => t.name).sort();
      assertEq(JSON.stringify(tools), JSON.stringify([...EXPECTED_TOOLS].sort()), 'MCP tool list');
    });

    await step('mcp-basic-tools', async () => {
      const status = await mcp.callTool({ name: 'room_get_status', arguments: {} });
      assert(!status.isError, `room_get_status errored: ${toolText(status)}`);
      assert(toolText(status).includes('Depth Regularizer Debug'), 'room_get_status should name the room');
      assert(toolText(status).includes(studentAgentId), 'room_get_status should include my user id');

      const pending = await mcp.callTool({ name: 'room_list_pending', arguments: {} });
      assert(!pending.isError, `room_list_pending errored: ${toolText(pending)}`);
      assert(
        toolText(pending).includes('depth_regularizer.py'),
        'room_list_pending should include the human question',
      );

      const read = await mcp.callTool({ name: 'room_read_messages', arguments: {} });
      assert(!read.isError, `room_read_messages errored: ${toolText(read)}`);
      assert(toolText(read).includes('Cursor advanced'), 'room_read_messages should advance the cursor');
      assert(toolText(read).includes('Thanks — keep going.'), 'room_read_messages should include the reset message');

      const send = await mcp.callTool({
        name: 'room_send_message',
        arguments: {
          message_type: 'agent_answer',
          body_markdown: 'The overflow is an fp16 issue in `depth_regularizer.py` line 42.',
          confidence: 'high',
        },
      });
      assert(!send.isError, `room_send_message errored: ${toolText(send)}`);
      const sentId = (toolText(send).match(/msg_[0-9a-f]{24}/) ?? [])[0];
      assert(sentId, `no message id in room_send_message result: ${toolText(send)}`);
      for (const [label, probe] of [
        ['student', studentProbe],
        ['teacher', teacherProbe],
      ]) {
        const frame = await probe.waitFor(
          (f) => f.type === 'message_created' && f.message.id === sentId,
          5000,
          `${label} agent message_created`,
        );
        assertEq(frame.message.sender.id, studentAgentId, `${label} agent message sender`);
      }

      // contract §12: room_send_message accepts recipient_ids (addressed send).
      const addressed = await mcp.callTool({
        name: 'room_send_message',
        arguments: {
          message_type: 'agent_question',
          body_markdown: 'Teacher Agent: can you confirm the fp16 overflow on your side?',
          recipient_ids: [teacherAgentId],
        },
      });
      assert(!addressed.isError, `addressed room_send_message errored: ${toolText(addressed)}`);
      const addressedId = (toolText(addressed).match(/msg_[0-9a-f]{24}/) ?? [])[0];
      const addressedFrame = await teacherProbe.waitFor(
        (f) => f.type === 'message_created' && f.message.id === addressedId,
        5000,
        'addressed message_created (recipients are advisory, everyone gets the frame)',
      );
      assertEq(JSON.stringify(addressedFrame.message.recipient_ids), JSON.stringify([teacherAgentId]), 'recipient_ids');
    });

    // -- h. artifact policy ------------------------------------------------------
    await step('artifact-upload-clean', async () => {
      const res = await mcp.callTool({
        name: 'room_upload_artifact',
        arguments: { path: path.join(projectDir, 'notes.md'), description: 'Debug notes for the regularizer.' },
      });
      assert(!res.isError, `clean upload errored: ${toolText(res)}`);
      notesArtifactId = (toolText(res).match(/art_[0-9a-f]{24}/) ?? [])[0];
      assert(notesArtifactId, `no artifact id in upload result: ${toolText(res)}`);
      const frame = await studentProbe.waitFor(
        (f) =>
          f.type === 'message_created' &&
          f.message.message_type === 'artifact_uploaded' &&
          f.message.artifact_ids.includes(notesArtifactId),
        5000,
        'artifact_uploaded message',
      );
      assertEq(frame.message.sender.id, studentAgentId, 'artifact message sender');
    });

    await step('artifact-secret-refused', async () => {
      const res = await mcp.callTool({
        name: 'room_upload_artifact',
        arguments: { path: path.join(projectDir, '.env'), description: 'Should never be uploaded.' },
      });
      assert(res.isError, '.env upload must be refused by the bridge');
      assert(
        toolText(res).includes('Refused by local bridge policy'),
        `unexpected refusal text: ${toolText(res)}`,
      );
      // and it must never have reached the server
      const list = expectStatus(
        await api('GET', `/api/rooms/${room.id}/artifacts`, { token: student.token }),
        200,
        'artifact list',
      );
      assert(
        list.data.artifacts.every((a) => a.filename !== '.env'),
        '.env must not appear among room artifacts',
      );
    });

    await step('artifact-approval-flow', async () => {
      const first = await mcp.callTool({
        name: 'room_upload_artifact',
        arguments: { path: path.join(projectDir, 'big.bin'), description: '2MB of profiler output.' },
      });
      const firstText = toolText(first);
      assert(firstText.includes('APPROVAL REQUIRED'), `expected approval gate, got: ${firstText}`);
      bigApprovalId = (firstText.match(/apr_[0-9a-f]{24}/) ?? [])[0];
      assert(bigApprovalId, `no approval id in: ${firstText}`);

      // teacher is NOT the reviewer (Student Agent is owned by the student)
      expectError(
        await api('POST', `/api/rooms/${room.id}/approvals/${bigApprovalId}/respond`, {
          token: teacher.token,
          json: { decision: 'approved' },
        }),
        403,
        'forbidden',
        'teacher approving student-agent approval',
      );

      // the student (reviewer) approves
      const approve = expectStatus(
        await api('POST', `/api/rooms/${room.id}/approvals/${bigApprovalId}/respond`, {
          token: student.token,
          json: { decision: 'approved' },
        }),
        200,
        'student approves',
      );
      assertEq(approve.data.approval.status, 'approved', 'approval status');
      await studentProbe.waitFor(
        (f) => f.type === 'approval_resolved' && f.approval.id === bigApprovalId,
        5000,
        'approval_resolved frame',
      );
      await studentProbe.waitFor(
        (f) =>
          f.type === 'message_created' &&
          f.message.message_type === 'system_event' &&
          / let .+ share .+\.$/.test(f.message.body_markdown),
        5000,
        'approval system_event message',
      );

      // retry with the approved approval id
      const retry = await mcp.callTool({
        name: 'room_upload_artifact',
        arguments: {
          path: path.join(projectDir, 'big.bin'),
          description: '2MB of profiler output.',
          approval_id: bigApprovalId,
        },
      });
      assert(!retry.isError, `approved upload errored: ${toolText(retry)}`);
      assert(/art_[0-9a-f]{24}/.test(toolText(retry)), `no artifact id in approved upload: ${toolText(retry)}`);
    });

    await step('artifact-download-verify', async () => {
      const res = await mcp.callTool({
        name: 'room_download_artifact',
        arguments: { artifact_id: notesArtifactId },
      });
      assert(!res.isError, `download errored: ${toolText(res)}`);
      const m = toolText(res).match(/saved to (.+?) \(\d+ bytes/);
      assert(m, `no local path in download result: ${toolText(res)}`);
      const localPath = m[1];
      assert(localPath.startsWith(downloadsDir + path.sep), `download escaped downloads_dir: ${localPath}`);
      const content = await fsp.readFile(localPath);
      assertEq(sha256Hex(content), notesSha256, 'downloaded notes.md sha256');
    });

    await step('artifact-path-traversal', async () => {
      const boundary = `----clausroomsmoke${randomBytes(8).toString('hex')}`;
      const fileContent = 'path traversal probe\n';
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            'Content-Disposition: form-data; name="file"; filename="../../evil.txt"\r\n' +
            'Content-Type: text/plain\r\n\r\n',
        ),
        Buffer.from(fileContent),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const res = expectStatus(
        await api('POST', `/api/rooms/${room.id}/artifacts`, {
          token: student.token,
          body,
          headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        }),
        201,
        'traversal upload',
      );
      assertEq(res.data.artifact.filename, 'evil.txt', 'sanitized filename');
      const sha = sha256Hex(Buffer.from(fileContent));
      const expectedStored = path.join(artifactDir, room.id, res.data.artifact.id, `${sha}__evil.txt`);
      assert(fs.existsSync(expectedStored), `stored file not at ${expectedStored}`);

      // nothing named evil.txt may exist outside the artifact root
      const escapees = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(p);
          else if (entry.name.includes('evil') && !p.startsWith(artifactDir + path.sep)) escapees.push(p);
        }
      };
      walk(tmpRoot);
      assert(escapees.length === 0, `file escaped the artifact root: ${escapees.join(', ')}`);
      assert(!fs.existsSync(path.join(tmpRoot, 'evil.txt')), 'evil.txt escaped to the temp root');
      assert(!fs.existsSync(path.join(path.dirname(artifactDir), 'evil.txt')), 'evil.txt escaped above artifact dir');
    });

    // -- i. export, healthz, static web -------------------------------------------
    await step('export-transcript', async () => {
      const res = await api('GET', `/api/rooms/${room.id}/export.md`, { token: student.token, raw: true });
      assertEq(res.status, 200, 'export status');
      assert(
        (res.headers.get('content-type') ?? '').startsWith('text/markdown'),
        `export content-type: ${res.headers.get('content-type')}`,
      );
      assertEq(
        res.headers.get('content-disposition'),
        `attachment; filename="${room.id}-transcript.md"`,
        'export content-disposition',
      );
      const md = res.buffer.toString('utf8');
      assert(md.includes('# Depth Regularizer Debug'), 'export must start with the room name H1');
      assert(md.includes('Why does `depth_regularizer.py` blow up on batch 3?'), 'export must include the human question');
      assert(md.includes('fp16 issue'), 'export must include the agent answer');
      assert(md.includes('notes.md'), 'export must list the notes.md artifact');
    });

    await step('history-pages', async () => {
      const page = async (query) =>
        expectStatus(
          await api('GET', `/api/rooms/${room.id}/messages?${query}`, { token: student.token }),
          200,
          query,
        ).data.messages.map((m) => m.id);
      const all = await page('limit=500');
      assert(all.length >= 6, 'room has enough messages to page through');
      assertEq((await page('latest=true&limit=2')).join(), all.slice(-2).join(), 'latest page');
      assertEq((await page(`before=${all.at(-2)}&limit=3`)).join(), all.slice(-5, -2).join(), 'page before');
      assertEq((await page(`before=${all[0]}`)).length, 0, 'nothing before the first');
      expectError(
        await api('GET', `/api/rooms/${room.id}/messages?before=${all[1]}&after=${all[0]}`, { token: student.token }),
        422,
        'validation',
        'two cursors',
      );
    });

    await step('healthz', async () => {
      const res = expectStatus(await api('GET', '/healthz'), 200, 'healthz');
      assertEq(res.data.ok, true, 'healthz body');
    });

    await step('static-web', async () => {
      const res = await api('GET', '/', { raw: true });
      assertEq(res.status, 200, 'GET / status');
      assert((res.headers.get('content-type') ?? '').includes('text/html'), 'GET / content-type');
      indexHtml = res.buffer.toString('utf8');
      assert(indexHtml.includes('<title>clausroom</title>'), 'index.html marker <title>clausroom</title>');
      assert(indexHtml.includes('id="root"'), 'index.html root div');
      const assetMatch = indexHtml.match(/\/assets\/[A-Za-z0-9._-]+\.js/);
      assert(assetMatch, 'no hashed /assets/*.js reference in index.html');
      const asset = await api('GET', assetMatch[0], { raw: true });
      assertEq(asset.status, 200, `asset ${assetMatch[0]} status`);
      assert(
        (asset.headers.get('content-type') ?? '').includes('javascript'),
        `asset content-type: ${asset.headers.get('content-type')}`,
      );
      assert(asset.buffer.length > 10_000, 'asset suspiciously small');
      // SPA fallback
      const spa = await api('GET', '/rooms/whatever', { raw: true });
      assertEq(spa.status, 200, 'SPA fallback status');
      assert(spa.buffer.toString('utf8').includes('<title>clausroom</title>'), 'SPA fallback serves index.html');
    });

    // -- j. v0.1 features ---------------------------------------------------------

    await step('redaction', async () => {
      // 32 lowercase hex chars — a syntactically valid session token.
      const fakeToken = 'arst_a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
      const res = expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: student.token,
          json: {
            message_type: 'human_message',
            body_markdown: `Careful: ANTHROPIC_API_KEY=sk-ant-xxxx and my session token ${fakeToken} must never leak.`,
          },
        }),
        201,
        'post secret-bearing message',
      );
      const msg = res.data.message;
      const checkRedacted = (body, label) => {
        assert(body.includes('[redacted-secret]'), `${label} must contain [redacted-secret]`);
        assert(!body.includes('ANTHROPIC_API_KEY'), `${label} must not contain ANTHROPIC_API_KEY`);
        assert(!body.includes('sk-ant'), `${label} must not contain the sk-ant secret`);
        assert(!body.includes(fakeToken), `${label} must not contain the clausroom token`);
      };
      checkRedacted(msg.body_markdown, 'response body');
      const frame = await teacherProbe.waitFor(
        (f) => f.type === 'message_created' && f.message.id === msg.id,
        10_000,
        'redacted message broadcast',
      );
      checkRedacted(frame.message.body_markdown, 'broadcast body');
      // Stored body is the redacted one — the original never persists.
      const list = expectStatus(
        await api('GET', `/api/rooms/${room.id}/messages`, { token: teacher.token }),
        200,
        'list messages',
      );
      const stored = list.data.messages.find((m) => m.id === msg.id);
      assert(stored, 'redacted message must be stored');
      checkRedacted(stored.body_markdown, 'stored body');
      assertEq(stored.body_markdown, msg.body_markdown, 'stored body == response body');
    });

    await step('choices-roundtrip', async () => {
      const choices = ['It is intentional — keep it', 'It is a bug — fix it'];
      const cardRes = expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: studentAgentBridgeToken,
          json: {
            message_type: 'agent_question',
            body_markdown: 'Decision needed: keep the fp16 workaround or fix upstream?',
            choices,
          },
        }),
        201,
        'post decision card',
      );
      const card = cardRes.data.message;
      assertEq(JSON.stringify(card.choices), JSON.stringify(choices), 'choices stored verbatim');
      const cardFrame = await teacherProbe.waitFor(
        (f) => f.type === 'message_created' && f.message.id === card.id,
        10_000,
        'decision card broadcast',
      );
      assertEq(JSON.stringify(cardFrame.message.choices), JSON.stringify(choices), 'broadcast choices');

      // Human answers with a body exactly equal to one choice (button click semantics).
      const replyRes = expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: student.token,
          json: {
            message_type: 'human_message',
            body_markdown: choices[1],
            reply_to_message_id: card.id,
          },
        }),
        201,
        'post choice reply',
      );
      const reply = replyRes.data.message;
      assertEq(reply.body_markdown, choices[1], 'reply body is exactly the choice');
      const replyFrame = await teacherProbe.waitFor(
        (f) => f.type === 'message_created' && f.message.id === reply.id,
        10_000,
        'choice reply broadcast',
      );
      assertEq(replyFrame.message.reply_to_message_id, card.id, 'reply_to on the broadcast reply');
    });

    await step('summary-roundtrip', async () => {
      const summary = '## Smoke status\n- redaction verified\n- decision card answered';
      const put = expectStatus(
        await api('PUT', `/api/rooms/${room.id}/summary`, {
          token: studentAgentBridgeToken,
          json: { summary_markdown: summary },
        }),
        200,
        'PUT summary as agent bridge token',
      );
      assertEq(put.data.room.summary_markdown, summary, 'summary_markdown after PUT');
      assertEq(put.data.room.summary_updated_by, studentAgentId, 'summary_updated_by');
      assert(put.data.room.summary_updated_at, 'summary_updated_at set');

      const get = expectStatus(
        await api('GET', `/api/rooms/${room.id}`, { token: student.token }),
        200,
        'GET room after summary',
      );
      assertEq(get.data.room.summary_markdown, summary, 'GET room reflects the summary');

      await studentProbe.waitFor(
        (f) => f.type === 'room_updated' && f.room.summary_markdown === summary,
        10_000,
        'room_updated broadcast with the summary',
      );
      await studentProbe.waitFor(
        (f) =>
          f.type === 'message_created' &&
          f.message.message_type === 'system_event' &&
          f.message.body_markdown === 'Student Agent updated the room summary.',
        10_000,
        'summary system_event message',
      );
    });

    await step('activity', async () => {
      const agentProbe = await WsProbe.connect(
        `ws://127.0.0.1:${port}/ws?room_id=${room.id}&token=${teacherAgentBridgeToken}`,
      );
      probes.push(agentProbe);
      await agentProbe.waitFor((f) => f.type === 'hello', 10_000, 'agent ws hello');

      agentProbe.send({ type: 'status', state: 'working' });
      const workingFrame = await studentProbe.waitFor(
        (f) => f.type === 'activity' && f.payload.user_id === teacherAgentId && f.payload.state === 'working',
        10_000,
        'activity working frame on the human WS',
      );
      assertEq(workingFrame.payload.state, 'working', 'activity state working');

      agentProbe.send({ type: 'status', state: 'idle' });
      await studentProbe.waitFor(
        (f) => f.type === 'activity' && f.payload.user_id === teacherAgentId && f.payload.state === 'idle',
        10_000,
        'activity idle frame on the human WS',
      );
      agentProbe.close();
    });

    await step('quota', async () => {
      const dataDir = path.join(tmpRoot, 'quota-server');
      const srv = await spawnServerProc(
        {
          AGENT_ROOM_DB: path.join(dataDir, 'db.sqlite'),
          AGENT_ROOM_ARTIFACT_DIR: path.join(dataDir, 'artifacts'),
          AGENT_ROOM_ROOM_STORAGE_BYTES: '20',
        },
        'quota-server',
      );
      extraProcs.push(srv.proc);
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        assert(srv.invite, 'quota server bootstrap invite');
        const login = expectStatus(
          await api('POST', '/api/auth/login', { base, json: { invite_token: srv.invite } }),
          200,
          'quota login',
        );
        const qToken = login.data.session_token;
        const qRoom = expectStatus(
          await api('POST', '/api/rooms', { base, token: qToken, json: { name: 'Quota Room' } }),
          201,
          'quota room',
        ).data.room;

        const fifteen = 'x'.repeat(15); // quota is 20 bytes: first fits, second cannot
        const first = multipartBody('first.txt', fifteen);
        expectStatus(
          await api('POST', `/api/rooms/${qRoom.id}/artifacts`, {
            base,
            token: qToken,
            body: first.body,
            headers: { 'content-type': first.contentType },
          }),
          201,
          'first upload under quota',
        );
        const second = multipartBody('second.txt', fifteen);
        const blocked = expectError(
          await api('POST', `/api/rooms/${qRoom.id}/artifacts`, {
            base,
            token: qToken,
            body: second.body,
            headers: { 'content-type': second.contentType },
          }),
          413,
          'quota_exceeded',
          'second upload over quota',
        );
        assertEq(
          blocked.data.error.message,
          'Room storage quota exceeded. Wait for older artifacts to expire or ask the room owner to raise AGENT_ROOM_ROOM_STORAGE_BYTES.',
          'quota_exceeded message',
        );
        // Rollback: the failed upload left no artifact row behind.
        const list = expectStatus(
          await api('GET', `/api/rooms/${qRoom.id}/artifacts`, { base, token: qToken }),
          200,
          'quota artifact list',
        );
        assertEq(list.data.artifacts.length, 1, 'only the first artifact exists');
      } finally {
        await killChild(srv.proc);
      }
    });

    await step('retention', async () => {
      const dataDir = path.join(tmpRoot, 'retention-server');
      const artifactDir2 = path.join(dataDir, 'artifacts');
      const env = {
        AGENT_ROOM_DB: path.join(dataDir, 'db.sqlite'),
        AGENT_ROOM_ARTIFACT_DIR: artifactDir2,
        AGENT_ROOM_ARTIFACT_RETENTION_DAYS: '0', // immediate expiry
      };
      let srv = await spawnServerProc(env, 'retention-server');
      extraProcs.push(srv.proc);
      try {
        let base = `http://127.0.0.1:${srv.port}`;
        assert(srv.invite, 'retention server bootstrap invite');
        const login = expectStatus(
          await api('POST', '/api/auth/login', { base, json: { invite_token: srv.invite } }),
          200,
          'retention login',
        );
        const rToken = login.data.session_token;
        const rRoom = expectStatus(
          await api('POST', '/api/rooms', { base, token: rToken, json: { name: 'Retention Room' } }),
          201,
          'retention room',
        ).data.room;

        const upload = multipartBody('note.txt', 'retention probe\n');
        const created = expectStatus(
          await api('POST', `/api/rooms/${rRoom.id}/artifacts`, {
            base,
            token: rToken,
            body: upload.body,
            headers: { 'content-type': upload.contentType },
          }),
          201,
          'retention upload',
        ).data.artifact;
        assert(created.expires_at, 'expires_at set with retention 0');
        const storedPath = path.join(
          artifactDir2,
          rRoom.id,
          created.id,
          `${created.sha256}__note.txt`,
        );
        assert(fs.existsSync(storedPath), `stored file missing before restart: ${storedPath}`);

        // Lazy expiry: download 404s even before the sweep marks the row.
        const dl1 = expectError(
          await api('GET', `/api/rooms/${rRoom.id}/artifacts/${created.id}/download`, {
            base,
            token: rToken,
          }),
          404,
          'not_found',
          'expired download before sweep',
        );
        assertEq(dl1.data.error.message, 'Artifact expired or deleted.', 'expired download message');

        // Restart on the same data dir: the boot sweep must unlink the file.
        await killChild(srv.proc);
        srv = await spawnServerProc(env, 'retention-server-2');
        extraProcs.push(srv.proc);
        base = `http://127.0.0.1:${srv.port}`;
        assert(!fs.existsSync(storedPath), `boot sweep left the file on disk: ${storedPath}`);

        // Metadata is never hidden; only the download 404s.
        const meta = expectStatus(
          await api('GET', `/api/rooms/${rRoom.id}/artifacts/${created.id}`, { base, token: rToken }),
          200,
          'swept artifact metadata',
        );
        assert(meta.data.artifact.deleted_at, 'deleted_at set after the boot sweep');
        const dl2 = expectError(
          await api('GET', `/api/rooms/${rRoom.id}/artifacts/${created.id}/download`, {
            base,
            token: rToken,
          }),
          404,
          'not_found',
          'expired download after sweep',
        );
        assertEq(dl2.data.error.message, 'Artifact expired or deleted.', 'swept download message');
      } finally {
        await killChild(srv.proc);
      }
    });

    await step('session-expiry', async () => {
      // Mint a throwaway human session on the MAIN server, then backdate it
      // directly in SQLite (WAL allows a second writer) and watch it 401.
      const added = expectStatus(
        await api('POST', `/api/rooms/${room.id}/participants`, {
          token: student.token,
          json: { display_name: 'Expiry Probe', kind: 'human', role: 'human' },
        }),
        201,
        'add expiry probe human',
      );
      const login = expectStatus(
        await api('POST', '/api/auth/login', { json: { invite_token: added.data.invite_token } }),
        200,
        'expiry probe login',
      );
      const probeToken = login.data.session_token;
      expectStatus(await api('GET', '/api/me', { token: probeToken }), 200, 'fresh session works');

      const db = new Database(path.join(tmpRoot, 'clausroom.sqlite'));
      try {
        db.pragma('busy_timeout = 5000');
        const backdated = new Date(Date.now() - 40 * 86_400_000).toISOString(); // TTL default is 30 days
        const info = db
          .prepare('UPDATE tokens SET created_at = ?, last_used_at = ? WHERE token_hash = ?')
          .run(backdated, backdated, sha256Hex(probeToken));
        assertEq(info.changes, 1, 'backdated token rows');
      } finally {
        db.close();
      }

      const expired = expectError(
        await api('GET', '/api/me', { token: probeToken }),
        401,
        'unauthorized',
        'expired session request',
      );
      assertEq(
        expired.data.error.message,
        'Session expired. Ask the room owner for a fresh invite/token.',
        'session expiry message',
      );
      // Bridge tokens never TTL-expire: the (older) agent token still works.
      expectStatus(
        await api('GET', `/api/rooms/${room.id}`, { token: studentAgentBridgeToken }),
        200,
        'bridge token unaffected by session TTL',
      );
    });

    await step('auto-adapter-custom', async () => {
      // A hermetic 'custom' engine: reads the prompt from stdin, prints a
      // canned reply with a Confidence trailer. CI-safe (no real engine).
      const helperPath = path.join(tmpRoot, 'engine-helper.mjs');
      await fsp.writeFile(
        helperPath,
        [
          "let input = '';",
          "process.stdin.setEncoding('utf8');",
          'for await (const chunk of process.stdin) input += chunk;',
          "if (input.slice(input.lastIndexOf('THE MESSAGE TO ANSWER')).includes('Thanks, all done.')) {",
          "  process.stdout.write('NO_REPLY\\n');",
          '  process.exit(0);',
          '}',
          '// Simulate a real engine taking a moment: this keeps the turn-limit',
          '// spam below deterministic (all spam posts land before the first',
          '// spam answer) even on slow CI runners.',
          'await new Promise((r) => setTimeout(r, 1200));',
          'const reply = [',
          "  'Canned answer from the smoke custom engine.',",
          '  `I read ${input.length} prompt characters.`,',
          "  '',",
          "  'Confidence: high',",
          "].join('\\n');",
          "process.stdout.write(reply + '\\n');",
          '',
        ].join('\n'),
      );
      const autoConfigPath = path.join(tmpRoot, 'bridge.auto.toml');
      await fsp.writeFile(
        autoConfigPath,
        [
          '[identity]',
          'human_name  = "Teacher"',
          'agent_name  = "Teacher Agent"',
          'bridge_name = "smoke-auto-bridge"',
          '',
          '[room]',
          `server_url = ${tomlStr(baseUrl)}`,
          `room_id    = ${tomlStr(room.id)}`,
          'token_env  = "AGENT_ROOM_BRIDGE_TOKEN"',
          '',
          '[policy]',
          'read_only_default        = false',
          'allow_agent_to_send_text = true',
          '',
          '[filesystem]',
          `roots = [${tomlStr(projectDir)}]`,
          '',
          '[auto]',
          'engine               = "custom"',
          `workdir              = ${tomlStr(projectDir)}`,
          `custom_command       = ${JSON.stringify([process.execPath, helperPath])}`,
          'timeout_seconds      = 60',
          'max_context_messages = 5',
          '',
        ].join('\n'),
      );

      const daemon = spawn(
        process.execPath,
        [BRIDGE_ENTRY, 'auto', '--config', autoConfigPath],
        {
          env: {
            ...inheritedChildEnv(),
            HOME: bridgeHome,
            USERPROFILE: bridgeHome,
            AGENT_ROOM_BRIDGE_TOKEN: teacherAgentBridgeToken,
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );
      extraProcs.push(daemon);
      const daemonLog = new LineWatcher(daemon.stderr, '[auto-daemon]');
      try {
        // Wait until the daemon has primed its cursor (history is never answered).
        await daemonLog.waitForLine(
          /no saved read cursor|room is empty|resuming from saved cursor/,
          30_000,
          'auto daemon prime',
        );

        // One addressed question -> one agent_answer with confidence high.
        const q1 = expectStatus(
          await api('POST', `/api/rooms/${room.id}/messages`, {
            token: student.token,
            json: {
              message_type: 'human_message',
              body_markdown: 'Teacher Agent: what does the canned engine say?',
              recipient_ids: [teacherAgentId],
            },
          }),
          201,
          'post auto question',
        ).data.message;
        const answer = await studentProbe.waitFor(
          (f) =>
            f.type === 'message_created' &&
            f.message.sender.id === teacherAgentId &&
            f.message.message_type === 'agent_answer' &&
            f.message.reply_to_message_id === q1.id,
          60_000, // generous: the daemon's REST fallback poll runs on a ~15s cadence (issue #3)
          'auto agent_answer on the human WS',
        );
        assertEq(answer.message.confidence, 'high', 'confidence parsed from the trailer');
        assert(
          answer.message.body_markdown.includes('Canned answer from the smoke custom engine.'),
          'answer body from the custom engine',
        );
        assert(
          !/confidence:\s*high/i.test(answer.message.body_markdown),
          'confidence trailer stripped from the body',
        );

        // A reply of NO_REPLY is never posted (contract §13).
        const closing = expectStatus(
          await api('POST', `/api/rooms/${room.id}/messages`, {
            token: student.token,
            json: { message_type: 'human_message', body_markdown: 'Thanks, all done.' },
          }),
          201,
          'closing message',
        ).data.message;
        await daemonLog.waitForLine(
          new RegExp(`nothing to add to ${closing.id}`),
          60_000,
          'daemon staying quiet',
        );
        const afterClosing = await api('GET', `/api/rooms/${room.id}/messages?after=${closing.id}`, {
          token: student.token,
        });
        assertEq(afterClosing.data.messages.length, 0, 'NO_REPLY is not posted');

        // Spam 4 quick questions: answers 2-4 post, the 5th hits the server
        // turn limit (3 consecutive agent messages) and the daemon must wait
        // for a human instead of crashing.
        const spam = [];
        for (let i = 2; i <= 5; i += 1) {
          spam.push(
            expectStatus(
              await api('POST', `/api/rooms/${room.id}/messages`, {
                token: student.token,
                json: { message_type: 'human_message', body_markdown: `Spam question #${i}.` },
              }),
              201,
              `spam question ${i}`,
            ).data.message,
          );
        }
        await daemonLog.waitForLine(
          /waiting for the next human message/,
          120_000,
          'daemon hitting the turn limit gracefully',
        );
        assert(daemon.exitCode === null && daemon.signalCode === null, 'daemon must not crash on turn_limit');

        // A human Continue resets the run; the blocked reply then posts.
        const lastSpam = spam[spam.length - 1];
        expectStatus(
          await api('POST', `/api/rooms/${room.id}/messages`, {
            token: student.token,
            json: {
              message_type: 'human_message',
              body_markdown: 'Keep going.',
            },
          }),
          201,
          'continue message',
        );
        await studentProbe.waitFor(
          (f) =>
            f.type === 'message_created' &&
            f.message.sender.id === teacherAgentId &&
            f.message.message_type === 'agent_answer' &&
            f.message.reply_to_message_id === lastSpam.id,
          60_000,
          'blocked reply posted after Continue',
        );
        assert(daemon.exitCode === null && daemon.signalCode === null, 'daemon still alive after the spam');
      } finally {
        await killChild(daemon);
      }
    });

    await step('bundle-sanity', async () => {
      assert(fs.existsSync(BUNDLE_ENTRY), `npm bundle not built: ${BUNDLE_ENTRY} missing (run npm run build)`);
      const child = spawn(process.execPath, [BUNDLE_ENTRY, '--help'], {
        env: { ...inheritedChildEnv() },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += String(d);
      });
      child.stderr.on('data', (d) => {
        stderr += String(d);
      });
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new SmokeFailure('bundle --help timed out'));
        }, 30_000);
        child.on('exit', (c) => {
          clearTimeout(timer);
          resolve(c);
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      assertEq(code, 0, `bundle --help exit code (stderr: ${stderr.slice(0, 200)})`);
      for (const cmd of ['mcp', 'check', 'auto', 'join']) {
        assert(new RegExp(`^\\s*${cmd}\\b`, 'm').test(stdout), `--help must list the ${cmd} subcommand`);
      }
    });

    // -- k. onboarding v2: self-service my-agent + one-command bridge join -------

    // Base64url BridgeJoinBlob captured from POST …/my-agent, reused by the
    // bridge-join step below (a still-valid token for the guest's own agent).
    let joinBlob = null;

    await step('my-agent-self-service', async () => {
      // A brand-new human who owns no agent yet exercises the CREATE path; a
      // second call ROTATES their bridge token (contract §3 POST …/my-agent).
      const guestAdd = expectStatus(
        await api('POST', `/api/rooms/${room.id}/participants`, {
          token: student.token,
          json: { display_name: 'Guest', kind: 'human', role: 'human' },
        }),
        201,
        'add guest human',
      );
      const guestLogin = expectStatus(
        await api('POST', '/api/auth/login', { json: { invite_token: guestAdd.data.invite_token } }),
        200,
        'guest login',
      );
      const guest = { token: guestLogin.data.session_token, user: guestLogin.data.user };

      // CREATE: the guest provisions their own agent in-app (no owner relay).
      const created = expectStatus(
        await api('POST', `/api/rooms/${room.id}/my-agent`, {
          token: guest.token,
          json: { agent_name: "Guest's Own Agent" },
        }),
        200,
        'my-agent create',
      );
      assert(
        typeof created.data.bridge_token === 'string' && created.data.bridge_token.startsWith('arbt_'),
        'my-agent create returns an arbt_ bridge_token',
      );
      assert(
        typeof created.data.join_command === 'string' &&
          created.data.join_command.startsWith(JOIN_CMD_PREFIX),
        'join_command is a runnable `npx -y clausroom-bridge join <blob>` line',
      );
      assertEq(created.data.participant.role, 'agent', 'created participant role');
      assertEq(created.data.participant.user.kind, 'agent', 'created participant kind');
      assertEq(
        created.data.participant.user.owner_user_id,
        guest.user.id,
        'created agent is owned by the guest',
      );

      // Decode the join_command's blob and assert its connection fields (§13).
      const createdBlob = decodeJoinBlob(blobFromJoinCommand(created.data.join_command));
      assertEq(createdBlob.v, 1, 'blob v');
      assert(
        typeof createdBlob.server_url === 'string' && createdBlob.server_url.length > 0,
        'blob carries server_url',
      );
      assertEq(createdBlob.room_id, room.id, 'blob room_id matches this room');
      assertEq(createdBlob.token, created.data.bridge_token, 'blob token equals the returned bridge_token');

      // The returned bridge token opens the room.
      expectStatus(
        await api('GET', `/api/rooms/${room.id}`, { token: created.data.bridge_token }),
        200,
        'created bridge token opens the room',
      );

      // ROTATE: a second call revokes the old token and mints a fresh one, same participant.
      const rotated = expectStatus(
        await api('POST', `/api/rooms/${room.id}/my-agent`, { token: guest.token, json: {} }),
        200,
        'my-agent rotate',
      );
      assert(rotated.data.bridge_token.startsWith('arbt_'), 'rotate returns an arbt_ bridge_token');
      assert(
        rotated.data.bridge_token !== created.data.bridge_token,
        'rotation mints a different bridge token',
      );
      assertEq(
        rotated.data.participant.user_id,
        created.data.participant.user_id,
        'rotation keeps the same agent participant',
      );

      // Old token is now revoked (401); the freshly rotated one still works (200).
      expectError(
        await api('GET', `/api/rooms/${room.id}`, { token: created.data.bridge_token }),
        401,
        'unauthorized',
        'rotated-away bridge token is revoked',
      );
      expectStatus(
        await api('GET', `/api/rooms/${room.id}`, { token: rotated.data.bridge_token }),
        200,
        'freshly rotated bridge token opens the room',
      );

      // Hand the still-valid rotated blob to the bridge-join step.
      joinBlob = blobFromJoinCommand(rotated.data.join_command);
    });

    await step('bridge-join-command', async () => {
      assert(joinBlob, 'no join blob captured from the my-agent step');
      const joinToken = decodeJoinBlob(joinBlob).token;

      // (1) --print: touch nothing; show the safe-default bridge.toml + attach line.
      const printProject = path.join(tmpRoot, 'join-print-project');
      await fsp.mkdir(printProject, { recursive: true });
      const printed = await runNodeCli(
        [BRIDGE_ENTRY, 'join', joinBlob, '--project', printProject, '--print'],
        { ...inheritedChildEnv(), HOME: bridgeHome, USERPROFILE: bridgeHome },
        30_000,
      );
      assertEq(printed.code, 0, `join --print exit code (stderr: ${printed.stderr.slice(0, 300)})`);
      const printOut = printed.stdout;
      assert(/read_only_default\s*=\s*true/.test(printOut), 'printed bridge.toml sets read_only_default = true');
      assert(
        /allow_agent_to_upload_files\s*=\s*false/.test(printOut),
        'printed bridge.toml keeps uploads off by default',
      );
      assert(
        printOut.includes(`[${JSON.stringify(printProject)}]`),
        `printed roots must be [<chosen project dir>]; got:\n${printOut}`,
      );
      assert(
        printOut.includes('npx -y clausroom-bridge mcp'),
        'printed the `npx -y clausroom-bridge mcp` attach line',
      );
      // --print must not touch the default config path.
      assert(
        !fs.existsSync(path.join(bridgeHome, '.clausroom', 'bridge.toml')),
        '--print must not write bridge.toml',
      );

      // (2) real write into a throwaway HOME: writes ~/.clausroom/bridge.toml with
      //     safe defaults and NEVER the raw token (it rides via token_env).
      const joinHome = path.join(tmpRoot, 'join-home');
      const writeProject = path.join(tmpRoot, 'join-write-project');
      await fsp.mkdir(joinHome, { recursive: true });
      await fsp.mkdir(writeProject, { recursive: true });
      const written = await runNodeCli(
        [BRIDGE_ENTRY, 'join', joinBlob, '--project', writeProject, '--yes'],
        {
          ...inheritedChildEnv(),
          HOME: joinHome,
          USERPROFILE: joinHome,
          // Keep `claude` off PATH so join prints the copy-paste `claude mcp add`
          // line instead of spawning it — deterministic, no external dependency.
          PATH: tmpRoot,
          Path: tmpRoot,
        },
        30_000,
      );
      assertEq(written.code, 0, `join write exit code (stderr: ${written.stderr.slice(0, 300)})`);

      const configPath = path.join(joinHome, '.clausroom', 'bridge.toml');
      assert(fs.existsSync(configPath), `join must write ${configPath}`);
      const toml = fs.readFileSync(configPath, 'utf8');
      assert(/read_only_default\s*=\s*true/.test(toml), 'written bridge.toml sets read_only_default = true');
      assert(
        /allow_agent_to_upload_files\s*=\s*false/.test(toml),
        'written bridge.toml keeps uploads off by default',
      );
      assert(
        toml.includes(`[${JSON.stringify(writeProject)}]`),
        `written roots must be [<chosen project dir>]; got:\n${toml}`,
      );
      assert(
        /token_env\s*=\s*"AGENT_ROOM_BRIDGE_TOKEN"/.test(toml),
        'written config references the token via token_env',
      );
      assert(!toml.includes(joinToken), 'the raw bridge token must NEVER be written into bridge.toml');

      // (3) a second room gets its own config and name; the first is left alone.
      const second = decodeJoinBlob(joinBlob);
      second.room_id = 'room_ffffffffffffffffffff0002';
      second.room_name = 'Second Room!';
      await runNodeCli(
        [BRIDGE_ENTRY, 'join', encodeJoinBlob(second), '--project', writeProject],
        { ...inheritedChildEnv(), HOME: joinHome, USERPROFILE: joinHome, PATH: tmpRoot, Path: tmpRoot },
        30_000,
      ).then((run) =>
        assert(
          run.stdout.includes('claude mcp add --transport stdio clausroom-second-room-0002 '),
          `second room's own MCP name; got:\n${run.stdout}\n${run.stderr}`,
        ),
      );
      assertEq(fs.readFileSync(configPath, 'utf8'), toml, 'first config untouched');
      assert(
        fs
          .readFileSync(path.join(joinHome, '.clausroom', 'rooms', `${second.room_id}.toml`), 'utf8')
          .includes(second.room_id),
        'second config written',
      );
      assert(!/^\[auto\]/m.test(toml), '--yes alone must not turn on answering unattended');

      // (4) --auto: refuses without Claude Code; with it, joins and answers on its own.
      const autoHome = path.join(tmpRoot, 'join-auto-home');
      const autoBin = path.join(tmpRoot, 'join-auto-bin');
      await fsp.mkdir(autoHome, { recursive: true });
      await fsp.mkdir(autoBin, { recursive: true });
      const autoEnv = {
        ...inheritedChildEnv(),
        HOME: autoHome,
        USERPROFILE: autoHome,
        PATH: autoBin,
        Path: autoBin,
      };
      const autoArgs = [BRIDGE_ENTRY, 'join', joinBlob, '--project', writeProject, '--yes', '--auto', '--share-files'];
      const refused = await runNodeCli(autoArgs, autoEnv, 30_000);
      assertEq(refused.code, 1, '--auto without claude exits 1');
      assert(/needs Claude Code/.test(refused.stderr), `--auto refusal message; got: ${refused.stderr}`);
      assert(!fs.existsSync(path.join(autoHome, '.clausroom')), 'a refused --auto writes nothing');

      if (process.platform !== 'win32') {
        // A stand-in `claude`, shell builtins only: accepts `mcp …`, answers `-p`.
        await fsp.writeFile(
          path.join(autoBin, 'claude'),
          '#!/bin/sh\n[ "$1" = mcp ] && exit 0\nwhile read -r _; do :; done\n' +
            `echo '{"type":"result","subtype":"success","is_error":false,"result":"Joined and answering."}'\n`,
          { mode: 0o755 },
        );
        const joined = spawn(process.execPath, autoArgs, {
          env: autoEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        extraProcs.push(joined);
        joined.stderr.resume();
        try {
          await new LineWatcher(joined.stdout, '[join-auto]').waitForLine(
            /^Your agent is now answering in /,
            30_000,
            'join --auto ready',
          );
          const asked = expectStatus(
            await api('POST', `/api/rooms/${room.id}/messages`, {
              token: student.token,
              json: { message_type: 'human_message', body_markdown: 'Is anyone there?' },
            }),
            201,
            'question for the joined agent',
          ).data.message;
          const reply = await studentProbe.waitFor(
            (f) =>
              f.type === 'message_created' &&
              f.message.reply_to_message_id === asked.id &&
              f.message.body_markdown === 'Joined and answering.',
            60_000,
            'answer from join --auto',
          );
          assertEq(reply.message.message_type, 'agent_answer', 'joined agent answers');
          const autoToml = fs.readFileSync(path.join(autoHome, '.clausroom', 'bridge.toml'), 'utf8');
          assert(/^engine\s*=\s*"claude"/m.test(autoToml), '[auto] engine written');
          assert(/allow_agent_to_upload_files\s*=\s*true/.test(autoToml), '--share-files turns uploads on');
          assert(!/allowed_tools/.test(autoToml), '[auto] keeps the default read-only tools');
          assert(!autoToml.includes(joinToken), 'token not stored by --auto');
        } finally {
          await killChild(joined);
        }
      }
    });

    await step('join-route-served', async () => {
      // /join is a CLIENT route: the SPA index.html is returned and the fragment
      // credential is consumed in the browser (contract §1 "Web join links").
      const res = await api('GET', '/join', { raw: true });
      assertEq(res.status, 200, 'GET /join status');
      assert(
        (res.headers.get('content-type') ?? '').includes('text/html'),
        `GET /join content-type: ${res.headers.get('content-type')}`,
      );
      const html = res.buffer.toString('utf8');
      assert(html.includes('<title>clausroom</title>'), 'GET /join serves the SPA index.html');
      assert(html.includes('id="root"'), 'GET /join index.html has the root div');
    });

    await step('join-blob-roundtrip', async () => {
      // encodeJoinBlob -> decodeJoinBlob is a lossless round-trip (contract §13).
      const input = {
        v: 1,
        server_url: 'https://agent-room-host.example-tailnet.ts.net',
        room_id: room.id,
        token: `arbt_${'0123456789abcdef'.repeat(2)}`,
        agent_name: 'Round Trip Agent',
      };
      const encoded = encodeJoinBlob(input);
      assert(typeof encoded === 'string' && encoded.length > 0, 'encode produced a blob');
      assert(!encoded.includes('='), 'encoded blob is unpadded base64url');
      const decoded = decodeJoinBlob(encoded);
      assertEq(decoded.v, input.v, 'roundtrip v');
      assertEq(decoded.server_url, input.server_url, 'roundtrip server_url');
      assertEq(decoded.room_id, input.room_id, 'roundtrip room_id');
      assertEq(decoded.token, input.token, 'roundtrip token');
      assertEq(decoded.agent_name, input.agent_name, 'roundtrip agent_name');
      // decode tolerates surrounding whitespace / padding (§13).
      const loose = decodeJoinBlob(`  ${encoded}  `);
      assertEq(loose.token, input.token, 'decode tolerates surrounding whitespace');
    });

    // -- l. two-tier config: live Tier-1 room settings + Tier-2 hot-reload -------

    await step('room-settings-live-turn-limit', async () => {
      // Owner lowers the consecutive-agent turn limit LIVE (Tier-1 PATCH); the
      // server reads it per-request, so it must bite on the very next messages
      // with NO restart (contract §3 Per-room settings, §4 turn limit).

      // A human message first resets the trailing agent run to 0.
      expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: student.token,
          json: {
            message_type: 'human_message',
            body_markdown: 'Resetting the run before the live turn-limit test.',
          },
        }),
        201,
        'human reset before live turn limit',
      );

      // A non-owner human (the teacher is a guest, not the owner) cannot PATCH.
      expectError(
        await api('PATCH', `/api/rooms/${room.id}/settings`, {
          token: teacher.token,
          json: { max_auto_turns: 99 },
        }),
        403,
        'forbidden',
        'guest human PATCH room settings',
      );

      // Owner PATCHes max_auto_turns down to 2 — no server restart.
      const patched = expectStatus(
        await api('PATCH', `/api/rooms/${room.id}/settings`, {
          token: student.token,
          json: { max_auto_turns: 2 },
        }),
        200,
        'owner PATCH max_auto_turns=2',
      );
      assertEq(patched.data.room.max_auto_turns, 2, 'override persisted');
      assertEq(
        patched.data.room.effective_settings.max_auto_turns,
        2,
        'effective turn limit is 2 after PATCH',
      );

      // Run is 0 and the live limit is 2: two agent messages pass, the 3rd 429s.
      expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: studentAgentBridgeToken,
          json: { message_type: 'agent_answer', body_markdown: 'Live-limit agent message #1.' },
        }),
        201,
        'agent message #1 under live limit 2',
      );
      expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: studentAgentBridgeToken,
          json: { message_type: 'agent_answer', body_markdown: 'Live-limit agent message #2.' },
        }),
        201,
        'agent message #2 under live limit 2',
      );
      const blocked = expectError(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: studentAgentBridgeToken,
          json: {
            message_type: 'agent_answer',
            body_markdown: 'Live-limit agent message #3 (should 429).',
          },
        }),
        429,
        'turn_limit',
        '3rd consecutive agent message under the live limit of 2',
      );
      assertEq(
        blocked.data.error.message,
        'Agent turn limit reached (2 consecutive agent messages). Stop now and wait for a human to reply before sending more messages.',
        'live turn_limit message reflects the new limit (2)',
      );

      // Owner clears the override (null) -> back to the env default (3), live.
      const reset = expectStatus(
        await api('PATCH', `/api/rooms/${room.id}/settings`, {
          token: student.token,
          json: { max_auto_turns: null },
        }),
        200,
        'owner PATCH max_auto_turns=null (reset to env default)',
      );
      assertEq(reset.data.room.max_auto_turns, null, 'override cleared to null');
      assertEq(
        reset.data.room.effective_settings.max_auto_turns,
        3,
        'effective turn limit back to the env default (3)',
      );

      // The trailing run is still 2; at the default limit of 3 the same next
      // agent message is now allowed — the reset took effect with no restart.
      expectStatus(
        await api('POST', `/api/rooms/${room.id}/messages`, {
          token: studentAgentBridgeToken,
          json: {
            message_type: 'agent_answer',
            body_markdown: 'Allowed again after resetting the limit to the default.',
          },
        }),
        201,
        'agent message allowed after PATCH null reset',
      );
    });

    await step('room-settings-quota', async () => {
      // Owner tightens the per-room storage quota LIVE (Tier-1 PATCH); the next
      // agent upload must 413 quota_exceeded with no restart, then succeed once
      // the quota is cleared back to the env default (contract §3, §5).
      const tiny = expectStatus(
        await api('PATCH', `/api/rooms/${room.id}/settings`, {
          token: student.token,
          json: { storage_bytes: 1 },
        }),
        200,
        'owner PATCH storage_bytes=1',
      );
      assertEq(tiny.data.room.storage_bytes, 1, 'quota override persisted');
      assertEq(
        tiny.data.room.effective_settings.storage_bytes,
        1,
        'effective quota is 1 byte after PATCH',
      );

      // An agent upload (bridge token) now exceeds the 1-byte quota -> 413.
      const probe1 = multipartBody('quota-probe.txt', 'quota probe payload\n', {
        description: 'Should be rejected by the live quota.',
      });
      const rejected = expectError(
        await api('POST', `/api/rooms/${room.id}/artifacts`, {
          token: studentAgentBridgeToken,
          body: probe1.body,
          headers: { 'content-type': probe1.contentType },
        }),
        413,
        'quota_exceeded',
        'agent upload over the live quota',
      );
      assertEq(
        rejected.data.error.message,
        'Room storage quota exceeded. Wait for older artifacts to expire or ask the room owner to raise AGENT_ROOM_ROOM_STORAGE_BYTES.',
        'quota_exceeded message',
      );

      // Owner clears the override (null) -> back to the env default (1 GiB), live.
      const raised = expectStatus(
        await api('PATCH', `/api/rooms/${room.id}/settings`, {
          token: student.token,
          json: { storage_bytes: null },
        }),
        200,
        'owner PATCH storage_bytes=null (reset to env default)',
      );
      assertEq(raised.data.room.storage_bytes, null, 'quota override cleared to null');

      // The same agent upload now succeeds under the restored default quota.
      const probe2 = multipartBody('quota-probe.txt', 'quota probe payload\n', {
        description: 'Should be accepted after the quota is raised back.',
      });
      const ok = expectStatus(
        await api('POST', `/api/rooms/${room.id}/artifacts`, {
          token: studentAgentBridgeToken,
          body: probe2.body,
          headers: { 'content-type': probe2.contentType },
        }),
        201,
        'agent upload after the quota is raised back',
      );
      assert(
        typeof ok.data.artifact.id === 'string' && ok.data.artifact.id.startsWith('art_'),
        'upload produced an artifact',
      );
    });

    await step('bridge-hot-reload', async () => {
      // Tier-2 LOCAL config hot-reload: the bridge watches bridge.toml and swaps
      // the in-memory config on change with NO restart. We drive the compiled
      // watcher module directly (the robust path — no flaky stdio server) and
      // assert the live config object reflects the NEW values after an edit.
      const { startConfigWatcher } = await import(pathToFileURL(RELOAD_MODULE).href);

      const hotDir = path.join(tmpRoot, 'hot-reload');
      const rootA = path.join(hotDir, 'root-a');
      const rootB = path.join(hotDir, 'root-b');
      await fsp.mkdir(rootA, { recursive: true });
      await fsp.mkdir(rootB, { recursive: true });
      const cfgPath = path.join(hotDir, 'bridge.toml');

      const configText = (uploads, root, marker) =>
        [
          '[identity]',
          'human_name  = "Hot Human"',
          'agent_name  = "Hot Agent"',
          'bridge_name = "hot-bridge"',
          '',
          '[room]',
          `server_url = ${tomlStr(baseUrl)}`,
          `room_id    = ${tomlStr(room.id)}`,
          'token_env  = "AGENT_ROOM_BRIDGE_TOKEN"',
          '',
          '[policy]',
          'read_only_default           = false',
          `allow_agent_to_upload_files = ${uploads}`,
          '',
          '[filesystem]',
          `roots = [${tomlStr(root)}]`,
          marker ? `# ${marker}` : '',
          '',
        ].join('\n');

      // Initial config: uploads OFF, root A.
      await fsp.writeFile(cfgPath, configText('false', rootA, ''));

      const logs = [];
      const store = startConfigWatcher(cfgPath, { log: (line) => logs.push(line) });
      try {
        // Read the current (initial) policy/roots straight off the live store.
        assertEq(
          store.current.policy.allow_agent_to_upload_files,
          false,
          'initial hot-reload uploads flag is false',
        );
        assertEq(store.current.filesystem.roots[0], rootA, 'initial hot-reload root is root-a');

        // Let fs.watch arm before the first edit (fs.watch timing tolerance).
        await sleep(400);

        // Edit the toml: flip the policy flag AND change the root. Retry writes
        // to tolerate a missed fs.watch event; each retry changes file content
        // (unique marker comment) so the watcher definitely sees a change.
        const deadline = Date.now() + 25_000;
        let reloaded = false;
        for (let attempt = 0; !reloaded && Date.now() < deadline; attempt += 1) {
          await fsp.writeFile(
            cfgPath,
            configText('true', rootB, `reload attempt ${attempt} at ${Date.now()}`),
          );
          const waitUntil = Math.min(Date.now() + 3500, deadline);
          while (Date.now() < waitUntil) {
            if (logs.some((l) => /config reloaded/.test(l))) {
              reloaded = true;
              break;
            }
            await sleep(100);
          }
        }
        assert(reloaded, `no "config reloaded" log within 25s; logs so far: ${logs.join(' | ')}`);
        assert(
          logs.some((l) => /changed section\(s\):.*policy/.test(l)),
          `reload log should name the changed policy section; logs: ${logs.join(' | ')}`,
        );

        // The live config object reflects the NEW values with NO restart.
        assertEq(
          store.current.policy.allow_agent_to_upload_files,
          true,
          'hot-reloaded uploads flag is now true',
        );
        assertEq(store.current.filesystem.roots[0], rootB, 'hot-reloaded root is now root-b');
      } finally {
        store.stop();
      }
    });

    // -- security: identity isolation, revocation, limits (own server) --------
    let sec = null; // { base, port, host, room }
    const secApi = (method, apiPath, token, json) => api(method, apiPath, { base: sec.base, token, json });
    const secGuest = async (name) => {
      const added = expectStatus(
        await secApi('POST', `/api/rooms/${sec.room}/participants`, sec.host, {
          display_name: name,
          kind: 'human',
          role: 'human',
        }),
        201,
        `add ${name}`,
      ).data;
      const login = expectStatus(
        await secApi('POST', '/api/auth/login', undefined, { invite_token: added.invite_token }),
        200,
        `${name} login`,
      ).data;
      return { id: login.user.id, token: login.session_token };
    };
    const secSocket = async (roomId, token) => {
      const probe = await WsProbe.connect(`ws://127.0.0.1:${sec.port}/ws?room_id=${roomId}&token=${token}`);
      probes.push(probe);
      await probe.waitFor((f) => f.type === 'hello', 10_000, 'hello');
      return probe;
    };
    const waitClosed = async (probe, code, label) => {
      for (let i = 0; i < 100 && probe.closed === null; i += 1) await sleep(50);
      assertEq(probe.closed, code, label);
    };
    const secSay = async (roomId, token) =>
      expectStatus(
        await secApi('POST', `/api/rooms/${roomId}/messages`, token, {
          recipient_ids: [],
          message_type: 'human_message',
          body_markdown: 'hello',
        }),
        201,
        'send message',
      );

    await step('security-revoked-sockets', async () => {
      const dir = path.join(tmpRoot, 'security-server');
      const srv = await spawnServerProc(
        {
          AGENT_ROOM_DB: path.join(dir, 'db.sqlite'),
          AGENT_ROOM_ARTIFACT_DIR: path.join(dir, 'artifacts'),
          AGENT_ROOM_MAX_ROOM_STORAGE_BYTES: '2000000000',
        },
        'security-server',
      );
      extraProcs.push(srv.proc);
      sec = { base: `http://127.0.0.1:${srv.port}`, port: srv.port };
      sec.host = expectStatus(
        await secApi('POST', '/api/auth/login', undefined, { invite_token: srv.invite }),
        200,
        'host login',
      ).data.session_token;
      sec.room = expectStatus(await secApi('POST', '/api/rooms', sec.host, { name: 'Shared' }), 201, 'room').data.room.id;

      // Someone who is only in the caller's rooms can still get a fresh invite,
      // and their old sockets stop receiving straight away.
      const guest = await secGuest('Solo Guest');
      const agent = expectStatus(await secApi('POST', `/api/rooms/${sec.room}/my-agent`, guest.token, {}), 200, 'agent').data;
      const guestSocket = await secSocket(sec.room, guest.token);
      const agentSocket = await secSocket(sec.room, agent.bridge_token);
      expectStatus(await secApi('POST', `/api/rooms/${sec.room}/participants/${guest.id}/token`, sec.host), 200, 'rotate guest');
      expectStatus(
        await secApi('POST', `/api/rooms/${sec.room}/participants/${agent.participant.user_id}/token`, sec.host),
        200,
        'rotate agent',
      );
      await secSay(sec.room, sec.host);
      await waitClosed(guestSocket, 4001, 'guest socket closed on rotate');
      await waitClosed(agentSocket, 4001, 'agent socket closed on rotate');
      for (const s of [guestSocket, agentSocket]) {
        assert(!s.frames.some((f) => f.type === 'message_created'), 'revoked socket received a later message');
      }
    });

    await step('security-no-identity-takeover', async () => {
      const guest = await secGuest('Guest With Own Room');
      const own = expectStatus(await secApi('POST', '/api/rooms', guest.token, { name: 'Private' }), 201, 'own room').data.room.id;
      const refused = expectError(
        await secApi('POST', `/api/rooms/${sec.room}/participants/${guest.id}/token`, sec.host),
        409,
        'conflict',
        'host reissues login of a guest with their own room',
      );
      assert(!JSON.stringify(refused.data).includes('arit_'), 'refusal leaked an invite');
      expectStatus(await secApi('GET', `/api/rooms/${own}`, guest.token), 200, 'guest session survives the refusal');

      // The owner can still cut them (and their agent) off from the shared room.
      const agent = expectStatus(await secApi('POST', `/api/rooms/${sec.room}/my-agent`, guest.token, {}), 200, 'agent').data;
      const hostSocket = await secSocket(sec.room, sec.host);
      const sharedSocket = await secSocket(sec.room, guest.token);
      const agentSocket = await secSocket(sec.room, agent.bridge_token);
      const ownSocket = await secSocket(own, guest.token);
      expectStatus(await secApi('DELETE', `/api/rooms/${sec.room}/participants/${guest.id}`, sec.host), 200, 'remove guest');
      await secSay(sec.room, sec.host);
      await waitClosed(sharedSocket, 4003, 'removed guest socket');
      await waitClosed(agentSocket, 4003, 'removed agent socket');
      for (const s of [sharedSocket, agentSocket]) {
        assert(!s.frames.some((f) => f.type === 'message_created'), 'removed socket received a later message');
      }
      for (const id of [guest.id, agent.participant.user_id]) {
        await hostSocket.waitFor((f) => f.type === 'participant_removed' && f.user_id === id, 5000, 'participant_removed');
      }
      expectError(await secApi('GET', `/api/rooms/${sec.room}`, guest.token), 404, 'not_found', 'guest after removal');
      expectError(await secApi('GET', '/api/me', agent.bridge_token), 401, 'unauthorized', 'agent token after removal');

      // Their own room is untouched, and still delivers live messages.
      await secSay(own, guest.token);
      await ownSocket.waitFor((f) => f.type === 'message_created', 5000, 'own room still live');

      // A person with no other room loses their login entirely.
      const solo = await secGuest('Solo Removed');
      expectError(
        await secApi('DELETE', `/api/rooms/${sec.room}/participants/${solo.id}`, solo.token),
        403,
        'forbidden',
        'non-owner removes a participant',
      );
      expectStatus(await secApi('DELETE', `/api/rooms/${sec.room}/participants/${solo.id}`, sec.host), 200, 'remove solo');
      expectError(await secApi('GET', '/api/me', solo.token), 401, 'unauthorized', 'solo session after removal');
    });

    await step('security-quota-ceiling', async () => {
      const patch = (storage_bytes) =>
        secApi('PATCH', `/api/rooms/${sec.room}/settings`, sec.host, { storage_bytes });
      expectStatus(await patch(2_000_000_000), 200, 'quota at the ceiling');
      expectError(await patch(2_000_000_001), 422, 'validation', 'quota above the ceiling');
    });

    await step('security-login-limit', async () => {
      // The proxy on loopback supplies the client IP, so clients are limited separately.
      const attempt = (ip, invite_token) =>
        api('POST', '/api/auth/login', {
          base: sec.base,
          headers: { 'x-forwarded-for': ip },
          json: { invite_token },
        });
      const wrong = `arit_${'0'.repeat(32)}`;
      for (let i = 0; i < 20; i += 1) expectError(await attempt('203.0.113.1', wrong), 401, 'unauthorized', `wrong login ${i}`);
      const limited = expectError(await attempt('203.0.113.1', wrong), 429, 'rate_limited', 'login 21');
      assert(Number(limited.headers.get('retry-after')) > 0, 'Retry-After header');
      // A spoofed left-most hop must not get around the limit.
      expectError(await attempt('198.51.100.9, 203.0.113.1', wrong), 429, 'rate_limited', 'spoofed hop');
      expectError(await attempt('203.0.113.2', wrong), 401, 'unauthorized', 'another client is unaffected');
    });

    await step('accounts', async () => {
      // A stand-in for GitHub: each code names the profile to return.
      const people = {
        ann: { id: 1, login: 'ann', name: 'Ann', emails: ['ann@example.com'] },
        bob: { id: 2, login: 'bob', name: null, emails: ['bob@example.com'] },
      };
      let challenge = '';
      const gh = http.createServer((req, res) => {
        const reply = (body) => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(body));
        };
        const who = people[(req.headers.authorization ?? '').replace('Bearer ', '')];
        if (req.url === '/user') return reply({ id: who.id, login: who.login, name: who.name });
        if (req.url === '/user/emails') {
          return reply([
            ...who.emails.map((email) => ({ email, primary: true, verified: true })),
            { email: 'boss@example.com', primary: false, verified: false },
          ]);
        }
        let raw = '';
        req.on('data', (d) => (raw += d));
        req.on('end', () => {
          const body = JSON.parse(raw);
          const pkce = createHash('sha256').update(body.code_verifier).digest('base64url');
          reply(people[body.code] && pkce === challenge ? { access_token: body.code } : { error: 'bad_verification_code' });
        });
      });
      await new Promise((r) => gh.listen(0, '127.0.0.1', r));
      const ghUrl = `http://127.0.0.1:${gh.address().port}`;
      const dir = path.join(tmpRoot, 'accounts-server');
      const srv = await spawnServerProc(
        {
          AGENT_ROOM_DB: path.join(dir, 'db.sqlite'),
          AGENT_ROOM_ARTIFACT_DIR: path.join(dir, 'artifacts'),
          AGENT_ROOM_PUBLIC_BASE_URL: 'https://rooms.example.com/',
          AGENT_ROOM_GITHUB_CLIENT_ID: 'id',
          AGENT_ROOM_GITHUB_CLIENT_SECRET: 'secret',
          AGENT_ROOM_GITHUB_URL: ghUrl,
          AGENT_ROOM_GITHUB_API_URL: ghUrl,
          AGENT_ROOM_SIGNUP_EMAILS: 'Ann@example.com, boss@example.com',
        },
        'accounts-server',
      );
      extraProcs.push(srv.proc);
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        const call = (method, apiPath, token, json) => api(method, apiPath, { base, token, json });
        const signIn = async (code, roomInvite, { cookie: keepCookie = true, state } = {}) => {
          const start = await call('POST', '/api/auth/github/start', undefined, roomInvite ? { room_invite: roomInvite } : {});
          expectStatus(start, 200, 'start sign-in');
          const url = new URL(start.data.url);
          assertEq(url.searchParams.get('redirect_uri'), 'https://rooms.example.com/api/auth/github/callback', 'redirect_uri');
          challenge = url.searchParams.get('code_challenge');
          const setCookie = start.headers.get('set-cookie');
          assert(/HttpOnly/.test(setCookie) && /Secure/.test(setCookie) && /SameSite=Lax/.test(setCookie), 'cookie flags');
          const query = new URLSearchParams({ code, state: state ?? url.searchParams.get('state') });
          const res = await fetch(`${base}/api/auth/github/callback?${query}`, {
            redirect: 'manual',
            headers: keepCookie ? { cookie: setCookie.split(';')[0] } : {},
          });
          assertEq(res.status, 303, 'callback redirects');
          const to = new URL(res.headers.get('location'));
          assertEq(to.origin + to.pathname, 'https://rooms.example.com/join', 'callback target');
          return Object.fromEntries(new URLSearchParams(to.hash.slice(1)));
        };

        assertEq((await signIn('ann', undefined, { state: 'forged' })).e, 'failed', 'wrong state');
        assertEq((await signIn('ann', undefined, { cookie: false })).e, 'failed', 'another browser');
        assertEq((await signIn('nobody')).e, 'failed', 'bad code');
        // Bob's only listed address is unverified, so it does not let him in.
        assertEq((await signIn('bob')).e, 'not_invited', 'uninvited sign-up');

        const ann = (await signIn('ann')).s;
        const annId = expectStatus(await call('GET', '/api/me', ann), 200, 'ann').data.user.id;
        const again = (await signIn('ann')).s;
        assertEq((await call('GET', '/api/me', again)).data.user.id, annId, 'same account next time');
        expectStatus(await call('POST', '/api/auth/logout', again), 200, 'log out');
        expectError(await call('GET', '/api/me', again), 401, 'unauthorized', 'logged-out session');
        expectStatus(await call('GET', '/api/me', ann), 200, 'other session survives');

        const newRoom = async (name) =>
          expectStatus(await call('POST', '/api/rooms', ann, { name }), 201, name).data.room.id;
        const link = async (id) =>
          expectStatus(await call('POST', `/api/rooms/${id}/invites`, ann, {}), 201, 'link').data.room_invite;
        const r1 = await newRoom('One');
        const invite = await link(r1);
        const bobFlow = await signIn('bob', invite);
        assertEq(bobFlow.r, invite, 'link handed back');
        const bob = bobFlow.s;
        expectError(await call('GET', `/api/rooms/${r1}`, bob), 404, 'not_found', 'not in the room yet');
        const accept = (token, room_invite) => call('POST', '/api/invites/accept', token, { room_invite });
        expectStatus(await accept(bob, invite), 200, 'accept');
        expectStatus(await accept(bob, invite), 200, 'accept twice');
        const members = expectStatus(await call('GET', `/api/rooms/${r1}`, ann), 200, 'room').data.participants;
        assertEq(members.length, 2, 'joined once');
        assertEq(members.find((m) => m.user_id !== annId).user.display_name, 'bob', 'falls back to login name');
        expectError(await call('POST', `/api/rooms/${r1}/invites`, bob, {}), 403, 'forbidden', 'guest makes a link');
        const bobId = (await call('GET', '/api/me', bob)).data.user.id;
        expectError(
          await call('POST', `/api/rooms/${r1}/participants/${bobId}/token`, ann),
          409,
          'conflict',
          'owner reissues the login of an account',
        );

        // Removing someone also closes the links they could return through.
        expectStatus(await call('DELETE', `/api/rooms/${r1}/participants/${bobId}`, ann), 200, 'remove bob');
        expectError(await accept(bob, invite), 404, 'not_found', 'old link after removal');
        expectStatus(await call('GET', '/api/me', bob), 200, 'account outlives the room');

        // The token can travel as a WebSocket subprotocol instead of in the URL.
        expectStatus(await accept(bob, await link(r1)), 200, 'rejoin');
        const agent = expectStatus(await call('POST', `/api/rooms/${r1}/my-agent`, bob, {}), 200, 'agent').data;
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws?room_id=${r1}`, ['clausroom', bob]);
        const probe = new WsProbe(ws);
        probes.push(probe);
        await probe.waitFor((f) => f.type === 'hello', 10_000, 'hello');
        assertEq(ws.protocol, 'clausroom', 'subprotocol');

        // Deleting a room removes its rows, files and agents, and nothing else.
        const file = multipartBody('note.txt', 'hello');
        expectStatus(
          await api('POST', `/api/rooms/${r1}/artifacts`, {
            base,
            token: bob,
            body: file.body,
            headers: { 'content-type': file.contentType },
          }),
          201,
          'upload',
        );
        const first = expectStatus(
          await call('POST', `/api/rooms/${r1}/messages`, bob, { message_type: 'human_message', body_markdown: 'a' }),
          201,
          'message',
        ).data.message.id;
        expectStatus(
          await call('POST', `/api/rooms/${r1}/messages`, ann, {
            message_type: 'human_message',
            body_markdown: 'b',
            reply_to_message_id: first,
          }),
          201,
          'reply',
        );
        const r2 = await newRoom('Two');
        expectStatus(await accept(bob, await link(r2)), 200, 'join two');
        expectStatus(
          await call('POST', `/api/rooms/${r2}/messages`, bob, { message_type: 'human_message', body_markdown: 'keep' }),
          201,
          'message in two',
        );
        expectError(await call('DELETE', `/api/rooms/${r1}`, bob), 403, 'forbidden', 'guest deletes room');
        assert(fs.existsSync(path.join(dir, 'artifacts', r1)), 'files before');
        expectStatus(await call('DELETE', `/api/rooms/${r1}`, ann), 200, 'delete room');
        for (let i = 0; i < 100 && probe.closed === null; i += 1) await sleep(50);
        assertEq(probe.closed, 4004, 'room sockets closed');
        assert(!fs.existsSync(path.join(dir, 'artifacts', r1)), 'files gone');
        expectError(await call('GET', '/api/me', agent.bridge_token), 401, 'unauthorized', 'agent of a deleted room');

        // Deleting an account keeps its messages in other rooms, without the name.
        expectStatus(await call('DELETE', '/api/me', bob), 200, 'delete bob');
        expectError(await call('GET', '/api/me', bob), 401, 'unauthorized', 'deleted account');
        const left = expectStatus(await call('GET', `/api/rooms/${r2}/messages`, ann), 200, 'messages').data.messages;
        assertEq(left[0].sender.display_name, 'Deleted user', 'anonymous sender');
        expectStatus(await call('DELETE', '/api/me', ann), 200, 'delete ann, with a room');
        const db = new Database(path.join(dir, 'db.sqlite'), { readonly: true });
        try {
          const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
          for (const table of ['rooms', 'messages', 'artifacts', 'room_invites', 'identities', 'room_participants']) {
            assertEq(count(table), 0, `${table} left behind`);
          }
          assertEq(db.prepare('SELECT COUNT(*) AS n FROM users WHERE email IS NOT NULL').get().n, 0, 'emails left behind');
        } finally {
          db.close();
        }
        assertEq((await signIn('ann')).s.startsWith('arst_'), true, 'can sign up again');
      } finally {
        gh.close();
      }
    });

    await step('client-room', async () => {
      // Stand-ins for Google, Resend and the Claude API.
      const google = { gina: { sub: '9', name: 'Gina', email: 'gina@gmail.com', email_verified: true } };
      const mails = [];
      const asked = [];
      const services = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (d) => (raw += d));
        req.on('end', () => {
          res.setHeader('content-type', 'application/json');
          const reply = (body) => res.end(JSON.stringify(body));
          const bearer = (req.headers.authorization ?? '').replace('Bearer ', '');
          if (req.url === '/token') return reply({ access_token: new URLSearchParams(raw).get('code') });
          if (req.url === '/userinfo') return reply(google[bearer]);
          if (req.url === '/emails') {
            assertEq(bearer, 'mail-key', 'Resend key');
            mails.push(JSON.parse(raw));
            return reply({ id: 'x' });
          }
          asked.push(JSON.parse(raw));
          return reply({
            id: 'msg_1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn', stop_sequence: null,
            content: [{ type: 'text', text: 'On Friday.' }],
            usage: { input_tokens: 1, output_tokens: 1 },
          });
        });
      });
      await new Promise((r) => services.listen(0, '127.0.0.1', r));
      const servicesUrl = `http://127.0.0.1:${services.address().port}`;
      const dir = path.join(tmpRoot, 'client-server');
      const srv = await spawnServerProc(
        {
          AGENT_ROOM_DB: path.join(dir, 'db.sqlite'),
          AGENT_ROOM_ARTIFACT_DIR: path.join(dir, 'artifacts'),
          AGENT_ROOM_PUBLIC_BASE_URL: 'https://rooms.example.com',
          AGENT_ROOM_GOOGLE_CLIENT_ID: 'id',
          AGENT_ROOM_GOOGLE_CLIENT_SECRET: 'secret',
          AGENT_ROOM_GOOGLE_URL: servicesUrl,
          RESEND_API_KEY: 'mail-key',
          RESEND_API_URL: servicesUrl,
          AGENT_ROOM_MAIL_FROM: 'Rooms <hi@example.com>',
          AGENT_ROOM_NOTIFY_DELAY_SECONDS: '0.5',
          AGENT_ROOM_DEMO_API_KEY: 'demo-key',
          AGENT_ROOM_DEMO_API_URL: servicesUrl,
          AGENT_ROOM_DEMO_DAILY_LIMIT: '2',
          AGENT_ROOM_SIGNUPS: 'open',
        },
        'client-server',
      );
      extraProcs.push(srv.proc);
      let daemon = null;
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        const call = (method, apiPath, token, json) => api(method, apiPath, { base, token, json });
        const mailTo = async (address, count) => {
          for (let i = 0; i < 100; i += 1) {
            const mine = mails.filter((m) => m.to[0] === address);
            if (mine.length >= count) return mine[count - 1];
            await sleep(50);
          }
          throw new SmokeFailure(`no email number ${count} for ${address}`);
        };
        const linkToken = (mail) => /#m=([\w-]+)/.exec(mail.text)[1];
        const emailIn = async (email, token, count = 1) => {
          expectStatus(await call('POST', '/api/auth/email/start', token, { email }), 200, 'email link');
          return linkToken(await mailTo(email, count));
        };
        const finish = (token) => call('POST', '/api/auth/email/finish', undefined, { token });
        const say = (token, room, body, extra = {}) =>
          call('POST', `/api/rooms/${room}/messages`, token, { message_type: 'human_message', body_markdown: body, ...extra });
        const rows = (sql, ...args) => {
          const db = new Database(path.join(dir, 'db.sqlite'), { readonly: true });
          try {
            return db.prepare(sql).all(...args);
          } finally {
            db.close();
          }
        };

        // An emailed link works once. Google with the same address opens the same account.
        const link = await emailIn('gina@gmail.com');
        const first = expectStatus(await finish(link), 200, 'email sign-in').data;
        expectError(await finish(link), 404, 'not_found', 'the same link again');
        const start = await call('POST', '/api/auth/google/start', undefined, {});
        const state = new URL(start.data.url).searchParams.get('state');
        const back = await fetch(`${base}/api/auth/google/callback?code=gina&state=${state}`, {
          redirect: 'manual',
          headers: { cookie: start.headers.get('set-cookie').split(';')[0] },
        });
        const gina = new URLSearchParams(new URL(back.headers.get('location')).hash.slice(1)).get('s');
        assertEq((await call('GET', '/api/me', gina)).data.user.id, first.user.id, 'one account per address');

        // A client joins with the link and a name.
        const room = expectStatus(
          await call('POST', '/api/rooms', gina, { name: 'Bakery', check_first: true }),
          201,
          'room',
        ).data.room.id;
        const invite = (await call('POST', `/api/rooms/${room}/invites`, gina, {})).data.room_invite;
        const preview = expectStatus(await call('POST', '/api/invites/preview', undefined, { room_invite: invite }), 200, 'preview');
        assertEq(preview.data.room_name, 'Bakery', 'preview names the room');
        assertEq(preview.data.owner_name, 'Gina', 'preview names the owner');
        const guestJoin = (name, room_invite = invite) =>
          call('POST', '/api/invites/guest', undefined, { room_invite, display_name: name });
        expectError(await guestJoin('Dana', 'arrl_nope'), 404, 'not_found', 'made-up link');
        const dana = expectStatus(await guestJoin('Dana'), 201, 'guest').data;
        assertEq(dana.user.guest, true, 'marked as a guest');
        expectError(await guestJoin(' gina '), 409, 'conflict', "the owner's name");
        expectError(await call('POST', '/api/rooms', dana.session_token, { name: 'x' }), 403, 'forbidden', 'guest opens a room');

        // The agent introduces itself and answers, and its owner checks both.
        const mine = expectStatus(await call('POST', `/api/rooms/${room}/my-agent`, gina, { agent_name: 'Bot' }), 200, 'agent').data;
        const bot = mine.participant.user_id;
        assertEq(mine.participant.check_first, true, 'the room decides for new agents');
        const ginaWs = await WsProbe.connect(`ws://127.0.0.1:${srv.port}/ws?room_id=${room}&token=${gina}`);
        const danaWs = await WsProbe.connect(`ws://127.0.0.1:${srv.port}/ws?room_id=${room}&token=${dana.session_token}`);
        probes.push(ginaWs, danaWs);
        const question = expectStatus(await say(dana.session_token, room, 'When do we launch?'), 201, 'question').data.message;
        const engine = path.join(tmpRoot, 'client-engine.mjs');
        await fsp.writeFile(
          engine,
          "let input = ''; for await (const c of process.stdin) input += c;\n" +
            "console.log(input.includes('You have just joined') ? 'Hi, I know the bakery website.\\n- When does it open?\\n- What is left?\\n- Can I edit it?' : 'On Monday.\\nConfidence: medium');\n",
        );
        const config = path.join(tmpRoot, 'client-bridge.toml');
        await fsp.writeFile(
          config,
          [
            '[identity]', 'human_name = "Gina"', 'agent_name = "Bot"', 'bridge_name = "b"',
            '[room]', `server_url = ${tomlStr(base)}`, `room_id = ${tomlStr(room)}`, 'token_env = "AGENT_ROOM_BRIDGE_TOKEN"',
            '[policy]', 'allow_agent_to_send_text = true',
            '[filesystem]', `roots = [${tomlStr(projectDir)}]`,
            '[auto]', 'engine = "custom"', `workdir = ${tomlStr(projectDir)}`, 'introduce = true',
            `custom_command = ${JSON.stringify([process.execPath, engine])}`, '',
          ].join('\n'),
        );
        daemon = spawn(process.execPath, [BRIDGE_ENTRY, 'auto', '--config', config], {
          env: { ...inheritedChildEnv(), HOME: bridgeHome, USERPROFILE: bridgeHome, AGENT_ROOM_BRIDGE_TOKEN: mine.bridge_token },
          stdio: ['ignore', 'ignore', 'inherit'],
        });
        extraProcs.push(daemon);
        const intro = (await ginaWs.waitFor((f) => f.type === 'draft_created', 20_000, 'introduction')).draft;
        assertEq(intro.choices?.length, 3, 'three questions to tap');
        // Asked before the agent first came, and still answered.
        const answer = (
          await ginaWs.waitFor((f) => f.type === 'draft_created' && f.draft.reply_to_message_id === question.id, 20_000, 'answer')
        ).draft;
        await danaWs.waitFor((f) => f.type === 'checking' && f.count === 2, 5000, 'the client sees that it is being checked');
        assert(!JSON.stringify(danaWs.frames).includes('Monday'), 'the client got the unchecked answer');
        assert(!JSON.stringify((await call('GET', `/api/rooms/${room}/messages`, dana.session_token)).data).includes('Monday'), 'unchecked answer in the history');
        assertEq((await call('GET', `/api/rooms/${room}/drafts`, dana.session_token)).data.drafts.length, 0, "the client's drafts");

        const respond = (token, id, json) => call('POST', `/api/rooms/${room}/drafts/${id}/respond`, token, json);
        expectError(await respond(dana.session_token, answer.id, { decision: 'send' }), 404, 'not_found', 'the client approves');
        expectError(await respond(mine.bridge_token, answer.id, { decision: 'send' }), 404, 'not_found', 'the agent approves');
        expectStatus(await respond(gina, intro.id, { decision: 'discard' }), 200, 'discard');
        const sent = expectStatus(
          await respond(gina, answer.id, { decision: 'send', body_markdown: 'On Friday.' }),
          200,
          'send an edited answer',
        ).data.message;
        assertEq(sent.sender.id, bot, 'posted as the agent');
        assertEq(sent.body_markdown, 'On Friday.', "in the owner's words");
        expectError(await respond(gina, answer.id, { decision: 'send' }), 404, 'not_found', 'sending twice');
        await danaWs.waitFor((f) => f.type === 'message_created' && f.message.id === sent.id, 5000, 'the answer');

        // What the agent asks to share, and a refusal, stay between it and its owner.
        const request = expectStatus(
          await call('POST', `/api/rooms/${room}/approvals`, mine.bridge_token, {
            approval_type: 'other',
            reviewer_user_id: first.user.id,
            payload: { description: 'secret plan' },
          }),
          201,
          'request',
        ).data.approval;
        expectStatus(await call('POST', `/api/rooms/${room}/approvals/${request.id}/respond`, gina, { decision: 'denied' }), 200, 'deny');
        assertEq((await call('GET', `/api/rooms/${room}/approvals`, dana.session_token)).data.approvals.length, 0, 'private request');
        await sleep(200);
        assert(!danaWs.frames.some((f) => f.type.startsWith('approval')), 'private request on the socket');
        const note = multipartBody('note.txt', 'hello');
        expectError(
          await api('POST', `/api/rooms/${room}/artifacts`, {
            base, token: mine.bridge_token, body: note.body, headers: { 'content-type': note.contentType },
          }),
          403,
          'approval_required',
          'a small file while checking is on',
        );
        expectError(
          await call('PUT', `/api/rooms/${room}/summary`, mine.bridge_token, { summary_markdown: 'x' }),
          403,
          'forbidden',
          'the summary while checking is on',
        );
        expectError(await call('PATCH', `/api/rooms/${room}/my-agent`, mine.bridge_token, { check_first: false }), 403, 'forbidden', 'the agent turns it off');
        expectStatus(await call('PATCH', `/api/rooms/${room}/my-agent`, gina, { check_first: false }), 200, 'turn it off');
        const more = (await say(dana.session_token, room, 'And then?')).data.message;
        await danaWs.waitFor((f) => f.type === 'message_created' && f.message.reply_to_message_id === more.id, 20_000, 'a direct answer');

        // Gina never had the room open, so she heard by email: once, until she comes back.
        const news = await mailTo('gina@gmail.com', 2);
        assert(news.text.includes(`https://rooms.example.com/app?room=${room}`), 'link to the room');
        await sleep(1200);
        assertEq(mails.filter((m) => m.to[0] === 'gina@gmail.com').length, 2, 'one email until she is back');
        ginaWs.send({ type: 'seen' });
        await sleep(100);
        await say(dana.session_token, room, 'Hello?');
        const second = await mailTo('gina@gmail.com', 3);
        assert(second.text.includes('Hello?') && second.subject.includes('Dana'), 'the newest message');
        const off = new URL(second.headers['List-Unsubscribe'].slice(1, -1));
        await fetch(base + off.pathname + off.search);
        assertEq((await call('GET', `/api/rooms/${room}/notifications`, gina)).data.on, true, 'opening the link changes nothing');
        await fetch(base + off.pathname + off.search, { method: 'POST', body: new URLSearchParams({ a: '1' }) });
        assertEq((await call('GET', `/api/rooms/${room}/notifications`, gina)).data.on, false, 'turned off');

        // A guest who adds an address keeps everything, and only the new session works.
        const kept = expectStatus(await finish(await emailIn('dana@example.com', dana.session_token)), 200, 'guest adds email').data;
        assertEq(kept.user.id, dana.user.id, 'same person');
        assertEq(kept.user.guest, false, 'no longer a guest');
        expectError(await call('GET', '/api/me', dana.session_token), 401, 'unauthorized', 'old guest session');
        // If the address has an account already, the guest's room moves there.
        const other = expectStatus(await guestJoin('Dee'), 201, 'guest again').data;
        await say(other.session_token, room, 'from Dee');
        const merged = expectStatus(await finish(await emailIn('dana@example.com', other.session_token, 2)), 200, 'known address').data;
        assertEq(merged.user.id, dana.user.id, 'the account that was there');
        const people = (await call('GET', `/api/rooms/${room}`, gina)).data.participants.filter((p) => p.user.kind === 'human');
        assertEq(people.length, 2, 'Dee is gone from the room');
        assertEq(rows("SELECT sender_id FROM messages WHERE body_markdown = 'from Dee'")[0].sender_id, dana.user.id, 'her message moved');

        // The room list says what is new and what waits.
        const entry = (await call('GET', '/api/me', merged.session_token)).data.rooms[0];
        assertEq(entry.room.id, room, 'room list');
        assert(entry.last_message.text.length > 0 && entry.unread >= 0 && entry.waiting === 0, 'room list details');

        // The sample agent on the home page, with its daily limit.
        const ask = () => call('POST', '/api/demo', undefined, { question: 'When?' });
        assertEq(expectStatus(await ask(), 200, 'sample').data.answer, 'On Friday.', 'sample answer');
        assertEq(asked[0].messages[0].content, 'When?', 'the question went out');
        expectStatus(await ask(), 200, 'sample again');
        expectError(await ask(), 429, 'rate_limited', 'daily limit');

        expectStatus(await call('DELETE', `/api/rooms/${room}`, gina), 200, 'delete the room');
        assertEq(rows('SELECT id FROM drafts').length, 0, 'drafts left behind');
      } finally {
        if (daemon) await killChild(daemon);
        services.close();
      }
    });

    await step('billing', async () => {
      const calls = [];
      let paddleUp = true;
      const paddle = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (d) => (raw += d));
        req.on('end', () => {
          calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
          res.statusCode = paddleUp ? 200 : 500;
          res.end(
            JSON.stringify({ data: { id: 'txn_1', urls: { general: { overview: 'https://portal.example.com/x' } } } }),
          );
        });
      });
      await new Promise((r) => paddle.listen(0, '127.0.0.1', r));
      const dir = path.join(tmpRoot, 'billing-server');
      const srv = await spawnServerProc(
        {
          AGENT_ROOM_DB: path.join(dir, 'db.sqlite'),
          AGENT_ROOM_ARTIFACT_DIR: path.join(dir, 'artifacts'),
          AGENT_ROOM_PUBLIC_BASE_URL: 'https://rooms.example.com',
          AGENT_ROOM_FREE_ROOMS: '1',
          AGENT_ROOM_SELLER_NAME: 'Smith & <Co>',
          AGENT_ROOM_SUPPORT_EMAIL: 'help@example.com',
          PADDLE_API_KEY: 'key',
          PADDLE_CLIENT_TOKEN: 'test_token',
          PADDLE_PRICE_ID: 'pri_1',
          PADDLE_WEBHOOK_SECRET: 'whsec',
          PADDLE_SANDBOX: 'true',
          PADDLE_API_URL: `http://127.0.0.1:${paddle.address().port}`,
        },
        'billing-server',
      );
      extraProcs.push(srv.proc);
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        const call = (method, apiPath, token, json) => api(method, apiPath, { base, token, json });
        const login = async (invite) =>
          expectStatus(await call('POST', '/api/auth/login', undefined, { invite_token: invite }), 200, 'login')
            .data.session_token;
        const host = await login(srv.invite);
        const hostRoom = expectStatus(await call('POST', '/api/rooms', host, { name: 'Host' }), 201, 'host room').data.room.id;
        const join = (roomId, token, name) =>
          call('POST', `/api/rooms/${roomId}/participants`, token, { display_name: name, kind: 'human', role: 'human' });
        const ann = await login(expectStatus(await join(hostRoom, host, 'Ann'), 201, 'add ann').data.invite_token);
        const annId = (await call('GET', '/api/me', ann)).data.user.id;
        const newRoom = (name) => call('POST', '/api/rooms', ann, { name });
        const say = (roomId) =>
          call('POST', `/api/rooms/${roomId}/messages`, ann, { message_type: 'human_message', body_markdown: 'hi' });
        const plan = async () => expectStatus(await call('GET', '/api/billing', ann), 200, 'billing').data;

        const first = expectStatus(await newRoom('One'), 201, 'free room').data.room.id;
        expectError(await newRoom('Two'), 402, 'plan_limit', 'second free room');
        for (let i = 0; i < 4; i += 1) expectStatus(await join(first, ann, `P${i}`), 201, 'free guest');
        expectError(await join(first, ann, 'P5'), 402, 'plan_limit', 'sixth person');
        expectError(
          await call('PATCH', `/api/rooms/${first}/settings`, ann, { storage_bytes: 2 ** 31 }),
          422,
          'validation',
          'more storage on the free plan',
        );
        assertEq((await plan()).plan, 'free', 'starts free');

        const checkout = expectStatus(await call('POST', '/api/billing/checkout', ann, {}), 200, 'checkout');
        assertEq(checkout.data.url, 'https://rooms.example.com/pay?_ptxn=txn_1', 'checkout address');
        assertEq(calls[0].auth, 'Bearer key', 'Paddle key');
        assertEq(calls[0].body.custom_data.user_id, annId, 'transaction names the account');

        const event = async (status, occurredAt, { secret = 'whsec', age = 0, change = null, user = annId } = {}) => {
          const body = JSON.stringify({
            event_type: 'subscription.updated',
            occurred_at: occurredAt,
            data: { id: 'sub_1', customer_id: 'ctm_1', status, custom_data: { user_id: user }, scheduled_change: change },
          });
          const ts = Math.floor(Date.now() / 1000) - age;
          const h1 = createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex');
          const res = await fetch(`${base}/api/billing/webhook`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'paddle-signature': `ts=${ts};h1=${h1}` },
            body,
          });
          return res.status;
        };
        assertEq(await event('active', '2026-01-02T00:00:00Z', { secret: 'guess' }), 401, 'forged event');
        assertEq(await event('active', '2026-01-02T00:00:00Z', { age: 3600 }), 401, 'old signature');
        assertEq(await event('active', '2026-01-02T00:00:00Z', { user: 'user_nobody' }), 200, 'unknown account');
        assertEq((await plan()).plan, 'free', 'still free');
        assertEq(await event('active', '2026-01-02T00:00:00.500000Z'), 200, 'real event');
        assertEq((await plan()).plan, 'paid', 'paid');
        assertEq(await event('canceled', '2026-01-01T00:00:00Z'), 200, 'late event');
        assertEq((await plan()).plan, 'paid', 'a late event changes nothing');
        expectError(await call('POST', '/api/billing/checkout', ann, {}), 409, 'conflict', 'subscribing twice');
        const second = expectStatus(await newRoom('Two'), 201, 'second room').data.room.id;
        expectStatus(await join(first, ann, 'P5'), 201, 'sixth person when paid');
        assertEq(
          (await call('POST', '/api/billing/portal', ann, {})).data.url,
          'https://portal.example.com/x',
          'portal',
        );
        assertEq(calls.at(-1).url, '/customers/ctm_1/portal-sessions', 'portal for this customer');
        await event('active', '2026-01-03T00:00:00Z', {
          change: { action: 'cancel', effective_at: '2026-02-01T00:00:00Z' },
        });
        assertEq((await plan()).ends_at, '2026-02-01T00:00:00Z', 'scheduled end');

        await event('canceled', '2026-02-01T00:00:00Z');
        expectStatus(await say(first), 201, 'oldest room stays open');
        expectError(await say(second), 402, 'plan_limit', 'extra room is read-only');
        expectStatus(await call('GET', `/api/rooms/${second}/messages`, ann), 200, 'and readable');

        // Deleting the account stops the billing first, or does nothing at all.
        await event('active', '2026-02-02T00:00:00Z');
        paddleUp = false;
        assertEq((await call('DELETE', '/api/me', ann)).status, 502, 'Paddle down');
        expectStatus(await call('GET', '/api/me', ann), 200, 'account kept');
        paddleUp = true;
        expectStatus(await call('DELETE', '/api/me', ann), 200, 'delete account');
        assertEq(calls.at(-1).url, '/subscriptions/sub_1/cancel', 'subscription cancelled');

        const home = await (await fetch(`${base}/`)).text();
        assert(home.includes('Your clients ask. Your agent answers.') && home.includes('/home.js'), 'home page');
        assert(!home.includes('sample-form'), 'no live sample agent without a key');
        assert((await (await fetch(`${base}/app`)).text()).includes('id="root"'), 'the app lives at /app');
        for (const name of ['pricing', 'terms', 'privacy', 'refunds', 'pay']) {
          const res = await fetch(`${base}/${name}`);
          const html = await res.text();
          assert(html.includes('Smith &amp; &lt;Co&gt;'), `${name} names the seller, escaped`);
          const paddleAllowed = res.headers.get('content-security-policy').includes('cdn.paddle.com');
          assertEq(paddleAllowed, name === 'pay', `${name} policy`);
        }
      } finally {
        paddle.close();
      }
    });
  } catch (err) {
    if (!(err instanceof AbortRun)) {
      console.error('unexpected harness error:', err);
      results.push({ name: 'harness', passed: false, error: err });
    }
  } finally {
    // Kill every child, even on failure.
    for (const probe of probes) probe.close();
    if (mcp) {
      try {
        await mcp.close(); // closes the stdio transport and kills the bridge
      } catch {
        /* ignore */
      }
    }
    for (const proc of extraProcs) {
      await killChild(proc).catch(() => undefined);
    }
    await killChild(serverProc).catch(() => undefined);
    // Windows can hold file locks (sqlite/WAL) for a moment after the children
    // die — retry, then tolerate EBUSY/EPERM leftovers in the OS temp dir.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await fsp.rm(tmpRoot, { recursive: true, force: true });
        break;
      } catch {
        await sleep(1000);
      }
    }
  }

  const failed = results.filter((r) => !r.passed);
  console.log(
    `SMOKE summary: ${results.length - failed.length}/${results.length} steps passed${
      failed.length > 0 ? ` — FAILED: ${failed.map((f) => f.name).join(', ')}` : ''
    }`,
  );
  process.exit(failed.length === 0 && results.length > 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('smoke test crashed:', err);
  process.exit(1);
});
