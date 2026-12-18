import fs from 'node:fs/promises';
import path from 'node:path';
import { tool } from '@strands-agents/sdk';
import { z } from 'zod';
import { isChatJournal } from './chat-history.js';
import { LOG_FOLDER } from './trace.js';

const MAX_READ_CHARS = 8000;
const MAX_ENTRIES = 10_000;
const MAX_SEARCH_BYTES = 1_048_576;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__']);
const inside = (root, target) => {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const messageOf = (err) => err instanceof Error ? err.message : String(err);
// The harness's diagnostic traces and session.json (LOG_FOLDER at the working root) are not project files.
const isHarnessLog = (rel) => rel.split(/[\\/]/)[0] === LOG_FOLDER;

export const WORKSPACE_PROMPT =
  'You can inspect the selected working folder with get_working_directory, list_files, read_file and search_files. ' +
  'This is not necessarily the harness process directory. Paths are relative to the working root: "." means its root; ' +
  'The planning/ folder is only for plan records inside that root. Project source, tests and assets belong elsewhere inside the same working root; never inspect or develop outside it. ' +
  'do not prepend "working/" or "planning/" unless that folder is actually part of a listed path. ' +
  'All listed paths are relative to the working root, even when listing a subfolder. ' +
  'Before saying files are missing or unavailable, call list_files with no folder and read the relevant files yourself. ' +
  'Use search_files for literal text matches with file names and line numbers. Follow truncation notices to read more.';

export async function resolveWorkspacePath(root, rel = '.') {
  const abs = path.resolve(root, rel);
  if (!inside(root, abs)) throw new Error('path is outside the working folder');
  if (isChatJournal(path.relative(root, abs))) throw new Error('the private agent chat journal is not a project file');
  if (isHarnessLog(path.relative(root, abs))) throw new Error('the harness diagnostic log is not a project file');
  const realRoot = await fs.realpath(root);
  let existing = abs;
  for (;;) {
    try {
      const real = await fs.realpath(existing);
      if (!inside(realRoot, real)) throw new Error('path is outside the working folder');
      if (isChatJournal(path.relative(realRoot, real))) throw new Error('the private agent chat journal is not a project file');
      return abs;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const parent = path.dirname(existing);
      if (parent === existing) throw err;
      existing = parent;
    }
  }
}

// List one directory for the plan viewer without following symlinks or exposing planning/.
export async function listWorkspaceDirectory(root, folder = '') {
  const parts = folder ? folder.split('/') : [];
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\')) || parts[0] === 'planning') {
    throw new Error('Invalid workspace folder.');
  }
  let dir = root;
  for (const part of parts) {
    dir = path.join(dir, part);
    if ((await fs.lstat(dir)).isSymbolicLink()) throw new Error('Cannot open a symlink as a workspace folder.');
  }
  const entries = [];
  let truncated = false;
  const handle = await fs.opendir(dir);
  for await (const entry of handle) {
    if (entry.name === '.DS_Store') continue;
    if (!parts.length && (entry.name === 'planning' || entry.name === LOG_FOLDER || isChatJournal(entry.name))) continue;
    if (entries.length === MAX_ENTRIES) {
      truncated = true;
      break;
    }
    entries.push({
      name: entry.name,
      type: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file',
    });
  }
  entries.sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
  return { entries, truncated };
}

export async function archiveWorkspaceContents(root, archiveRoot, protectedPaths) {
  const resolvedRoot = await fs.realpath(root);
  if (resolvedRoot !== root || root === path.parse(root).root ||
      protectedPaths.some((target) => inside(root, target)) ||
      inside(root, archiveRoot) || inside(archiveRoot, root)) {
    throw Object.assign(new Error('This working folder is not eligible to be cleared.'), { status: 403 });
  }
  const names = await fs.readdir(root);
  if (names.some((name) => name.toLowerCase() === '.git')) {
    throw Object.assign(new Error('Choose a dedicated working folder, not a Git checkout root.'), { status: 403 });
  }
  // The harness log folder stays put: the live trace is open in it, and past sessions are still useful.
  const entries = names.filter((name) => !isChatJournal(name) && name !== LOG_FOLDER);
  if (!entries.length) return { moved: 0 };

  await fs.mkdir(archiveRoot, { recursive: true, mode: 0o700 });
  if (await fs.realpath(archiveRoot) !== archiveRoot) {
    throw new Error('The recovery folder must not be a symlink.');
  }
  const archive = await fs.mkdtemp(path.join(archiveRoot, 'workspace-'));
  let moved = 0;
  for (const name of entries) {
    try {
      await fs.rename(path.join(root, name), path.join(archive, name));
      moved++;
    } catch (error) {
      throw new Error(`Could not move ${name} (${error.code ?? error.message}). ${moved} of ${entries.length} entries moved to ${archive}.`, { cause: error });
    }
  }
  return { moved, archive };
}

// Bound traversal as well as output, and never follow directory symlinks.
async function* walk(root, dir, state) {
  const folders = [];
  const handle = await fs.opendir(dir);
  for await (const entry of handle) {
    if (++state.scanned > MAX_ENTRIES) {
      state.truncated = true;
      return;
    }
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    if (dir === root && (isChatJournal(entry.name) || entry.name === LOG_FOLDER)) continue;
    const abs = path.join(dir, entry.name);
    yield { abs, rel: path.relative(root, abs).split(path.sep).join('/'), entry };
    if (entry.isDirectory()) folders.push(abs);
  }
  for (const folder of folders) {
    yield* walk(root, folder, state);
    if (state.truncated) return;
  }
}

const scanNote = 'Dependency/cache folders (.git, node_modules, .venv, __pycache__) are omitted; symlinks are not searched or followed.';
const folderSchema = z.string().max(1000).optional()
  .describe('Path relative to the working root. Omit or use "." for the root, not "working".');

export function createWorkspaceTools(getWorkDir, inspected = () => {}) {
  return [
    tool({
      name: 'get_working_directory',
      description: 'Get the currently selected working root. All file-tool paths are relative to this folder.',
      inputSchema: z.object({}),
      callback: () => `Working root: ${getWorkDir()}\nUse list_files with no folder to see its contents.`,
    }),
    tool({
      name: 'list_files',
      description: 'List files and folders recursively. Returned paths are always relative to the working root, ready for read_file. ' + scanNote,
      inputSchema: z.object({
        folder: folderSchema,
        start: z.number().int().min(0).max(MAX_ENTRIES).optional().describe('Entry offset for the next page.'),
      }),
      callback: async ({ folder = '.', start = 0 }) => {
        const root = getWorkDir();
        try {
          const dir = await resolveWorkspacePath(root, folder || '.');
          const state = { scanned: 0, truncated: false };
          const names = [];
          let index = 0;
          let more = false;
          for await (const { rel, entry } of walk(root, dir, state)) {
            if (index++ < start) continue;
            if (names.length === 200) {
              more = true;
              break;
            }
            names.push(`${rel}${entry.isDirectory() ? '/' : entry.isSymbolicLink() ? ' [symlink]' : ''}`);
          }
          const notes = [scanNote];
          if (more) notes.push(`More entries: call list_files with the same folder and start ${start + names.length}.`);
          if (state.truncated) notes.push('Traversal limit reached; list a specific subfolder to see more.');
          inspected({ tool: 'list_files', path: folder });
          return `Working root: ${root}\nPaths relative to working root:\n${names.join('\n') || 'No entries.'}\n[${notes.join(' ')}]`;
        } catch (err) {
          if (err?.code === 'ENOTDIR') {
            // Finding a regular file where a folder was expected is a real inspection of that path.
            inspected({ tool: 'list_files', path: folder });
            throw new Error(`Could not list ${folder}: it is a regular file, not a folder. Use read_file to read it. Working root: ${root}.`, { cause: err });
          }
          throw new Error(`Could not list ${folder}: ${messageOf(err)}. Working root: ${root}. Omit folder to list the root.`, { cause: err });
        }
      },
    }),
    tool({
      name: 'read_file',
      description: `Read a text file relative to the working root, at most ${MAX_READ_CHARS} characters at a time.`,
      inputSchema: z.object({
        file: z.string().min(1).max(1000).describe('Use the exact working-root-relative path returned by list_files.'),
        start: z.number().int().min(0).optional().describe('Character offset; omit to read from the beginning.'),
      }),
      callback: async ({ file, start = 0 }) => {
        const root = getWorkDir();
        try {
          const abs = await resolveWorkspacePath(root, file);
          const text = await fs.readFile(abs, 'utf8');
          inspected({ tool: 'read_file', path: file });
          if (!text.length) return `[Empty file: ${file}, 0 characters]`;
          if (start >= text.length) return `[End of file: ${file}, ${text.length} characters; nothing to read at offset ${start}]`;
          const end = start + MAX_READ_CHARS;
          const chunk = text.slice(start, end);
          if (end < text.length) return `${chunk}\n[truncated: showing characters ${start} to ${end} of ${text.length}; call read_file again with start ${end} for the rest]`;
          return chunk.trim() ? chunk : `${chunk}\n[Whitespace only: ${chunk.length} characters at offset ${start}]`;
        } catch (err) {
          throw new Error(`Could not read ${file}: ${messageOf(err)}. Working root: ${root}. Call list_files with no folder to find the correct path.`, { cause: err });
        }
      },
    }),
    tool({
      name: 'search_files',
      description: 'Grep-style literal text search in the working folder; returns working-root-relative file:line: text matches. ' +
        'Case-insensitive by default. Skips binary files and files over 1 MiB. ' + scanNote,
      inputSchema: z.object({
        pattern: z.string().min(1).max(300).describe('Literal text to find, not a regular expression.'),
        folder: folderSchema,
        case_sensitive: z.boolean().optional(),
      }),
      callback: async ({ pattern, folder = '.', case_sensitive: sensitive = false }) => {
        const root = getWorkDir();
        try {
          const dir = await resolveWorkspacePath(root, folder || '.');
          const needle = sensitive ? pattern : pattern.toLowerCase();
          const state = { scanned: 0, truncated: false };
          const matches = [];
          let skipped = 0;
          for await (const { abs, rel, entry } of walk(root, dir, state)) {
            if (!entry.isFile()) continue;
            await resolveWorkspacePath(root, rel);
            if ((await fs.stat(abs)).size > MAX_SEARCH_BYTES) {
              skipped++;
              continue;
            }
            const text = await fs.readFile(abs, 'utf8');
            if (text.includes('\0')) {
              skipped++;
              continue;
            }
            for (const [i, line] of text.split(/\r?\n/).entries()) {
              if (!(sensitive ? line : line.toLowerCase()).includes(needle)) continue;
              matches.push(`${rel}:${i + 1}: ${line.slice(0, 300)}${line.length > 300 ? ' [line truncated]' : ''}`);
              if (matches.length === 100) break;
            }
            if (matches.length === 100) break;
          }
          const notes = [scanNote];
          if (skipped) notes.push(`${skipped} binary or oversized files skipped.`);
          if (matches.length === 100 || state.truncated) notes.push('Search limit reached; narrow the folder or search text.');
          inspected({ tool: 'search_files', path: folder });
          return `Working root: ${root}\n${matches.join('\n') || 'No matches in searched files.'}\n[${notes.join(' ')}]`;
        } catch (err) {
          throw new Error(`Could not search ${folder}: ${messageOf(err)}. Working root: ${root}. Call list_files with no folder to find paths.`, { cause: err });
        }
      },
    }),
  ];
}
