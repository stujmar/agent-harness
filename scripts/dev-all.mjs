// Runs the web app (`pnpm run dev` at the root) and the harness (`pnpm start --verbose`
// in ./harness) in parallel. Output is prefixed per task, and stopping either one
// (Ctrl-C, or one exiting) stops both.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tasks = [
  { name: 'web', cwd: root, args: ['run', 'dev'], stdin: 'inherit' },
  { name: 'harness', cwd: path.join(root, 'harness'), args: ['start', '--verbose'], stdin: 'ignore' },
];

function prefixLines(stream, name) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) process.stdout.write(`[${name}] ${line}\n`);
  });
  stream.on('end', () => {
    if (pending) process.stdout.write(`[${name}] ${pending}\n`);
  });
}

// detached: each pnpm gets its own process group, so stopping it also stops the node/vite
// grandchildren it started (pnpm does not forward signals to them).
const children = tasks.map(task => {
  const child = spawn('pnpm', task.args, {
    cwd: task.cwd,
    detached: true,
    stdio: [task.stdin, 'pipe', 'pipe'],
    env: process.env,
  });
  prefixLines(child.stdout, task.name);
  prefixLines(child.stderr, task.name);
  return child;
});

function stopAll(signal) {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    }
  }
}

process.on('SIGINT', () => stopAll('SIGINT'));
process.on('SIGTERM', () => stopAll('SIGTERM'));

let remaining = children.length;
let exitCode = 0;

children.forEach((child, i) => {
  const { name } = tasks[i];
  child.on('error', err => {
    process.stdout.write(`[${name}] failed to start: ${err.message}\n`);
    exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    process.stdout.write(`[${name}] exited (${signal ?? `code ${code}`})\n`);
    if (code && exitCode === 0) exitCode = code;
    remaining -= 1;
    if (remaining === 0) process.exit(exitCode);
    stopAll('SIGTERM');
  });
});
