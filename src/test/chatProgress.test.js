import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectChat } from '../chatHistory.js';

test('chat shows meaningful router progress and keeps concise agent progress', () => {
  const turn = { at: 1000, text: 'Plan a project', events: [], result: null };
  const status = (agent, detail, progress = false) => turn.events.push({
    type: 'status', state: 'working', at: 1000 + turn.events.length, agent, detail, progress,
  });
  const project = () => projectChat([turn], (agent) => agent === 'scrum-master');
  status('scrum-master', 'Breaking down step 1');
  status('scrum-master', 'Breaking down step 1 — generating response (100 chars)…', true);
  status('scrum-master', 'Breaking down step 1 — generating response (200 chars)…', true);
  let chat = project();
  assert.equal(chat.agentWorking, true);
  assert.equal(chat.agentSteps.length, 2);
  assert.match(chat.agentSteps[1].text, /200 chars/);
  status('scrum-master', 'Step 1 needs correction; retrying once.');
  status('router', 'Generating response…', true);
  chat = project();
  assert.equal(chat.agentWorking, false);
  assert.equal(chat.status, 'Generating response…');
  turn.result = { at: 2000, reply: 'Breakdown failed.' };
  assert.match(project().messages.at(-1).agentSteps[2].text, /needs correction/);
});
