/**
 * nchat — interactive terminal REPL for talking to your NanoClaw agent.
 *
 * Usage:
 *   pnpm run repl          (from the project root)
 *   nchat                  (if ~/.local/bin/nchat is symlinked/wrapped)
 *
 * Keeps one live connection to the CLI channel (data/cli.sock): type a
 * message, press Enter, the agent's reply prints as it arrives. Ctrl-D or
 * Ctrl-C to quit.
 *
 * Notes:
 * - The wire format is one JSON object per line; each line you send is one
 *   message to the agent (no multi-line input).
 * - The CLI channel is single-client by design: opening a second REPL
 *   supersedes the first (it gets '[superseded by a newer client]' and exits).
 * - While a REPL is connected, proactive agent messages (scheduled tasks,
 *   approvals) print here instead of being dropped for want of a client.
 */
import net from 'net';
import path from 'node:path';
import readline from 'node:readline';

import { DATA_DIR } from '../src/config.js';

const socketPath = path.join(DATA_DIR, 'cli.sock');

const socket = net.connect(socketPath);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

let closing = false;

function quit(code = 0): never {
  if (closing) return;
  closing = true;
  rl.close();
  socket.end();
  process.exit(code);
}

socket.on('connect', () => {
  process.stderr.write('connected — type a message, Enter to send, Ctrl-D to quit\n');
  rl.prompt();
});

rl.on('line', (line) => {
  const text = line.trim();
  if (text) socket.write(JSON.stringify({ text }) + '\n');
  rl.prompt();
});

// Ctrl-D on stdin (and the programmatic close in quit()) lands here.
rl.on('close', () => quit(0));
process.on('SIGINT', () => quit(0));

let buffer = '';
socket.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx: number;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (typeof msg.text === 'string') {
        if (msg.text.includes('[superseded by a newer client]')) {
          process.stderr.write('superseded by a newer client — exiting\n');
          quit(0);
        }
        process.stdout.write(msg.text + '\n');
        rl.prompt(); // redraw the prompt after async output
      }
    } catch {
      // Ignore non-JSON lines — forward compatibility.
    }
  }
});

socket.on('error', (err) => {
  if (closing) return;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ECONNREFUSED') {
    process.stderr.write(`NanoClaw daemon not reachable at ${socketPath} — is the service running?\n`);
  } else {
    process.stderr.write(`CLI socket error: ${String(err)}\n`);
  }
  quit(code === 'ENOENT' || code === 'ECONNREFUSED' ? 2 : 1);
});

socket.on('close', () => {
  if (!closing) {
    process.stderr.write('connection closed by daemon\n');
    quit(3);
  }
  process.exit(closing ? 0 : 3);
});
