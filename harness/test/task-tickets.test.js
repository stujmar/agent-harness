import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createTaskTickets } from '../task-tickets.js';
import { listTickets, newTicket, parseTicket, readyTickets, updateTaskTicket } from '../tickets.js';
import { requestedCoordinator, wantsPlanExecution } from '../chat-routing.js';

test('explicit coordinator requests take precedence over generic review or code', () => {
  assert.equal(requestedCoordinator('Have the tech lead look over the plan and make any needed adjustments'), 'tech-lead');
  assert.equal(requestedCoordinator('Please ask the scrum-master to turn the plan into tickets'), 'scrum-master');
  assert.equal(requestedCoordinator('Tech lead: review the plan'), 'tech-lead');
  assert.equal(requestedCoordinator('Do not ask the tech lead to implement code'), null);
  assert.equal(requestedCoordinator('Write code mentioning the tech lead'), null);
});

test('approved-plan continuation is routed to tracked execution, not a standalone developer', () => {
  for (const message of ['proceed', 'Please continue.', 'go ahead', 'Resume the plan', 'Run this plan']) {
    assert.equal(wantsPlanExecution(message), true, message);
  }
  for (const message of ['Do not run the plan', 'Plan a game', 'What should we do next?', 'continue writing this paragraph', 'yes']) {
    assert.equal(wantsPlanExecution(message), false, message);
  }
});

test('plan steps become persisted tickets with acceptance criteria, owners and dependencies', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-tickets-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'plan.md'), '# Plan: Build\nGoal: Build a page.\n## Steps\n1. [ ] [Design](01-design.md)\n2. [ ] [Build](02-build.md)\n');
  for (const [number, name, agent] of [[1, 'design', 'designer'], [2, 'build', 'developer']]) {
    await fs.writeFile(path.join(dir, `0${number}-${name}.md`),
      `# Step ${number}: ${name}\nAgent: ${agent}\nReview: ${number === 2 ? 'qa' : 'none'}\nFiles: none\nStatus: pending\nDone when: ${name} is verified.\n## Context\nComplete ${name}.\n`);
  }
  const options = {
    dir, executors: new Set(['developer', 'designer']), writers: new Set(['developer']),
    save: (file, text) => fs.writeFile(path.join(dir, file), text),
  };
  assert.deepEqual(await createTaskTickets(options), ['tickets/TASK-1.md', 'tickets/TASK-2.md']);
  const ticket = await fs.readFile(path.join(dir, 'tickets/TASK-2.md'), 'utf8');
  assert.match(ticket, /Assigned: developer/);
  assert.match(ticket, /Blocked by: \[TASK-1\]\(TASK-1.md\)/);
  assert.match(ticket, /build is verified/);
  assert.match(ticket, /\.\.\/02-build.md/);
  await fs.writeFile(path.join(dir, 'tickets/TASK-2.md'), ticket + '\nHuman note\n');
  await createTaskTickets(options);
  assert.match(await fs.readFile(path.join(dir, 'tickets/TASK-2.md'), 'utf8'), /Human note/);
  await fs.writeFile(path.join(dir, '02-build.md'), 'invalid');
  await assert.rejects(createTaskTickets(options), /Cannot create task tickets/);
});

test('the ticket board lists TASK and BUG cards in step order with their lane and owner', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ticket-board-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'tickets'));
  const save = (file, text) => fs.writeFile(path.join(dir, file), text);
  await save('tickets/TASK-2.md', '# TASK-2: Build\nStatus: pending\nAssigned: developer\nStep: [Build](../02-build.md)\nBlocked by: none\n');
  await save('tickets/TASK-1.md', '# TASK-1: Design\nStatus: done\nAssigned: designer\nStep: [Design](../01-design.md)\nBlocked by: none\n');
  await save('tickets/BUG-1.md', newTicket({ id: 1, step: 2, priority: 'blocking', status: 'open', finding: 'index.html loads Phaser from a CDN.' }));
  await save('tickets/notes.txt', 'ignored');

  await updateTaskTicket(dir, 2, { status: 'escalated', assigned: 'tech-lead', notes: 'Use the local package.' }, save);
  assert.equal(await updateTaskTicket(dir, 9, { status: 'done' }, save), null);
  assert.match(await fs.readFile(path.join(dir, 'tickets/TASK-2.md'), 'utf8'), /## Tech lead notes\n\nUse the local package\./);

  assert.deepEqual((await listTickets(dir)).map(({ id, status, assigned, priority, step }) => ({ id, status, assigned, priority, step })), [
    { id: 'TASK-1', status: 'done', assigned: 'designer', priority: null, step: 1 },
    { id: 'BUG-1', status: 'open', assigned: 'developer', priority: 'blocking', step: 2 },
    { id: 'TASK-2', status: 'escalated', assigned: 'tech-lead', priority: null, step: 2 },
  ]);
  assert.deepEqual(await listTickets(path.join(dir, 'missing')), []);
});

test('a ticket depending on a superseded finding is ready to proceed', () => {
  const resolved = parseTicket(newTicket({
    id: 1, step: 1, priority: 'blocking', status: 'superseded', finding: 'Old scope was replaced.',
  }), 'BUG-1.md');
  const waitingText = newTicket({
    id: 2, step: 1, priority: 'blocking', status: 'open', finding: 'Follow-up issue.',
  }).replace('Blocked by: none', 'Blocked by: [BUG-1](BUG-1.md)');
  const waiting = parseTicket(waitingText, 'BUG-2.md');
  assert.deepEqual(readyTickets(new Map([[1, resolved], [2, waiting]]), 1).map((ticket) => ticket.id), [2]);
});
