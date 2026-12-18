import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeBlocksInOrder } from '../ollama-stream.js';

const start = (name) => ({ type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name, toolUseId: name } });
const input = (text) => ({ type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: text } });
const STOP = { type: 'modelContentBlockStopEvent' };

test('parallel tool calls are each closed before the next one starts', async () => {
  // What Strands' chat adapter emits for Ollama's parallel tool calls: all stops at the end.
  const raw = [start('a'), input('{}'), start('b'), input('{}'), STOP, STOP, { type: 'modelMessageStopEvent', stopReason: 'toolUse' }];
  const out = [];
  for await (const event of closeBlocksInOrder(raw)) out.push(event);
  assert.deepEqual(out.map((e) => e.start?.name ?? e.type), [
    'a', 'modelContentBlockDeltaEvent', 'modelContentBlockStopEvent',
    'b', 'modelContentBlockDeltaEvent', 'modelContentBlockStopEvent', 'modelMessageStopEvent',
  ]);
});
