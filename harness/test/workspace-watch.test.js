import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { classifyChanges, MAX_CHANGED_PATHS, watchWorkspace } from '../workspace-watch.js';

let root;
let watcher;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-watch-')));
});
afterEach(async () => {
  watcher?.close();
  watcher = undefined;
  await fs.rm(root, { recursive: true, force: true });
});

async function waitFor(check, ms = 4000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error('timed out waiting for a change event');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('classifies plan and chat changes so each view refetches only what it shows', () => {
  assert.deepEqual(classifyChanges(['planning/plan.md']), { plan: true, chat: false });
  assert.deepEqual(classifyChanges(['planning/tickets/TASK-1.md']), { plan: true, chat: false });
  assert.deepEqual(classifyChanges(['.local-agent-chat-2.jsonl']), { plan: false, chat: true });
  assert.deepEqual(classifyChanges(['src/app.js']), { plan: false, chat: false });
  assert.deepEqual(classifyChanges(['planning-notes.txt']), { plan: false, chat: false });
});

test('reports a written file once, after a quiet period, with a root-relative path', async () => {
  const batches = [];
  watcher = watchWorkspace(root, (batch) => batches.push(batch), { debounceMs: 40 });
  await fs.mkdir(path.join(root, 'planning'));
  await fs.writeFile(path.join(root, 'planning', 'plan.md'), '# Plan');
  await waitFor(() => batches.some((batch) => batch.paths.includes('planning/plan.md')));
  assert.equal(batches.every((batch) => batch.all === false), true);
});

test('ignores dependency installs and git internals so they cannot flood the page', async () => {
  const batches = [];
  watcher = watchWorkspace(root, (batch) => batches.push(batch), { debounceMs: 40 });
  await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'x');
  await fs.mkdir(path.join(root, '.git'));
  await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref');
  await fs.writeFile(path.join(root, 'visible.txt'), 'hi');
  await waitFor(() => batches.some((batch) => batch.paths.includes('visible.txt')));
  const seen = batches.flatMap((batch) => batch.paths);
  assert.ok(seen.every((p) => !p.includes('node_modules') && !p.startsWith('.git')), `unexpected paths: ${seen}`);
});

test('a burst of writes becomes one batch, and a huge burst asks the page to refetch everything', async () => {
  const batches = [];
  watcher = watchWorkspace(root, (batch) => batches.push(batch), { debounceMs: 80 });
  await Promise.all(Array.from({ length: MAX_CHANGED_PATHS + 20 }, (_, i) =>
    fs.writeFile(path.join(root, `f${i}.txt`), 'x')));
  await new Promise((resolve) => setTimeout(resolve, 600));
  const overflowed = batches.some((batch) => batch.all);
  assert.ok(overflowed, 'a batch past the path limit must be flagged as a full refetch');
  assert.ok(batches.every((batch) => batch.paths.length <= MAX_CHANGED_PATHS));
});

test('closing the watcher stops events', async () => {
  const batches = [];
  watcher = watchWorkspace(root, (batch) => batches.push(batch), { debounceMs: 30 });
  watcher.close();
  watcher = undefined;
  await fs.writeFile(path.join(root, 'after-close.txt'), 'x');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(batches.length, 0);
});
