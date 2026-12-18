import fs from 'node:fs';
import path from 'node:path';
import { isChatJournal } from './chat-history.js';
import { LOG_FOLDER } from './trace.js';

// Churn that never changes what the page shows: dependency installs, git internals, Finder metadata,
// and the harness's own trace log written on every request (<working folder>/logs/).
const IGNORED = new RegExp(`(^|/)(node_modules|\\.git)(/|$)|(^|/)\\.DS_Store$|^${LOG_FOLDER}(/|$)`);

// Past this many distinct paths in one batch (a clean-up, a large install), clients refetch everything.
export const MAX_CHANGED_PATHS = 500;

// Which page views a batch of changed working-folder paths can affect.
export function classifyChanges(paths) {
  return {
    plan: paths.some((p) => p === 'planning' || p.startsWith('planning/')),
    chat: paths.some((p) => isChatJournal(p)),
  };
}

// Watches `root` recursively and calls onChange({ paths, all }) once per quiet period.
// `paths` are root-relative with forward slashes; `all` means the batch overflowed and the caller should refetch everything.
export function watchWorkspace(root, onChange, { debounceMs = 150, onError = () => {} } = {}) {
  const changed = new Set();
  let overflow = false;
  let timer;
  let closed = false;

  function flush() {
    timer = undefined;
    if (closed) return;
    const batch = { paths: overflow ? [] : [...changed].sort(), all: overflow };
    changed.clear();
    overflow = false;
    if (batch.all || batch.paths.length) onChange(batch);
  }

  const watcher = fs.watch(root, { recursive: true }, (_type, filename) => {
    if (closed) return;
    // Some platforms report no filename; treat that as "something changed, look at everything".
    const rel = filename == null ? null : String(filename).split(path.sep).join('/');
    if (rel !== null && IGNORED.test(rel)) return;
    if (rel === null || changed.size >= MAX_CHANGED_PATHS) overflow = true;
    else changed.add(rel);
    clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
  });
  watcher.on('error', onError);

  return {
    close() {
      closed = true;
      clearTimeout(timer);
      watcher.close();
    },
  };
}
