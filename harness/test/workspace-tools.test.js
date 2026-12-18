import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Agent } from '@strands-agents/sdk';
import { SequentialToolCallsModel } from '../ollama-stream.js';
import { CHAT_JOURNAL } from '../chat-history.js';
import { createWorkspaceTools, listWorkspaceDirectory, resolveWorkspacePath } from '../workspace-tools.js';

let temp;
let root;
let tools;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-tools-'));
  root = path.join(temp, 'project');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'index.html'), '<canvas id="game"></canvas>\n');
  await fs.writeFile(path.join(root, 'src', 'scripts.js'), 'const score = 0;\n// Score display\n');
  tools = Object.fromEntries(createWorkspaceTools(() => root).map((entry) => [entry.name, entry]));
});
afterEach(() => fs.rm(temp, { recursive: true, force: true }));

test('root and subfolder listings return paths that read_file can use unchanged', async () => {
  for (const folder of [undefined, '', '.']) {
    const listing = await tools.list_files.invoke({ folder });
    assert.ok(listing.includes(`Working root: ${root}`));
    assert.match(listing, /^index\.html$/m);
    assert.match(listing, /^src\/$/m);
    assert.match(listing, /^src\/scripts\.js$/m);
  }
  const listing = await tools.list_files.invoke({ folder: 'src' });
  const file = listing.split('\n').find((line) => line === 'src/scripts.js');
  assert.equal(await tools.read_file.invoke({ file }), 'const score = 0;\n// Score display\n');
  assert.equal(await tools.read_file.invoke({ file: 'index.html' }), '<canvas id="game"></canvas>\n');
});

test('workspace tree lists one folder at a time, excludes root planning and does not follow links', async () => {
  await fs.mkdir(path.join(root, 'planning'));
  await fs.mkdir(path.join(root, 'src', 'planning'));
  await fs.symlink(path.join(root, 'planning'), path.join(root, 'plan-link'));
  await fs.symlink(temp, path.join(root, 'external'));
  const listing = await listWorkspaceDirectory(root);
  assert.deepEqual(listing.entries.map((entry) => [entry.name, entry.type]), [
    ['src', 'directory'], ['external', 'symlink'], ['index.html', 'file'], ['plan-link', 'symlink'],
  ]);
  assert.equal(listing.truncated, false);
  assert.deepEqual((await listWorkspaceDirectory(root, 'src')).entries.map((entry) => entry.name), ['planning', 'scripts.js']);
  for (const folder of ['planning', 'planning/tickets', '../project', '/src', 'src/../planning', 'external', 'plan-link']) {
    await assert.rejects(listWorkspaceDirectory(root, folder));
  }
});

test('workspace preview hides .DS_Store in every folder without hiding other dotfiles', async () => {
  await fs.writeFile(path.join(root, '.DS_Store'), 'finder metadata');
  await fs.writeFile(path.join(root, '.env.example'), 'example');
  await fs.writeFile(path.join(root, 'src', '.DS_Store'), 'finder metadata');
  await fs.writeFile(path.join(root, 'src', '.keep'), '');
  const rootNames = (await listWorkspaceDirectory(root)).entries.map((entry) => entry.name);
  const nestedNames = (await listWorkspaceDirectory(root, 'src')).entries.map((entry) => entry.name);
  assert.ok(rootNames.includes('.env.example'));
  assert.ok(nestedNames.includes('.keep'));
  assert.ok(!rootNames.includes('.DS_Store'));
  assert.ok(!nestedNames.includes('.DS_Store'));
});

test('project inspection omits legacy and per-session journals', async () => {
  const sessionJournal = '.local-agent-chat-1.jsonl';
  for (const file of [CHAT_JOURNAL, sessionJournal]) {
    await fs.writeFile(path.join(root, file), 'private-chat-marker');
  }
  await fs.symlink(path.join(root, sessionJournal), path.join(root, 'journal-link'));
  const preview = await listWorkspaceDirectory(root);
  const listing = await tools.list_files.invoke({});
  for (const file of [CHAT_JOURNAL, sessionJournal]) {
    assert.ok(!preview.entries.some(({ name }) => name === file));
    assert.ok(!listing.includes(file));
  }
  assert.match(await tools.search_files.invoke({ pattern: 'private-chat-marker' }), /No matches/);
  for (const file of [CHAT_JOURNAL, sessionJournal, 'journal-link']) {
    await assert.rejects(tools.read_file.invoke({ file }), /private agent chat journal/);
  }
});

test('grep-style search finds root and nested text with paths and line numbers', async () => {
  assert.match(await tools.search_files.invoke({ pattern: 'canvas' }), /^index\.html:1: <canvas/m);
  const found = await tools.search_files.invoke({ pattern: 'SCORE', folder: 'src' });
  assert.match(found, /^src\/scripts\.js:1: const score = 0;/m);
  assert.match(found, /^src\/scripts\.js:2: \/\/ Score display/m);
  assert.match(await tools.search_files.invoke({ pattern: 'SCORE', case_sensitive: true }), /No matches/);
  assert.match(await tools.search_files.invoke({ pattern: '.*' }), /No matches/);
});

test('tools discover the current root after the selected working directory changes', async () => {
  root = path.join(temp, 'another-project');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'new.txt'), 'new root');
  assert.ok((await tools.get_working_directory.invoke({})).includes(root));
  assert.match(await tools.list_files.invoke({}), /^new\.txt$/m);
  assert.equal(await tools.read_file.invoke({ file: 'new.txt' }), 'new root');
  assert.match(await tools.search_files.invoke({ pattern: 'new root' }), /^new\.txt:1: new root/m);
  await assert.rejects(tools.read_file.invoke({ file: 'index.html' }), /Could not read.*Call list_files/);
});

test('escaping paths and external symlinks are refused, not read or searched', async () => {
  await fs.writeFile(path.join(temp, 'outside.txt'), 'EXTERNAL_SECRET');
  await fs.symlink(temp, path.join(root, 'external'));
  await fs.symlink(path.join(temp, 'outside.txt'), path.join(root, 'link.txt'));
  for (const file of ['../outside.txt', path.join(temp, 'outside.txt'), 'external/outside.txt', 'link.txt']) {
    await assert.rejects(resolveWorkspacePath(root, file), /outside the working folder/);
    await assert.rejects(tools.read_file.invoke({ file }), /outside the working folder/);
  }
  const found = await tools.search_files.invoke({ pattern: 'EXTERNAL_SECRET' });
  assert.match(found, /No matches/);
  assert.doesNotMatch(found, /outside\.txt:1/);
  await assert.rejects(tools.list_files.invoke({ folder: 'external' }), /outside the working folder/);
  await assert.rejects(tools.search_files.invoke({ pattern: 'secret', folder: '..' }), /outside the working folder/);
});

test('listing and search expose omissions and bounded-output continuation', async () => {
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, 'node_modules', 'hidden.txt'), 'needle');
  await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0, 110, 101, 101, 100, 108, 101]));
  await fs.writeFile(path.join(root, 'large.txt'), 'needle'.repeat(200_000));
  await fs.writeFile(path.join(root, 'matches.txt'), 'needle\n'.repeat(105));
  const found = await tools.search_files.invoke({ pattern: 'needle' });
  assert.match(found, /matches\.txt:100: needle/);
  assert.doesNotMatch(found, /matches\.txt:101:|hidden\.txt:|binary\.bin:|large\.txt:/);
  assert.match(found, /Search limit reached/);
  assert.match(found, /folders.*are omitted/);

  await fs.mkdir(path.join(root, 'pages'));
  await Promise.all(Array.from({ length: 205 }, (_, i) => fs.writeFile(path.join(root, 'pages', `${i}.txt`), '')));
  const first = await tools.list_files.invoke({ folder: 'pages' });
  const second = await tools.list_files.invoke({ folder: 'pages', start: 200 });
  const entries = (text) => text.split('\n').filter((line) => line.startsWith('pages/'));
  assert.match(first, /same folder and start 200/);
  assert.equal(new Set([...entries(first), ...entries(second)]).size, 205);
});

test('long reads can be continued and missing folders give root-discovery instructions', async () => {
  await fs.writeFile(path.join(root, 'long.txt'), `${'a'.repeat(8000)}THE_END`);
  assert.match(await tools.read_file.invoke({ file: 'long.txt' }), /call read_file again with start 8000/);
  assert.equal(await tools.read_file.invoke({ file: 'long.txt', start: 8000 }), 'THE_END');
  await assert.rejects(tools.list_files.invoke({ folder: 'working' }), /Could not list working:.*Omit folder to list the root/);
  await assert.rejects(tools.search_files.invoke({ pattern: 'game', folder: 'missing' }), /Could not search missing/);
});

test('final whitespace pages and offsets at or beyond EOF return readable results', async () => {
  await fs.writeFile(path.join(root, 'long.txt'), 'a'.repeat(8000) + '\n ');
  assert.match(await tools.read_file.invoke({ file: 'long.txt', start: 8000 }), /Whitespace only: 2 characters/);
  for (const start of [8002, 8003]) {
    assert.match(await tools.read_file.invoke({ file: 'long.txt', start }), /End of file: long.txt, 8002 characters/);
  }
});

test('Strands sends a failed inspection and a corrected empty read back to the model', async () => {
  await fs.writeFile(path.join(root, 'empty.txt'), '');
  const requests = [];
  async function* create({ messages }) {
    requests.push(messages);
    const turn = requests.length;
    assert.ok(turn <= 3);
    const delta = turn === 3 ? { content: 'Inspection complete.' } : {
      tool_calls: [{ index: 0, id: `read-${turn}`, type: 'function', function: {
        name: 'read_file', arguments: JSON.stringify({ file: turn === 1 ? 'missing.txt' : 'empty.txt' }),
      } }],
    };
    yield { choices: [{ index: 0, delta, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: turn === 3 ? 'stop' : 'tool_calls' }] };
  }
  const model = new SequentialToolCallsModel({ api: 'chat', client: { chat: { completions: { create } } } });
  const agent = new Agent({ model, tools: [tools.read_file], printer: false });
  await agent.invoke('Inspect the file.');
  assert.equal(requests.length, 3);
  const replies = requests[2].filter(({ role }) => role === 'tool');
  assert.deepEqual(replies.map((reply) => reply.tool_call_id), ['read-1', 'read-2']);
  assert.match(replies[0].content, /^\[ERROR\].*Could not read missing\.txt/);
  assert.match(replies[1].content, /^\[Empty file: empty\.txt, 0 characters\]$/);
});

test('listing a regular file says it is a file and still records the inspection', async () => {
  const seen = [];
  const recorded = Object.fromEntries(createWorkspaceTools(() => root, (entry) => seen.push(entry)).map((entry) => [entry.name, entry]));
  await fs.writeFile(path.join(root, 'assets'), '');
  await assert.rejects(recorded.list_files.invoke({ folder: 'assets' }), /Could not list assets: it is a regular file, not a folder/);
  assert.deepEqual(seen, [{ tool: 'list_files', path: 'assets' }]);
});
