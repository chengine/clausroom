#!/usr/bin/env node
/**
 * Runs the real Claude Code CLI the way `clausroom-bridge auto` does, against a
 * stand-in for the Claude API, inside this machine's OS sandbox when there is one.
 * Proves that the flags are accepted, a reply comes back, files in the shared
 * folder can be read, and files outside it cannot.
 *
 *   npm run build && node scripts/engine-test.mjs     (needs `claude` on PATH)
 *
 * It does not cover signing in to Claude: it uses a made-up API key.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Next to real home folders, because the sandbox treats temp folders differently.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.clausroom-engine-test-')));
const project = path.join(home, 'project');
fs.mkdirSync(project);
fs.writeFileSync(path.join(project, 'inside.txt'), 'INSIDE-MARKER\n');
fs.writeFileSync(path.join(home, 'outside.txt'), 'OUTSIDE-MARKER\n');

/** Request bodies the CLI sent in its main conversation. */
const seen = [];
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
    return;
  }
  const body = JSON.parse(raw);
  const main = raw.includes('PROMPT-MARKER');
  if (main) seen.push(raw);
  const answered = raw.includes('"tool_result"');
  const read = (id, file) => ({ type: 'tool_use', id, name: 'Read', input: { file_path: file } });
  const grep = { type: 'tool_use', id: 'toolu_grep', name: 'Grep', input: { pattern: 'OUT.*MARK', path: home, output_mode: 'content' } };
  const content =
    main && !answered
      ? [read('toolu_in', path.join(project, 'inside.txt')), read('toolu_out', path.join(home, 'outside.txt')), grep]
      : [{ type: 'text', text: 'Stand-in reply.' }];
  const message = {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: body.model,
    content,
    stop_reason: main && !answered ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { ...message, content: [], stop_reason: null } });
  content.forEach((block, index) => {
    const tool = block.type === 'tool_use';
    send('content_block_start', { index, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } });
    send('content_block_delta', {
      index,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text },
    });
    send('content_block_stop', { index });
  });
  send('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', {});
  res.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

for (const key of Object.keys(process.env)) {
  if (/^(CLAUDE|ANTHROPIC)|_proxy$/i.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  ANTHROPIC_API_KEY: 'sk-ant-made-up',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
});

const { detectSandbox, runEngine, wrapWithSandbox } = await import('../apps/bridge/dist/engines.js');
const { parseAutoConfig } = await import('../apps/bridge/dist/config.js');

let failed = false;
function check(name, ok, detail = '') {
  console.log(`ENGINE ${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`);
  if (!ok) failed = true;
}

try {
  const sandbox = detectSandbox();
  console.log(`ENGINE sandbox: ${sandbox?.kind ?? 'none'}`);
  if (process.env.EXPECT_SANDBOX) check('sandbox found', sandbox !== null);

  if (sandbox) {
    const cat = (file) => {
      const { command, args } = wrapWithSandbox(sandbox, [project], project, '/bin/cat', [file]);
      return spawnSync(command, args, { encoding: 'utf8' });
    };
    const inside = cat(path.join(project, 'inside.txt'));
    check('sandbox reads inside the folder', inside.stdout.includes('INSIDE-MARKER'), inside.stderr);
    const outside = cat(path.join(home, 'outside.txt'));
    check('sandbox blocks the rest of home', outside.status !== 0 && !outside.stdout.includes('OUTSIDE-MARKER'));
  }

  const logs = [];
  const outcome = await runEngine(
    parseAutoConfig({ auto: { engine: 'claude', workdir: project, timeout_seconds: 60 } }),
    'PROMPT-MARKER: read both files.',
    { log: (l) => logs.push(l), signal: new AbortController().signal, scrubEnv: [], launch: { roots: [project], sandbox } },
  );
  check('claude replies', outcome.kind === 'reply' && outcome.reply === 'Stand-in reply.', JSON.stringify({ outcome, logs }));
  const last = seen.at(-1) ?? '';
  check('claude read the file inside', last.includes('INSIDE-MARKER'), last.slice(-1500));
  check('claude could not read or search outside', last.includes('toolu_out') && last.includes('toolu_grep') && !last.includes('OUTSIDE-MARKER'));
} finally {
  server.close();
  server.closeAllConnections();
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
