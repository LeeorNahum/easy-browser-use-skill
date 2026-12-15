#!/usr/bin/env node
// The native messaging host Chrome starts when the extension connects. It relays Chrome's frames (a 4-byte
// little-endian length, then JSON) to and from the server's pipe as JSON lines, and starts the server when it is not
// running. When the server restarts, it reconnects and replays the extension's last hello, so the extension never
// notices. It exits when Chrome closes the port.
import { VERSION, connectServer, logTo, onJsonLines, sendLine, sleep } from './common.mjs';

const log = logTo('host.log');
const MAX_TO_CHROME = 1024 * 1024;
let link; // the pipe socket once connected
let lastHello;
const toServer = []; // frames from Chrome waiting for the pipe
let connecting = false;

function writeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_TO_CHROME) {
    log('dropped a message over 1 MB for Chrome', message.type, message.op ?? message.id);
    const error = { code: 'INTERNAL', message: 'The message was over the 1 MB Chrome takes from a native host.' };
    // A request from the server fails back to the server, which is waiting on it. A response the extension is
    // waiting on fails toward Chrome.
    if (message.type === 'request' && link) sendLine(link, { type: 'response', id: message.id, ok: false, error });
    if (message.type === 'response') writeFrame({ type: 'response', id: message.id, ok: false, error });
    return;
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

async function connect() {
  if (connecting) return;
  connecting = true;
  for (let attempt = 0; ; attempt++) {
    try {
      const { socket } = await connectServer({ type: 'hello', role: 'host', version: VERSION }, { deadlineMs: 20000, log });
      link = socket;
      onJsonLines(socket, writeFrame, line => log('pipe line was not JSON', line.slice(0, 200)));
      socket.on('error', () => {});
      socket.on('close', () => {
        log('the server closed the pipe, reconnecting');
        link = undefined;
        connect();
      });
      // After a server restart the extension's hello is replayed. On the first connect it is still in the queue below.
      if (lastHello && !toServer.includes(lastHello)) sendLine(socket, lastHello);
      while (toServer.length) sendLine(socket, toServer.shift());
      log('connected to the server');
      break;
    } catch (error) {
      log('could not reach the server', error.message);
      await sleep(Math.min(1000 * 2 ** attempt, 10000));
    }
  }
  connecting = false;
}

// Chrome's frames on stdin
let buffer = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const length = buffer.readUInt32LE(0);
    if (buffer.length < 4 + length) break;
    const body = buffer.subarray(4, 4 + length).toString('utf8');
    buffer = buffer.subarray(4 + length);
    let message;
    try { message = JSON.parse(body); } catch { log('a frame from Chrome was not JSON'); continue; }
    if (message.type === 'hello') lastHello = message;
    if (link) sendLine(link, message); else toServer.push(message);
  }
});
process.stdin.on('end', () => { log('Chrome closed the port'); process.exit(0); });
process.on('uncaughtException', error => log('uncaught', error.stack));

log('started by Chrome', process.argv.slice(2).join(' '));
connect();
