import assert from 'node:assert/strict';
import { test } from 'node:test';
import { affectedFolders, sameListing } from '../workspaceChanges.js';

test('a changed file refreshes its own folder listing and nothing else that is loaded', () => {
  const loaded = new Set(['', 'src', 'src/components', 'docs']);
  assert.deepEqual(affectedFolders(['src/components/Panel.vue'], loaded), ['src/components']);
  assert.deepEqual(affectedFolders(['README.md'], loaded), ['']);
});

test('a changed folder refreshes its parent so the folder itself appears or disappears', () => {
  const loaded = new Set(['', 'src', 'src/components']);
  assert.deepEqual(affectedFolders(['src/components'], loaded).sort(), ['src', 'src/components']);
});

test('folders the page has not loaded are never refetched', () => {
  assert.deepEqual(affectedFolders(['node_modules/x/index.js'], new Set([''])), []);
  assert.deepEqual(affectedFolders(['deep/er/file.txt'], new Set([''])), []);
});

test('a batch touching several folders refetches each once', () => {
  const loaded = new Set(['', 'a', 'b']);
  assert.deepEqual(affectedFolders(['a/1.txt', 'a/2.txt', 'b/3.txt', 'top.txt'], loaded).sort(), ['', 'a', 'b'].sort());
});

test('sameListing ignores a refetch that brings back the same entries', () => {
  const before = { entries: [{ name: 'src', type: 'directory' }, { name: 'a.txt', type: 'file' }], truncated: false };
  const after = { entries: [{ name: 'src', type: 'directory' }, { name: 'a.txt', type: 'file' }], truncated: false };
  assert.equal(sameListing(before, after), true);
  assert.equal(sameListing(before, { ...after, entries: [...after.entries, { name: 'b.txt', type: 'file' }] }), false);
  assert.equal(sameListing(before, { ...after, entries: [{ name: 'src', type: 'file' }, after.entries[1]] }), false);
  assert.equal(sameListing(before, { ...after, truncated: true }), false);
  assert.equal(sameListing(undefined, after), false);
});
