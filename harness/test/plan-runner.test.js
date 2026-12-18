import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, test } from 'node:test';
import { checkPlan, inspectPlan, MAX_TOTAL_STEP_ATTEMPTS, missingEvidence, missingStepPrompts, runPlan, verdictOf } from '../plan-runner.js';
import { setField, stepInstructions } from '../plan.js';
import { createLoopGuard } from '../loop-guard.js';
import { parseBugLog, qaFindings } from '../qa-findings.js';
import { newTicket } from '../tickets.js';
import { renderPng } from '../assets.js';
import { createTaskTickets } from '../task-tickets.js';

const EXECUTORS = new Set(['developer', 'writer', 'designer']);

const OVERVIEW = `# Plan: Add
Goal: An add function.
## Steps
1. [ ] [Write add](01-write-add.md)
2. [ ] [Write the readme](02-write-the-readme.md)
`;

const step = (n, title, agent, review) => `# Step ${n}: ${title}
Agent: ${agent}
Review: ${review}
Status: pending
Done when: it is done.
## Context
Do ${title}.
`;

let work; // the working folder
let dir; // its planning folder
beforeEach(async () => {
  work = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-runner-'));
  dir = path.join(work, 'planning');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'plan.md'), OVERVIEW);
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Write add', 'developer', 'qa'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Write the readme', 'writer', 'none'));
});
afterEach(() => fs.rm(work, { recursive: true, force: true }));

const read = (file) => fs.readFile(path.join(dir, file), 'utf8');
const RUN = { command: 'node --test', folder: '.', exitCode: 0, signal: null, timedOut: false, ms: 120, output: '# pass 3\n# fail 0' };

// A stand-in for the agents. `replies` maps an agent name to a function of (prompt, callNumber).
function fakeAgents(replies) {
  const calls = [];
  const run = async (name, prompt, label, policy) => {
    const n = calls.filter((c) => c.name === name).length + 1;
    calls.push({ name, prompt, label, policy });
    const handler = replies[name] ?? (name === 'scrum-master' ? 'Break the work into independently verifiable pieces.' : undefined);
    const reply = typeof handler === 'function' ? handler(prompt, n) : handler;
    const planningFile = prompt.match(/(?:Step instructions(?: and incoming hand-off context)?|Current step)\s*\((planning\/[^,\s):]+\.md)/)?.[1];
    const savedFile = prompt.match(/^--- ([^\s(]+)/m)?.[1];
    const listedFile = prompt.match(/Files it should have saved: ([^\n]+)/)?.[1]?.split(',')[0].trim();
    const stepFile = prompt.match(/^Files: ((?!none\b)[^\n]+)/im)?.[1]?.split(',')[0].trim();
    return {
      text: reply.text ?? reply, commands: reply.commands ?? [], files: reply.files ?? [],
      searches: reply.searches ?? [{ success: false }],
      inspections: reply.inspections ?? [{ tool: 'read_file', path: savedFile ?? listedFile ?? stepFile ?? planningFile ?? 'add.js' }],
      writeLimitExceeded: reply.writeLimitExceeded ?? false,
      policy,
    };
  };
  return { run, calls };
}

const HANDOFF = 'RESULT:\nWrote add.js, 3 tests pass.\nCONTEXT:\nUse add(a, b) from add.js.';

test('tech lead researches each unfinished step and its guidance reaches the executor', async () => {
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Use a pure function. Source: https://example.com/', searches: [{ query: 'pure functions', success: true }] },
    developer: 'Wrote add.js',
    'qa-reviewer': { text: 'GOOD', commands: [RUN] },
    planner: HANDOFF,
    writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.deepEqual(calls.map((call) => call.name), ['tech-lead', 'developer', 'qa-reviewer', 'planner', 'tech-lead', 'writer', 'planner']);
  assert.match(calls[0].prompt, /Use web_search/);
  assert.match(calls[1].prompt, /Technical lead guidance.*Use a pure function/s);
  assert.match(result, /All 2 remaining steps/);
});

test('ordinary preparation leaves a task pending until execution instead of escalating it', async () => {
  await createTaskTickets({ dir, executors: EXECUTORS, save: (file, text) => fs.writeFile(path.join(dir, file), text) });
  const task = () => fsSync.readFileSync(path.join(dir, 'tickets/TASK-1.md'), 'utf8');
  const agents = fakeAgents({
    'tech-lead': () => {
      if (!/Status: done/.test(task())) assert.match(task(), /Status: pending\nAssigned: developer/);
      return { text: 'Use a pure function.', searches: [{ success: true }] };
    },
    developer: () => {
      assert.match(task(), /Status: in progress\nAssigned: developer/);
      return 'Wrote add.js';
    },
    'qa-reviewer': () => {
      assert.match(task(), /Status: review/);
      return { text: 'GOOD', commands: [RUN] };
    },
    planner: HANDOFF,
    writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /All 2 remaining steps/);
  assert.match(task(), /Status: done/);
});

test('initial preparation of a file-free conceptual step accepts the supplied context with a search attempt', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Describe the game concept', 'writer', 'none').replace('Status: pending', 'Files: none\nStatus: pending'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'),
    step(2, 'Write the readme', 'writer', 'none').replace('Status: pending', 'Files: none\nStatus: pending'));
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Keep the story short.', inspections: [], searches: [{ query: 'story beats', success: true }] },
    writer: 'ok',
    planner: HANDOFF,
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run, coordinators: true }), /All 2 remaining steps/);
  const preparation = calls.filter((call) => call.name === 'tech-lead');
  assert.equal(preparation.length, 2);
  assert.match(preparation[0].prompt, /saves no files.*do not need to read files/);
});

test('a file-free designer step is accepted as a text deliverable and design QA can inspect its planning record', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Describe the game concept', 'designer', 'design').replace('Status: pending', 'Files: none\nStatus: pending'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'),
    step(2, 'Write the readme', 'writer', 'none').replace('Status: pending', 'Files: none\nStatus: done'));
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Keep the concept concise.', searches: [{ success: true }] },
    designer: 'A short, complete game concept.',
    'design-qa': {
      text: 'GOOD',
      inspections: [{ tool: 'read_file', path: 'planning/01-write-add.md' }],
    },
    planner: HANDOFF,
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['designer']), run, coordinators: true });
  assert.match(result, /All 1 remaining step/);
  assert.ok(calls.some((call) => call.name === 'design-qa'));
  assert.match(await read('01-write-add.md'), /Status: done/);
});

test('planner reassessment supersedes old bug tickets and carries their findings into the rewritten context', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Describe the game concept', 'writer', 'none').replace('Status: pending', 'Files: none\nStatus: pending'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'),
    step(2, 'Write the readme', 'writer', 'none').replace('Status: pending', 'Files: none\nStatus: pending'));
  await fs.mkdir(path.join(dir, 'tickets'));
  await fs.writeFile(path.join(dir, 'tickets/BUG-1.md'), newTicket({
    id: 1, step: 1, priority: 'blocking', status: 'open', finding: 'The concept does not identify a target player.',
  }));
  await fs.writeFile(path.join(dir, 'bugs.md'),
    '# QA bug log\n\n## BUG-1\nPriority: blocking\nStatus: open\nStep: 1\nFinding: The concept does not identify a target player.\n');
  const rewrite = {
    action: 'rewrite', reason: 'Give the step a concrete audience and acceptance criteria.',
    steps: [{
      title: 'Define the game concept', agent: 'writer', review: 'none', files: [],
      doneWhen: 'The concept identifies its target player and core experience.',
      context: 'Write a concise game concept.',
    }],
  };
  const { run, calls } = fakeAgents({
    'tech-lead': (_prompt, n) => {
      if (n <= 2) throw new Error('temporary model outage');
      return { text: 'Use the carried finding as a concrete acceptance criterion.', searches: [{ success: true }] };
    },
    writer: 'A concise concept for new players with a clear core experience.',
    planner: (prompt) => prompt.startsWith('REASSESS') ? JSON.stringify(rewrite) : HANDOFF,
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.match(result, /Planner rewrote step 1/);
  assert.match(result, /All 2 remaining steps/);
  assert.match(await read('01-write-add.md'), /The concept does not identify a target player/);
  assert.match(await read('tickets/BUG-1.md'), /Status: superseded/);
  assert.match(await read('tickets/BUG-1.md'), /finding has been carried into planning\/01-write-add\.md/);
  assert.equal(parseBugLog(await read('bugs.md'))[0].status, 'superseded');
  const techLeadCalls = calls.filter((call) => call.name === 'tech-lead');
  assert.deepEqual(techLeadCalls[0].policy.blockedTools, ['write_plan_file', 'check_plan']);
  assert.ok(calls.some((call) => call.name === 'planner' && call.prompt.startsWith('REASSESS')));
});

test('bug investigation still requires inspection, and the error names only the missing evidence', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Write add', 'developer', 'qa').replace('Status: pending', 'Files: add.js\nStatus: pending'));
  await fs.mkdir(path.join(dir, 'tickets'));
  await fs.writeFile(path.join(dir, 'tickets/BUG-1.md'), newTicket({ id: 1, step: 1, priority: 'blocking', status: 'open', finding: 'add.js: wrong sum.' }));
  const { run, calls } = fakeAgents({
    'tech-lead': (_prompt, n) => ({
      text: 'Fix the sum.',
      inspections: [{ tool: 'read_file', path: 'planning/01-write-add.md' }],
      searches: n === 1 ? [{ success: true }] : [],
    }),
    planner: 'not json',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.match(result, /Cannot prepare step 1: Tech lead investigation is missing inspection of the affected project files within the selected working directory \(not planning\/\).*web search succeeded: 1 of 1\)/);
  assert.doesNotMatch(result, /web_search attempt/);
  const retry = calls.filter((call) => call.name === 'tech-lead')[1];
  assert.match(retry.prompt, /missing evidence: inspection of the affected project files within the selected working directory/);
  assert.doesNotMatch(retry.prompt, /Call web_search now/);
  assert.match(result, /Planner reassessment failed: the planner did not propose a valid rewrite or split/);
  assert.equal(calls.filter((call) => call.name === 'planner' && call.prompt.startsWith('REASSESS')).length, 2);
  assert.match(await runPlan({ dir, executors: EXECUTORS, run, coordinators: true }), /already reassessed this step once/);
});

test('a failed run brings the planner back to split the step, renumbering later steps and tickets', async () => {
  await createTaskTickets({ dir, executors: EXECUTORS, save: (file, text) => fs.writeFile(path.join(dir, file), text) });
  const split = {
    action: 'split', reason: 'The add step mixed implementation and verification.',
    steps: [
      { title: 'Write add core', agent: 'developer', review: 'qa', files: [], doneWhen: 'add exists.', context: 'Write add(a, b).' },
      { title: 'Check add', agent: 'developer', review: 'qa', files: [], doneWhen: 'add is tested.', context: 'Test add(a, b).' },
    ],
  };
  const { run, calls } = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Try again.' }),
    developer: 'Wrote add.js',
    'qa-reviewer': (prompt) => /Write add core|Check add/.test(prompt)
      ? { text: 'GOOD\nTicket: BUG-1 FIXED', commands: [RUN] }
      : { text: 'NEEDS WORK\nBug: [blocking] add.js: too much in one step.', commands: [RUN] },
    planner: (prompt) => prompt.startsWith('REASSESS') ? JSON.stringify(split) : HANDOFF,
    writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.match(result, /Planner split step 1 into 2 smaller steps/);
  assert.match(result, /All 3 remaining steps/);
  assert.equal(calls.filter((call) => call.prompt.startsWith('REASSESS')).length, 1);
  assert.ok(calls.some((call) => call.name === 'scrum-master' && call.prompt.startsWith('RECOVERY')));
  assert.match(await read('01-write-add.md'), /# Step 1: Write add core[\s\S]*Status: done[\s\S]*## Reassessment/);
  assert.match(await read('02-check-add.md'), /# Step 2: Check add[\s\S]*Status: done/);
  assert.match(await read('03-write-the-readme.md'), /# Step 3: Write the readme/);
  await assert.rejects(read('02-write-the-readme.md'), { code: 'ENOENT' });
  assert.match(await read('plan.md'), /1\. \[x\] \[Write add core\]\(01-write-add\.md\)\n2\. \[x\] \[Check add\]\(02-check-add\.md\)\n3\. \[x\] \[Write the readme\]\(03-write-the-readme\.md\)/);
  assert.match(await read('tickets/TASK-3.md'), /Write the readme[\s\S]*03-write-the-readme\.md/);
  assert.match(await read('tickets/TASK-2.md'), /Check add/);
  assert.equal(JSON.parse(await read('run-state.json'))[2].reassessed, 1);
  const state = JSON.parse(await read('run-state.json'));
  assert.equal(state[1].budget.id, state[2].budget.id);
  assert.equal(state[1].budget.attempts, 7);
  assert.equal(state[2].budget.attempts, 7);
});

test('an executor that times out has the scrum master split the step, and the developer resumes with the first piece', async () => {
  const deadline = Object.assign(new Error('Agent invocation exceeded its 600000 ms deadline.'), { name: 'TimeoutError', code: 'AGENT_DEADLINE' });
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Use a simple implementation.', searches: [{ success: true }] },
    developer: (prompt, n) => {
      if (n === 1) throw deadline;
      return { text: 'Wrote add.js', commands: [RUN] };
    },
    'qa-reviewer': { text: 'GOOD\nTests: pass', commands: [RUN] },
    'scrum-master': 'Piece 1: write add(a, b) in add.js. Piece 2: test add(a, b).',
    planner: HANDOFF,
    writer: 'ok',
  });
  await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  const scrum = calls.filter((call) => call.name === 'scrum-master');
  assert.equal(scrum.length, 1, 'the scrum master splits a timed-out step once');
  assert.match(scrum[0].prompt, /TIMEOUT SPLIT/);
  assert.match(scrum[0].prompt, /ran out of time/);
  const developer = calls.filter((call) => call.name === 'developer');
  assert.match(developer[1].prompt, /Scrum split this step after a timeout[\s\S]*Piece 1: write add\(a, b\) in add\.js/);
  assert.ok(!calls.some((call) => call.name === 'planner' && call.prompt.startsWith('REASSESS')), 'the planner is not asked to split a timeout');
  assert.ok(!calls.some((call) => call.name === 'tech-lead' && /^(ESCALATION|RECOVERY)/.test(call.prompt)), 'a timeout is not escalated to the tech lead');
});

test('a second timeout after the scrum split pauses the step without splitting again', async () => {
  const deadline = Object.assign(new Error('Agent invocation exceeded its 600000 ms deadline.'), { name: 'TimeoutError', code: 'AGENT_DEADLINE' });
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Use a simple implementation.', searches: [{ success: true }] },
    developer: () => { throw deadline; },
    'scrum-master': 'Piece 1: write add(a, b) in add.js.',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.match(result, /paused \(timed_out\)[\s\S]*No replanning was triggered/);
  assert.equal(calls.filter((call) => call.name === 'scrum-master').length, 1);
  assert.equal(calls.filter((call) => call.name === 'developer').length, 2);
});

test('a user cancellation still stops the step without asking the scrum master', async () => {
  const cancelled = Object.assign(new Error('Agent invocation was cancelled.'), { name: 'InvocationCancelledError' });
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Use a simple implementation.', searches: [{ success: true }] },
    developer: () => { throw cancelled; },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.match(result, /paused \(execution_incomplete\)[\s\S]*No replanning was triggered/);
  assert.ok(!calls.some((call) => call.name === 'scrum-master'));
});

test('design QA runs automatically for PNGs and a false GOOD cannot bypass binary validation', async () => {
  const file = 'assets/tile.png';
  const { run, calls } = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Ask designer to use Canvas render_png, then decode the result.' }),
    developer: () => {
      fsSync.mkdirSync(path.join(work, 'assets'), { recursive: true });
      fsSync.writeFileSync(path.join(work, file), 'iVBOR base64 text, not an image');
      return { text: 'Created tile.png.', files: [file] };
    },
    'qa-reviewer': {
      text: 'GOOD\nTests: not applicable', inspections: [{ tool: 'validate_assets', path: file }],
    },
    'design-qa': {
      text: 'GOOD', inspections: [{ tool: 'validate_assets', path: file }],
    },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.match(result, /not accepted/);
  assert.ok(calls.some((call) => call.name === 'design-qa' && call.prompt.includes('Decode these actual assets')));
  assert.ok(parseBugLog(await read('bugs.md')).some((bug) => bug.status === 'open' && /complete binary PNG/.test(bug.finding)));
  assert.match(await read('01-write-add.md'), /Status: needs work/);
  assert.ok(calls.some((call) => call.prompt.startsWith('ESCALATION') && /No progress/.test(call.prompt)));
});

test('unchanged deliverables trigger investigation once, persist the pause, and allow a changed implementation', async () => {
  const broken = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Change the implementation and verify the result, not just its existence.' }),
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'add.js'), 'export const add = () => 0;');
      return { text: 'Implemented add.js.', files: ['add.js'] };
    },
    'qa-reviewer': { text: 'NEEDS WORK\nBug: [blocking] add.js: incorrect result.', commands: [RUN] },
  });
  await runPlan({ dir, executors: EXECUTORS, run: broken.run, coordinators: true });
  assert.equal(broken.calls.filter((call) => call.name === 'developer').length, 3);
  assert.ok(broken.calls.some((call) => call.prompt.startsWith('ESCALATION') && /unchanged/.test(call.prompt)));
  const count = broken.calls.length;
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: broken.run, coordinators: true }), /Repeating "proceed" will not reset/);
  assert.equal(broken.calls.length, count);
  await fs.writeFile(path.join(work, 'add.js'), 'export const add = (a, b) => a + b;');
  const fixed = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Verify the changed add function.' }),
    developer: { text: 'Verified corrected add.js.', files: ['add.js'] },
    'qa-reviewer': { text: 'GOOD\nTicket: BUG-1 FIXED', commands: [RUN] },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: fixed.run, coordinators: true }), /All 2 remaining steps/);
});

test('retry budget persists across proceed requests even when no files were saved', async () => {
  const agents = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Implement the missing work.' }),
    developer: 'The work is complete.',
    'qa-reviewer': (_prompt, n) => ({ text: `NEEDS WORK\nBug: [blocking] add.js: missing requirement ${n}.`, commands: [RUN] }),
  });
  await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.equal(agents.calls.filter((call) => call.name === 'developer').length, MAX_TOTAL_STEP_ATTEMPTS);
  const before = agents.calls.length;
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /recovery paused/);
  assert.equal(agents.calls.length, before);
});

test('an empty executor reply reports missing files after real work instead of hiding the blocker', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Set up', 'developer', 'qa').replace('Status: pending', 'Files: index.html, webpack.config.js\nStatus: pending'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Write the readme', 'writer', 'none').replace('Status: pending', 'Status: done'));
  const agents = fakeAgents({
    'tech-lead': 'Complete both files.',
    developer: (prompt, n) => {
      if (n === 1) {
        fsSync.writeFileSync(path.join(work, 'index.html'), 'page');
        return { text: '', files: ['index.html'] };
      }
      assert.match(prompt, /These files were not saved: webpack\.config\.js/);
      fsSync.writeFileSync(path.join(work, 'webpack.config.js'), 'config');
      return { text: 'Saved config.', files: ['webpack.config.js'] };
    },
    'qa-reviewer': { text: 'GOOD', commands: [RUN] },
    planner: HANDOFF,
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /All 1 remaining step/);
  assert.equal(agents.calls.filter((call) => call.name === 'developer').length, 2);
});

test('recorded work with an empty executor reply is reviewed rather than accepted without evidence', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Write add', 'developer', 'qa').replace('Status: pending', 'Files: add.js\nStatus: pending'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Write the readme', 'writer', 'none').replace('Status: pending', 'Status: done'));
  const agents = fakeAgents({
    'tech-lead': 'Implement add.',
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'add.js'), 'export const add = (a, b) => a + b;');
      return { text: '', files: ['add.js'] };
    },
    'qa-reviewer': (prompt) => {
      assert.match(prompt, /executor returned no final text/i);
      assert.match(prompt, /export const add/);
      return { text: 'GOOD', commands: [RUN] };
    },
    planner: HANDOFF,
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /All 1 remaining step/);
  assert.equal(agents.calls.filter((call) => call.name === 'developer').length, 1);
  assert.equal(agents.calls.filter((call) => call.name === 'qa-reviewer').length, 1);
});

for (const interruptedText of ['', 'The remaining setup file needs user input.']) {
  test(`write-limited setup continues locally before QA (${JSON.stringify(interruptedText)})`, async () => {
    let executions = 0;
    const agents = fakeAgents({
      'tech-lead': { text: 'Complete the setup locally.', searches: [{ success: true }] },
      developer: (prompt) => {
        executions++;
        if (executions === 1) {
          return { text: interruptedText, files: ['setup.md'], writeLimitExceeded: true };
        }
        assert.match(prompt, /file-write budget/);
        assert.match(prompt, /Already saved: setup\.md/);
        assert.match(prompt, /within the selected working directory/);
        assert.match(prompt, /read and reuse the saved files/);
        return { text: 'Completed the remaining setup.', files: ['usage.md'] };
      },
      'qa-reviewer': (prompt) => {
        assert.equal(executions, 2, 'QA must not review write-interrupted work');
        assert.match(prompt, /--- setup\.md ---/);
        assert.match(prompt, /--- usage\.md ---/);
        return 'GOOD\nTests: not applicable; documentation setup.';
      },
      planner: HANDOFF,
      writer: 'ok',
    });
    await fs.writeFile(path.join(work, 'setup.md'), 'Local project setup.');
    await fs.writeFile(path.join(work, 'usage.md'), 'Local project usage.');
    const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
    assert.match(result, /All 2 remaining steps/);
    assert.equal(executions, 2);
    assert.equal(agents.calls.filter((call) => call.name === 'qa-reviewer').length, 1);
    await assert.rejects(read('bugs.md'), { code: 'ENOENT' });
    assert.match(await read('01-write-add.md'), /Status: done/);
  });
}

test('unresolved QA investigation is coordinated and its saved checkpoint can still resume review', async () => {
  const agents = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Read add.js and write meaningful tests.' }),
    developer: { text: 'Verified add.js.', files: ['add.js'] },
    'qa-reviewer': { text: 'NEEDS WORK\nBug: [blocking] add.js: missing.', commands: [RUN], inspections: [], searches: [] },
    planner: '',
  });
  await fs.writeFile(path.join(work, 'add.js'), `export const add = () => 0;\n${'// padding\n'.repeat(400)}`);
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.match(result, /review recovery \(review_incomplete\)/);
  assert.match(result, /Planner reassessment failed/);
  assert.ok(agents.calls.some((call) => call.name === 'qa-reviewer' && /Evidence missing:.*inspect/s.test(call.prompt)));
  await assert.rejects(read('bugs.md'), { code: 'ENOENT' });
  assert.equal(agents.calls.filter((call) => call.name === 'developer').length, 1);
  assert.equal(agents.calls.filter((call) => call.name === 'qa-reviewer').length, 4);
  assert.ok(agents.calls.some((call) => call.name === 'tech-lead' && call.prompt.startsWith('ESCALATION')));
  assert.ok(agents.calls.some((call) => call.name === 'scrum-master'));
  assert.ok(agents.calls.some((call) => call.name === 'planner'));
  assert.match(await read('01-write-add.md'), /Status: needs work/);
  assert.equal(JSON.parse(await read('run-state.json'))[1].reviewRecoveries, 1);
  const recovered = fakeAgents({
    developer: () => { throw new Error('must not execute the saved work again'); },
    'qa-reviewer': { text: 'GOOD', commands: [RUN] },
    planner: HANDOFF,
    writer: 'ok',
    'tech-lead': { text: 'Advice', searches: [{ success: true }] },
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: recovered.run, coordinators: true }), /All 2 remaining steps/);
  assert.equal(recovered.calls[0].name, 'qa-reviewer');
  assert.ok(!recovered.calls.some((call) => call.name === 'developer'));
});

test('tech lead recovers an incomplete QA review without re-executing saved work', async () => {
  await fs.mkdir(path.join(dir, 'tickets'));
  await fs.writeFile(path.join(dir, 'tickets/TASK-1.md'), TASK_1);
  await fs.writeFile(path.join(work, 'add.js'), `export const add = (a, b) => a + b;\n${'// padding\n'.repeat(400)}`);
  const agents = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Inspect add.js and run its tests before deciding.' }),
    developer: { text: 'Saved add.js.', files: ['add.js'] },
    'qa-reviewer': (prompt, n) => {
      if (n <= 2) return { text: 'GOOD', inspections: [], commands: [RUN] };
      assert.match(prompt, /Tech lead review recovery guidance:\nInspect add.js/);
      assert.match(prompt, /--- add\.js \(first 3000 of/);
      assert.match(fsSync.readFileSync(path.join(dir, 'tickets/TASK-1.md'), 'utf8'), /Status: review\nAssigned: qa-reviewer/);
      return { text: 'GOOD', commands: [RUN] };
    },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /All 2 remaining steps/);
  assert.equal(agents.calls.filter((call) => call.name === 'developer').length, 1);
  assert.equal(agents.calls.filter((call) => call.name === 'qa-reviewer').length, 3);
  assert.ok(!agents.calls.some((call) => call.name === 'scrum-master'));
  await assert.rejects(read('bugs.md'), { code: 'ENOENT' });
  assert.equal(JSON.parse(await read('run-state.json'))[1].reviewPending, undefined);
  assert.match(await read('tickets/TASK-1.md'), /Status: done/);
});

test('an oversized recovery proposal is corrected into bounded tracked work with saved artifacts preserved', async () => {
  const source = `export const add = (a, b) => a + b;\n${'// padding\n'.repeat(400)}`;
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Write add', 'developer', 'qa').replace('Status: pending', 'Files: add.js\nStatus: pending'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'),
    step(2, 'Write the readme', 'writer', 'none').replace('Status: pending', 'Status: done'));
  await createTaskTickets({ dir, executors: EXECUTORS, save: (file, text) => fs.writeFile(path.join(dir, file), text) });
  const proposal = JSON.stringify({
    action: 'split', reason: 'Verify saved implementation separately from remaining usage work.',
    steps: [
      { title: 'Verify saved add', agent: 'developer', review: 'qa', files: ['add.js'], doneWhen: 'Addition tests pass.', context: 'Inspect and reuse add.js; run addition tests.' },
      { title: 'Describe usage', agent: 'writer', review: 'none', files: [], doneWhen: 'Usage is described.', context: 'Describe the verified API.' },
    ],
  });
  const oversized = JSON.stringify({
    action: 'split', reason: 'One task per check.',
    steps: Array.from({ length: 6 }, (_, i) => ({
      title: `Check ${i + 1}`, agent: 'developer', review: 'qa',
      type: 'verification', verify: 'npm exec example',
      files: i === 0 ? ['add.js', 'src/main.js'] : [],
      doneWhen: 'Check succeeds.', context: 'Check setup.',
    })),
  });
  let reassessments = 0;
  const agents = fakeAgents({
    'tech-lead': (prompt) => {
      if (!prompt.startsWith('ESCALATION')) return { text: 'Inspect existing add.js and verify it.', searches: [{ success: true }] };
      assert.match(prompt, /original Context, Done when and required files are authoritative/);
      assert.match(prompt, /Do not add optional restructuring/);
      return JSON.stringify({ agent: 'developer', instructions: 'Inspect existing add.js and verify it.' });
    },
    developer: (prompt, n) => {
      if (n === 1) fsSync.writeFileSync(path.join(work, 'add.js'), source);
      else {
        assert.match(prompt, /Saved work awaiting verification \(not accepted\)/);
        assert.match(prompt, /do not recreate saved work/);
        assert.equal(fsSync.readFileSync(path.join(work, 'add.js'), 'utf8'), source);
      }
      return { text: 'Saved add.js.', files: ['add.js'], commands: [RUN] };
    },
    'qa-reviewer': (_prompt, n) => n <= 4
      ? { text: 'GOOD', inspections: [], commands: [RUN] }
      : { text: 'GOOD', commands: [RUN] },
    'scrum-master': (prompt) => {
      assert.match(prompt, /Saved work awaiting verification.*add\.js/s);
      assert.match(prompt, /follow-up tasks/);
      assert.match(prompt, /into 2-4 small/);
      assert.match(prompt, /Recovery guidance is advisory, not new acceptance criteria/);
      return 'Verify existing add.js first, then describe usage.';
    },
    planner: (prompt) => {
      if (!prompt.startsWith('REASSESS')) return HANDOFF;
      assert.match(prompt, /Saved work awaiting verification \(not accepted\).*add\.js/s);
      if (++reassessments === 1) return oversized;
      assert.match(prompt, /"split" needs 2-4 steps; received 6/);
      assert.match(prompt, /capability_blocked: Verify command cannot run: npm may only/);
      assert.match(prompt, /adds out-of-scope deliverables: src\/main\.js/);
      assert.match(prompt, /Previous proposal:\n.*"Check 6"/s);
      return proposal;
    },
    writer: 'Use add(1, 2) to get 3.',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.match(result, /Planner split step 1 into 2 smaller steps/);
  assert.match(result, /All 2 remaining steps/);
  assert.equal(agents.calls.filter((call) => call.name === 'scrum-master').length, 1);
  assert.equal(reassessments, 2);
  assert.equal(agents.calls.filter((call) => call.name === 'developer').length, 2);
  assert.match(await read('tickets/TASK-1.md'), /Status: done/);
  assert.match(await read('tickets/TASK-2.md'), /Status: done/);
  await assert.rejects(read('bugs.md'), { code: 'ENOENT' });
  const state = JSON.parse(await read('run-state.json'));
  assert.equal(state[1].budget.id, state[2].budget.id);
  assert.equal(state[1].budget.attempts, 3);
});

test('failed recovery reports all proposal errors and preserves the checkpoint and original tickets', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Write add', 'developer', 'qa').replace('Status: pending', 'Files: add.js\nVerify: node --version\nStatus: pending'));
  await createTaskTickets({ dir, executors: EXECUTORS, save: (file, text) => fs.writeFile(path.join(dir, file), text) });
  let reassessments = 0;
  const agents = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Verify only the existing add.js.' }),
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'add.js'), `export const add = (a, b) => a + b;\n${'// padding\n'.repeat(400)}`);
      return { text: 'Saved add.js.', files: ['add.js'], commands: [{ ...RUN, command: 'node --version', output: 'v22.0.0' }] };
    },
    'qa-reviewer': { text: 'GOOD', inspections: [], commands: [RUN] },
    planner: () => JSON.stringify({
      action: 'split', reason: 'Optional restructuring.',
      steps: Array.from({ length: ++reassessments === 1 ? 6 : 7 }, (_, i) => ({
        title: `Extra check ${i + 1}`, agent: 'developer', review: 'none',
        type: 'verification', verify: 'npm exec example',
        files: i === 0 ? ['src/main.js', 'node_modules'] : [],
        doneWhen: 'Check succeeds.', context: 'Restructure the project.',
      })),
    }),
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.match(result, /Planner reassessment failed:.*\n- "split" needs 2-4 steps; received 7/);
  assert.match(result, /capability_blocked: Verify command cannot run: npm may only/);
  assert.match(result, /These files must still be saved by one of the new steps: add\.js/);
  assert.match(result, /adds out-of-scope deliverables: src\/main\.js, node_modules/);
  assert.match(result, /must retain original artifact reviews: qa/);
  assert.match(result, /Replacement tasks must retain original reviews: qa/);
  assert.match(result, /Replacement tasks must retain the original Verify command: node --version/);
  assert.match(await read('tickets/TASK-1.md'), /Status: escalated\nAssigned: scrum-master/);
  assert.match(await read('tickets/TASK-1.md'), /received 7/);
  assert.match(await read('01-write-add.md'), /### Planner recovery/);
  assert.match(await read('01-write-add.md'), /received 7/);
  assert.match(await read('01-write-add.md'), /Files: add\.js/);
  assert.equal(await read('plan.md'), OVERVIEW);
  const state = JSON.parse(await read('run-state.json'));
  assert.deepEqual(state[1].reviewPending.files, ['add.js']);
  assert.equal(state[1].reviewRecoveries, 1);
  assert.match(state[1].feedback, /received 7/);
  assert.equal(agents.calls.filter((call) => call.name === 'developer').length, 1);
  state[1].stagnant = 1;
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify(state));
  const resumed = fakeAgents({
    'qa-reviewer': { text: 'GOOD', commands: [RUN] },
    planner: HANDOFF, writer: 'ok', 'tech-lead': 'Advice',
    developer: () => { throw new Error('saved work must not be re-executed'); },
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: resumed.run, coordinators: true }), /All 2 remaining steps/);
  assert.equal(resumed.calls[0].name, 'qa-reviewer');
  assert.ok(!resumed.calls.some((call) => call.name === 'developer'));
});

test('review inspection evidence is retained when the retry supplies missing tests', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    withFiles(step(1, 'Create add.js', 'developer', 'qa'), 'add.js'));
  await fs.writeFile(path.join(work, 'add.js'), `export const add = (a, b) => a + b;\n${'// padding\n'.repeat(400)}`);
  const agents = fakeAgents({
    'tech-lead': { text: 'Advice', searches: [{ success: true }] },
    developer: { text: 'Saved add.', files: ['add.js'] },
    'qa-reviewer': (_prompt, n) => n === 1
      ? { text: 'GOOD', inspections: [{ tool: 'read_file', path: 'add.js' }], searches: [] }
      : { text: 'GOOD', inspections: [], searches: [], commands: [RUN] },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /All 2 remaining steps/);
  assert.equal(agents.calls.filter((call) => call.name === 'qa-reviewer').length, 2);
});

test('a saved pending review with a confirmed write interruption resumes development before QA', async () => {
  await fs.writeFile(path.join(work, 'setup.md'), 'Partial setup.');
  const interrupted = fakeAgents({
    'tech-lead': 'Advice',
    developer: { text: 'Partial setup.', files: ['setup.md'] },
    'qa-reviewer': { text: 'BLOCKED\nReview incomplete: Cannot inspect setup.', inspections: [], searches: [] },
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: interrupted.run, coordinators: true }), /review_incomplete/);
  const state = JSON.parse(await read('run-state.json'));
  state[1].reviewPending.writeLimitExceeded = true;
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify(state));
  const recovered = fakeAgents({
    developer: (prompt) => {
      assert.match(prompt, /file-write budget/);
      assert.match(prompt, /Already saved: setup\.md/);
      return { text: 'Completed setup.', files: ['setup.md'] };
    },
    'qa-reviewer': 'GOOD\nTests: not applicable; documentation.',
    planner: HANDOFF,
    writer: 'ok',
    'tech-lead': 'Advice',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: recovered.run, coordinators: true }), /All 2 remaining steps/);
  const development = recovered.calls.findIndex((call) => call.name === 'developer');
  const review = recovered.calls.findIndex((call) => call.name === 'qa-reviewer');
  assert.ok(development >= 0 && review > development, 'development must resume before QA reviews the saved work');
  assert.equal(JSON.parse(await read('run-state.json'))[1].reviewPending, undefined);
});

test('a shared step deadline includes preparation and starts only one bounded recovery', async () => {
  let clock = 0;
  const agents = fakeAgents({
    'tech-lead': () => { clock += 40; return { text: 'Advice', searches: [{ success: true }] }; },
    developer: () => { clock += 70; return 'Saved work.'; },
    'scrum-master': '',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true, now: () => clock, stepTimeoutMs: 100 });
  assert.match(result, /budget_exhausted[\s\S]*scrum master returned no breakdown/);
  assert.deepEqual(agents.calls.map((call) => call.name), ['tech-lead', 'developer', 'tech-lead', 'scrum-master']);
  assert.equal(agents.calls[1].policy.timeoutMs, 60);
  const state = JSON.parse(await read('run-state.json'));
  assert.equal(state[1].budget.recovery.startElapsedMs, 110);
  assert.equal(state[1].budget.elapsedMs, 150);
  const count = agents.calls.length;
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true, now: () => clock, stepTimeoutMs: 100 }), /Coordinated recovery did not finish/);
  assert.equal(agents.calls.length, count);
});

test('a process restart charges interrupted model time to the persisted task budget', async () => {
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
    1: {
      attempts: 1, files: [], fingerprint: '', feedback: '',
      budget: { id: 'original-task', attempts: 1, elapsedMs: 20, startedAt: 100 },
    },
  }));
  const agents = fakeAgents({ 'tech-lead': '' });
  assert.match(await runPlan({
    dir, executors: EXECUTORS, run: agents.run, coordinators: true, now: () => 250, stepTimeoutMs: 100,
  }), /tech lead returned no guidance/);
  assert.equal(agents.calls.length, 1);
  const budget = JSON.parse(await read('run-state.json'))[1].budget;
  assert.equal(budget.elapsedMs, 170);
  assert.equal(budget.recovery.startElapsedMs, 170);
  assert.equal(budget.startedAt, undefined);
});

test('split steps share the original ceiling and a failed coordinated recovery cannot reset it', async () => {
  const proposal = {
    action: 'split', reason: 'Separate core work and verification.',
    steps: [
      { title: 'Write core', agent: 'developer', review: 'qa', files: [], doneWhen: 'Core is ready.', context: 'Write the core.' },
      { title: 'Verify core', agent: 'developer', review: 'qa', files: [], doneWhen: 'Core is verified.', context: 'Check the core.' },
    ],
  };
  const agents = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Try a concrete fix.' }),
    developer: 'Updated the implementation.',
    'qa-reviewer': (prompt) => ({
      text: `NEEDS WORK\nBug: [blocking] add.js: ${prompt.includes('Write core') ? 'core still missing' : 'original work incomplete'}.`,
      commands: [RUN],
    }),
    planner: (prompt) => prompt.startsWith('REASSESS') ? JSON.stringify(proposal) : HANDOFF,
    'scrum-master': (_prompt, n) => n === 1 ? 'Split core work from verification.' : '',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.match(result, /Shared recovery budget exhausted[\s\S]*scrum master returned no breakdown/);
  assert.equal(agents.calls.filter((call) => call.name === 'developer').length, MAX_TOTAL_STEP_ATTEMPTS);
  const state = JSON.parse(await read('run-state.json'));
  assert.equal(state[1].budget.attempts, MAX_TOTAL_STEP_ATTEMPTS);
  assert.equal(state[2].budget.attempts, MAX_TOTAL_STEP_ATTEMPTS);
  const count = agents.calls.length;
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /Coordinated recovery did not finish/);
  assert.equal(agents.calls.length, count);
});

test('an exhausted setup step is investigated, split into tracked tasks and completed within one shared allowance', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), `# Step 1: Set up project
Agent: developer
Review: qa
Files: index.html, package.json, webpack.config.js
Status: needs work
Done when: The project files are configured.
## Context
Set up the project.
## Reviews
Your last reply was empty.
`);
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Write the readme', 'writer', 'none').replace('Status: pending', 'Status: done'));
  await createTaskTickets({ dir, executors: EXECUTORS, save: (file, text) => fs.writeFile(path.join(dir, file), text) });
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
    1: { attempts: 3, files: ['index.html', 'package.json', 'webpack.config.js'], fingerprint: 'old', feedback: 'Your last reply was empty.',
      budget: { id: 'original-setup', attempts: 3, elapsedMs: 600006 } },
  }));
  const split = {
    action: 'split', reason: 'Separate the page from the build configuration.',
    steps: [
      { title: 'Create page', agent: 'developer', review: 'qa', files: ['index.html'], doneWhen: 'The page exists.', context: 'Create index.html.' },
      { title: 'Configure build', agent: 'developer', review: 'qa', files: ['package.json', 'webpack.config.js'], doneWhen: 'Build configuration exists.', context: 'Create the build configuration.' },
    ],
  };
  const agents = fakeAgents({
    'tech-lead': (prompt) => ({ text: prompt.startsWith('RECOVERY') ? 'Build the page first, then configure the build.' : 'Implement the assigned piece.', searches: [{ success: true }] }),
    'scrum-master': 'First create the page; then configure the build and verify it.',
    planner: (prompt) => prompt.startsWith('REASSESS') ? JSON.stringify(split) : HANDOFF,
    developer: (prompt) => {
      const files = prompt.includes('CURRENT TASK: Step 1') ? ['index.html'] : ['package.json', 'webpack.config.js'];
      for (const file of files) fsSync.writeFileSync(path.join(work, file), 'configured');
      return { text: `Saved ${files.join(', ')}.`, files };
    },
    'qa-reviewer': { text: 'GOOD', commands: [RUN] },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.match(result, /Planner split step 1 into 2 smaller steps/);
  assert.match(result, /All 2 remaining steps/);
  const recoveryCalls = agents.calls.filter((call) => call.prompt.startsWith('RECOVERY'));
  assert.deepEqual(recoveryCalls.map((call) => call.name), ['tech-lead', 'scrum-master']);
  assert.match(recoveryCalls[0].prompt, /Your last reply was empty/);
  const reassessment = agents.calls.find((call) => call.prompt.startsWith('REASSESS'));
  assert.match(reassessment.prompt, /First create the page/);
  assert.match(reassessment.prompt, /Current workspace state of this step's Files, checked just now[\s\S]*- package\.json: does not exist; this step needs a file\./);
  assert.deepEqual(reassessment.policy.blockedTools, ['write_plan_file', 'check_plan']);
  const state = JSON.parse(await read('run-state.json'));
  assert.equal(state[1].budget.attempts, 5);
  assert.deepEqual(state[1].budget, state[2].budget);
  assert.equal(state[1].budget.recovery.startAttempts, 3);
  assert.equal(state[1].budget.recovery.startElapsedMs, 600006);
  assert.equal(state[1].budget.recovery.stage, 'execution');
  assert.match(await read('tickets/TASK-1.md'), /Status: done/);
  assert.match(await read('tickets/TASK-2.md'), /Status: done/);
});

test('an interrupted coordinated recovery is not restarted or granted a second allowance', async () => {
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
    1: { attempts: 3, files: [], fingerprint: '', feedback: 'stalled',
      budget: { id: 'task', attempts: 3, elapsedMs: 600010,
        recovery: { stage: 'planning', startAttempts: 3, startElapsedMs: 600000 } } },
  }));
  const agents = fakeAgents({});
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.match(result, /Coordinated recovery did not finish/);
  assert.equal(agents.calls.length, 0);
});

test('exhausting the one-time recovery allowance does not create another one', async () => {
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
    1: { attempts: 8, files: [], fingerprint: '', feedback: 'still blocked', reassessed: 1,
      budget: { id: 'task', attempts: 11, elapsedMs: 600010,
        recovery: { stage: 'execution', startAttempts: 3, startElapsedMs: 600000 } } },
  }));
  const agents = fakeAgents({});
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.match(result, /one-time coordinated recovery allowance/);
  assert.equal(agents.calls.length, 0);
});

test('coordinated recovery rejects a split that drops a required deliverable', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Set up', 'developer', 'qa').replace('Status: pending', 'Files: index.html, package.json\nStatus: pending'));
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
    1: { attempts: 2, files: ['index.html', 'package.json'], fingerprint: '', feedback: 'setup incomplete',
      budget: { id: 'task', attempts: 2, elapsedMs: 600000 } },
  }));
  const proposal = {
    action: 'split', reason: 'Separate files.',
    steps: [
      { title: 'Page', agent: 'developer', review: 'qa', files: ['index.html'], doneWhen: 'Page exists.', context: 'Create index.html.' },
      { title: 'Check page', agent: 'developer', review: 'qa', files: [], doneWhen: 'Page is checked.', context: 'Check index.html.' },
    ],
  };
  const agents = fakeAgents({
    'tech-lead': { text: 'Separate page and package setup.', searches: [{ success: true }] },
    'scrum-master': 'Create each required file.',
    planner: JSON.stringify(proposal),
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.match(result, /Planner reassessment failed/);
  assert.match(agents.calls.filter((call) => call.name === 'planner')[1].prompt, /package\.json/);
  assert.match(await read('01-write-add.md'), /Files: index.html, package.json/);
  assert.equal(JSON.parse(await read('run-state.json'))[1].budget.recovery.stage, 'failed');
  assert.ok(!agents.calls.some((call) => call.name === 'developer'));
});

test('an exhausted pending review gets one coordinated allowance and is retained if coordination fails', async () => {
  const initial = fakeAgents({
    'tech-lead': 'Advice',
    developer: 'Saved work.',
    'qa-reviewer': { text: 'BLOCKED', inspections: [], searches: [] },
    planner: '',
  });
  await runPlan({ dir, executors: EXECUTORS, run: initial.run, coordinators: true });
  const state = JSON.parse(await read('run-state.json'));
  state[1].budget.elapsedMs = 600000;
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify(state));
  const agents = fakeAgents({ 'tech-lead': '' });
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true });
  assert.match(result, /Coordinated recovery failed/);
  assert.ok(JSON.parse(await read('run-state.json'))[1].reviewPending);
  assert.equal(JSON.parse(await read('run-state.json'))[1].budget.recovery.stage, 'failed');
  assert.equal(agents.calls.length, 1);
  const resumed = fakeAgents({});
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: resumed.run, coordinators: true }), /one-time recovery allowance/);
  assert.equal(resumed.calls.length, 0);
});

test('unsupported verification commands fail plan preflight without invoking any agent', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Check engine', 'developer', 'qa')
    .replace('Status:', 'Type: verification\nVerify: godot --version\nStatus:'));
  const agents = fakeAgents({});
  assert.match(await checkPlan(dir, EXECUTORS), /capability_blocked.*"godot" is not allowed/);
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /capability_blocked/);
  assert.equal(agents.calls.length, 0);
});

test('decision documents are reviewed for consistency without demanding installation or runtime tests', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Select framework', 'developer', 'qa')
    .replace('Status:', 'Type: decision\nFiles: framework.md\nStatus:'));
  const agents = fakeAgents({
    'tech-lead': { text: 'Choose a browser framework.', searches: [{ success: true }] },
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'framework.md'), 'Use Phaser for a browser game.');
      return { text: 'Saved the framework selection.', files: ['framework.md'] };
    },
    'qa-reviewer': { text: 'GOOD\nTests: not applicable; consistent browser framework decision.' },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /All 2 remaining steps/);
  assert.equal(agents.calls.filter((call) => call.name === 'qa-reviewer').length, 1);
  const execution = agents.calls.find((call) => call.name === 'developer');
  assert.deepEqual(execution.policy.protectedPaths, ['planning/']);
  assert.match(execution.prompt, /decision deliverable, not environment setup/);
});

test('a command-only verification can use the recorded result without a redundant file read', async () => {
  const command = `node -e "for (const p of process.argv.slice(1)) require('node:fs').accessSync(p)" src/ README.md`;
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Verify structure', 'developer', 'qa'), 'none')
    .replace('Status:', `Type: verification\nVerify: ${command}\nStatus:`));
  const { run, calls } = fakeAgents({
    developer: { text: 'Checked.', commands: [{ ...RUN, command, output: '' }] },
    'qa-reviewer': { text: 'GOOD\nTests: not applicable\nThe required paths exist.', inspections: [], searches: [] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true, skipPreparation: true });
  assert.match(result, /All 2 remaining steps/);
  const reviews = calls.filter(({ name }) => name === 'qa-reviewer');
  assert.equal(reviews.length, 1);
  assert.ok(reviews[0].prompt.includes(command));
  assert.match(await read('01-write-add.md'), /The required paths exist/);
});

test('a failed prototype smoke check cannot be rewritten away to start the next iteration', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Run prototype', 'developer', 'qa'), 'none')
    .replace('Status:', 'Type: verification\nVerify: node smoke.js\nStatus:'));
  const agents = fakeAgents({
    developer: { text: 'Smoke check failed.', commands: [{ ...RUN, command: 'node smoke.js', exitCode: 1 }] },
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Fix the prototype and rerun it.' }),
    planner: JSON.stringify({ action: 'rewrite', steps: [
      { title: 'Inspect files', agent: 'developer', review: 'qa', files: [], doneWhen: 'Files exist.', context: 'Inspect files.' },
    ] }),
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true, skipPreparation: true });
  assert.match(result, /retain the original Verify command: node smoke\.js/);
  assert.match(await read('02-write-the-readme.md'), /Status: pending/);
});

test('a verification step cannot pass with a different successful command', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Check setup', 'developer', 'qa')
    .replace('Status:', 'Type: verification\nVerify: node --version\nStatus:'));
  const agents = fakeAgents({ developer: { text: 'Verified.', commands: [RUN] } });
  const result = await runPlan({ dir, executors: EXECUTORS, run: agents.run });
  assert.match(result, /Run the required command successfully.*node --version/);
  assert.ok(!agents.calls.some((call) => call.name === 'qa-reviewer'));
});

test('changing only runner-owned planning records cannot hide stagnant deliverables', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Write add', 'developer', 'qa').replace('Status:', 'Files: add.js\nStatus:'));
  await fs.writeFile(path.join(work, 'add.js'), 'export const add = () => 0;');
  const agents = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Fix the source.' }),
    developer: (_prompt, n) => {
      fsSync.writeFileSync(path.join(dir, 'chatter.md'), `New status ${n}`);
      return { text: 'Changed status.', files: ['add.js', 'planning/chatter.md'] };
    },
    'qa-reviewer': { text: 'NEEDS WORK\nBug: [blocking] add.js: wrong sum.', commands: [RUN] },
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /No progress: deliverables are unchanged/);
  const history = JSON.parse(await read('run-state.json'))[1];
  assert.deepEqual(history.files, ['add.js']);
  assert.ok(agents.calls.filter((call) => call.name === 'developer').length <= 3);
});

test('a PNG ticket moves through execution and review and closes only after QA and design QA verify it', async () => {
  const file = 'tile.png';
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Create a tile', 'developer', 'none')
    .replace('Status: pending', 'Status: needs work'));
  await fs.mkdir(path.join(dir, 'tickets'));
  await fs.writeFile(path.join(dir, 'tickets/TASK-1.md'), TASK_1);
  const bug = { id: 1, step: 1, priority: 'blocking', status: 'open', finding: 'tile.png: invalid binary PNG.' };
  await fs.writeFile(path.join(dir, 'tickets/BUG-1.md'), newTicket(bug));
  const png = await renderPng({ width: 16, height: 16, code: "ctx.fillStyle = 'blue'; ctx.fillRect(0, 0, width, height);" });
  const stages = [];
  const agents = fakeAgents({
    'tech-lead': { text: 'Use designer Canvas rendering.', searches: [{ success: true }] },
    developer: () => {
      stages.push(fsSync.readFileSync(path.join(dir, 'tickets/BUG-1.md'), 'utf8').match(/^Status: (.+)$/m)[1]);
      assert.match(fsSync.readFileSync(path.join(dir, 'tickets/TASK-1.md'), 'utf8'), /Status: in progress/);
      fsSync.writeFileSync(path.join(work, file), png);
      return { text: 'Designer rendered tile.png.', files: [file] };
    },
    'qa-reviewer': () => {
      stages.push(fsSync.readFileSync(path.join(dir, 'tickets/BUG-1.md'), 'utf8').match(/^Status: (.+)$/m)[1]);
      return {
        text: 'GOOD\nTests: not applicable; decoded the image.\nTicket: BUG-1 FIXED',
        inspections: [{ tool: 'validate_assets', path: file }],
      };
    },
    'design-qa': { text: 'GOOD', inspections: [{ tool: 'validate_assets', path: file }] },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true }), /All 2 remaining steps/);
  assert.deepEqual(stages, ['in progress', 'review']);
  assert.match(await read('tickets/BUG-1.md'), /Status: fixed/);
  assert.match(await read('tickets/TASK-1.md'), /Status: done/);
  assert.ok(agents.calls.some((call) => call.name === 'design-qa'));
});

test('a resumed step converts saved bugs into reviewed tickets before the developer works', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Write add', 'developer', 'qa')
    .replace('Status: pending', 'Status: needs work') + '\n## Reviews\n\nMissing implementation.\n');
  await fs.writeFile(path.join(dir, 'bugs.md'), '# QA bug log\n\n## BUG-1\nPriority: blocking\nStatus: open\nStep: 1\nFinding: add.js is missing.\n');
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Keep the interface simple.', searches: [{ success: true }] },
    developer: 'Implemented add.js.',
    'qa-reviewer': { text: 'GOOD\nTicket: BUG-1 FIXED', commands: [RUN] },
    planner: HANDOFF,
    writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.deepEqual(calls.slice(0, 4).map((call) => call.name), ['tech-lead', 'tech-lead', 'developer', 'qa-reviewer']);
  assert.match(calls[1].prompt, /add\.js is missing/);
  assert.match(calls[2].prompt, /planning\/tickets\/BUG-1\.md.*Keep the interface simple/s);
  assert.match(await read('tickets/BUG-1.md'), /Status: fixed/);
  assert.equal(parseBugLog(await read('bugs.md'))[0].status, 'fixed');
  assert.match(result, /All 2 remaining steps/);
});

test('QA findings create tickets, tech lead reviews them, and QA verifies the developer fix', async () => {
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Separate movement logic from rendering.', searches: [{ success: true }] },
    developer: 'Updated add.js.',
    'qa-reviewer': (_prompt, n) => n === 1
      ? { text: 'NEEDS WORK\nBug: [blocking] add.js: incorrect result.', commands: [RUN] }
      : { text: 'GOOD\nTicket: BUG-1 FIXED', commands: [RUN] },
    planner: HANDOFF,
    writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  const names = calls.map((call) => call.name);
  assert.deepEqual(names.slice(0, 6), ['tech-lead', 'developer', 'qa-reviewer', 'tech-lead', 'developer', 'qa-reviewer']);
  assert.match(calls[3].prompt, /BUG-1.*incorrect result/s);
  assert.match(calls[4].prompt, /BUG-1.*Separate movement logic/s);
  assert.match(calls[5].prompt, /Ticket: BUG-<id> FIXED/);
  const ticket = await read('tickets/BUG-1.md');
  assert.match(ticket, /Priority: blocking\nStatus: fixed\nStep: 1\nAssigned: developer\nBlocked by: none/);
  assert.match(ticket, /## Technical review\n\nSeparate movement logic/);
  assert.match(result, /All 2 remaining steps/);
});

test('ticket dependencies gate execution until the blocking ticket is verified', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'),
    step(1, 'Write add', 'developer', 'qa').replace('Status:', 'Files: add.js, ui.js\nStatus:'));
  const bug1 = { id: 1, step: 1, priority: 'blocking', status: 'open', finding: 'add.js: repair base.' };
  const bug2 = { id: 2, step: 1, priority: 'blocking', status: 'open', finding: 'ui.js: repair integration.' };
  await fs.writeFile(path.join(dir, 'bugs.md'), `# QA bug log\n\n${[bug1, bug2].map((bug) =>
    `## BUG-${bug.id}\nPriority: ${bug.priority}\nStatus: ${bug.status}\nStep: ${bug.step}\nFinding: ${bug.finding}`).join('\n\n')}\n`);
  await fs.mkdir(path.join(dir, 'tickets'));
  await fs.writeFile(path.join(dir, 'tickets/BUG-1.md'), newTicket(bug1));
  await fs.writeFile(path.join(dir, 'tickets/BUG-2.md'), newTicket(bug2).replace('Blocked by: none', 'Blocked by: [BUG-1](BUG-1.md)'));
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Fix the base before integration.', searches: [{ success: true }] },
    developer: (_prompt, n) => {
      const file = n === 1 ? 'add.js' : 'ui.js';
      fsSync.writeFileSync(path.join(work, file), 'export const ok = true;');
      return { text: `Updated ${file}.`, files: [file] };
    },
    'qa-reviewer': (_prompt, n) => n === 1
      ? { text: 'NEEDS WORK\nTicket: BUG-1 FIXED\nBug: [blocking] ui.js: repair integration.', commands: [RUN] }
      : { text: 'GOOD\nTicket: BUG-2 FIXED', commands: [RUN] },
    planner: HANDOFF,
    writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  const developers = calls.filter((call) => call.name === 'developer');
  assert.match(developers[0].prompt, /planning\/tickets\/BUG-1\.md/);
  assert.doesNotMatch(developers[0].prompt, /planning\/tickets\/BUG-2\.md/);
  assert.match(developers[1].prompt, /planning\/tickets\/BUG-2\.md/);
  assert.match(await read('tickets/BUG-1.md'), /Status: fixed/);
  assert.match(await read('tickets/BUG-2.md'), /Status: fixed/);
  assert.match(result, /All 2 remaining steps/);
});

test('unverified tickets remain open and repeated proceed cannot bypass the recovery pause', async () => {
  await fs.writeFile(path.join(dir, 'bugs.md'), '# QA bug log\n\n## BUG-1\nPriority: blocking\nStatus: open\nStep: 1\nFinding: add.js: broken.\n');
  const first = fakeAgents({
    'tech-lead': { text: 'Review the code.', searches: [{ success: true }] },
    developer: 'Updated add.js.',
    'qa-reviewer': { text: 'GOOD\nTests: passed', commands: [RUN] },
    'scrum-master': JSON.stringify({ action: 'stop', reason: 'Unverified.' }),
    planner: '',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run: first.run, coordinators: true });
  assert.match(result, /not accepted/);
  assert.match(await read('tickets/BUG-1.md'), /Status: open/);
  assert.match(await read('plan.md'), /1\. \[ \]/);

  const second = fakeAgents({});
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: second.run, coordinators: true }), /Repeating "proceed" will not reset/);
  assert.equal(second.calls.length, 0);
});

test('a failed tech lead ticket review never dispatches a fix', async () => {
  const bug = { id: 1, step: 1, priority: 'blocking', status: 'open', finding: 'add.js: broken.' };
  await fs.mkdir(path.join(dir, 'tickets'));
  await fs.writeFile(path.join(dir, 'tickets/BUG-1.md'), newTicket(bug));
  const second = fakeAgents({ 'tech-lead': (_prompt, n) => n === 1 ? 'Initial advice.' : '' });
  const stopped = await runPlan({ dir, executors: EXECUTORS, run: second.run, coordinators: true });
  assert.match(stopped, /Tech lead could not review QA tickets/);
  assert.ok(!second.calls.some((call) => call.name === 'developer'));
});

for (const command of [
  { ...RUN, command: 'node --version', output: 'v22.0.0' },
  { ...RUN, output: '# tests 0\n# pass 0\n# fail 0' },
]) {
  test(`QA cannot close a code ticket with ${command.command} and output ${JSON.stringify(command.output)}`, async () => {
    await fs.writeFile(path.join(dir, 'bugs.md'), '# QA bug log\n\n## BUG-1\nPriority: blocking\nStatus: open\nStep: 1\nFinding: add.js: broken.\n');
    const { run } = fakeAgents({
      'tech-lead': { text: 'Fix add.js.', searches: [{ success: true }] },
      developer: 'Updated add.js.',
      'qa-reviewer': { text: 'GOOD\nTicket: BUG-1 FIXED', commands: [command] },
      'scrum-master': JSON.stringify({ action: 'stop', reason: 'Unverified.' }),
    });
    const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
    assert.match(result, /review recovery \(review_incomplete\)/);
    assert.match(await read('tickets/BUG-1.md'), /Status: open/);
  });
}

test('invalid and cyclic ticket dependencies stop without executing', async () => {
  const bug = { id: 1, step: 1, priority: 'blocking', status: 'open', finding: 'broken' };
  await fs.mkdir(path.join(dir, 'tickets'));
  const ticket = newTicket(bug);
  const target = path.join(dir, 'tickets/BUG-1.md');
  await fs.writeFile(target, ticket.replace('Blocked by: none', 'Blocked by: [BUG-2](BUG-2.md)'));
  const run = async () => { throw new Error('must not dispatch'); };
  await assert.rejects(runPlan({ dir, executors: EXECUTORS, run, coordinators: true }), /BUG-2 does not exist/);
  await fs.writeFile(target, ticket.replace('Blocked by: none', 'Blocked by: [BUG-1](BUG-1.md)'));
  await assert.rejects(runPlan({ dir, executors: EXECUTORS, run, coordinators: true }), /dependency cycle/);
});

const TASK_1 = '# TASK-1: Write add\nStatus: pending\nAssigned: developer\nStep: [Write add](../01-write-add.md)\nBlocked by: none\n\n## Acceptance criteria\n\nit is done.\n';
const escalatingLead = (decision) => (prompt) => prompt.startsWith('ESCALATION')
  ? JSON.stringify(decision)
  : { text: 'Use a simple implementation.', searches: [{ success: true }] };

test('a step that exhausts its retries is escalated to the tech lead, who adjusts and reassigns the ticket', async () => {
  await fs.mkdir(path.join(dir, 'tickets'));
  await fs.writeFile(path.join(dir, 'tickets/TASK-1.md'), TASK_1);
  const lanes = [];
  const { run, calls } = fakeAgents({
    'tech-lead': escalatingLead({ agent: 'developer', instructions: 'Load Phaser from the local package only.' }),
    developer: () => {
      lanes.push(fsSync.readFileSync(path.join(dir, 'tickets/TASK-1.md'), 'utf8').match(/^Status: (.+)$/m)[1]);
      return 'Wrote add.js.';
    },
    'qa-reviewer': (_prompt, n) => n > 3
      ? { text: 'GOOD\nTicket: BUG-1 FIXED', commands: [RUN] }
      : { text: 'NEEDS WORK\nBug: [blocking] add.js: incorrect result.', commands: [RUN] },
    planner: HANDOFF,
    writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.match(result, /All 2 remaining steps/);
  const escalation = calls.find((call) => call.name === 'tech-lead' && call.prompt.startsWith('ESCALATION'));
  assert.match(escalation.prompt, /incorrect result/);
  assert.match(calls.findLast((call) => call.name === 'developer').prompt, /Tech lead instructions \(adjusted ticket TASK-1\): Load Phaser/);
  assert.ok(!calls.some((call) => call.name === 'scrum-master'));
  assert.ok(lanes.every((lane) => lane === 'in progress'));
  const ticket = await read('tickets/TASK-1.md');
  assert.match(ticket, /^Status: done$/m);
  assert.match(ticket, /^Assigned: developer$/m);
  assert.match(ticket, /## Tech lead notes\n\n### Escalation 1: reassigned to developer\n\nLoad Phaser from the local package only\./);
});

test('escalations are limited, and an unparseable tech lead reply still reassigns with its guidance', async () => {
  await fs.mkdir(path.join(dir, 'tickets'));
  await fs.writeFile(path.join(dir, 'tickets/TASK-1.md'), TASK_1);
  const { run, calls } = fakeAgents({
    'tech-lead': (prompt) => prompt.startsWith('ESCALATION') ? 'Rewrite add to return a + b.' : { text: 'Advice', searches: [{ success: true }] },
    developer: 'Wrote add.js.',
    'qa-reviewer': { text: 'NEEDS WORK\nBug: [blocking] add.js: incorrect result.', commands: [RUN] },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run, coordinators: true });
  assert.equal(calls.filter((call) => call.prompt.startsWith('ESCALATION')).length, 2);
  assert.equal(calls.filter((call) => call.name === 'developer').length, 5);
  assert.match(calls.findLast((call) => call.name === 'developer').prompt, /Rewrite add to return a \+ b/);
  assert.match(result, /not accepted.*after 5 attempts and 2 tech lead escalations/s);
  assert.match(await read('01-write-add.md'), /Status: needs work/);
  const ticket = await read('tickets/TASK-1.md');
  assert.match(ticket, /^Status: needs work$/m);
  assert.match(ticket, /### Escalation 1.*### Escalation 2/s);
});

test('coordinators do not escalate an external blocker, and the tech lead can stop only for user input', async () => {
  const tech = { text: 'Advice', searches: [{ success: true }] };
  const external = fakeAgents({
    'tech-lead': tech,
    developer: 'Cannot continue.',
    'qa-reviewer': { text: 'BLOCKED\nDependency: [credential] A private key is required.', commands: [RUN] },
  });
  await runPlan({ dir, executors: EXECUTORS, run: external.run, coordinators: true });
  assert.ok(!external.calls.some((call) => call.prompt.startsWith('ESCALATION')));
  assert.ok(!external.calls.some((call) => call.name === 'scrum-master' || call.prompt.startsWith('REASSESS')));
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Write add', 'developer', 'qa').replace('Status: pending', 'Status: needs work'));
  const stopped = fakeAgents({
    'tech-lead': (prompt) => prompt.startsWith('ESCALATION')
      ? '```json\n{"action":"stop","reason":"The user must choose a licence."}\n```'
      : { text: 'Advice without a search.' },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run: stopped.run, coordinators: true });
  assert.match(result, /Tech lead needs user input: The user must choose a licence/);
  assert.match(result, /no successful web search was recorded/);
  assert.ok(!stopped.calls.some((call) => call.name === 'developer'));
  assert.match(await read('01-write-add.md'), /Status: needs work/);
});

test('verdictOf takes the first line and defaults to NEEDS WORK', () => {
  assert.equal(verdictOf('\n**GOOD** nice'), 'GOOD');
  assert.equal(verdictOf('BLOCKED\nGOOD in places'), 'BLOCKED');
  assert.equal(verdictOf('Looks fine to me'), 'NEEDS WORK');
});

test('a passing plan runs QA, cleans up with the planner, hands context to the next step and ticks plan.md', async () => {
  const { run, calls } = fakeAgents({
    developer: 'Wrote add.js. A very long chatty reply.',
    'qa-reviewer': { text: 'GOOD\nTests: 3 passed', commands: [RUN] },
    planner: HANDOFF,
    writer: 'Wrote README.md',
  });
  const progress = [];
  const writes = [];
  const result = await runPlan({
    dir, executors: EXECUTORS, run, progress: (a, t) => progress.push([a, t]),
    saveFile: async (file, text, agent) => {
      await fs.writeFile(path.join(dir, file), text, 'utf8');
      writes.push({ file, agent, text: await read(file) });
    },
  });
  assert.equal(writes[0].agent, 'developer');
  assert.match(writes[0].text, /Status: in progress/);
  assert.ok(writes.some((write) => write.file === 'plan.md' && write.agent === 'planner' && write.text.includes('[x]')));
  assert.ok(writes.some((write) => write.file === '02-write-the-readme.md' && write.agent === 'planner' && write.text.includes('From step 1')));

  assert.deepEqual(calls.map((c) => c.name), ['developer', 'qa-reviewer', 'planner', 'writer', 'planner']);
  assert.match(calls[2].prompt, /^HAND-OFF/);

  const first = await read('01-write-add.md');
  assert.match(first, /^Status: done$/m);
  assert.equal(first.match(/^## Result\n\n(.*)/m)[1], 'Wrote add.js, 3 tests pass.');
  assert.match(first, /### QA: GOOD/);
  assert.match(first, /- `node --test`: exit code 0 \(0\.1s\)/);
  assert.match(first, /# pass 3/);

  const second = await read('02-write-the-readme.md');
  assert.match(second, /## From step 1\n\nUse add\(a, b\) from add\.js\./);
  assert.match(calls[3].prompt, /Use add\(a, b\) from add\.js\./);
  assert.doesNotMatch(calls[3].prompt, /very long chatty/);

  assert.match(await read('plan.md'), /1\. \[x\].*\n2\. \[x\]/);
  assert.deepEqual(progress, [['planner', 'Step 1 done'], ['planner', 'Step 2 done']]);
  assert.match(result, /All 2 remaining steps/);
});

test('NEEDS WORK sends the step back once with the reviewer notes, then passes', async () => {
  const { run, calls } = fakeAgents({
    developer: 'Wrote add.js',
    'qa-reviewer': (_p, n) => ({ text: n === 1 ? 'NEEDS WORK\nadd(1, 2) returns 4' : 'GOOD', commands: [RUN] }),
    planner: HANDOFF,
    writer: 'ok',
  });
  await runPlan({ dir, executors: EXECUTORS, run });
  const developerCalls = calls.filter((c) => c.name === 'developer');
  assert.equal(developerCalls.length, 2);
  assert.doesNotMatch(developerCalls[0].prompt, /did not pass/);
  assert.match(developerCalls[1].prompt, /did not pass.*add\(1, 2\) returns 4/s);
});

test('a step that keeps failing stops the plan with a question and records why in its file', async () => {
  const { run, calls } = fakeAgents({
    developer: 'Wrote add.js',
    'qa-reviewer': { text: 'NEEDS WORK\n1 test failed', commands: [{ ...RUN, exitCode: 1, output: '# fail 1' }] },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run });
  assert.equal(calls.filter((c) => c.name === 'developer').length, 3);
  assert.ok(!calls.some((c) => c.name === 'planner'));
  assert.match(result, /stopped at step 1 "Write add".*not accepted \(NEEDS WORK\) after 3 attempts.*remains unfinished/s);

  const first = await read('01-write-add.md');
  assert.match(first, /^Status: needs work$/m);
  assert.match(first, /exit code 1/);
  assert.match(await read('plan.md'), /1\. \[ \]/);
  assert.match(await read('02-write-the-readme.md'), /^Status: pending$/m);
});

test('BLOCKED is not retried', async () => {
  const { run, calls } = fakeAgents({
    developer: 'could not',
    'qa-reviewer': { text: 'BLOCKED\nDependency: [credential] needs a private API key', commands: [RUN] },
  });
  await runPlan({ dir, executors: EXECUTORS, run });
  assert.equal(calls.filter((c) => c.name === 'developer').length, 1);
  assert.match(await read('01-write-add.md'), /^Status: blocked$/m);
});

test('unclassified missing assets are sent to the developer for a fix, not treated as an external blocker', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Create assets', 'developer', 'qa'), 'none'));
  const { run, calls } = fakeAgents({
    developer: (_prompt, n) => {
      if (n === 2) fsSync.writeFileSync(path.join(work, 'assets.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      return n === 1
        ? { text: 'Assets are ready.', commands: [RUN] }
        : { text: 'Saved assets.svg.', files: ['assets.svg'] };
    },
    'qa-reviewer': (_prompt, n) => n === 1
      ? 'BLOCKED\nTests: not applicable\nNo assets were created; the next step cannot proceed. Save game assets.'
      : 'GOOD\nTests: not applicable; inspected the SVG asset.',
    planner: 'RESULT:\nSaved assets.svg.\nCONTEXT:\nUse assets.svg.',
    writer: 'Used assets.svg.',
  });
  const events = [];
  const result = await runPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), run,
    trace: (phase, details) => events.push({ phase, details }),
  });
  assert.deepEqual(calls.slice(0, 4).map((call) => call.name), ['developer', 'qa-reviewer', 'developer', 'qa-reviewer']);
  assert.match(calls[2].prompt, /Fix the critical\/blocking QA bugs immediately.*No assets were created/s);
  assert.match(result, /All 2 remaining steps/);
  assert.equal(parseBugLog(await read('bugs.md'))[0].status, 'fixed');
  assert.ok(events.some((event) => event.phase === 'review' && event.details.verdict === 'NEEDS WORK'));
  assert.ok(events.some((event) => event.phase === 'execution' && event.details.fixingBugs));
});

test('a no-op setup claim is retried and cannot pass QA without recorded activity', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Set up environment', 'developer', 'qa'), 'none'));
  const { run, calls } = fakeAgents({ developer: 'The development environment is configured and ready.' });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run });
  assert.deepEqual(calls.map((call) => call.name), ['developer', 'developer']);
  assert.match(calls[1].prompt, /No files were saved and no commands were run/);
  assert.match(result, /not accepted/);
  assert.match(await read('01-write-add.md'), /Status: needs work/);
});

test('setup verification commands are shown to QA instead of relying on the executor claim', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Verify environment', 'developer', 'qa'), 'none'));
  const { run, calls } = fakeAgents({
    developer: { text: 'Verified runtime.', commands: [{ ...RUN, command: 'node --version', output: 'v22.22.0' }] },
    'qa-reviewer': 'GOOD\nTests: not applicable; verified the runtime command.',
    planner: HANDOFF,
    writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run });
  const review = calls.find((call) => call.name === 'qa-reviewer').prompt;
  assert.match(review, /Recorded executor command results.*node --version.*exit code 0.*v22\.22\.0/s);
  assert.match(result, /All 2 remaining steps/);
});

test('a file-free implementation can use its successful Verify command as review evidence', async () => {
  const task = withFiles(step(1, 'Install dependencies', 'developer', 'qa'), 'none')
    .replace('Status: pending', 'Type: implementation\nVerify: npm list vega vega-embed\nStatus: pending');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: { text: 'Installed.', commands: [
      { ...RUN, command: 'npm list vega vega-embed', output: 'vega@5\nvega-embed@6' },
      ...Array.from({ length: 5 }, () => ({ ...RUN, command: 'node --version', output: 'v22' })),
    ] },
    'qa-reviewer': (prompt) => {
      assert.match(prompt, /recorded successful Verify command is inspection evidence/);
      assert.match(prompt, /npm list vega vega-embed.*exit code 0/s);
      assert.match(prompt, /vega@5\nvega-embed@6/);
      return { text: 'GOOD\nTests: not applicable; dependencies verified.', inspections: [], commands: [] };
    },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
  assert.equal(agents.calls.filter(({ name }) => name === 'qa-reviewer').length, 1);
});

for (const command of [
  { ...RUN, command: 'npm list vega vega-embed', exitCode: 1 },
  { ...RUN, command: 'npm list vega', exitCode: 0 },
]) {
  test(`file-free review cannot use a failed or different Verify command (${command.command}, exit ${command.exitCode})`, async () => {
    const task = withFiles(step(1, 'Install dependencies', 'developer', 'qa'), 'none')
      .replace('Status: pending', 'Type: implementation\nVerify: npm list vega vega-embed\nStatus: pending');
    await fs.writeFile(path.join(dir, '01-write-add.md'), task);
    const agents = fakeAgents({ developer: { text: 'Installed.', commands: [command] } });
    await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true });
    assert.ok(!agents.calls.some(({ name }) => name === 'qa-reviewer'));
  });
}

test('file-free Verify evidence does not replace required behavioral tests', async () => {
  const task = withFiles(step(1, 'Implement behavior', 'developer', 'qa'), 'none')
    .replace('Status: pending', 'Type: feature\nVerify: node --version\nStatus: pending');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: { text: 'Implemented.', commands: [{ ...RUN, command: 'node --version', output: 'v22' }] },
    'qa-reviewer': { text: 'GOOD', inspections: [], commands: [] },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true, pauseOnIncompleteReview: true });
  assert.match(result, /review_incomplete/);
  assert.match(result, /behavioral test run/);
});

for (const criterion of [
  'The file is created.',
  'The empty.js file is created and exists in the project directory.',
  'The empty.js file is created and placed in the project structure.',
]) test(`file existence evidence accepts an existence-only criterion: ${criterion}`, async () => {
  const task = withFiles(step(1, 'Create file', 'developer', 'qa'), 'empty.js')
    .replace('Done when: it is done.', `Done when: ${criterion}`);
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'empty.js'), '');
      return { text: 'Created.', files: ['empty.js'] };
    },
    'qa-reviewer': (prompt) => {
      assert.match(prompt, /confirmed these paths are regular files: empty\.js/);
      assert.match(prompt, /Evidence: existence only/);
      return { text: 'GOOD\nTests: not applicable; file creation only.\nEvidence: existence only', inspections: [], commands: [] };
    },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
});

test('an existence-only claim cannot replace inspection or tests for a content requirement', async () => {
  const task = withFiles(step(1, 'Create file', 'developer', 'qa'), 'large.js')
    .replace('Done when: it is done.', 'Done when: The file implements the required behavior.');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'large.js'), 'x'.repeat(4000));
      return { text: 'Created.', files: ['large.js'] };
    },
    'qa-reviewer': { text: 'GOOD\nEvidence: existence only', inspections: [], commands: [] },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true, pauseOnIncompleteReview: true });
  assert.match(result, /review_incomplete/);
  assert.match(result, /inspect affected project files/);
  assert.match(result, /behavioral test run/);
});

test('a JavaScript scaffold receives a real syntax check and QA sees later task scope', async () => {
  const task = withFiles(step(1, 'Create script.js', 'developer', 'qa'), 'script.js')
    .replace('Status: pending', 'Type: scaffold\nStatus: pending');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'script.js'), "document.addEventListener('DOMContentLoaded', () => {});");
      return { text: 'Saved script.js.', files: ['script.js'] };
    },
    'qa-reviewer': (prompt) => {
      assert.match(prompt, /node --check script\.js/);
      assert.match(prompt, /Later tasks \(not requirements of this task\):\n- Step 2: Write the readme/);
      assert.match(prompt, /initial scaffold/);
      return { text: 'GOOD\nTests: syntax checked.', inspections: [], commands: [] };
    },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
  assert.match(await read('01-write-add.md'), /`node --check script\.js`: exit code 0/);
  assert.equal(agents.calls.filter(({ name }) => name === 'qa-reviewer').length, 1);
});

test('a scaffold syntax-checks each listed JavaScript file', async () => {
  const task = withFiles(step(1, 'Create scaffold', 'developer', 'qa'), 'app.js, helper.mjs, styles.css')
    .replace('Status: pending', 'Type: scaffold\nStatus: pending');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: () => {
      for (const [file, content] of [['app.js', 'const app = {};'], ['helper.mjs', 'export const helper = 1;'], ['styles.css', 'body {}']]) {
        fsSync.writeFileSync(path.join(work, file), content);
      }
      return { text: 'Saved scaffold.', files: ['app.js', 'helper.mjs', 'styles.css'] };
    },
    'qa-reviewer': (prompt) => {
      assert.match(prompt, /node --check app\.js/);
      assert.match(prompt, /node --check helper\.mjs/);
      return { text: 'GOOD', inspections: [] };
    },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
});

test('a scaffold requires its exact Verify command to succeed before review', async () => {
  const task = withFiles(step(1, 'Create scaffold', 'developer', 'qa'), 'app.js')
    .replace('Status: pending', 'Type: scaffold\nVerify: node --version\nStatus: pending');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: (_prompt, n) => {
      fsSync.writeFileSync(path.join(work, 'app.js'), 'const app = {};');
      return { text: 'Saved.', files: ['app.js'], commands: [{ ...RUN, command: 'node --version', exitCode: n === 1 ? 1 : 0 }] };
    },
    'qa-reviewer': (prompt) => {
      assert.match(prompt, /node --version.*exit code 0/s);
      return { text: 'GOOD', inspections: [] };
    },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
  assert.equal(agents.calls.filter(({ name }) => name === 'developer').length, 2);
  assert.equal(agents.calls.filter(({ name }) => name === 'qa-reviewer').length, 1);
});

test('a scaffold promising initialization cannot pass on syntax alone', async () => {
  const task = withFiles(step(1, 'Initialize script', 'developer', 'qa'), 'app.js')
    .replace('Status: pending', 'Type: scaffold\nStatus: pending')
    .replace('Done when: it is done.', 'Done when: The script initializes on page load.');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'app.js'), 'const app = {};');
      return { text: 'Saved.', files: ['app.js'] };
    },
    'qa-reviewer': { text: 'GOOD', inspections: [], commands: [] },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true, pauseOnIncompleteReview: true });
  assert.match(result, /review_incomplete/);
  assert.match(result, /no tests were run/);
  await assert.rejects(read('bugs.md'), { code: 'ENOENT' });
});

test('file-free features require a nonzero QA test run', async () => {
  const task = withFiles(step(1, 'Implement behavior', 'developer', 'qa'), 'none')
    .replace('Status: pending', 'Type: feature\nStatus: pending');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: { text: 'Implemented.', commands: [RUN] },
    'qa-reviewer': { text: 'GOOD', commands: [{ ...RUN, output: '# tests 0\n# pass 0' }] },
  });
  const options = { dir, executors: EXECUTORS, writers: new Set(['developer']), coordinators: true, skipPreparation: true, pauseOnIncompleteReview: true };
  assert.match(await runPlan({ ...options, run: agents.run }), /review_incomplete/);
  await assert.rejects(read('bugs.md'), { code: 'ENOENT' });
  const resumed = fakeAgents({
    developer: () => { throw new Error('must not re-execute saved work'); },
    'qa-reviewer': { text: 'GOOD', commands: [RUN] },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ ...options, run: resumed.run }), /All 2 remaining steps/);
  assert.equal(resumed.calls[0].name, 'qa-reviewer');
});

test('placeholder QA bugs pause review instead of creating a developer ticket', async () => {
  const task = withFiles(step(1, 'Create scaffold', 'developer', 'qa'), 'app.js')
    .replace('Status: pending', 'Type: scaffold\nStatus: pending');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'app.js'), 'const app = {};');
      return { text: 'Saved.', files: ['app.js'] };
    },
    'qa-reviewer': { text: 'NEEDS WORK\nBug: [blocking] app.js, problem, suggested fix.', inspections: [] },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true, pauseOnIncompleteReview: true });
  assert.match(result, /review_incomplete/);
  assert.match(result, /placeholder Bug/);
  await assert.rejects(read('bugs.md'), { code: 'ENOENT' });
});

test('a locally inspected blocking finding does not require web search', async () => {
  const task = withFiles(step(1, 'Create scaffold', 'developer', 'qa'), 'app.js')
    .replace('Status: pending', 'Type: scaffold\nStatus: pending');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: (_prompt, n) => {
      fsSync.writeFileSync(path.join(work, 'app.js'), n === 1 ? 'const app = null;' : 'const app = {};');
      return { text: 'Saved.', files: ['app.js'] };
    },
    'qa-reviewer': (_prompt, n) => n === 1
      ? { text: 'NEEDS WORK\nBug: [blocking] app.js: app is null; initialize it as an object.', searches: [], inspections: [] }
      : { text: 'GOOD\nTicket: BUG-1 FIXED', commands: [RUN], inspections: [{ tool: 'read_file', path: 'app.js' }], searches: [] },
    'tech-lead': { text: 'Initialize app.', searches: [{ success: true }] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true });
  assert.match(result, /All 2 remaining steps/);
  assert.match(await read('bugs.md'), /app is null/);
});

test('changing only a saved pending task to scaffold keeps its checkpoint and budget', async () => {
  const source = "document.addEventListener('DOMContentLoaded', () => {});";
  await fs.writeFile(path.join(work, 'script.js'), source);
  const original = withFiles(step(1, 'Create script.js', 'developer', 'qa'), 'script.js')
    .replace('Status: pending', 'Type: implementation\nStatus: in progress');
  const updated = setField(original, 'Type', 'scaffold');
  await fs.writeFile(path.join(dir, '01-write-add.md'), updated);
  const hash = createHash('sha256').update(stepInstructions(setField(original, 'Status', 'pending')));
  hash.update('script.js').update(source);
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
    1: { attempts: 1, files: ['script.js'], fingerprint: hash.digest('hex'), feedback: 'Incomplete review.',
      outcome: 'review_incomplete', budget: { id: '01-write-add.md', attempts: 1, elapsedMs: 100 },
      reviewPending: { text: 'Saved script.js.', commands: [], files: ['script.js'], executor: 'developer', ticketIds: [] } },
  }));
  const agents = fakeAgents({
    developer: () => { throw new Error('must not re-execute saved work'); },
    'qa-reviewer': { text: 'GOOD\nTests: syntax checked.', inspections: [] },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
  assert.equal(agents.calls[0].name, 'qa-reviewer');
  assert.ok(!agents.calls.some(({ name }) => name === 'developer'));
  assert.equal(JSON.parse(await read('run-state.json'))[1].budget.attempts, 1);
  assert.equal(await fs.readFile(path.join(work, 'script.js'), 'utf8'), source);
});

test('invalid JavaScript scaffolds produce a blocking finding before QA can accept them', async () => {
  const task = withFiles(step(1, 'Create script.js', 'developer', 'qa'), 'script.js')
    .replace('Status: pending', 'Type: scaffold\nStatus: pending');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: (_, n) => {
      fsSync.writeFileSync(path.join(work, 'script.js'), n === 1 ? 'function broken( {' : 'function fixed() {}');
      return { text: 'Saved script.js.', files: ['script.js'] };
    },
    'qa-reviewer': { text: 'GOOD\nTests: syntax checked.', inspections: [] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run });
  assert.match(result, /All 2 remaining steps/);
  assert.equal(agents.calls.filter(({ name }) => name === 'developer').length, 2);
  assert.equal(agents.calls.filter(({ name }) => name === 'qa-reviewer').length, 1);
  assert.match(await read('bugs.md'), /JavaScript syntax check failed/);
});

test('QA cannot excuse missing tests for saved code with Tests: not applicable', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Write add', 'developer', 'qa'), 'add.js'));
  await fs.writeFile(path.join(work, 'add.js'), 'export const add = (a, b) => a + b;');
  const { run, calls } = fakeAgents({
    developer: { text: 'Saved add.js.', files: ['add.js'] },
    'qa-reviewer': 'GOOD\nTests: not applicable.',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run });
  assert.match(result, /no tests were run for saved code/);
  assert.match(await read('01-write-add.md'), /Status: blocked/);
  assert.equal(calls.filter((call) => call.name === 'qa-reviewer').length, 2);
  assert.equal(calls.filter((call) => call.name === 'developer').length, 1);
});

test('QA retains a real file inspection when its test retry provides the missing test run', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Write add', 'developer', 'qa'), 'add.js'));
  await fs.writeFile(path.join(work, 'add.js'), `export const add = (a, b) => a + b;\n${'// padding\n'.repeat(400)}`);
  const agents = fakeAgents({
    developer: { text: 'Saved add.js.', files: ['add.js'] },
    'qa-reviewer': (_, n) => n === 1
      ? { text: 'GOOD', inspections: [{ tool: 'read_file', path: 'add.js' }], commands: [] }
      : { text: 'GOOD\nTests passed.', inspections: [], commands: [RUN] },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
  assert.equal(agents.calls.filter(({ name }) => name === 'qa-reviewer').length, 2);
});

for (const output of ['# tests 1\n# pass 1', '# tests 0\n# pass 0', '']) {
  test(`QA checks the actual test-run output inside a sequence (${JSON.stringify(output)})`, async () => {
    await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Write add', 'developer', 'qa'), 'add.js'));
    await fs.writeFile(path.join(work, 'add.js'), 'export const add = (a, b) => a + b;');
    const { run } = fakeAgents({
      developer: { text: 'Saved add.js.', files: ['add.js'] },
      'qa-reviewer': {
        text: 'GOOD\nTests passed.',
        commands: [{
          ...RUN, command: 'node --version && node --test', output: `v22.22.0\n${output}`,
          runs: [
            { ...RUN, argv: ['node', '--version'], output: 'v22.22.0' },
            { ...RUN, argv: ['node', '--test'], output },
          ],
        }],
      },
      planner: HANDOFF,
      writer: 'ok',
    });
    const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run });
    if (output.includes('tests 1')) assert.match(result, /All 2 remaining steps/);
    else assert.match(result, /no tests were run for saved code/);
  });
}

test('only categorized external prerequisites block; missing implementation is an internal finding', () => {
  const missing = 'BLOCKED\nTests: not applicable\nDependency: The agent has not implemented and tested core game mechanics as required by the Done when condition.';
  const internal = qaFindings(missing, 'BLOCKED', []);
  assert.equal(internal.external, false);
  assert.equal(internal.findings[0].priority, 'blocking');
  assert.match(internal.findings[0].finding, /has not implemented/);
  const credential = 'BLOCKED\nDependency: [credential] A private API key must be supplied by the user.';
  assert.equal(qaFindings(credential, 'BLOCKED', []).external, true);
  assert.equal(qaFindings(`${credential}\nBug: [blocking] code.js: missing implementation.`, 'BLOCKED', []).external, false);
  assert.equal(qaFindings(credential, 'BLOCKED', [{ ...RUN, exitCode: 1 }]).external, false);
});

test('Done when requiring tested mechanics cannot pass from incidental assets and unrecorded test claims', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Implement mechanics', 'developer', 'qa'), 'none')
    .replace('it is done.', 'Core mechanics are implemented and tested.'));
  await fs.writeFile(path.join(work, 'tile.svg'), '<svg/>');
  const { run, calls } = fakeAgents({
    developer: { text: 'Saved tile.svg.', files: ['tile.svg'] },
    'qa-reviewer': 'GOOD\nTests: not applicable.',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run });
  assert.match(result, /no tests were run for the step testing requirement/);
  assert.equal(calls.filter((call) => call.name === 'qa-reviewer').length, 2);
  assert.equal(calls.filter((call) => call.name === 'developer').length, 1);
  assert.match(await read('plan.md'), /1\. \[ \]/);
});

test('a dedicated fix does not consume the remaining execution retry when QA discovers unfinished implementation', async () => {
  const instructions = withFiles(step(1, 'Implement mechanics', 'developer', 'qa'), 'none')
    .replace('it is done.', 'Movement and interactions are implemented and tested.')
    + '\n## From step 0\n\nCreate supporting tile assets first.\n\n## Result\n\nOLD_RESULT: defer mechanics to the next step.\n\n## Reviews\n\nOLD_REVIEW: BLOCKED.';
  await fs.writeFile(path.join(dir, '01-write-add.md'), instructions);
  const { run, calls } = fakeAgents({
    developer: (prompt, n) => {
      assert.match(prompt, /CURRENT TASK: Step 1: Implement mechanics/);
      assert.match(prompt, /Done when: Movement and interactions are implemented and tested/);
      assert.match(prompt, /current task and Done when take priority/);
      assert.doesNotMatch(prompt, /OLD_RESULT|OLD_REVIEW/);
      const file = n < 3 ? 'tile.svg' : 'mechanics.js';
      fsSync.writeFileSync(path.join(work, file), n < 3 ? '<svg/>' : 'export const move = x => x + 1;');
      return { text: n < 3 ? 'Created supporting assets. Implement mechanics next.' : 'Implemented and tested mechanics.', files: [file] };
    },
    'qa-reviewer': (_prompt, n) => n === 1
      ? 'NEEDS WORK\nBug: [blocking] tile.svg: invalid tile format; fix it.'
      : n === 2
        ? 'BLOCKED\nTests: not applicable\nDependency: The agent has not implemented and tested core game mechanics as required by the Done when condition.'
        : { text: 'GOOD\nTests: 3 passed.', commands: [RUN] },
    planner: 'RESULT:\nImplemented mechanics.js.\nCONTEXT:\nUse move(x) from mechanics.js.',
    writer: 'Used the mechanics.',
  });
  const traces = [];
  const result = await runPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), run,
    trace: (phase, details) => traces.push({ phase, details }),
  });
  assert.deepEqual(calls.slice(0, 6).map((call) => call.name), ['developer', 'qa-reviewer', 'developer', 'qa-reviewer', 'developer', 'qa-reviewer']);
  assert.match(calls[4].prompt, /has not implemented and tested core game mechanics/);
  assert.match(result, /All 2 remaining steps/);
  assert.match(await read('01-write-add.md'), /Status: done/);
  assert.ok(parseBugLog(await read('bugs.md')).every((bug) => bug.status === 'fixed'));
  assert.deepEqual(traces.filter((entry) => entry.phase === 'execution').slice(0, 3)
    .map(({ details }) => [details.executionAttempts, details.bugFixAttempts]), [[1, 0], [1, 1], [2, 1]]);
});

test('QA is asked once more when it reviewed code without running anything', async () => {
  const { run, calls } = fakeAgents({
    developer: 'Wrote add.js',
    'qa-reviewer': (_p, n) => (n === 1 ? 'GOOD\nlooks right' : { text: 'GOOD\nTests: 3 passed', commands: [RUN] }),
    planner: HANDOFF,
    writer: 'ok',
  });
  await runPlan({ dir, executors: EXECUTORS, run });
  const qa = calls.filter((c) => c.name === 'qa-reviewer');
  assert.equal(qa.length, 2);
  assert.match(qa[1].prompt, /not run any tests yet/);
  assert.match(await read('01-write-add.md'), /exit code 0/);
});

test('both reviews run, QA first, and either one failing fails the step', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Write add', 'developer', 'design, qa'));
  const { run, calls } = fakeAgents({
    developer: 'Wrote add.js',
    'qa-reviewer': { text: 'GOOD', commands: [RUN] },
    'design-qa': 'NEEDS WORK\nmore contrast',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run });
  assert.deepEqual(calls.slice(0, 3).map((c) => c.name), ['developer', 'qa-reviewer', 'design-qa']);
  assert.match(result, /NEEDS WORK/);
  const first = await read('01-write-add.md');
  assert.match(first, /### QA: GOOD/);
  assert.match(first, /### Design: NEEDS WORK/);
});

test('text-only design review receives instructions and incoming context, then hands decisions to the next agent', async () => {
  const instructions = step(1, 'Game design document', 'writer', 'design')
    .replace('Status:', 'Files: none\nStatus:')
    .replace('Do Game design document.', 'Specify the board layout and readable tile colours.')
    + '\n## From step 0\n\nUse a 4 by 4 board.';
  await fs.writeFile(path.join(dir, '01-write-add.md'), instructions);
  const decisions = 'Use a 4 by 4 board, 48px tiles, navy #102030 text on cream #fff4dd.';
  const { run, calls } = fakeAgents({
    writer: (_prompt, n) => n === 1 ? decisions : 'Used the design decisions.',
    'design-qa': 'GOOD\nThe layout and contrast meet the requirements.',
    planner: `RESULT:\nSpecified the board design.\nCONTEXT:\n${decisions}`,
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run });
  const review = calls.find((call) => call.name === 'design-qa').prompt;
  assert.match(review, /Specify the board layout and readable tile colours/);
  assert.match(review, /## From step 0\n\nUse a 4 by 4 board/);
  assert.match(review, /planning record, not the completed deliverable/);
  assert.match(review, /reply below is the design deliverable/);
  assert.ok(review.includes(decisions));
  assert.match(review, /Do not ask the user.*confirm prior approval/);
  assert.ok(calls.filter((call) => call.name === 'writer')[1].prompt.includes(decisions));
  assert.ok((await read('02-write-the-readme.md')).includes(`## From step 1\n\n${decisions}`));
  assert.match(await read('01-write-add.md'), /^Status: done$/m);
  assert.match(result, /All 2 remaining steps/);
});

test('unfinished design gets actionable feedback and an execution retry before handoff', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Design the board', 'writer', 'design'));
  const { run, calls } = fakeAgents({
    writer: (prompt, n) => {
      if (n === 2) assert.match(prompt, /Specify tile sizes and contrast colours/);
      return n === 1 ? 'Use a grid.' : 'Use 48px tiles and navy text on cream.';
    },
    'design-qa': (_prompt, n) => n === 1
      ? 'NEEDS WORK\nSpecify tile sizes and contrast colours.'
      : 'GOOD\nThe design is now specific.',
    planner: HANDOFF,
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run });
  assert.deepEqual(calls.slice(0, 5).map((call) => call.name), ['writer', 'design-qa', 'writer', 'design-qa', 'planner']);
  assert.match(result, /All 2 remaining steps/);
  assert.match(await read('01-write-add.md'), /^Status: done$/m);
});

test('an unusable hand-off falls back to the agent reply instead of losing the step', async () => {
  const { run } = fakeAgents({
    developer: 'Wrote add.js',
    'qa-reviewer': { text: 'GOOD', commands: [RUN] },
    planner: 'Sure, happy to help!',
    writer: 'ok',
  });
  await runPlan({ dir, executors: EXECUTORS, run });
  const first = await read('01-write-add.md');
  assert.match(first, /^Status: done$/m);
  assert.match(first, /did not come back in the expected form.*Wrote add\.js/s);
  assert.match(await read('02-write-the-readme.md'), /## From step 1\n\nWrote add\.js/);
});

test('steps that are already done are skipped, so running again carries on', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Write add', 'developer', 'qa').replace('pending', 'done'));
  const { run, calls } = fakeAgents({ writer: 'ok', planner: 'RESULT:\nWrote README.\nCONTEXT:\nNONE' });
  const result = await runPlan({ dir, executors: EXECUTORS, run });
  assert.deepEqual(calls.map((c) => c.name), ['writer', 'planner']);
  assert.match(calls[1].prompt, /no next step/);
  assert.match(result, /All 1 remaining step/);
});

test('a reviewer whose model call fails is retried once, then the plan stops with the reason in the step file', async () => {
  const { run: base, calls } = fakeAgents({ developer: 'Wrote add.js', 'qa-reviewer': 'unused' });
  const run = async (name, prompt, label) => {
    if (name === 'qa-reviewer') {
      calls.push({ name, prompt, label });
      throw new Error('prediction aborted, token repeat limit reached');
    }
    return base(name, prompt, label);
  };
  const result = await runPlan({ dir, executors: EXECUTORS, run });
  assert.equal(calls.filter((c) => c.name === 'qa-reviewer').length, 2);
  assert.equal(calls.filter((c) => c.name === 'developer').length, 1);
  assert.match(result, /stopped at step 1.*\(BLOCKED\).*QA review could not finish: prediction aborted/s);
  const text = await read('01-write-add.md');
  assert.match(text, /Status: blocked/);
  assert.match(text, /token repeat limit reached/);
});

test('a missing or broken plan is reported, not run', async () => {
  const { run, calls } = fakeAgents({});
  assert.match(await runPlan({ dir: path.join(dir, 'nope'), executors: EXECUTORS, run }), /no plan/);
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Readme', 'router', 'none'));
  assert.match(await runPlan({ dir, executors: EXECUTORS, run }), /cannot be run yet.*"router"/s);
  assert.equal(calls.length, 0);
  assert.match(await checkPlan(dir, EXECUTORS), /Fix these/);
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Readme', 'writer', 'none'));
  assert.equal(await checkPlan(dir, EXECUTORS), 'OK: 2 steps, ready to run.');
  const found = await inspectPlan(dir, EXECUTORS);
  assert.deepEqual(found.problems, []);
  assert.equal(found.outline, '1. Write add (developer; review: qa)\n2. Readme (writer; review: none)');
  assert.equal(await inspectPlan(path.join(dir, 'nope'), EXECUTORS), null);
});

const withFiles = (text, files) => text.replace('Status:', `Files: ${files}\nStatus:`);

test('the existing working directory satisfies a root-folder deliverable and is reviewed', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Create folder', 'developer', 'qa'), '.'));
  const agents = fakeAgents({
    developer: 'The working directory is ready.',
    'qa-reviewer': (prompt) => {
      assert.match(prompt, /confirmed these paths are directories: \.\//);
      return { text: 'GOOD\nTests: not applicable; folder exists.', inspections: [] };
    },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
  assert.equal(agents.calls.filter(({ name }) => name === 'developer').length, 1);
});

test('a legacy root-folder file-check failure resumes at QA without repeating the executor or resetting its budget', async () => {
  let text = withFiles(step(1, 'Create folder', 'developer', 'qa'), '.').replace('Status: pending', 'Status: needs work');
  text += "\n## Result\n\nNot accepted yet. The agent's last reply:\n\nCreated index.html.\n\n## Reviews\n\n### Files: NEEDS WORK\n\nNEEDS WORK\nThese files were not saved: .. Describing code in a reply does not save it. Call write_file for each file with its full content.\n";
  await fs.writeFile(path.join(dir, '01-write-add.md'), text);
  await fs.writeFile(path.join(work, 'index.html'), '<html></html>');
  const hash = createHash('sha256').update(stepInstructions(setField(text, 'Status', 'pending')));
  hash.update('.').update('[directory]');
  hash.update('index.html').update('<html></html>');
  const feedback = 'Files: NEEDS WORK\nThese files were not saved: .. Describing code in a reply does not save it. Call write_file for each file with its full content.';
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
    1: { attempts: 2, files: ['.', 'index.html'], fingerprint: hash.digest('hex'), feedback,
      outcome: 'product_defect', reassessed: 1, budget: { id: '01-write-add.md', attempts: 2, elapsedMs: 100 } },
  }));
  const agents = fakeAgents({
    developer: () => { throw new Error('the saved task must not be re-executed'); },
    'qa-reviewer': (prompt) => {
      assert.match(prompt, /Created index\.html/);
      assert.match(prompt, /confirmed these paths are directories: \.\//);
      return { text: 'GOOD\nTests: not applicable; folder exists.', inspections: [] };
    },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
  assert.equal(agents.calls[0].name, 'qa-reviewer');
  assert.ok(!agents.calls.some(({ name }) => name === 'tech-lead' || name === 'developer'));
  const state = JSON.parse(await read('run-state.json'));
  assert.equal(state[1].budget.attempts, 2);
  assert.equal(state[1].outcome, 'accepted');
  assert.equal(await fs.readFile(path.join(work, 'index.html'), 'utf8'), '<html></html>');
});

test('a changed workspace does not automatically recover a legacy root-folder checkpoint', async () => {
  let text = withFiles(step(1, 'Create folder', 'developer', 'qa'), '.').replace('Status: pending', 'Status: needs work');
  text += "\n## Result\n\nNot accepted yet. The agent's last reply:\n\nCreated index.html.\n\n## Reviews\n\n### Files: NEEDS WORK\n\nNEEDS WORK\nThese files were not saved: .. Describing code in a reply does not save it. Call write_file for each file with its full content.\n";
  await fs.writeFile(path.join(dir, '01-write-add.md'), text);
  await fs.writeFile(path.join(work, 'index.html'), 'changed');
  await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
    1: { attempts: 2, files: ['.', 'index.html'], fingerprint: 'outdated',
      feedback: 'Files: NEEDS WORK\nThese files were not saved: .. Describing code in a reply does not save it.',
      outcome: 'product_defect', budget: { id: '01-write-add.md', attempts: 2, elapsedMs: 100 } },
  }));
  const calls = [];
  await runPlan({ dir, executors: EXECUTORS, coordinators: true, skipPreparation: true, run: async (name) => {
    calls.push(name);
    return { text: '', commands: [], files: [], error: 'Investigation unavailable.' };
  } });
  assert.equal(calls[0], 'tech-lead');
  assert.ok(!calls.includes('qa-reviewer'));
  assert.equal(JSON.parse(await read('run-state.json'))[1].reviewPending, undefined);
});

test('coordinated execution fingerprints directory deliverables without reading them as files', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Set up project', 'developer', 'qa'), 'index.html, src/, styles/'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Readme', 'writer', 'none').replace('Status: pending', 'Status: done'));
  await fs.mkdir(path.join(work, 'src'));
  await fs.mkdir(path.join(work, 'styles'));
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Create the project.', searches: [{ success: true }] },
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'index.html'), '<html></html>');
      return { text: 'Created the project.', files: ['index.html'] };
    },
    'qa-reviewer': { text: 'GOOD\nTests: not applicable', inspections: [{ tool: 'read_file', path: 'index.html' }] },
    planner: HANDOFF,
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run, coordinators: true }), /All 1 remaining step/);
  assert.equal(calls.filter((call) => call.name === 'developer').length, 1);
  assert.match(await read('01-write-add.md'), /^Status: done$/m);
});

test('directory-only tickets advance after QA sees the runner inspection, including existing folders', async () => {
  await fs.mkdir(path.join(work, 'public'));
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Ensure public', 'developer', 'qa'), 'public/'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), withFiles(step(2, 'Create src', 'developer', 'qa'), 'src/'));
  await createTaskTickets({ dir, executors: EXECUTORS, save: (file, text) => fs.writeFile(path.join(dir, file), text) });
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Check the folder.', searches: [{ success: true }] },
    developer: (_, n) => {
      if (n === 1) return 'Already present.';
      assert.match(fsSync.readFileSync(path.join(dir, 'tickets/TASK-1.md'), 'utf8'), /^Status: done$/m);
      fsSync.mkdirSync(path.join(work, 'src'));
      return { text: 'Created src.', files: ['src/'] };
    },
    'qa-reviewer': (prompt, n) => {
      assert.ok(prompt.includes(`confirmed these paths are directories: ${n === 1 ? 'public/' : 'src/'}`));
      return { text: 'GOOD\nTests: not applicable', inspections: [], searches: [] };
    },
    planner: HANDOFF,
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run, coordinators: true });
  assert.match(result, /All 2 remaining steps/);
  assert.match(await read('tickets/TASK-2.md'), /^Status: done$/m);
  assert.equal(calls.filter(({ name }) => name === 'qa-reviewer').length, 2);
});

test('complete document evidence advances creation and verification and records a non-blocking follow-up', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Write README', 'developer', 'qa'), 'README.md'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), withFiles(step(2, 'Check README', 'developer', 'qa'), 'README.md')
    .replace('Status:', 'Type: verification\nVerify: test -e README.md\nStatus:'));
  await createTaskTickets({ dir, executors: EXECUTORS, save: (file, text) => fs.writeFile(path.join(dir, file), text) });
  const { run, calls } = fakeAgents({
    developer: (_, n) => {
      if (n === 2) return { text: 'Verified.', commands: [{ ...RUN, command: 'test -e README.md', output: '' }] };
      fsSync.writeFileSync(path.join(work, 'README.md'), '# Setup\nRun npm install.');
      return { text: 'Saved.', files: ['README.md'] };
    },
    'qa-reviewer': (prompt, n) => {
      assert.match(prompt, /--- README\.md ---\n# Setup\nRun npm install\./);
      const finding = n === 1 ? '\nBug: [low] README.md: clarify package manager version.' : '';
      return { text: `GOOD\nTests: not applicable${finding}`, inspections: [], searches: [] };
    },
    'tech-lead': { text: 'Specify the npm version.', inspections: [{ tool: 'read_file', path: 'README.md' }], searches: [{ success: true }] },
    planner: HANDOFF,
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run, coordinators: true, skipPreparation: true });
  assert.match(result, /All 2 remaining steps/);
  assert.equal(calls.filter(({ name }) => name === 'qa-reviewer').length, 2);
  assert.match(await read('tickets/TASK-1.md'), /^Status: done$/m);
  assert.match(await read('tickets/TASK-2.md'), /^Status: done$/m);
  assert.match(await read('tickets/BUG-1.md'), /Status: open[\s\S]*clarify package manager version/);
});

test('a truncated document still requires reviewer inspection', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Write guide', 'developer', 'qa'), 'guide.md'));
  await fs.writeFile(path.join(work, 'guide.md'), 'x'.repeat(4000));
  const { run, calls } = fakeAgents({
    developer: { text: 'Saved.', files: ['guide.md'] },
    'qa-reviewer': (_, n) => ({ text: 'GOOD\nTests: not applicable', inspections: [{ tool: 'read_file', path: n === 1 ? 'unrelated.md' : 'guide.md' }] }),
    planner: HANDOFF, writer: 'ok',
  });
  await runPlan({ dir, executors: EXECUTORS, run, coordinators: true, skipPreparation: true });
  assert.match(calls.filter(({ name }) => name === 'qa-reviewer')[1].prompt, /Evidence missing: inspect/);
});

test('QA can review a complete CSV deliverable without a duplicate file read', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Create sample data', 'developer', 'qa'), 'sample.csv'));
  const agents = fakeAgents({
    developer: () => {
      fsSync.writeFileSync(path.join(work, 'sample.csv'), 'name,value\nA,1\n');
      return { text: 'Saved sample data.', files: ['sample.csv'] };
    },
    'qa-reviewer': (prompt) => {
      assert.match(prompt, /--- sample\.csv ---\nname,value\nA,1/);
      return { text: 'GOOD\nTests: not applicable; sample data reviewed.', inspections: [] };
    },
    planner: HANDOFF, writer: 'ok',
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true, skipPreparation: true }), /All 2 remaining steps/);
  assert.equal(agents.calls.filter(({ name }) => name === 'qa-reviewer').length, 1);
});

test('directory deliverables must be directories and missing files must still be saved', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Set up project', 'developer', 'none'), 'index.html, src/, styles/'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Readme', 'writer', 'none').replace('Status: pending', 'Status: done'));
  await fs.mkdir(path.join(work, 'src'));
  await fs.writeFile(path.join(work, 'styles'), 'not a directory');
  const { run, calls } = fakeAgents({
    developer: (_prompt, n) => {
      if (n === 1) return 'Done.';
      fsSync.unlinkSync(path.join(work, 'styles'));
      fsSync.mkdirSync(path.join(work, 'styles'));
      fsSync.writeFileSync(path.join(work, 'index.html'), '<html></html>');
      return { text: 'Created the deliverables.', files: ['index.html'] };
    },
    planner: HANDOFF,
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run }), /All 1 remaining step/);
  const retry = calls.filter((call) => call.name === 'developer')[1];
  assert.match(retry.prompt, /These files were not saved: index\.html/);
  assert.match(retry.prompt, /These directories do not exist: styles\//);
  assert.match(retry.prompt, /A regular file occupies each of these directory paths: styles\./);
  assert.doesNotMatch(retry.prompt, /These directories do not exist: src\//);
});

test('a verification step accepts listed deliverables that already exist without rewriting them', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Check project', 'developer', 'none'), 'index.html, src')
    .replace('Status:', 'Type: verification\nVerify: node --test\nStatus:').replace('## Context', '## Context\nCheck the src folder.'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Readme', 'writer', 'none').replace('Status: pending', 'Status: done'));
  await fs.writeFile(path.join(work, 'index.html'), '<html></html>');
  await fs.mkdir(path.join(work, 'src'));
  const { run, calls } = fakeAgents({ developer: { text: 'Verified.', commands: [RUN] }, planner: HANDOFF });
  assert.match(await runPlan({ dir, executors: EXECUTORS, run }), /All 1 remaining step/);
  assert.equal(calls.filter((call) => call.name === 'developer').length, 1);
});

test('coordinated retry accepts directories created after a failed attempt', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Set up project', 'developer', 'none'), 'index.html, src/'));
  await fs.writeFile(path.join(dir, '02-write-the-readme.md'), step(2, 'Readme', 'writer', 'none').replace('Status: pending', 'Status: done'));
  const { run, calls } = fakeAgents({
    'tech-lead': { text: 'Create the project.', searches: [{ success: true }] },
    developer: (_prompt, n) => {
      if (n === 1) {
        fsSync.writeFileSync(path.join(work, 'index.html'), '<html></html>');
        return { text: 'Saved index.html.', files: ['index.html'] };
      }
      fsSync.mkdirSync(path.join(work, 'src'));
      return { text: 'Created src.', commands: [RUN] };
    },
    planner: HANDOFF,
  });
  assert.match(await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run, coordinators: true }), /All 1 remaining step/);
  const retry = calls.filter((call) => call.name === 'developer')[1];
  assert.match(retry.prompt, /These directories do not exist: src\//);
});

test('a step that lists files is not accepted until they are really saved, and the reviewer is shown them', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Write add', 'developer', 'qa'), 'src/add.js'));
  const { run, calls } = fakeAgents({
    developer: (_prompt, n) => {
      if (n === 1) return 'I wrote src/add.js.'; // says so, saves nothing
      fsSync.mkdirSync(path.join(work, 'src'));
      fsSync.writeFileSync(path.join(work, 'src', 'add.js'), 'export const add = (a, b) => a + b;\n');
      return { text: 'Wrote src/add.js', files: ['src/add.js'] };
    },
    'qa-reviewer': { text: 'GOOD', commands: [RUN] },
    planner: HANDOFF,
    writer: 'ok',
  });
  await runPlan({ dir, executors: EXECUTORS, run });

  const developerCalls = calls.filter((c) => c.name === 'developer');
  assert.equal(developerCalls.length, 2);
  assert.match(developerCalls[1].prompt, /These files were not saved: src\/add\.js/);
  const qa = calls.filter((c) => c.name === 'qa-reviewer');
  assert.equal(qa.length, 1); // not asked to review work that was never saved
  assert.match(qa[0].prompt, /--- src\/add\.js ---\nexport const add = /);
  assert.match(calls.find((c) => c.name === 'planner').prompt, /Files the agent actually saved: src\/add\.js/);
  const first = await read('01-write-add.md');
  assert.match(first, /^Status: done$/m);
  assert.match(first, /Files saved: src\/add\.js/);
});

test('a step whose files are never saved stops the plan without calling the reviewers', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Write add', 'developer', 'qa'), 'src/add.js'));
  const { run, calls } = fakeAgents({ developer: 'Done, src/add.js is written.' });
  const result = await runPlan({ dir, executors: EXECUTORS, run });
  assert.deepEqual(calls.map((c) => c.name), ['developer', 'developer']);
  assert.match(result, /stopped at step 1.*NEEDS WORK.*These files were not saved: src\/add\.js/s);
  const first = await read('01-write-add.md');
  assert.match(first, /^Status: needs work$/m);
  assert.match(first, /### Files: NEEDS WORK/);
});

test('a long file is cut for the reviewer, with a note on how to read the rest', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Write add', 'developer', 'design'), 'big.txt'));
  await fs.writeFile(path.join(work, 'big.txt'), `${'a'.repeat(3000)}TAIL`);
  const { run, calls } = fakeAgents({
    developer: { text: 'saved', files: ['big.txt'] },
    'design-qa': 'NEEDS WORK',
  });
  await runPlan({ dir, executors: EXECUTORS, run });
  const prompt = calls.find((c) => c.name === 'design-qa').prompt;
  assert.match(prompt, /first 3000 of 3004 characters; read the rest with read_file/);
  assert.doesNotMatch(prompt, /TAIL/);
});

test('non-blocking QA bugs are logged and carried forward without retrying the step', async () => {
  const { run, calls } = fakeAgents({
    developer: 'Wrote add.js',
    'qa-reviewer': {
      text: 'NEEDS WORK\nTests: 2 passed, 1 failed\nBug: [high] add.js: improve validation; add a clearer message.\nBug: [medium] add.js: simplify output.\nBug: [low] add.js: naming needs polish.',
      commands: [{ ...RUN, exitCode: 1 }],
    },
    planner: HANDOFF,
    writer: 'Wrote README.md',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run });
  assert.deepEqual(calls.map((call) => call.name), ['developer', 'qa-reviewer', 'planner', 'writer', 'planner']);
  const bugs = parseBugLog(await read('bugs.md'));
  assert.deepEqual(bugs.map((bug) => [bug.priority, bug.status]), [['high', 'open'], ['medium', 'open'], ['low', 'open']]);
  assert.match(await read('01-write-add.md'), /Status: done/);
  assert.match(await read('01-write-add.md'), /QA: NEEDS WORK \(non-blocking; proceeding\)/);
  assert.match(calls.find((call) => call.name === 'writer').prompt, /BUG-1 \(high\).*QA bug log.*bugs.md/s);
  assert.match(result, /Non-blocking bugs remain open.*have not been fixed/s);
});

for (const priority of ['critical', 'blocking']) {
  test(`${priority} QA bugs go immediately to the developer, then QA verifies the fix`, async () => {
    await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Write add', 'file_agent', 'qa, design'));
    const { run, calls } = fakeAgents({
      file_agent: 'Saved environment_setup.py',
      developer: () => {
        assert.match(fsSync.readFileSync(path.join(dir, 'bugs.md'), 'utf8'), new RegExp(`Priority: ${priority}\\nStatus: open`));
        return 'Fixed environment_setup.py and ran the tests';
      },
      'qa-reviewer': (_prompt, n) => ({
        text: n === 1 ? `BLOCKED\nBug: [${priority}] environment_setup.py: indentation prevents startup; indent the loop body.` : 'GOOD\nTests: 3 passed',
        commands: [RUN],
      }),
      planner: HANDOFF,
      'design-qa': 'GOOD',
      writer: 'Wrote README.md',
    });
    const progress = [];
    await runPlan({ dir, executors: new Set([...EXECUTORS, 'file_agent']), run, progress: (agent, text) => progress.push({ agent, text }) });
    assert.deepEqual(calls.map((call) => call.name), ['file_agent', 'qa-reviewer', 'developer', 'qa-reviewer', 'design-qa', 'planner', 'writer', 'planner']);
    assert.match(calls[2].prompt, /Fix the critical\/blocking QA bugs immediately.*environment_setup.py.*indent the loop body/s);
    assert.match(calls[3].prompt, /What the agent replied:\nFixed environment_setup.py/);
    assert.deepEqual(parseBugLog(await read('bugs.md')).map((bug) => [bug.priority, bug.status]), [[priority, 'fixed']]);
    assert.ok(progress.some((event) => event.agent === 'qa-reviewer' && event.text.includes(`Logged ${priority} bug`)));
    assert.match(await read('plan.md'), /1\. \[x\].*\n2\. \[x\]/);
  });
}

test('unfixed critical bugs remain open, are deduplicated, and stop only after the developer fix fails QA', async () => {
  const { run, calls } = fakeAgents({
    developer: 'Wrote add.js',
    'qa-reviewer': { text: 'NEEDS WORK\nBug: [critical] add.js: crashes on startup; fix the import.', commands: [RUN] },
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run });
  assert.deepEqual(calls.map((call) => call.name), ['developer', 'qa-reviewer', 'developer', 'qa-reviewer', 'developer', 'qa-reviewer']);
  assert.match(result, /stopped at step 1/);
  const bugs = parseBugLog(await read('bugs.md'));
  assert.equal(bugs.length, 1);
  assert.equal(bugs[0].status, 'open');
  assert.match(await read('plan.md'), /1\. \[ \]/);

  const resumed = fakeAgents({
    developer: 'Fixed the import',
    'qa-reviewer': { text: 'GOOD\nTests: 3 passed', commands: [RUN] },
    planner: HANDOFF,
    writer: 'Wrote README.md',
  });
  await runPlan({ dir, executors: EXECUTORS, run: resumed.run });
  assert.equal(parseBugLog(await read('bugs.md'))[0].status, 'fixed');
});

test('a critical fix can pass with a non-blocking bug still open, without delaying the fix for a test nudge', async () => {
  const { run, calls } = fakeAgents({
    developer: 'Wrote add.js',
    'qa-reviewer': (_prompt, n) => ({
      text: `${n === 1 ? 'NEEDS WORK\nBug: [critical] add.js: crashes; fix the import.\n' : 'NEEDS WORK\n'}Bug: [low] add.js: polish naming.`,
      commands: n === 1 ? [] : [RUN],
    }),
    planner: HANDOFF,
    writer: 'Wrote README.md',
  });
  await runPlan({ dir, executors: EXECUTORS, run });
  assert.deepEqual(calls.slice(0, 4).map((call) => call.name), ['developer', 'qa-reviewer', 'developer', 'qa-reviewer']);
  assert.deepEqual(parseBugLog(await read('bugs.md')).map((bug) => [bug.priority, bug.status]), [['critical', 'fixed'], ['low', 'open']]);
  assert.match(await read('01-write-add.md'), /BUG-2 \(low\)/);
});

test('unknown priorities and GOOD verdicts with unreported failing tests are blocking, not silent passes', async () => {
  const { run, calls } = fakeAgents({
    developer: 'Wrote add.js',
    'qa-reviewer': (_prompt, n) => ({
      text: n === 1 ? 'NEEDS WORK\nBug: [urgent] add.js: broken import.' : 'GOOD\nTests: 1 failed',
      commands: [{ ...RUN, exitCode: 1 }],
    }),
  });
  const result = await runPlan({ dir, executors: EXECUTORS, run });
  assert.equal(calls.filter((call) => call.name === 'developer').length, 3);
  assert.match(result, /stopped at step 1/);
  const bugs = parseBugLog(await read('bugs.md'));
  assert.ok(bugs.every((bug) => bug.priority === 'blocking' && bug.status === 'open'));
  assert.ok(bugs.some((bug) => bug.finding.includes('Unrecognized priority')));
  assert.ok(bugs.some((bug) => bug.finding.includes('Test command "node --test" failed')));
});

test('a bug first found after an execution retry still gets a dedicated developer fix', async () => {
  await fs.writeFile(path.join(dir, '01-write-add.md'), withFiles(step(1, 'Write add', 'developer', 'qa'), 'add.js'));
  const { run, calls } = fakeAgents({
    developer: (_prompt, n) => {
      if (n === 1) return 'I saved add.js'; // no actual write yet
      fsSync.writeFileSync(path.join(work, 'add.js'), n === 2 ? 'broken' : 'export const add = (a, b) => a + b;');
      return { text: n === 2 ? 'Saved add.js' : 'Fixed add.js', files: ['add.js'] };
    },
    'qa-reviewer': (_prompt, n) => ({
      text: n === 1 ? 'NEEDS WORK\nBug: [blocking] add.js: invalid syntax; fix the function.' : 'GOOD\nTests: 3 passed',
      commands: [RUN],
    }),
    planner: HANDOFF,
    writer: 'Wrote README.md',
  });
  await runPlan({ dir, executors: EXECUTORS, run });
  assert.deepEqual(calls.slice(0, 5).map((call) => call.name), ['developer', 'developer', 'qa-reviewer', 'developer', 'qa-reviewer']);
  assert.equal(parseBugLog(await read('bugs.md'))[0].status, 'fixed');
  assert.match(await read('01-write-add.md'), /Status: done/);
});

test('a designer CSS step stays assigned to the designer and gets design review', async () => {
  const stylesheet = 'src/styles/DataInputLayout.module.css';
  await fs.writeFile(path.join(dir, '01-write-add.md'), step(1, 'Theme the page', 'designer', 'design').replace('Status:', `Files: ${stylesheet}\nStatus:`));
  const { run, calls } = fakeAgents({
    designer: { text: `Saved ${stylesheet}.`, files: [stylesheet] },
    'design-qa': 'GOOD',
    writer: 'Readme text.',
    planner: HANDOFF,
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer', 'designer']), run });

  const text = await read('01-write-add.md');
  assert.match(text, /^Agent: designer$/m);
  assert.match(text, /^Status: done$/m);
  assert.deepEqual(calls.slice(0, 2).map((c) => c.name), ['designer', 'design-qa']);
  assert.doesNotMatch(result, /cannot be run yet/);
});

test('missing step files each get their own focused repair prompt', async () => {
  await fs.rm(path.join(dir, '02-write-the-readme.md'));
  const prompts = await missingStepPrompts(dir, EXECUTORS);
  assert.deepEqual(prompts.map((p) => p.file), ['02-write-the-readme.md']);
  assert.match(prompts[0].prompt, /^REPAIR\. The step file 02-write-the-readme\.md is missing/);
  assert.match(prompts[0].prompt, /# Step 2: Write the readme\nAgent: <one of: developer, writer, designer>/);
  assert.match(prompts[0].prompt, /Do not call check_plan first/);
});

test('loop guard skips a repeated identical call, then stops the agent', () => {
  const guard = createLoopGuard();
  assert.equal(guard('check_plan', {}).action, 'run');
  assert.equal(guard('check_plan', {}).action, 'skip');
  assert.equal(guard('check_plan', {}).action, 'stop');
  const other = createLoopGuard();
  for (let i = 0; i < 4; i++) {
    assert.equal(other('check_plan', {}).action, 'run');
    assert.equal(other('write_plan_file', { file: `0${i}.md` }).action, 'run');
  }
});

test('escalation evidence accepts listing a project folder but not the root or planning folder', () => {
  const issue = { inspect: 'issue', search: false };
  assert.deepEqual(missingEvidence({ inspections: [{ tool: 'list_files', path: 'src' }] }, issue), []);
  for (const path of ['.', '', undefined, 'planning/atomic']) {
    assert.equal(missingEvidence({ inspections: [{ tool: 'list_files', path }] }, issue).length, 1, String(path));
  }
});

test('Python scaffold syntax failures are repaired before QA without executing the entry point', async () => {
  const task = withFiles(step(1, 'Python entry', 'developer', 'qa'), 'main.py')
    .replace('Status: pending', 'Type: scaffold\nStatus: pending')
    .replace('it is done.', 'main.py defines main and has valid syntax.');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  const agents = fakeAgents({
    developer: (_, n) => {
      fsSync.writeFileSync(path.join(work, 'main.py'), n === 1 ? 'def main(:' :
        'def main(): pass\nif __name__ == "__main__": open("ran", "w").close()\n');
      return { text: 'Saved.', files: ['main.py'] };
    },
    'qa-reviewer': { text: 'GOOD\nTests: not applicable; structure only.\nTicket: BUG-1 FIXED',
      inspections: [{ tool: 'read_file', path: 'main.py' }] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true });
  assert.match(result, /All 2 remaining steps/);
  const dev = agents.calls.filter((c) => c.name === 'developer');
  assert.equal(dev.length, 2);
  assert.match(dev[1].prompt, /Python syntax check failed/);
  assert.equal(agents.calls.filter((c) => c.name === 'qa-reviewer').length, 1);
  assert.match(await read('01-write-add.md'), /python3 compile\(\) main.py.*exit code 0/);
  assert.match(await read('tickets/BUG-1.md'), /Status: fixed/);
  for (const file of ['ran', '__pycache__']) await assert.rejects(fs.stat(path.join(work, file)), { code: 'ENOENT' });
});

test('unresolved folder review stays with QA after one retry and resumes without rewriting', async () => {
  const task = withFiles(step(1, 'Make directory', 'developer', 'qa'), 'src/');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  await fs.mkdir(path.join(work, 'src'));
  const agents = fakeAgents({
    developer: 'Already present.',
    'qa-reviewer': (_, n) => n <= 2 ? 'BLOCKED\nReview incomplete: Missing evidence of required contents.' : 'GOOD',
    planner: HANDOFF, writer: 'ok',
  });
  const options = { dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true };
  assert.match(await runPlan(options), /review_incomplete/);
  assert.match(await read('01-write-add.md'), /Status: in progress[\s\S]*confirmed these paths are directories: src\//);
  assert.equal(agents.calls.filter((c) => c.name === 'qa-reviewer').length, 2);
  await assert.rejects(read('bugs.md'), { code: 'ENOENT' });
  assert.match(await runPlan(options), /All 2 remaining steps/);
  assert.equal(agents.calls.filter((c) => c.name === 'developer').length, 1);
});

for (const behavior of [false, true]) test(`mixed folder and entry file creation with behavior required: ${behavior}`, async () => {
  const context = 'Create the src folder and the src/index.js file which will serve as the entry point for the application.';
  await fs.writeFile(path.join(dir, '01-write-add.md'), `# Step 1: Create src folder and index.js
Agent: developer
Type: implementation
Review: qa
Files: src/, src/index.js
Status: pending
Done when: src folder and src/index.js file are created
Parent step: 1

## Context

${context}${behavior ? ' Implement chart selection.' : ''}

Parent step 1: Set up project structure
Review only this ticket. The final ticket checks the combined outcome.
`);
  const agents = fakeAgents({
    developer: () => {
      fsSync.mkdirSync(path.join(work, 'src'));
      fsSync.writeFileSync(path.join(work, 'src/index.js'), "console.log('Hello, world!');");
      return { text: 'Created.', files: ['src/', 'src/index.js'] };
    },
    'qa-reviewer': { text: 'GOOD\nTests: not applicable\nFollow-up: [low] src/index.js, add initial setup for Vega and Vega-Embed integration, and verify by running a basic visualization test.', inspections: [] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true });
  if (behavior) {
    assert.match(result, /review_incomplete.*behavioral test run/s);
    return;
  }
  assert.match(result, /All 2 remaining steps/);
  assert.equal(agents.calls.filter(c => c.name === 'qa-reviewer').length, 1);
  assert.match(await read('01-write-add.md'), /node --check src\/index.js.*exit code 0/);
  assert.match(await read('tickets/BUG-1.md'), /Status: open[\s\S]*Vega/);
});

for (const scenario of ['already fixed', 'stale advice', 'compatible fix', 'major upgrade', 'security required', 'broken tree']) {
  test(`npm installation review recovery: ${scenario}`, async () => {
    const folder = 'frontend';
    const cwd = path.join(work, folder);
    await fs.mkdir(cwd);
    for (const file of ['package.json', 'package-lock.json']) await fs.writeFile(path.join(cwd, file), '{}');
    const task = withFiles(step(1, 'Install frontend dependencies', 'developer', 'qa'), 'none')
      .replace('Status:', scenario === 'stale advice' ? 'Type: implementation\nStatus:' : 'Type: verification\nVerify: npm install\nStatus:')
      .replace('it is done.', scenario === 'security required' ? 'No vulnerabilities remain.' : 'Frontend dependencies are installed.');
    await fs.writeFile(path.join(dir, '01-write-add.md'), task);
    const install = { ...RUN, command: 'npm install', folder, output: '4 high severity vulnerabilities' };
    let manuallyFixed = false;
    const resume = scenario === 'already fixed' || scenario === 'stale advice';
    if (resume) {
      const fingerprint = createHash('sha256').update(stepInstructions(task)).digest('hex');
      await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
        1: { attempts: 1, files: [], fingerprint, feedback: 'BLOCKED\nReview incomplete: 4 high severity vulnerabilities. Run npm audit fix --force.',
          outcome: 'review_incomplete', reviewRecoveries: 2,
          auditRecovered: scenario === 'stale advice',
          reviewPending: { text: 'Installed. 4 high severity vulnerabilities, run npm audit fix --force.', commands: [install], files: [], executor: 'developer', ticketIds: [] } },
      }));
    }
    const calls = [];
    let review;
    const agents = fakeAgents({
      developer: { text: 'Installed.', commands: [install] },
      'qa-reviewer': (prompt) => {
        review = prompt;
        return { text: 'GOOD\nTests: not applicable; installation.', inspections: [] };
      },
      planner: HANDOFF, writer: 'ok',
    });
    const runNpm = async (request) => {
      calls.push(request);
      if (request.argv[1] === 'ls') return { ...RUN, exitCode: scenario === 'broken tree' ? 1 : 0 };
      const total = manuallyFixed || resume || (scenario === 'compatible fix' && calls.length > 1) ? 0 : 4;
      return { ...RUN, exitCode: total ? 1 : 0, output: JSON.stringify({ metadata: { vulnerabilities: { total } } }) };
    };
    const options = { dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, runNpm, coordinators: true };
    const result = await runPlan(options);
    assert.equal(agents.calls.filter(c => c.name === 'developer').length, resume ? 0 : 1);
    assert.ok(calls.every(c => c.cwd === cwd));
    const audit = 'npm audit --json --loglevel=silent';
    assert.deepEqual(calls.map(c => c.argv.join(' ')), resume ? [audit, 'npm ls --depth=0'] :
      [audit, 'npm audit fix --ignore-scripts --no-force', audit, 'npm ls --depth=0']);
    const fixed = resume || scenario === 'compatible fix';
    assert.ok((await read('tickets/BUG-1.md')).includes(fixed ? 'Status: fixed' : 'Status: open'));
    if (scenario === 'security required' || scenario === 'broken tree') {
      assert.match(result, /review_incomplete/);
      if (scenario === 'security required') {
        assert.match(await runPlan(options), /review_incomplete/);
        assert.match(await runPlan(options), /Review limit reached/);
        assert.equal(calls.length, 4);
        manuallyFixed = true;
        await fs.writeFile(path.join(cwd, 'package-lock.json'), '{"lockfileVersion":3}');
        assert.match(await runPlan(options), /All 2 remaining steps/);
        assert.equal(calls.length, 6);
        assert.match(await read('tickets/BUG-1.md'), /Status: fixed/);
        await assert.rejects(read('tickets/BUG-2.md'), { code: 'ENOENT' });
      }
    } else {
      assert.match(review, /Latest dependency evidence/);
      assert.doesNotMatch(review, /4 high severity vulnerabilities|npm audit fix --force/);
      assert.match(result, /All 2 remaining steps/);
      assert.match(await read('01-write-add.md'), /Current audit:/);
    }
  });
}

for (const resume of [false, true]) test(`QA accepts the split Vue scaffold from disk, resume: ${resume}`, async () => {
  const folder = 'src/frontend/public/';
  const file = 'src/frontend/src/App.vue';
  const source = '<template><main>Preview</main></template>';
  const task = `# Step 1: Create project directory structure (part 1 of 3)
Agent: developer
Type: implementation
Review: qa
Files: ${folder}, ${file}
Status: pending
Done when: ${folder} and ${file} are created with the structure required for these paths.
Parent step: 1

## Context

Create only ${folder} and ${file}.

Original ticket context (reference; do only this ticket's portion): Initialize the project folder and create the required subfolders and files as outlined in the plan.

Parent step 1: Set up project structure
Review only this ticket. The final ticket checks the combined outcome.
`;
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  await fs.mkdir(path.join(work, folder), { recursive: true });
  await fs.mkdir(path.dirname(path.join(work, file)), { recursive: true });
  await fs.writeFile(path.join(work, file), source);
  if (resume) {
    const fingerprint = createHash('sha256').update(stepInstructions(task))
      .update(folder).update('[directory]').update(file).update(source).digest('hex');
    await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
      1: { attempts: 1, files: [folder, file], fingerprint, outcome: 'review_incomplete', reviewRecoveries: 2,
        feedback: 'BLOCKED\nReview incomplete: Evidence missing: inspect affected project files with read_file or validate_assets.',
        reviewPending: { text: 'Created.', commands: [], files: [file], executor: 'developer', ticketIds: [] } },
    }));
  }
  const agents = fakeAgents({
    developer: 'Already created.',
    'qa-reviewer': { text: `GOOD\nTests: not applicable\nFollow-up: [low] ${file}, add chart logic and verify with a test.`, inspections: [] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true });
  assert.match(result, /All 2 remaining steps/);
  assert.equal(agents.calls.filter(c => c.name === 'developer').length, resume ? 0 : 1);
  const reviews = agents.calls.filter(c => c.name === 'qa-reviewer');
  assert.equal(reviews.length, 1);
  assert.ok(reviews[0].prompt.includes(source));
  assert.ok(reviews[0].prompt.includes(folder + ' entries: []'));
  assert.match(await read('01-write-add.md'), /App.vue \(\d+ bytes, complete text supplied\)/);
  assert.match(await read('tickets/BUG-1.md'), /Status: open[\s\S]*chart logic/);
});

test('QA receives complete extensionless and arbitrary text files, including extra writes', async () => {
  const task = withFiles(step(1, 'Provide boilerplate', 'developer', 'qa'), 'bin/, bin/start')
    .replace('Status:', 'Type: scaffold\nStatus:');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  await fs.mkdir(path.join(work, 'bin'));
  await fs.writeFile(path.join(work, 'bin/start'), '#!/bin/sh\nexit 0');
  await fs.writeFile(path.join(work, 'bin/template.unfamiliar'), 'Olá');
  const agents = fakeAgents({
    developer: { text: 'Saved.', files: ['bin/template.unfamiliar'] },
    'qa-reviewer': { text: 'GOOD\nTests: not applicable', inspections: [] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true });
  assert.match(result, /All 2 remaining steps/);
  const { prompt } = agents.calls.find(c => c.name === 'qa-reviewer');
  assert.match(prompt, /bin\/ entries: \["start","template.unfamiliar"\]/);
  assert.match(prompt, /--- bin\/start ---\n#!\/bin\/sh/);
  assert.match(prompt, /--- bin\/template.unfamiliar ---\nOlá/);
});

for (const content of [false, true]) test(`binary file presence is distinct from content review: ${content}`, async () => {
  const file = 'state.custom';
  const task = withFiles(step(1, 'Create state', 'developer', 'qa'), file)
    .replace('it is done.', content ? 'The binary has a valid header.' : 'state.custom is created.')
    .replace('Do Create state.', 'Create state.custom.');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  await fs.writeFile(path.join(work, file), Buffer.from([0, 255, 1]));
  const agents = fakeAgents({
    developer: { text: 'Saved.', files: [file] },
    'qa-reviewer': { text: 'GOOD\nTests: not applicable', inspections: [] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true });
  assert.match(result, content ? /review_incomplete.*state.custom/s : /All 2 remaining steps/);
  const { prompt } = agents.calls.find(c => c.name === 'qa-reviewer');
  assert.match(prompt, /state.custom \(3 bytes, binary or non-UTF-8/);
  assert.doesNotMatch(prompt, /--- state.custom ---|\0|�/);
});

test('a large binary deliverable can be reviewed using the recorded validation result', async () => {
  const task = withFiles(step(1, 'Validate data', 'developer', 'qa'), 'data.blob')
    .replace('Status:', 'Type: verification\nVerify: node --test\nStatus:')
    .replace('it is done.', 'The binary header passes validation.');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  await fs.writeFile(path.join(work, 'data.blob'), Buffer.alloc(25000));
  const agents = fakeAgents({
    developer: { text: 'Validated.', commands: [RUN] },
    'qa-reviewer': { text: 'GOOD\nTests: 3 passed, 0 failed', inspections: [] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true });
  assert.match(result, /All 2 remaining steps/);
  const { prompt } = agents.calls.find(c => c.name === 'qa-reviewer');
  assert.match(prompt, /25000 bytes, binary or non-UTF-8/);
  assert.match(prompt, /Required Verify result:[\s\S]*# pass 3/);
});

test('a generated structure partition checks JS syntax without requiring future feature tests', async () => {
  const task = withFiles(step(1, 'Create project directory structure (part 2 of 3)', 'developer', 'qa'), 'main.js, server.js')
    .replace('it is done.', 'main.js and server.js are created with the structure required for these paths.')
    .replace(/Do Create project.*/, 'Create only main.js and server.js.\n\nOriginal ticket context (reference; do only this ticket\'s portion): Initialize the project folder.');
  await fs.writeFile(path.join(dir, '01-write-add.md'), task);
  for (const name of ['main.js', 'server.js']) await fs.writeFile(path.join(work, name), '// Placeholder');
  const agents = fakeAgents({
    developer: { text: 'Created.', files: ['main.js', 'server.js'] },
    'qa-reviewer': { text: 'GOOD\nTests: not applicable', inspections: [] },
    planner: HANDOFF, writer: 'ok',
  });
  const result = await runPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true });
  assert.match(result, /All 2 remaining steps/);
  const { prompt } = agents.calls.find(c => c.name === 'qa-reviewer');
  assert.match(prompt, /node --check main.js[\s\S]*node --check server.js/);
  assert.doesNotMatch(prompt, /QA must run focused behavioral tests/);
});

for (const mode of ['new', 'resume', 'still blocked', 'different', 'failed', 'zero tests']) {
  test(`command-only duplicate ticket evidence: ${mode}`, async () => {
    const command = mode === 'zero tests' ? 'node --test' : 'npm install vega vega-embed';
    const task = withFiles(step(1, 'Install dependencies', 'developer', 'qa'), 'none')
      .replace('it is done.', '`' + command + '`');
    await fs.writeFile(path.join(dir, '01-write-add.md'), task);
    const commands = [{ ...RUN, command, output: 'up to date, audited 89 packages\nfound 0 vulnerabilities' }];
    if (mode === 'different') commands[0].command = 'npm install vega';
    if (mode === 'failed') commands.push({ ...commands[0], exitCode: 1 });
    if (mode === 'zero tests') commands[0].output = '# tests 0\n# pass 0';
    const resume = mode === 'resume' || mode === 'still blocked';
    if (resume) {
      await fs.writeFile(path.join(dir, 'run-state.json'), JSON.stringify({
        1: { attempts: 1, files: [], fingerprint: createHash('sha256').update(stepInstructions(task)).digest('hex'),
          feedback: 'BLOCKED\nReview incomplete: Evidence missing: read the step with read_file at planning/01-write-add.md.',
          outcome: 'review_incomplete', reviewRecoveries: 2,
          reviewPending: { inventoryVersion: 1, text: 'Installed.', commands, files: [], executor: 'developer', ticketIds: [] } },
      }));
    }
    const agents = fakeAgents({
      developer: { text: 'Already done.', commands },
      'qa-reviewer': { text: mode === 'still blocked' ? 'BLOCKED\nReview incomplete: Check the version.'
        : 'GOOD\nTests: not applicable', inspections: [] },
      planner: HANDOFF, writer: 'ok',
    });
    const options = { dir, executors: EXECUTORS, writers: new Set(['developer']), run: agents.run, coordinators: true };
    const result = await runPlan(options);
    assert.equal(agents.calls.filter(c => c.name === 'developer').length, resume ? 0 : 1);
    if (mode === 'new' || mode === 'resume') {
      assert.match(result, /All 2 remaining steps/);
      assert.equal(agents.calls.filter(c => c.name === 'qa-reviewer').length, 1);
      assert.match(await read('01-write-add.md'), /Recorded Done when command result:[\s\S]*up to date/);
    } else {
      assert.match(result, /review_incomplete/);
      if (resume) assert.match(await runPlan(options), /Review limit reached/);
    }
  });
}
