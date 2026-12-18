import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectChat } from '../chatHistory.js';

test('a reloaded chat rebuilds specialist panels and carries timing through a router pause without a question mark', () => {
  const turns = [
    {
      at: 1000, text: 'Make a plan',
      events: [
        { at: 1010, type: 'agent', agent: 'planner', phase: 'start' },
        { at: 1020, type: 'status', agent: 'planner', state: 'working', detail: 'Drafting', progress: true },
        { at: 1030, type: 'status', agent: 'planner', state: 'working', detail: 'Checking', progress: true },
      ],
      result: { at: 1050, reply: 'Reply with the folder to use.' },
    },
    {
      at: 2000, text: 'Use this folder',
      events: [
        { at: 2005, type: 'agent', agent: 'planner', phase: 'start' },
        { at: 2010, type: 'status', agent: 'planner', state: 'working', detail: 'Making the plan' },
      ],
      result: null,
    },
  ];
  const view = projectChat(turns, (agent) => agent === 'planner', 2040, 100);
  assert.deepEqual(view.messages, [
    { role: 'user', content: 'Make a plan' },
    { role: 'assistant', content: 'Reply with the folder to use.', agentSteps: [{ agent: 'planner', text: 'Checking', progress: true }] },
    { role: 'user', content: 'Use this folder' },
  ]);
  assert.equal(view.pending, true);
  assert.equal(view.agentWorking, true);
  assert.equal(view.agentSteps[0].text, 'Making the plan');
  assert.deepEqual(view.timing, {
    bankedMs: 50, resumedAt: 60, totalMs: null, spans: [
      { agent: 'planner', startMs: 10, endMs: 50 },
      { agent: 'planner', startMs: 55, endMs: null },
    ],
  });
  turns[1].result = { at: 2050, reply: 'Plan ready.' };
  assert.equal(projectChat(turns, () => true).timing.totalMs, 100);
  assert.equal(projectChat([], () => true).timing, null);
});
