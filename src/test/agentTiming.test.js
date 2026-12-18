import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatElapsedTime, timingSegments } from '../agentTiming.js';

test('the total time shows whole minutes and seconds until an hour elapses', () => {
  assert.equal(formatElapsedTime(0), '00:00');
  assert.equal(formatElapsedTime(59_999), '00:59');
  assert.equal(formatElapsedTime(60_000), '01:00');
  assert.equal(formatElapsedTime(90_000), '01:30');
  assert.equal(formatElapsedTime(3_599_999), '59:59');
  assert.equal(formatElapsedTime(3_600_000), '01:00:00');
});

test('live nested designer time is not swallowed by the developer', () => {
  const spans = [
    { agent: 'developer', startMs: 10, endMs: null },
    { agent: 'designer', startMs: 30, endMs: null },
  ];
  assert.deepEqual(timingSegments(spans, 50), [
    { agent: 'router', from: 0, to: 10 },
    { agent: 'developer', from: 10, to: 30 },
    { agent: 'designer', from: 30, to: 50 },
  ]);
  assert.equal(timingSegments(spans, 80).at(-1).to, 80);
});

test('nested work returns to its parent and every millisecond is counted once', () => {
  const segments = timingSegments([
    { agent: 'planner', startMs: 10, endMs: 90 },
    { agent: 'designer', startMs: 20, endMs: 60 },
    { agent: 'web_search_agent', startMs: 30, endMs: 40 },
  ], 100);
  assert.deepEqual(segments.map((segment) => segment.agent),
    ['router', 'planner', 'designer', 'web_search_agent', 'designer', 'planner', 'router']);
  assert.equal(segments.reduce((sum, segment) => sum + segment.to - segment.from, 0), 100);
});
