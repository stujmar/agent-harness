import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { CHAT_JOURNAL, openChatHistory } from '../chat-history.js';

async function historyDirectory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-history-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a new session writes a separate private log and leaves the previous transcript intact after restart', async (t) => {
  const dir = await historyDirectory(t);
  const root = path.join(dir, 'workspace');
  await fs.mkdir(root);
  const history = openChatHistory(root);
  const id = history.newConversation();
  const reply = 'long reply '.repeat(1300);
  history.start(id, 'Check this file', 'Attached file contents\n\nCheck this file');
  history.event(id, { type: 'agent', agent: 'file_agent', phase: 'start' });
  history.event(id, { type: 'status', agent: 'file_agent', state: 'opening', detail: 'notes.md' });
  assert.equal(history.pending, true);
  history.finish(id, { reply });
  const firstFile = path.join(root, '.local-agent-chat-1.jsonl');
  const firstContents = await fs.readFile(firstFile);
  const saved = history.snapshot();
  const resumed = openChatHistory(root);
  assert.deepEqual(resumed.snapshot(), saved);
  assert.doesNotMatch(JSON.stringify(saved), /Attached file contents/);
  assert.deepEqual(resumed.modelMessages(id), [
    { role: 'user', content: [{ text: 'Attached file contents\n\nCheck this file' }] },
    { role: 'assistant', content: [{ text: reply }] },
  ]);
  const nextId = resumed.newConversation();
  const nextFile = path.join(root, '.local-agent-chat-2.jsonl');
  assert.equal((await fs.stat(nextFile)).mode & 0o777, 0o600);
  assert.deepEqual(resumed.modelMessages(nextId), []);
  resumed.start(nextId, 'Start fresh', 'Start fresh');
  resumed.finish(nextId, { reply: 'Ready.' });
  assert.deepEqual(await fs.readFile(firstFile), firstContents);
  assert.doesNotMatch(await fs.readFile(nextFile, 'utf8'), /Attached file contents|Check this file/);
  const reopened = openChatHistory(root);
  assert.deepEqual(reopened.snapshot().turns.map(({ text }) => text), ['Start fresh']);
  assert.equal(reopened.activeId, nextId);
  assert.deepEqual(reopened.snapshot(id).turns, saved.turns);
  const otherRoot = path.join(dir, 'another-workspace');
  await fs.mkdir(otherRoot);
  assert.equal(openChatHistory(otherRoot).has(id), false);
});

test('a process restart retains progress and closes an interrupted reply even with a torn final record', async (t) => {
  const dir = await historyDirectory(t);
  const history = openChatHistory(dir);
  const id = history.newConversation();
  history.start(id, 'Make a plan', 'Make a plan');
  history.event(id, { type: 'status', state: 'working', agent: 'planner', detail: 'Making a plan' });
  await fs.appendFile(path.join(dir, '.local-agent-chat-1.jsonl'), '{"type":"finish"');

  const warnings = [];
  const resumed = openChatHistory(dir, undefined, (warning) => warnings.push(warning));
  const [turn] = resumed.snapshot().turns;
  assert.match(warnings[0], /incomplete final/);
  assert.equal(resumed.pending, false);
  assert.equal(turn.events[0].detail, 'Making a plan');
  assert.match(turn.result.error, /stopped before/);
  assert.deepEqual(resumed.modelMessages(id), []);
  assert.deepEqual(openChatHistory(dir).snapshot(), resumed.snapshot());
});

test('legacy history is copied into the workspace once with timing events intact', async (t) => {
  const dir = await historyDirectory(t);
  const root = path.join(dir, 'workspace');
  await fs.mkdir(root);
  const source = openChatHistory(root);
  const id = source.newConversation();
  source.start(id, 'Plan this', 'Plan this');
  source.event(id, { type: 'agent', agent: 'planner', phase: 'start' });
  source.finish(id, { reply: 'Reply with your approval to proceed.' });
  const saved = source.snapshot();
  const journal = path.join(root, CHAT_JOURNAL);
  const legacy = path.join(dir, `chat-${createHash('sha256').update(root).digest('hex')}.jsonl`);
  await fs.rename(path.join(root, '.local-agent-chat-1.jsonl'), legacy);

  const migrated = openChatHistory(root, dir);
  assert.deepEqual(migrated.snapshot(), saved);
  assert.deepEqual(await fs.readFile(journal), await fs.readFile(legacy));
  const nextId = migrated.newConversation();
  const reopened = openChatHistory(root, dir);
  assert.equal(reopened.activeId, nextId);
  assert.deepEqual(reopened.snapshot(id).turns, saved.turns);
});

test('a deleted active journal is restored with its full transcript before the next write', async (t) => {
  const dir = await historyDirectory(t);
  const original = openChatHistory(dir);
  const archivedId = original.newConversation();
  original.start(archivedId, 'Previous conversation', 'Previous prompt');
  original.finish(archivedId, { reply: 'Previous reply' });
  const id = original.newConversation();
  original.start(id, 'First question', 'First attached prompt');
  original.finish(id, { reply: 'First reply' });
  const warnings = [];
  const history = openChatHistory(dir, undefined, (warning) => warnings.push(warning));
  const journal = path.join(dir, '.local-agent-chat-2.jsonl');
  const previous = await fs.readFile(journal, 'utf8');
  await fs.unlink(journal);

  history.start(id, 'Next question', 'Next prompt');
  history.event(id, { type: 'status', state: 'working' });
  history.finish(id, { reply: 'Next reply' });

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Restored a missing chat journal/);
  assert.ok((await fs.readFile(journal, 'utf8')).startsWith(previous));
  assert.equal((await fs.stat(journal)).mode & 0o777, 0o600);
  const reopened = openChatHistory(dir);
  assert.deepEqual(reopened.snapshot(), history.snapshot());
  assert.deepEqual(reopened.modelMessages(id), history.modelMessages(id));
  assert.deepEqual(reopened.snapshot(archivedId), history.snapshot(archivedId));
});

test('journal restoration does not overwrite a replacement symlink or hide write failures', async (t) => {
  const dir = await historyDirectory(t);
  const history = openChatHistory(dir);
  const id = history.newConversation();
  const journal = path.join(dir, '.local-agent-chat-1.jsonl');
  const target = path.join(dir, 'unrelated.txt');
  await fs.writeFile(target, 'Leave this alone.');
  await fs.unlink(journal);
  await fs.symlink(target, journal);

  assert.throws(() => history.start(id, 'Question', 'Prompt'), /Could not write agent history/);
  assert.throws(() => history.snapshot(), /Could not write agent history/);
  assert.equal(await fs.readFile(target, 'utf8'), 'Leave this alone.');
});
