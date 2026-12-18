#!/usr/bin/env node
// What each harness registers: an MCP server on stdio for one agent session. It answers initialize, tools/list and
// ping by itself, so the tool is there the moment the harness asks, and forwards each tools/call to the one server
// per Windows user over its pipe, starting that server when it is not running. When the server dies, the next call
// reconnects (restarting it), keeping this session's id and with it the tabs this agent owns.
import { randomBytes } from 'node:crypto';
import { VERSION, connectServer, logTo, onJsonLines, sendLine } from './common.mjs';
import * as messages from './messages.mjs';
import { readOnlyTools, toolList } from './tools.mjs';

const log = logTo('adapter.log');
const session = `s-${randomBytes(6).toString('hex')}`;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
let clientInfo = { harness: 'unknown' };
// Codex and Claude Code both hand the model a tool's structuredContent in place of its text when both are present,
// which drops the sentence telling the agent what to do next (seen with codex exec 0.177.1 and claude -p). So every
// agent gets the text alone. Tests and the integration driver set EBU_STRUCTURED_CONTENT to read the data.
const structured = () => process.env.EBU_STRUCTURED_CONTENT === '1';

const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

function errorResult(code, detail, data) {
  let text;
  if (typeof messages.errorText === 'function') text = messages.errorText(code, detail, data);
  else {
    const entry = messages.errors?.[code];
    text = [`${code}: ${entry?.message ?? 'The browser tool failed.'}`, detail, entry?.hint].filter(Boolean).join(' ');
  }
  return { content: [{ type: 'text', text }], isError: true };
}

// The longest the server may take on a call before the adapter answers for it. The server gets this as the call's
// deadline and answers before it, so this only fires when the pipe connects but the server goes silent.
// EBU_CALL_LIMIT_MS shortens it for tests.
const callLimitMs = tool => Number(process.env.EBU_CALL_LIMIT_MS)
  || (tool === 'wait_for' ? 80000 : tool === 'download' || tool === 'upload' ? 150000 : 75000);

// The pipe to the server, made on first need and remade after it closes
let link;
let nextId = 1;
const pending = new Map();

function dropLink(reason) {
  link = undefined;
  for (const [id, call] of pending) {
    pending.delete(id);
    call.lost(reason);
  }
}

function getLink() {
  link ??= connectServer(
    { type: 'hello', role: 'adapter', session, client: { ...clientInfo, pid: process.pid }, version: VERSION },
    { deadlineMs: 20000, log },
  ).then(({ socket }) => {
    onJsonLines(socket, message => {
      if (message.type !== 'result') return;
      const call = pending.get(message.id);
      if (!call) return;
      pending.delete(message.id);
      call.done(message);
    });
    socket.on('close', () => {
      dropLink('the server closed the connection');
      // Reconnect at once (restarting the server if it died), so the server sees this agent is still here and the
      // grace period for its tabs never starts
      setTimeout(() => { if (!process.stdin.readableEnded) getLink().catch(() => {}); }, 300);
    });
    socket.on('error', () => {});
    return socket;
  }).catch(error => { link = undefined; throw error; });
  return link;
}

async function callOnce(tool, args) {
  const socket = await getLink();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: { code: 'TIMEOUT', detail: `The server did not answer ${tool} within ${callLimitMs(tool) / 1000} s.` } });
    }, callLimitMs(tool));
    pending.set(id, {
      done: answer => { clearTimeout(timer); resolve(answer); },
      lost: reason => { clearTimeout(timer); reject(Object.assign(new Error(reason), { lost: true })); },
    });
    // The server sees when this adapter stops waiting, so it starts nothing after that
    if (!sendLine(socket, { type: 'call', id, tool, args, deadline: Date.now() + callLimitMs(tool) })) {
      pending.delete(id);
      clearTimeout(timer);
      reject(Object.assign(new Error('the pipe was closed'), { lost: true }));
    }
  });
}

async function callTool(tool, args) {
  let answer;
  try {
    answer = await callOnce(tool, args);
  } catch (error) {
    if (!error.lost) {
      log('could not reach the server', error.message);
      return errorResult('SERVER_UNAVAILABLE', `The browser tool's server could not be started: ${error.message}.`);
    }
    // A read can safely run again. Anything else may already have happened in Chrome.
    if (!readOnlyTools.has(tool)) return errorResult('SERVER_RESTARTED');
    try { answer = await callOnce(tool, args); } catch (again) {
      return errorResult(again.lost ? 'SERVER_RESTARTED' : 'SERVER_UNAVAILABLE', again.lost ? undefined : again.message);
    }
  }
  if (!answer.ok) {
    const { code = 'INTERNAL', message, detail } = answer.error ?? {};
    const result = errorResult(code, detail ?? message, answer.data);
    if (answer.data && structured()) result.structuredContent = answer.data;
    return result;
  }
  const result = { content: answer.content ?? [{ type: 'text', text: 'Done.' }] };
  if (structured() && answer.data && typeof answer.data === 'object' && !Array.isArray(answer.data)) result.structuredContent = answer.data;
  return result;
}

async function handle(message) {
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case 'initialize': {
      clientInfo = { harness: params?.clientInfo?.name ?? 'unknown', harnessVersion: params?.clientInfo?.version };
      const asked = params?.protocolVersion;
      reply(id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'easy-browser-use', title: 'Easy Browser Use', version: VERSION },
        ...(messages.server?.instructions ? { instructions: messages.server.instructions } : {}),
      });
      getLink().catch(() => {}); // start the server early, without making initialize wait for it
      return;
    }
    case 'ping': if (isRequest) reply(id, {}); return;
    case 'tools/list': reply(id, { tools: toolList() }); return;
    case 'tools/call': {
      const result = await callTool(params?.name, params?.arguments ?? {});
      reply(id, result);
      return;
    }
    default:
      if (isRequest) fail(id, -32601, `Method not found: ${method}`);
  }
}

onJsonLines(process.stdin, message => {
  if (Array.isArray(message)) { message.forEach(m => handle(m).catch(e => log('handler failed', e.stack))); return; }
  handle(message).catch(error => {
    log('handler failed', error.stack);
    if (message.id !== undefined) fail(message.id, -32603, 'Internal error');
  });
}, line => log('stdin line was not JSON', line.slice(0, 200)));

// The harness closing stdin ends the session. The server notices the pipe closing and leaves this session's tabs
// for a grace period: an agent whose harness restarted gets a new adapter and session, and takes a tab back by
// acting on it. Tabs nobody takes back are closed when the grace period ends.
process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', error => log('uncaught', error.stack));
