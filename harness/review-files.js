// A ticket's inventory comes from the workspace, never from the executor's prose.
// A complete text preview is inspection evidence regardless of the filename.
import fs from 'node:fs/promises';
import { isVisualAsset, validateAsset } from './assets.js';
import { listWorkspaceDirectory, resolveWorkspacePath } from './workspace-tools.js';

const MAX_FILE_CHARS = 3000;
const MAX_FILES_CHARS = 9000;
const MAX_LISTING_CHARS = 1600;

export const isDirectoryDeliverable = (file) => /[\\/]$/.test(file);

export async function workspaceEntry(workDir, file) {
  try {
    const abs = await resolveWorkspacePath(workDir, file.replace(/[\\/]+$/, '') || '.');
    return { abs, stat: await fs.stat(abs) };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function listFolder(root, folder) {
  const relative = folder === './' ? '' : folder.replace(/\/$/, '');
  try {
    const { entries, truncated } = await listWorkspaceDirectory(root, relative);
    const shown = entries.slice(0, 25).map(({ name, type }) =>
      name + (type === 'directory' ? '/' : type === 'symlink' ? ' [symlink]' : ''));
    const more = truncated || entries.length > shown.length;
    return `${folder} entries: ${JSON.stringify(shown)}${more ? ' (partial list)' : ''}`;
  } catch (error) {
    // For example the workspace viewer refuses to traverse symlinks.
    return `${folder} entries unavailable (${error.code ?? 'restricted'}).`;
  }
}

// Inspect a bounded prefix even for large files. A multibyte character split
// across the boundary is not evidence that the file is binary.
async function sampleText({ abs, stat }) {
  const limit = MAX_FILE_CHARS * 4;
  const handle = await fs.open(abs, 'r');
  try {
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(limit) });
    const partial = bytesRead < stat.size;
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.some(byte => byte < 32 && ![9, 10, 12, 13].includes(byte))) return null;
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    try {
      return { text: decoder.decode(bytes, { stream: partial }), partial };
    } catch {
      return null;
    }
  } finally {
    await handle.close();
  }
}

export async function reviewFiles(root, paths) {
  const files = [], directories = [], previews = [], listing = [];
  const documents = new Set();
  const binary = new Set();
  let remaining = MAX_FILES_CHARS;
  for (const name of paths) {
    const entry = await workspaceEntry(root, name);
    if (isDirectoryDeliverable(name)) {
      if (entry?.stat.isDirectory()) {
        directories.push(name);
        listing.push(await listFolder(root, name));
      }
      continue;
    }
    if (!entry?.stat.isFile()) continue;
    files.push(name);
    const { size } = entry.stat;
    let detail;
    if (isVisualAsset(name)) {
      detail = 'requires asset validation';
      previews.push(`--- ${name} ---\n${JSON.stringify(await validateAsset(root, name))}`);
    } else {
      const sample = await sampleText(entry);
      if (!sample) {
        binary.add(name);
        detail = 'binary or non-UTF-8, path and size only';
      } else if (!remaining || sample.partial) {
        detail = 'contents omitted, inspect with read_file';
      } else {
        const { text } = sample;
        const shown = text.slice(0, Math.min(MAX_FILE_CHARS, remaining));
        remaining -= shown.length;
        const complete = shown.length === text.length;
        if (complete) documents.add(name);
        detail = complete ? 'complete text supplied' : 'preview only';
        const note = complete ? '' : ` (first ${shown.length} of ${text.length} characters; read the rest with read_file)`;
        previews.push(`--- ${name}${note} ---\n${shown}`);
      }
    }
    listing.push(`${name} (${size} bytes, ${detail})`);
  }
  const inventory = listing.join('\n');
  return {
    files, directories, documents, binary,
    inventory: inventory.length > MAX_LISTING_CHARS ? inventory.slice(0, MAX_LISTING_CHARS) + '… (partial inventory)' : inventory,
    filesText: previews.length ? `Project files as they are on disk now:\n\n${previews.join('\n\n')}` : '',
  };
}
