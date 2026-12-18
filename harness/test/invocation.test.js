import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  assertWriteAllowed, boundedDeadlineMs, currentInvocationPolicy, invokeWithDeadline, withInvocationPolicy,
} from '../invocation.js';

test('policy deadlines are capped by the default agent deadline', () => {
  assert.equal(boundedDeadlineMs(25, 100), 25);
  assert.equal(boundedDeadlineMs(500, 100), 100);
  assert.equal(boundedDeadlineMs(undefined, 100), 100);
});

test('deadline rejects promptly and aborts the active agent invocation', async () => {
  let observedAbort = false;
  let cancelCalls = 0;
  const agent = {
    invoke(_input, { cancelSignal }) {
      return new Promise((resolve) => {
        cancelSignal.addEventListener('abort', () => {
          observedAbort = true;
          resolve({ stopReason: 'cancelled' });
        }, { once: true });
      });
    },
    cancel() { cancelCalls++; },
  };
  const started = Date.now();

  await assert.rejects(invokeWithDeadline(agent, 'slow', { timeoutMs: 20 }), (error) => {
    assert.equal(error.name, 'TimeoutError');
    assert.equal(error.code, 'AGENT_DEADLINE');
    assert.equal(error.timeoutMs, 20);
    return true;
  });

  assert.ok(Date.now() - started < 500);
  assert.equal(observedAbort, true);
  assert.equal(cancelCalls, 1);
});

test('a timed-out tool retains its aborted policy after the caller resumes', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let finished;
  const completed = new Promise((resolve) => { finished = resolve; });
  let latePolicy;
  const agent = {
    async invoke() {
      await gate;
      latePolicy = currentInvocationPolicy();
      finished();
      return {};
    },
    cancel() {},
  };
  try {
    await assert.rejects(withInvocationPolicy({ protectedPaths: ['planning/'] }, () =>
      invokeWithDeadline(agent, 'slow tool', { timeoutMs: 20 })), { name: 'TimeoutError' });
    assert.equal(currentInvocationPolicy().cancelSignal, undefined);
  } finally {
    release();
    await completed;
  }
  assert.equal(latePolicy.cancelSignal.aborted, true);
  assert.deepEqual(latePolicy.protectedPaths, ['planning/']);
});

test('client cancellation aborts the running invocation and reports cancellation failures', async () => {
  const controller = new AbortController();
  const cancellationErrors = [];
  let signal;
  const agent = {
    invoke(_input, options) {
      signal = options.cancelSignal;
      controller.abort('disconnected');
      return new Promise(() => {});
    },
    cancel() { throw new Error('SDK cancellation failed'); },
  };
  await assert.rejects(invokeWithDeadline(agent, 'request', {
    cancelSignal: controller.signal,
    onCancellationError: (error) => cancellationErrors.push(error.message),
  }), { name: 'InvocationCancelledError' });
  assert.equal(signal.aborted, true);
  assert.deepEqual(cancellationErrors, ['SDK cancellation failed']);
});

test('productive nested work can outlive two minutes without the router cancelling it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let progress;
  let finish;
  let cancellations = 0;
  const child = {
    invoke() {
      progress = currentInvocationPolicy().reportProgress;
      return new Promise((resolve) => { finish = resolve; });
    },
    cancel() { cancellations++; },
  };
  const router = {
    invoke: () => invokeWithDeadline(child, 'plan and generate tickets'),
    cancel() { cancellations++; },
  };
  const running = invokeWithDeadline(router, 'build a project');
  await Promise.resolve();
  await Promise.resolve();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(80_000);
    progress();
    await Promise.resolve();
  }
  finish('planning and tickets complete');
  assert.equal(await running, 'planning and tickets complete');
  assert.equal(cancellations, 0);
});

test('a silent invocation is cancelled at the no-progress threshold, not the overall ceiling', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let cancelled = false;
  const agent = {
    invoke: () => new Promise(() => {}),
    cancel() { cancelled = true; },
  };
  const stopped = assert.rejects(invokeWithDeadline(agent, 'stalled', {
    timeoutMs: 1000, idleTimeoutMs: 100,
  }), (error) => error.code === 'AGENT_IDLE' && /no model or tool progress/.test(error.message));
  t.mock.timers.tick(99);
  assert.equal(cancelled, false);
  t.mock.timers.tick(1);
  await stopped;
  assert.equal(cancelled, true);
});

test('progress cannot extend the inherited hard deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let progress;
  let childSignal;
  const child = {
    invoke(_input, { cancelSignal }) {
      childSignal = cancelSignal;
      progress = currentInvocationPolicy().reportProgress;
      return new Promise(() => {});
    },
    cancel() {},
  };
  const router = { invoke: () => invokeWithDeadline(child, 'nested', { timeoutMs: 1000, idleTimeoutMs: 100 }), cancel() {} };
  const stopped = assert.rejects(invokeWithDeadline(router, 'request', {
    timeoutMs: 250, idleTimeoutMs: 100,
  }), (error) => error.code === 'AGENT_DEADLINE' && error.timeoutMs === 250);
  await Promise.resolve();
  await Promise.resolve();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(80);
    progress();
    await Promise.resolve();
  }
  assert.equal(childSignal.aborted, false);
  t.mock.timers.tick(10);
  await stopped;
  assert.equal(childSignal.aborted, true);
});

test('protected writes include symlink aliases and do not escape their policy scope', async () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), `.invocation-${process.pid}`);
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(path.join(root, 'planning', 'tests'), { recursive: true });
  await fs.mkdir(path.join(root, 'tests'), { recursive: true });
  await fs.symlink(path.join(root, 'planning'), path.join(root, 'planning-alias'));
  try {
    await withInvocationPolicy({ protectedPaths: ['planning/'] }, async () => {
      await assert.rejects(assertWriteAllowed('planning/plan.md', root), /protected by this invocation policy/);
      await assert.rejects(assertWriteAllowed('planning/tests', root), /protected by this invocation policy/);
      await assert.rejects(assertWriteAllowed('planning-alias/plan.md', root), /protected by this invocation policy/);
      await assert.doesNotReject(assertWriteAllowed('src/planning-notes.md', root));
      await assert.doesNotReject(assertWriteAllowed('tests/policy.test.js', root));
    });

    await assert.doesNotReject(assertWriteAllowed('planning/plan.md', root));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('nested model startup gets extra time, then a stalled stream hits the ordinary idle limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const notices = [];
  let progress;
  const child = {
    invoke() {
      progress = currentInvocationPolicy().reportProgress;
      progress('waiting', (...args) => notices.push(args));
      return new Promise(() => {});
    },
    cancel() {},
  };
  const router = { invoke: () => invokeWithDeadline(child, 'step', { modelStartMs: 300000 }), cancel() {} };
  const stopped = assert.rejects(invokeWithDeadline(router, 'run', { modelStartMs: 300000 }),
    (error) => error.code === 'AGENT_IDLE' && error.phase === 'streaming');
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(15000);
  assert.deepEqual(notices, [['waiting', 15, 285]]);
  t.mock.timers.tick(135000);
  progress('streaming');
  const count = notices.length;
  t.mock.timers.tick(120000);
  await stopped;
  assert.equal(notices.length, count);
});

test('waiting notifications do not reset the first-output timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let reports = 0;
  const agent = {
    invoke() {
      currentInvocationPolicy().reportProgress('waiting', () => reports++);
      return new Promise(() => {});
    },
    cancel() {},
  };
  const stopped = assert.rejects(invokeWithDeadline(agent, '', { modelStartMs: 31000 }),
    (error) => error.code === 'AGENT_IDLE' && error.phase === 'waiting');
  await Promise.resolve();
  t.mock.timers.tick(15000);
  t.mock.timers.tick(15000);
  t.mock.timers.tick(1000);
  await stopped;
  assert.equal(reports, 2);
});
