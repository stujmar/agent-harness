import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BeforeToolCallEvent, AfterToolCallEvent } from '@strands-agents/sdk';
import { initializeLogging, log, observe, recordAgentConfig, traceContext } from '../trace.js';

test('default file traces preserve context, errors and bounded details while redacting credentials', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = initializeLogging({ dir });
  assert.match(path.basename(file), /^\d{4}-\d{2}-\d{2}_[0-7][0-9A-HJKMNP-TV-Z]{25}\.jsonl$/);
  await Promise.all(['first', 'second'].map((requestId) => traceContext.run({ requestId }, async () => {
    await Promise.resolve();
    log('agent', 'details', {
      apiKey: 'sensitive-key',
      prompt: 'password=private-value Authorization: Bearer private-token',
      output: 'x'.repeat(13_000),
      error: new Error('tool failed'),
    }, 'debug');
  })));
  const text = await fs.readFile(file, 'utf8');
  assert.doesNotMatch(text, /sensitive-key|private-value|private-token/);
  const records = text.trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map((record) => record.requestId), ['first', 'second']);
  assert.ok(records.every((record) => record.details.error.stack.includes('tool failed')));
  assert.ok(records.every((record) => record.details.output.includes('truncated; 13000 characters total')));
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('trace filenames use the UTC creation date and sort across midnight', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-date-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T23:59:59.999Z') });
  const before = path.basename(initializeLogging({ dir }));
  t.mock.timers.tick(1);
  const after = path.basename(initializeLogging({ dir }));
  assert.match(before, /^2026-12-31_/);
  assert.match(after, /^2027-01-01_/);
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.endsWith('.jsonl')).sort(), [before, after]);
  const sessions = JSON.parse(await fs.readFile(path.join(dir, 'session.json'), 'utf8'));
  assert.deepEqual(Object.keys(sessions).sort(), [before, after]);
});

test('trace lines omit values that stay the same for the session; session.json keeps them once', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-session-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = initializeLogging({ dir, details: { workDir: '/projects/app', model: 'qwen3:14b' } });
  recordAgentConfig('developer', { tools: ['read_file'], systemPrompt: 'Write code. password=hunter2' });
  recordAgentConfig('developer', { tools: ['read_file'], systemPrompt: 'Write code.' });
  log('server', 'first');
  log('server', 'second');
  const records = (await fs.readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(records.every((record) => !('pid' in record) && !('workDir' in record)));
  const sessions = JSON.parse(await fs.readFile(path.join(dir, 'session.json'), 'utf8'));
  const session = sessions[path.basename(file)];
  assert.equal(session.pid, process.pid);
  assert.equal(session.workDir, '/projects/app');
  assert.equal(session.model, 'qwen3:14b');
  assert.equal(session.agents.developer.systemPrompt, 'Write code. password=[REDACTED]');
  assert.deepEqual(session.agents.developer.tools, ['read_file']);
});

test('tool traces record returned failure content even when the tool did not throw', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-tool-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = initializeLogging({ dir });
  const hooks = new Map();
  observe({ name: 'developer', addHook: (kind, callback) => hooks.set(kind, callback) });
  const toolUse = { name: 'read_file', toolUseId: 'read-1', input: { file: 'missing.svg' } };
  hooks.get(BeforeToolCallEvent)({ toolUse });
  hooks.get(AfterToolCallEvent)({ toolUse, result: { status: 'success', content: [{ text: 'Could not read missing.svg: ENOENT' }] } });
  const records = (await fs.readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(records[0].details.toolUseId, 'read-1');
  assert.match(records[1].details.result.content[0].text, /Could not read missing.svg/);
  assert.equal(records[1].level, 'error');
  assert.equal(records[1].details.reportedFailure, true);
  assert.equal(typeof records[1].details.ms, 'number');
});
