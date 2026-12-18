import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAtomicPlan, hasAtomicPlan, runAtomicPlan } from '../atomic-plan.js';
import { readPlan } from '../plan-runner.js';
import { parseCommand, runCommand } from '../terminal.js';
import { listTickets } from '../tickets.js';

const EXECUTORS = new Set(['developer', 'designer']);
const RUN = { command: 'node --test', folder: '.', exitCode: 0, signal: null, timedOut: false, ms: 1, output: '# tests 1\n# pass 1' };

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-plan-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'planning');
  await fs.mkdir(dir);
  const save = async (file, text) => {
    const target = path.join(dir, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text);
  };
  await save('plan.md', '# Plan: Setup\nGoal: Prepare the project.\n## Steps\n1. [ ] [Setup](01-setup.md)\n');
  await save('01-setup.md', '# Step 1: Setup\nAgent: developer\nReview: qa\nFiles: package.json\nStatus: pending\nDone when: Configuration and dependencies are ready.\n## Context\nCreate package.json and install the dependency.\n');
  return { root, dir, save };
}

const tasks = {
  tasks: [
    { title: 'Configure package', agent: 'developer', review: 'qa', files: ['package.json'],
      doneWhen: 'The package config is valid.', context: 'Write package.json.' },
    { title: 'Install dependency', agent: 'developer', type: 'verification', review: 'qa', files: [],
      verify: 'npm install three', doneWhen: 'Dependency installation succeeds.', context: 'Install the dependency.' },
  ],
};

test('atomic tasks complete independently before their original plan step', async (t) => {
  const { root, dir, save } = await setup(t);
  const decompose = async (agent, prompt) => {
    assert.equal(agent, 'scrum-master');
    assert.match(prompt, /installing a dependency/);
    return { text: JSON.stringify(tasks) };
  };
  await createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run: decompose, save });
  assert.equal(await hasAtomicPlan(dir), true);
  assert.deepEqual((await listTickets(dir)).map(({ id, step, status }) => [id, step, status]), [
    ['TASK-1', 1, 'pending'], ['TASK-2', 1, 'pending'],
  ]);
  let developerCalls = 0;
  const run = async (agent, prompt) => {
    if (agent === 'developer') {
      developerCalls++;
      if (developerCalls === 1) {
        assert.match(prompt, /Configure package/);
        fsSync.writeFileSync(path.join(root, 'package.json'), '{}');
        return { text: 'Configured.', files: ['package.json'], commands: [], inspections: [], searches: [] };
      }
      assert.match(fsSync.readFileSync(path.join(dir, 'atomic/tickets/TASK-1.md'), 'utf8'), /Status: done/);
      assert.match(fsSync.readFileSync(path.join(dir, '01-setup.md'), 'utf8'), /Status: in progress/);
      assert.match(prompt, /Install dependency/);
      return { text: 'Installed.', files: [], commands: [{ ...RUN, command: 'npm install three', output: 'installed' }], inspections: [], searches: [] };
    }
    if (agent === 'qa-reviewer') return {
      text: 'GOOD\nTests: not applicable; configuration verified.',
      files: [], commands: [], searches: [],
      inspections: [{ tool: 'read_file', path: developerCalls === 1 ? 'package.json' : 'planning/atomic/02-task.md' }],
    };
    if (agent === 'planner') return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE', files: [], commands: [] };
    throw new Error(`unexpected agent ${agent}`);
  };
  const options = { dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), run, saveFile: save, coordinators: true };
  assert.match(await runAtomicPlan(options), /All 2 remaining steps/);
  assert.equal(developerCalls, 2);
  assert.match(await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'), /Status: done/);
  assert.match(await fs.readFile(path.join(dir, 'plan.md'), 'utf8'), /1\. \[x\] \[Setup\]\(01-setup\.md\)/);
  assert.deepEqual((await listTickets(dir)).map((ticket) => ticket.status), ['done', 'done']);
  assert.match(await runAtomicPlan(options), /already done/);
  assert.equal(developerCalls, 2);
});

test('QA can review complete HTML and CSS directly and advance to the next atomic task', async (t) => {
  const { root, dir, save } = await setup(t);
  await save('01-setup.md', '# Step 1: Setup\nAgent: developer\nReview: qa\nFiles: index.html, styles.css\nStatus: pending\nDone when: The page and stylesheet exist.\n## Context\nCreate the page and stylesheet.\n');
  const files = ['index.html', 'styles.css'];
  const contents = ['<html><head><link rel="stylesheet" href="styles.css"></head><body>Welcome</body></html>', 'body { color: navy; }'];
  const proposal = { tasks: files.map((file) => ({
    title: `Create ${file}`, agent: 'developer', review: 'qa', files: [file],
    doneWhen: `${file} exists with basic structure.`, context: `Write ${file}.`,
  })) };
  const options = { dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']) };
  await createAtomicPlan({ ...options, save, run: async () => ({ text: JSON.stringify(proposal) }) });
  const calls = [];
  let current = -1;
  const run = async (agent, prompt) => {
    calls.push(agent);
    if (agent === 'developer') {
      const file = files[++current];
      await fs.writeFile(path.join(root, file), contents[current]);
      return { text: `Saved ${file}.`, files: [file], commands: [] };
    }
    if (agent === 'qa-reviewer') {
      assert.ok(prompt.includes(`--- ${files[current]} ---\n${contents[current]}`));
      return { text: 'GOOD\nTests: not applicable; static page.', commands: [], inspections: [], searches: [] };
    }
    assert.equal(agent, 'planner');
    assert.match(prompt, /^HAND-OFF/);
    return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE' };
  };
  assert.match(await runAtomicPlan({ ...options, run, saveFile: save, coordinators: true }), /All 2 remaining steps/);
  assert.deepEqual(calls, ['developer', 'qa-reviewer', 'planner', 'developer', 'qa-reviewer', 'planner']);
  assert.deepEqual((await listTickets(dir)).map((ticket) => ticket.status), ['done', 'done']);
});

test('incomplete atomic review pauses with QA and resumes the saved file without replanning', async (t) => {
  const { root, dir, save } = await setup(t);
  const options = { dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), coordinators: true, saveFile: save };
  await createAtomicPlan({ ...options, save, run: async () => ({ text: JSON.stringify(tasks) }) });
  const calls = [];
  const run = async (agent) => {
    calls.push(agent);
    if (agent === 'developer') {
      await fs.writeFile(path.join(root, 'package.json'), `{"description":"${'x'.repeat(4000)}"}`);
      return { text: 'Configured.', files: ['package.json'], commands: [] };
    }
    return { text: 'GOOD\nTests: not applicable', commands: [], inspections: [], searches: [] };
  };
  assert.match(await runAtomicPlan({ ...options, run }), /review_incomplete[\s\S]*retry review/);
  assert.deepEqual(calls, ['developer', 'qa-reviewer', 'qa-reviewer']);
  assert.match(await fs.readFile(path.join(dir, 'atomic/tickets/TASK-1.md'), 'utf8'), /Status: review\nAssigned: qa-reviewer/);
  const state = JSON.parse(await fs.readFile(path.join(dir, 'atomic/run-state.json'), 'utf8'));
  assert.deepEqual(state[1].reviewPending.files, ['package.json']);
  assert.equal(state[1].reassessed, undefined);

  calls.length = 0;
  const resume = async (agent, prompt) => {
    calls.push(agent);
    if (agent === 'qa-reviewer') return {
      text: 'GOOD\nTests: not applicable', commands: [], inspections: [{ tool: 'read_file', path: 'package.json' }],
    };
    if (agent === 'developer') {
      assert.match(prompt, /Install dependency/);
      return { text: 'Installed.', commands: [{ ...RUN, command: 'npm install three' }] };
    }
    return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE' };
  };
  assert.match(await runAtomicPlan({ ...options, run: resume }), /All 2 remaining steps/);
  assert.deepEqual(calls, ['qa-reviewer', 'planner', 'developer', 'qa-reviewer', 'planner']);
});

test('a saved file-free implementation resumes review using its recorded Verify result', async (t) => {
  const { root, dir, save } = await setup(t);
  await save('01-setup.md', '# Step 1: Setup\nAgent: developer\nReview: qa\nFiles: none\nStatus: pending\nDone when: The dependency is installed.\n## Context\nInstall the dependency.\n');
  const proposal = { tasks: [{ title: 'Install dependency', agent: 'developer', type: 'implementation', review: 'qa', files: [],
    verify: 'npm list three', doneWhen: 'The dependency is installed.', context: 'Install the dependency.' }] };
  const options = { dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), coordinators: true, saveFile: save };
  await createAtomicPlan({ ...options, save, run: async () => ({ text: JSON.stringify(proposal) }) });
  let executions = 0;
  const run = async (agent) => {
    if (agent === 'developer') {
      executions++;
      return { text: 'Installed.', files: [], commands: [{ ...RUN, command: 'npm list three', output: 'three@1' }] };
    }
    return { text: 'BLOCKED\nReview incomplete: Reviewer unavailable.', commands: [], inspections: [] };
  };
  assert.match(await runAtomicPlan({ ...options, run }), /review_incomplete/);
  const resumed = async (agent, prompt) => {
    if (agent === 'developer') throw new Error('saved work must not be re-executed');
    if (agent === 'qa-reviewer') {
      assert.match(prompt, /recorded successful Verify command is inspection evidence/);
      assert.match(prompt, /npm list three.*exit code 0/s);
      return { text: 'GOOD\nTests: not applicable; dependency verified.', commands: [], inspections: [] };
    }
    return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE', commands: [], inspections: [] };
  };
  assert.match(await runAtomicPlan({ ...options, run: resumed }), /All 1 remaining step/);
  assert.equal(executions, 1);
});

test('ticket breakdown can classify a setup task as a scaffold', async (t) => {
  const { dir, save } = await setup(t);
  await save('01-setup.md', '# Step 1: Setup\nAgent: developer\nReview: qa\nFiles: app.js\nStatus: pending\nDone when: The script has basic structure.\n## Context\nCreate app.js.\n');
  const proposal = { tasks: [{ ...tasks.tasks[0], type: 'scaffold', files: ['app.js'], doneWhen: 'The script has basic structure.', context: 'Create app.js.' }] };
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async () => ({ text: JSON.stringify(proposal) }),
  });
  assert.equal((await readPlan(path.join(dir, 'atomic'))).steps[0].step.type, 'scaffold');
});

test('ticket breakdown cannot replace a feature solely with scaffolding', async (t) => {
  const { dir, save } = await setup(t);
  await save('01-setup.md', '# Step 1: Setup\nAgent: developer\nType: feature\nReview: qa\nFiles: package.json\nStatus: pending\nDone when: The dependency is configured.\n## Context\nCreate package.json.\n');
  const proposal = { tasks: [{ ...tasks.tasks[0], type: 'scaffold' }] };
  await assert.rejects(createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent) => ({ text: agent === 'tech-lead' ? 'Preserve the implementation.' : JSON.stringify(proposal) }),
  }), /feature cannot be replaced solely by scaffolding/i);
  assert.equal(await hasAtomicPlan(dir), false);
});

test('invalid breakdown is retried and never persists a partial backlog', async (t) => {
  const { dir, save } = await setup(t);
  let calls = 0;
  const run = async (agent, prompt) => {
    calls++;
    if (calls === 2) assert.match(prompt, /Original required files missing: package\.json/);
    if (agent === 'tech-lead') return { text: 'Keep the required package.json file.' };
    return { text: JSON.stringify({ tasks: [{ ...tasks.tasks[0], files: [] }] }) };
  };
  await assert.rejects(createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run, save }), /Original required files missing/);
  assert.equal(calls, 4);
  assert.equal(await hasAtomicPlan(dir), false);
  await assert.rejects(fs.access(path.join(dir, 'atomic')), { code: 'ENOENT' });
});

test('validated groups survive a later failure and resume without repeating accepted work', async (t) => {
  const { dir, save } = await setup(t);
  const overview = `# Plan: Setup\nGoal: Prepare the project.\n## Steps\n` +
    Array.from({ length: 4 }, (_, i) => `${i + 1}. [ ] [Setup](0${i + 1}-setup.md)\n`).join('');
  await save('plan.md', overview);
  const step = await fs.readFile(path.join(dir, '01-setup.md'), 'utf8');
  for (let i = 2; i <= 4; i++) await save(`0${i}-setup.md`, step.replace('Step 1', `Step ${i}`));
  const options = { dir, executors: EXECUTORS, writers: new Set(['developer']), save };
  const proposal = { tasks: Array.from({ length: 7 }, (_, i) => ({ ...tasks.tasks[0], title: `Prepare ${i}` })) };
  await assert.rejects(createAtomicPlan({ ...options, run: async (_agent, prompt) =>
    ({ text: JSON.stringify(/Original step \(0[123]-setup/.test(prompt) ? proposal : { tasks: [] }) }),
  }), /21 validated tickets are checkpointed.*resume at plan step 4/);
  assert.equal(await hasAtomicPlan(dir), false);
  const checkpoint = path.join(dir, 'breakdown-checkpoint.json');
  const saved = await fs.readFile(checkpoint, 'utf8');
  assert.deepEqual(JSON.parse(saved).groups.map((group) => group.length), [7, 7, 7]);
  await save('plan.md', overview.replace('Prepare the project', 'Changed goal'));
  await assert.rejects(createAtomicPlan({ ...options, run: assert.fail }), /original plan changed/i);
  assert.equal(await fs.readFile(checkpoint, 'utf8'), saved);
  await save('plan.md', overview);
  const requests = [];
  await createAtomicPlan({ ...options, run: async (_agent, prompt) => {
    requests.push(prompt);
    return { text: JSON.stringify({ tasks: [tasks.tasks[0]] }) };
  } });
  assert.equal(requests.length, 1);
  assert.match(requests[0], /Original step \(04-setup/);
  assert.deepEqual((await listTickets(dir)).map((ticket) => ticket.id),
    Array.from({ length: 22 }, (_, i) => `TASK-${i + 1}`));
  await assert.rejects(fs.access(checkpoint), { code: 'ENOENT' });
});

test('a saved designer proposal with a design type publishes without another agent call', async (t) => {
  const { dir, save } = await setup(t);
  const file = '02-design.md';
  await save('plan.md', (await fs.readFile(path.join(dir, 'plan.md'), 'utf8')) + `2. [ ] [Design](${file})\n`);
  await save(file, '# Step 2: Design\nAgent: designer\nReview: design\nFiles: mockup.svg\nStatus: pending\nDone when: The mockup is ready.\n## Context\nCreate and check the mockup.\n');
  const options = { dir, executors: EXECUTORS, writers: new Set(['developer', 'designer']), save };
  await assert.rejects(createAtomicPlan({ ...options, run: async (_agent, prompt) => {
    if (prompt.includes(`Original step (${file})`)) throw new Error('interrupted');
    return { text: JSON.stringify({ tasks: [tasks.tasks[0]] }) };
  } }), /interrupted/);
  const checkpointPath = path.join(dir, 'breakdown-checkpoint.json');
  const checkpoint = JSON.parse(await fs.readFile(checkpointPath, 'utf8'));
  const verify = `node -e "require('node:fs').accessSync('mockup.svg')"`;
  checkpoint.draft = { step: 2, expanded: false, tasks: [
    { title: 'Draw mockup', agent: 'designer', type: 'design', review: 'design', files: ['mockup.svg'],
      doneWhen: 'The mockup exists.', context: 'Draw the mockup.' },
    { title: 'Check mockup', agent: 'designer', type: 'verification', review: 'design', files: [], verify,
      doneWhen: 'The mockup has been checked.', context: 'Check the mockup.' },
  ] };
  await fs.writeFile(checkpointPath, JSON.stringify(checkpoint));
  await createAtomicPlan({ ...options, run: assert.fail });
  assert.equal(await hasAtomicPlan(dir), true);
  assert.deepEqual((await listTickets(dir)).map(({ title }) => title), ['Configure package', 'Draw mockup', 'Check mockup']);
  const { steps } = await readPlan(path.join(dir, 'atomic'));
  assert.deepEqual(steps.map(({ step }) => step.type), ['implementation', 'implementation', 'verification']);
  assert.equal(steps[1].step.agent, 'designer');
  assert.deepEqual(steps[1].step.reviews, ['design']);
  assert.deepEqual(steps[1].step.files, ['mockup.svg']);
  assert.equal(steps[2].step.verify, verify);
  await assert.rejects(fs.access(checkpointPath), { code: 'ENOENT' });
});

test('separating a decision check in an eight-task proposal preserves all nine tickets without retry', async (t) => {
  const { dir, save } = await setup(t);
  const decision = { ...tasks.tasks[0], title: 'Define criteria', type: 'decision', review: 'qa, design',
    files: ['criteria.md'], verify: `node -e "require('node:fs').accessSync('criteria.md')"` };
  const rest = Array.from({ length: 7 }, (_, i) => ({ ...tasks.tasks[0], title: `Configure ${i}` }));
  let calls = 0;
  await createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), save, run: async () => {
    assert.equal(++calls, 1);
    return { text: JSON.stringify({ tasks: [decision, ...rest] }) };
  } });
  const { steps } = await readPlan(path.join(dir, 'atomic'));
  assert.deepEqual(steps.map(({ step }) => step.title), [decision.title, 'Verify Define criteria', ...rest.map((s) => s.title)]);
  assert.equal(steps[0].step.verify, '');
  assert.equal(steps[1].step.verify, decision.verify);
  assert.deepEqual(steps[1].step.files, []);
  assert.deepEqual(steps[1].step.reviews, ['qa', 'design']);
});

test('a failure on ticket 22 resumes within the step without regenerating the first 21 tickets', async (t) => {
  const { dir, save } = await setup(t);
  const steps = ['01-setup.md', '02-setup.md', '03-setup.md'];
  const step = await fs.readFile(path.join(dir, steps[0]), 'utf8');
  for (const [i, file] of steps.entries()) await save(file, step.replace('Step 1', `Step ${i + 1}`));
  await save('plan.md', '# Plan: Setup\nGoal: Prepare the project.\n## Steps\n' +
    steps.map((file, i) => `${i + 1}. [ ] [Setup](${file})`).join('\n'));
  const options = { dir, executors: EXECUTORS, writers: new Set(['developer']), save };
  const specs = Array.from({ length: 22 }, (_, i) => ({ ...tasks.tasks[0], title: `Prepare ${i + 1}` }));
  const broken = { ...specs[21], agent: 'unavailable' };
  let calls = 0;
  await assert.rejects(createAtomicPlan({ ...options, run: async (_agent, prompt) => {
    calls++;
    if (calls <= 2) return { text: JSON.stringify({ tasks: specs.slice(8 * (calls - 1), 8 * calls) }) };
    if (calls === 3) return { text: JSON.stringify({ tasks: [...specs.slice(16, 21), broken] }) };
    assert.match(prompt, /Return only corrected replacements/);
    throw new Error('interrupted during ticket 22 repair');
  } }), /interrupted during ticket 22/);
  const checkpoint = path.join(dir, 'breakdown-checkpoint.json');
  const saved = JSON.parse(await fs.readFile(checkpoint, 'utf8'));
  assert.deepEqual(saved.groups.flat(), specs.slice(0, 16));
  assert.deepEqual(saved.draft.tasks, [...specs.slice(16, 21), broken]);
  assert.equal(await hasAtomicPlan(dir), false);
  // An unusable correction must not overwrite the saved tickets.
  await assert.rejects(createAtomicPlan({ ...options, run: async () => ({ text: '{}' }) }),
    /unfinished proposal \(6 tickets\) is saved/);
  assert.deepEqual(JSON.parse(await fs.readFile(checkpoint, 'utf8')), saved);
  let repairs = 0;
  await createAtomicPlan({ ...options, run: async (_agent, prompt) => {
    repairs++;
    assert.match(prompt, /22-task\.md names agent "unavailable"/);
    assert.match(prompt, /Return only corrected replacements/);
    assert.match(prompt, /exactly 1 replacement objects/);
    assert.doesNotMatch(prompt, /Previous proposal:|"title":"Prepare 21"|Break plan step/);
    return { text: JSON.stringify({ tasks: [specs[21]] }) };
  } });
  assert.equal(repairs, 1);
  assert.deepEqual((await listTickets(dir)).map(({ title, id }) => [title, id]),
    specs.map(({ title }, i) => [title, `TASK-${i + 1}`]));
  await assert.rejects(fs.access(checkpoint), { code: 'ENOENT' });
});

test('tech-lead recovery splits only the oversized ticket and retains its required work', async (t) => {
  const { dir, save } = await setup(t);
  const proposal = { tasks: [
    { ...tasks.tasks[0], verify: 'none' },
    { title: 'Create project files', agent: 'developer', review: 'qa', files: ['a.js', 'b.js', 'c.js'],
      doneWhen: 'All project files are ready.', context: 'Create the three project files.' },
  ] };
  const calls = [];
  const progress = [];
  const run = async (agent, prompt, _label, policy) => {
    calls.push(agent);
    if (agent === 'tech-lead') {
      assert.match(prompt, /Create project files/);
      assert.match(prompt, /lists more than two deliverables/);
      assert.ok(policy.blockedTools.includes('write_plan_file'));
      return { text: 'Split the three project files into two tickets.' };
    }
    if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) {
      assert.match(prompt, /Replace only this oversized ticket/);
      return { text: JSON.stringify({ tasks: [
        { title: 'Create first files', agent: 'developer', review: 'qa', files: ['a.js', 'b.js'], doneWhen: 'First files exist.', context: 'Create a.js and b.js.' },
        { title: 'Create final file', agent: 'developer', review: 'qa', files: ['c.js'], doneWhen: 'Final file exists.', context: 'Create c.js.' },
      ] }) };
    }
    return { text: JSON.stringify(proposal) };
  };
  await createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), save, run, progress: (detail) => progress.push(detail) });
  assert.deepEqual(calls, ['scrum-master', 'tech-lead', 'scrum-master']);
  const tickets = await listTickets(dir);
  assert.deepEqual(tickets.map((ticket) => ticket.title), ['Configure package', 'Create first files', 'Create final file']);
  assert.match(await fs.readFile(path.join(dir, 'atomic/03-task.md'), 'utf8'), /Original ticket acceptance across the replacement tickets: All project files are ready/);
  assert.ok(progress.some((detail) => /repairing oversized ticket/.test(detail)));
});

test('a split retains the combined Verify command and executes it after all replacement files exist', async (t) => {
  const { root, dir, save } = await setup(t);
  const files = ['index.html', 'package.json', 'src/index.js'];
  const verify = `node -e "for (const p of ['index.html', 'package.json', 'src/index.js']) require('node:fs').accessSync(p)"`;
  const original = `# Step 1: Setup\nAgent: developer\nReview: qa\nFiles: ${files.join(', ')}\nVerify: ${verify}\nStatus: pending\nDone when: All setup files exist.\n## Context\nCreate the three setup files.\n`;
  await save('01-setup.md', original);
  const specification = {
    ...tasks.tasks[0], title: 'Create project directory structure', files, verify,
    doneWhen: 'All setup files exist.', context: 'Create the three setup files.',
  };
  const firstVerify = 'node -e "for (const p of process.argv.slice(1)) require(\'node:fs\').accessSync(p)" index.html package.json';
  const secondVerify = 'node -e "require(\'node:fs\').accessSync(\'src/index.js\')"';
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent, prompt) => {
      if (agent === 'tech-lead') return { text: 'Split the implementation into two tickets with checks for their own files.' };
      if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) return { text: JSON.stringify({ tasks: [
        { ...specification, title: 'Create entry files', files: files.slice(0, 2), verify: firstVerify },
        { ...specification, title: 'Create source entry', files: files.slice(2), verify: secondVerify },
      ] }) };
      return { text: JSON.stringify({ tasks: [specification] }) };
    },
  });
  const atomic = await readPlan(path.join(dir, 'atomic'));
  assert.equal(atomic.steps.length, 3);
  const retained = atomic.steps[2].step;
  assert.equal(retained.type, 'verification');
  assert.deepEqual(retained.files, []);
  assert.deepEqual(retained.reviews, ['qa']);
  assert.equal(retained.verify, verify);
  assert.equal(retained.doneWhen, specification.doneWhen);
  assert.equal(await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'), original);
  const executed = [];
  const run = async (agent, prompt) => {
    if (agent === 'developer') {
      const number = Number(prompt.match(/CURRENT TASK: Step (\d+):/)?.[1]);
      const { step } = atomic.steps[number - 1];
      for (const file of step.files) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), file === 'package.json' ? '{}' : 'saved');
      }
      if (step.verify === verify) {
        for (const file of files) await fs.access(path.join(root, file));
      }
      const result = await runCommand({ ...parseCommand(step.verify), cwd: root });
      assert.equal(result.exitCode, 0, result.output);
      executed.push(step.verify);
      return { text: 'Saved and verified.', files: step.files, commands: [{ command: step.verify, folder: '.', ...result }] };
    }
    if (agent === 'qa-reviewer') return {
      text: 'GOOD\nTests passed.', commands: [RUN], inspections: [{ tool: 'read_file', path: 'package.json' }],
    };
    if (agent === 'planner') return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE', files: [], commands: [] };
    throw new Error(`unexpected agent ${agent}`);
  };
  const result = await runAtomicPlan({
    dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), run, saveFile: save, coordinators: true,
  });
  assert.match(result, /All 3 remaining steps/);
  assert.deepEqual(executed, [firstVerify, secondVerify, verify]);
  assert.deepEqual((await listTickets(dir)).map((ticket) => ticket.status), ['done', 'done', 'done']);
  assert.match(await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'), /Status: done/);
});

test('completed splits and their verification tickets survive interruption during the next split', async (t) => {
  const { dir, save } = await setup(t);
  const proposal = { tasks: [
    { ...tasks.tasks[0], title: 'First group', files: ['package.json', 'a.js', 'b.js'], verify: 'npm list alpha' },
    { ...tasks.tasks[0], title: 'Second group', files: ['c.js', 'd.js', 'e.js'], verify: 'npm list beta' },
  ] };
  const splits = [];
  const options = {
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent, prompt) => {
      if (agent === 'tech-lead') return { text: 'Split both file groups.' };
      if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) {
        const specification = proposal.tasks[prompt.includes('"title":"First group"') ? 0 : 1];
        splits.push(specification.title);
        if (splits.length === 2) throw new Error('second split interrupted');
        return { text: JSON.stringify({ tasks: [
          { ...specification, files: specification.files.slice(0, 2), verify: '' },
          { ...specification, files: specification.files.slice(2), verify: '' },
        ] }) };
      }
      return { text: JSON.stringify(proposal) };
    },
  };
  await assert.rejects(createAtomicPlan(options), /second split interrupted/);
  assert.equal(await hasAtomicPlan(dir), false);
  await createAtomicPlan(options);
  assert.deepEqual(splits, ['First group', 'Second group', 'Second group']);
  const atomic = await readPlan(path.join(dir, 'atomic'));
  assert.equal(atomic.steps.length, 6);
  assert.deepEqual(atomic.steps.filter(({ step }) => step.type === 'verification').map(({ step }) =>
    [step.number, step.verify, step.files]), [[3, 'npm list alpha', []], [6, 'npm list beta', []]]);
  assert.deepEqual(atomic.steps.flatMap(({ step }) => step.files), proposal.tasks.flatMap((task) => task.files));
});

test('eight-ticket proposals with multiple oversized tasks use scoped splits instead of regenerating the backlog', async (t) => {
  const { dir, save } = await setup(t);
  const implementation = (title, files) => ({
    title, agent: 'developer', review: 'qa', files, doneWhen: `${title} is complete.`, context: `Create ${files.join(', ')}.`,
  });
  const proposal = { tasks: [
    { ...implementation('Create folders', ['src/', 'tests/', 'assets/', 'config/']), verify: 'node --version' },
    tasks.tasks[0],
    tasks.tasks[1],
    implementation('Create source structure', ['src/index.js', 'src/game.js', 'src/scene.js']),
    implementation('Create tests', ['tests/unit.test.js', 'tests/integration.test.js']),
    implementation('Create assets structure', ['assets/images/.gitkeep', 'assets/models/.gitkeep']),
    implementation('Create configuration', ['config/game.json', 'config/renderer.json']),
    { title: 'Verify setup', agent: 'developer', type: 'verification', review: 'qa', files: [],
      verify: 'npm list', doneWhen: 'Setup is complete.', context: 'Verify the completed structure.' },
  ] };
  const original = await fs.readFile(path.join(dir, '01-setup.md'), 'utf8');
  const labels = [];
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent, prompt, label, policy) => {
      labels.push(label);
      assert.deepEqual(policy.allowedTools, []);
      if (agent === 'tech-lead') return { text: 'Split only the folder and source tickets; leave other tickets unchanged.' };
      if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) {
        assert.match(prompt, /Split only the folder and source tickets/);
        const index = prompt.includes('"title":"Create folders"') ? 0 : 3;
        const task = proposal.tasks[index];
        return { text: JSON.stringify({ tasks: [
          { ...task, title: `${task.title} first part`, files: task.files.slice(0, 2) },
          { ...task, title: `${task.title} final part`, files: task.files.slice(2) },
        ] }) };
      }
      assert.match(label, /attempt [12] of 2/);
      return { text: JSON.stringify(proposal) };
    },
  });
  assert.equal(labels.length, 4);
  assert.equal(labels.filter((label) => label.startsWith('Splitting oversized ticket')).length, 2);
  const backlog = await listTickets(dir);
  assert.equal(backlog.length, 10);
  for (const index of [1, 2, 4, 5, 6, 7]) assert.ok(backlog.some((ticket) => ticket.title === proposal.tasks[index].title));
  const files = [];
  for (let i = 1; i <= 10; i++) {
    const text = await fs.readFile(path.join(dir, `atomic/${String(i).padStart(2, '0')}-task.md`), 'utf8');
    const entry = text.match(/^Files: (.*)$/m)[1].split(', ').filter((file) => file !== 'none');
    assert.ok(entry.length <= 2);
    files.push(...entry);
  }
  assert.deepEqual(new Set(files), new Set(proposal.tasks.flatMap((task) => task.files)));
  assert.equal(await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'), original);
});

test('task-count failures report the actual count and never truncate the backlog', async (t) => {
  const { dir, save } = await setup(t);
  const proposal = { tasks: Array.from({ length: 13 }, (_, i) => ({ ...tasks.tasks[0], title: `Task ${i + 1}` })) };
  let calls = 0;
  await assert.rejects(createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent, prompt) => {
      calls++;
      if (calls > 1) assert.match(prompt, /Provide 1-8 tasks; received 13/);
      if (agent === 'tech-lead') return { text: 'Combine related work into at most eight tasks.' };
      return { text: JSON.stringify(proposal) };
    },
  }), /Provide 1-8 tasks; received 13/);
  assert.equal(calls, 4);
  await assert.rejects(fs.access(path.join(dir, 'atomic')), { code: 'ENOENT' });
});

test('a split that drops deliverables is replaced by a partition that keeps them all', async (t) => {
  const { dir, save } = await setup(t);
  const proposal = { tasks: [{ ...tasks.tasks[0], files: ['package.json', 'a.js', 'b.js'], verify: 'node --test' }] };
  const run = async (agent, prompt) => {
    if (agent === 'tech-lead') return { text: 'Split the files.' };
    if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) return { text: JSON.stringify({ tasks: [
      { ...tasks.tasks[0], files: ['package.json'] },
      { ...tasks.tasks[0], title: 'Another file', files: ['a.js'] },
    ] }) };
    return { text: JSON.stringify(proposal) };
  };
  await createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run, save });
  const atomic = await readPlan(path.join(dir, 'atomic'));
  assert.deepEqual(atomic.steps.map(({ step }) => step.files), [['package.json', 'a.js'], ['b.js'], []]);
  assert.equal(atomic.steps.at(-1).step.verify, 'node --test');
});

test('a resumed scaffold split treats previously created files as verification inputs', async (t) => {
  const { root, dir, save } = await setup(t);
  const files = ['index.html', 'style.css', 'script.js'];
  const verify = `node -e "for (const p of process.argv.slice(1)) require('node:fs').accessSync(p)" ${files.join(' ')}`;
  await save('01-setup.md', `# Step 1: Setup\nAgent: developer\nType: scaffold\nReview: qa\nFiles: ${files.join(', ')}\nVerify: ${verify}\nStatus: pending\nDone when: The project structure is set up.\n## Context\nCreate the base files.\n`);
  const original = { title: 'Create project structure and base files', agent: 'developer', type: 'scaffold', review: 'qa',
    files, verify, doneWhen: 'The project structure is set up.', context: 'Create the base files.' };
  const options = { dir, executors: EXECUTORS, writers: new Set(['developer']), save };
  await assert.rejects(createAtomicPlan({ ...options, run: async (agent, prompt) => {
    if (agent === 'tech-lead') return { text: 'Split the files.' };
    if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) throw new Error('interrupted');
    return { text: JSON.stringify({ tasks: [original] }) };
  } }), /interrupted/);
  const checkpoint = JSON.parse(await fs.readFile(path.join(dir, 'breakdown-checkpoint.json'), 'utf8'));
  assert.deepEqual(checkpoint.draft.tasks, [original]);
  const calls = [];
  await createAtomicPlan({ ...options, run: async (agent, prompt) => {
    calls.push(agent);
    if (agent === 'tech-lead') return { text: 'Split the files.' };
    assert.match(prompt, /verification ticket that only inspects files created by earlier tickets/i);
    return { text: JSON.stringify({ tasks: [
      ...files.map((file) => ({ title: `Create ${file}`, agent: 'developer', type: 'implementation', review: 'qa',
        files: [file], doneWhen: `The ${file} file is created and exists in the project directory.`, context: `Create ${file}.` })),
      { title: 'Verify project structure', agent: 'developer', type: 'verification', review: 'qa',
        files, verify, doneWhen: original.doneWhen, context: 'Verify the files.' },
    ] }) };
  } });
  assert.deepEqual(calls, ['tech-lead', 'scrum-master']);
  const atomic = await readPlan(path.join(dir, 'atomic'));
  assert.deepEqual(atomic.steps.map(({ step }) => step.files), [['index.html'], ['style.css'], ['script.js'], []]);
  assert.equal(atomic.steps[3].step.verify, verify);
  assert.match(atomic.steps[3].step.context, /Inspect every original path: index\.html, style\.css, script\.js/);
  assert.deepEqual(atomic.steps[3].step.reviews, ['qa']);
  const execute = async (agent, prompt) => {
    if (agent === 'developer') {
      const number = Number(prompt.match(/^# Step (\d+):/m)?.[1]);
      if (number <= files.length) {
        await fs.writeFile(path.join(root, files[number - 1]), '');
        return { text: 'Created.', files: [files[number - 1]], commands: [] };
      }
      const result = await runCommand({ ...parseCommand(verify), cwd: root });
      assert.equal(result.exitCode, 0, result.output);
      return { text: 'Verified.', files: [], commands: [{ command: verify, folder: '.', ...result }] };
    }
    if (agent === 'qa-reviewer') return { text: 'GOOD\nTests: not applicable; creation and existence checks only.\nEvidence: existence only', commands: [], inspections: [] };
    if (agent === 'planner') return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE', commands: [] };
    throw new Error(`unexpected agent ${agent}`);
  };
  assert.match(await runAtomicPlan({ ...options, workDir: root, saveFile: save, coordinators: true, run: execute }), /All 4 remaining steps/);
});

test('an invalid scaffold split falls back to bounded scaffold tickets and retains its combined check', async (t) => {
  const { dir, save } = await setup(t);
  const files = ['package.json', 'a.js', 'b.js'];
  const original = { ...tasks.tasks[0], type: 'scaffold', files, verify: 'node --version' };
  const run = async (agent, prompt) => {
    if (agent === 'tech-lead') return { text: 'Split the scaffold.' };
    if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) return { text: JSON.stringify({ tasks: [
      { ...original, title: 'First', files: ['package.json'], verify: '' },
      { ...original, title: 'Second', files: ['a.js'], verify: '' },
    ] }) };
    return { text: JSON.stringify({ tasks: [original] }) };
  };
  await createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run, save });
  const atomic = await readPlan(path.join(dir, 'atomic'));
  assert.deepEqual(atomic.steps.map(({ step }) => step.files), [['package.json', 'a.js'], ['b.js'], []]);
  assert.deepEqual(atomic.steps.map(({ step }) => step.type), ['scaffold', 'scaffold', 'verification']);
  assert.equal(atomic.steps[2].step.verify, original.verify);
  for (const { step } of atomic.steps.slice(0, 2)) {
    assert.doesNotMatch(step.context, /Verify the original acceptance|Original ticket acceptance/);
    assert.ok(!step.doneWhen.includes(original.doneWhen));
  }
  assert.match(atomic.steps[2].step.context, /Verify the original acceptance/);
});

test('verification inputs are not removed when an earlier ticket did not create them', async (t) => {
  const { dir, save } = await setup(t);
  const files = ['package.json', 'a.js', 'b.js'];
  const original = { ...tasks.tasks[0], type: 'feature', files, verify: 'node --version' };
  const run = async (agent, prompt) => {
    if (agent === 'tech-lead') return { text: 'Split the feature.' };
    if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) return { text: JSON.stringify({ tasks: [
      { ...original, title: 'First', files: ['package.json'], verify: '' },
      { ...original, title: 'Second', files: ['a.js'], verify: '' },
      { ...original, title: 'Verify', type: 'verification', files },
    ] }) };
    return { text: JSON.stringify({ tasks: [original] }) };
  };
  await assert.rejects(createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run, save }),
    /still has oversized tickets/);
  assert.equal(await hasAtomicPlan(dir), false);
  const checkpoint = JSON.parse(await fs.readFile(path.join(dir, 'breakdown-checkpoint.json'), 'utf8'));
  assert.deepEqual(checkpoint.draft.tasks, [original]);
});

test('a bare-array split reply that echoes existing tickets still recovers the oversized folder ticket', async (t) => {
  const { dir, save } = await setup(t);
  await save('01-setup.md', '# Step 1: Set up project structure\nAgent: developer\nReview: qa\nFiles: project_structure.md\nStatus: pending\nDone when: Project structure is created.\n## Context\nCreate src, public, data and config folders and document them.\n');
  const folders = { title: 'Create project structure folders', agent: 'developer', type: 'implementation', review: 'qa',
    files: ['src', 'public', 'data', 'config'], doneWhen: 'The folders exist.', context: 'Create the folders.' };
  const docs = { title: 'Write project structure documentation', agent: 'developer', type: 'implementation', review: 'qa',
    files: ['project_structure.md'], doneWhen: 'The document exists.', context: 'Document the structure.' };
  const labels = [];
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent, prompt, label) => {
      labels.push(label);
      if (agent === 'tech-lead') return { text: 'Split the folders.' };
      if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) return { text: JSON.stringify([
        { ...folders, title: 'Create src and public', files: ['src', 'public'] },
        { ...folders, title: 'Create data and config', files: ['data', 'config'] },
        docs,
      ]) };
      return { text: JSON.stringify({ tasks: [folders, docs] }) };
    },
  });
  assert.equal(labels.filter((label) => /attempt 2 of 2/.test(label)).length, 0);
  const atomic = await readPlan(path.join(dir, 'atomic'));
  assert.deepEqual(atomic.steps.map(({ step }) => step.title),
    ['Create src and public', 'Create data and config', 'Write project structure documentation']);
});

test('verification can inspect earlier deliverables without claiming to rewrite them', async (t) => {
  const { root, dir, save } = await setup(t);
  const verify = { title: 'Verify setup', agent: 'developer', type: 'verification', review: 'qa',
    files: ['package.json', 'a.js', 'b.js'], verify: 'npm install', doneWhen: 'Setup is verified.',
    context: 'Inspect the existing setup.' };
  const proposal = { tasks: [
    tasks.tasks[0],
    { ...tasks.tasks[0], title: 'Create a', files: ['a.js'] },
    { ...tasks.tasks[0], title: 'Create b', files: ['b.js'] },
    verify,
  ] };
  const run = async (agent, prompt) => {
    if (agent === 'tech-lead') return { text: 'Separate inspection inputs from files to save.' };
    if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) {
      assert.match(prompt, /one verification ticket with files: \[\]/);
      return { text: JSON.stringify({ tasks: [{ ...verify, files: [] }] }) };
    }
    return { text: JSON.stringify(proposal) };
  };
  await createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), run, save });
  const result = await fs.readFile(path.join(dir, 'atomic/04-task.md'), 'utf8');
  assert.match(result, /Files: none/);
  assert.match(result, /Verify: npm install/);
  assert.match(result, /Inspect every original path: package\.json, a\.js, b\.js/);
  assert.equal((await listTickets(dir)).length, 4);
  let verificationCalls = 0;
  const execute = async (agent, prompt) => {
    if (agent === 'developer') {
      if (prompt.includes('CURRENT TASK: Step 4:')) {
        verificationCalls++;
        assert.match(prompt, /Inspect every original path: package\.json, a\.js, b\.js/);
        for (const file of ['package.json', 'a.js', 'b.js']) assert.equal(await fs.readFile(path.join(root, file), 'utf8'), 'saved');
        return { text: 'Inspected setup.', files: [], commands: [{ ...RUN, command: 'npm install' }] };
      }
      const number = Number(prompt.match(/CURRENT TASK: Step (\d+):/)?.[1]);
      const file = ['package.json', 'a.js', 'b.js'][number - 1];
      await fs.writeFile(path.join(root, file), 'saved');
      return { text: `Saved ${file}.`, files: [file], commands: [] };
    }
    if (agent === 'qa-reviewer') return { text: 'GOOD\nTests passed.', commands: [RUN], inspections: [{ tool: 'read_file', path: 'package.json' }] };
    if (agent === 'planner') return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE', files: [], commands: [] };
    throw new Error(`unexpected agent ${agent}`);
  };
  assert.match(await runAtomicPlan({ dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), run: execute, saveFile: save, coordinators: true }), /All 4 remaining steps/);
  assert.equal(verificationCalls, 1);
  assert.deepEqual((await listTickets(dir)).map((ticket) => ticket.status), ['done', 'done', 'done', 'done']);
});

test('optional none verification is omitted, but a verification task still needs a command', async (t) => {
  const { dir, save } = await setup(t);
  let calls = 0;
  const progress = [];
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save, progress: (detail) => progress.push(detail),
    run: async (_agent, prompt, label) => {
      calls++;
      assert.match(label, new RegExp(`attempt ${calls} of 2`));
      if (calls === 2) {
        assert.match(prompt, /"none" is not allowed/);
        assert.match(label, /correcting .*"none" is not allowed/);
        assert.match(prompt, /Return only corrected replacements/);
        return { text: JSON.stringify({ tasks: [tasks.tasks[1]] }) };
      }
      return { text: JSON.stringify({ tasks: [
        { ...tasks.tasks[0], verify: 'none' },
        { ...tasks.tasks[1], verify: 'none' },
      ] }) };
    },
  });
  assert.equal(calls, 2);
  assert.match(progress[0], /needs correction.*Retrying once/);
  assert.match(progress[1], /2 tickets validated/);
  assert.doesNotMatch(await fs.readFile(path.join(dir, 'atomic/01-task.md'), 'utf8'), /^Verify:/m);
  assert.match(await fs.readFile(path.join(dir, 'atomic/02-task.md'), 'utf8'), /^Verify: npm install three$/m);
});

test('package-managed paths are verified, not required as authored files or counted toward the file limit', async (t) => {
  const { dir, save } = await setup(t);
  const parent = (await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'))
    .replace('Files: package.json', 'Files: package.json, node_modules/vega, node_modules/vega-embed')
    .replace('install the dependency.', 'install dependencies in the node_modules directory.');
  await save('01-setup.md', parent);
  const proposal = { tasks: [
    { ...tasks.tasks[0], files: ['package.json', 'node_modules/vega/', 'node_modules/vega-embed/'] },
    { ...tasks.tasks[1], verify: 'npm list vega vega-embed' },
  ] };
  let calls = 0;
  await createAtomicPlan({ dir, executors: EXECUTORS, save, run: async () => {
    assert.equal(++calls, 1);
    return { text: JSON.stringify(proposal) };
  } });
  const { steps } = await readPlan(path.join(dir, 'atomic'));
  assert.deepEqual(steps.map(({ step }) => step.files), [['package.json'], []]);
  assert.equal(steps[1].step.verify, 'npm list vega vega-embed');
  assert.match(steps[1].step.context, /node_modules\/vega-embed/);
  assert.equal(await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'), parent);
});

test('a managed environment does not excuse missing authored files or missing installation checks', async (t) => {
  const { dir, save } = await setup(t);
  await save('01-setup.md', (await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'))
    .replace('Files: package.json', 'Files: backend/.venv/, backend/requirements.in'));
  await assert.rejects(createAtomicPlan({ dir, executors: EXECUTORS, save, run: async () => ({
    text: JSON.stringify({ tasks: [{ ...tasks.tasks[0], files: [] }] }),
  }) }), /Original required files missing: backend\/requirements\.in\.\n- Verify installation of backend\/\.venv\//);
  assert.equal(await hasAtomicPlan(dir), false);
});

test('npm list dependency checks are accepted in atomic tickets', async (t) => {
  const { dir, save } = await setup(t);
  const proposal = { tasks: [
    { ...tasks.tasks[0], verify: 'npm list' },
    { ...tasks.tasks[1], verify: 'npm list three' },
  ] };
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (_agent, prompt) => {
      assert.match(prompt, /Use write_file to save package\.json/);
      return { text: JSON.stringify(proposal) };
    },
  });
  assert.match(await fs.readFile(path.join(dir, 'atomic/01-task.md'), 'utf8'), /^Verify: npm list$/m);
  assert.match(await fs.readFile(path.join(dir, 'atomic/02-task.md'), 'utf8'), /^Verify: npm list three$/m);
});

test('a verification ticket recovers an exact dependency check from Context without a rewrite', async (t) => {
  const { dir, save } = await setup(t);
  const verify = 'npm list vega && npm list vega-embed';
  const verification = { ...tasks.tasks[1], title: 'Verify installed dependencies', verify: undefined, context: verify };
  let calls = 0;
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async () => {
      assert.equal(++calls, 1);
      return { text: JSON.stringify({ tasks: [tasks.tasks[0], verification] }) };
    },
  });
  const { steps } = await readPlan(path.join(dir, 'atomic'));
  assert.equal(steps[0].step.verify, '');
  assert.equal(steps[1].step.verify, verify);
  assert.deepEqual((await listTickets(dir)).map(({ title }) => title), [tasks.tasks[0].title, verification.title]);
});

test('missing verification commands can be supplied without promoting arbitrary Context to Verify', async (t) => {
  const { dir, save } = await setup(t);
  const verification = { ...tasks.tasks[1], title: 'Verify setup', verify: undefined, context: 'node -e "console.log(\'ready\')"' };
  let repairs = 0;
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent, prompt) => {
      if (agent === 'tech-lead') return { text: 'Check the dependency actually installed.' };
      if (prompt.includes('Missing required Verify command.')) {
        repairs++;
        return { text: JSON.stringify({ verifications: [{ index: 1, verify: 'npm list three' }] }) };
      }
      return { text: JSON.stringify({ tasks: [tasks.tasks[0], verification] }) };
    },
  });
  assert.equal(repairs, 1);
  const { steps } = await readPlan(path.join(dir, 'atomic'));
  assert.equal(steps[1].step.verify, 'npm list three');
  assert.ok(steps[1].step.context.includes(verification.context));
});

test('combined file and dependency verification is accepted without agent-assisted recovery', async (t) => {
  const { dir, save } = await setup(t);
  const verify = 'node -e "for (const p of process.argv.slice(1)) require(\'node:fs\').accessSync(p)" package.json .gitignore README.md && npm ls vega vega-embed react';
  const generated = String.raw`node -e "for (const p of [\'package.json\', \'.gitignore\', \"README.md\"]) require(\'node:fs\').accessSync(p)" && npm ls vega vega-embed react`;
  const original = await fs.readFile(path.join(dir, '01-setup.md'), 'utf8');
  await save('01-setup.md', original.replace('Status: pending', `Verify: ${verify}\nStatus: pending`));
  let calls = 0;
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent, prompt) => {
      calls++;
      assert.equal(agent, 'scrum-master');
      assert.match(prompt, /copy this template and change only the path arguments/);
      return { text: JSON.stringify({ tasks: [{ ...tasks.tasks[0], verify: generated }] }) };
    },
  });
  assert.equal(calls, 1);
  assert.ok((await fs.readFile(path.join(dir, 'atomic/01-task.md'), 'utf8')).includes(`Verify: ${verify}\n`));
});

test('a resumed eight-ticket proposal retains the standalone original Verify without replacing saved tickets', async (t) => {
  const { root, dir, save } = await setup(t);
  const files = ['index.html', 'style.css', 'script.js'];
  const verify = `node -e "for (const p of process.argv.slice(1)) require('node:fs').accessSync(p)" ${files.join(' ')}`;
  const combined = `${verify} && node --version`;
  await save('02-ui.md', `# Step 2: Create UI\nAgent: developer\nReview: qa\nFiles: ${files.join(', ')}\nVerify: ${verify}\nStatus: pending\nDone when: The UI is ready.\n## Context\nCreate the UI.\n`);
  await save('plan.md', '# Plan: Setup\nGoal: Prepare the project.\n## Steps\n1. [ ] [Setup](01-setup.md)\n2. [ ] [UI](02-ui.md)\n');
  const options = { dir, executors: EXECUTORS, writers: new Set(['developer']), save };
  const earlier = Array.from({ length: 4 }, (_, i) => ({ ...tasks.tasks[0], title: `Configure ${i + 1}` }));
  await assert.rejects(createAtomicPlan({ ...options, run: async (_agent, prompt) => {
    if (prompt.includes('Original step (02-ui.md)')) throw new Error('interrupted');
    return { text: JSON.stringify({ tasks: earlier }) };
  } }), /interrupted/);
  const checkpointPath = path.join(dir, 'breakdown-checkpoint.json');
  const checkpoint = JSON.parse(await fs.readFile(checkpointPath, 'utf8'));
  const proposal = [
    ...Array.from({ length: 7 }, (_, i) => ({ ...tasks.tasks[0], title: `Create UI part ${i + 1}`,
      files: [files[i % files.length]] })),
    { ...tasks.tasks[1], title: 'Check UI', verify: combined },
  ];
  checkpoint.draft = { step: 2, expanded: false, tasks: proposal };
  await fs.writeFile(checkpointPath, JSON.stringify(checkpoint));
  await createAtomicPlan({ ...options, run: assert.fail });
  const atomic = await readPlan(path.join(dir, 'atomic'));
  assert.equal(atomic.steps.length, 13);
  assert.deepEqual(atomic.steps.map(({ step }) => step.title), [...earlier, ...proposal].map((task) => task.title).concat('Verify Create UI'));
  assert.equal(atomic.steps[11].step.verify, combined);
  assert.equal(atomic.steps[12].step.verify, verify);
  assert.equal(atomic.steps[12].step.type, 'verification');
  assert.deepEqual(atomic.steps[12].step.files, []);
  assert.deepEqual(atomic.steps[12].step.reviews, ['qa']);
  assert.match(atomic.steps[12].step.context, /Inspect the completed deliverables without rewriting them: index\.html, style\.css, script\.js/);
  assert.match(atomic.steps[12].step.context, /Parent step 2/);
  await assert.rejects(fs.access(checkpointPath), { code: 'ENOENT' });
  const executed = [];
  const execute = async (agent, prompt) => {
    if (agent === 'developer') {
      const number = Number(prompt.match(/^# Step (\d+):/m)?.[1]);
      const current = atomic.steps[number - 1].step;
      for (const file of current.files) await fs.writeFile(path.join(root, file), file === 'package.json' ? '{}' : '');
      const commands = [];
      if (current.verify) {
        for (const file of files) await fs.access(path.join(root, file));
        const result = await runCommand({ ...parseCommand(current.verify), cwd: root });
        assert.equal(result.exitCode, 0, result.output);
        commands.push({ command: current.verify, folder: '.', ...result });
        executed.push(current.verify);
      }
      return { text: 'Completed.', files: current.files, commands };
    }
    if (agent === 'qa-reviewer') return { text: 'GOOD\nTests: 1 passed.', commands: [RUN], inspections: [] };
    if (agent === 'planner') return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE', commands: [] };
    throw new Error(`unexpected agent ${agent}`);
  };
  assert.match(await runAtomicPlan({ ...options, workDir: root, saveFile: save, coordinators: true, run: execute }), /All 13 remaining steps/);
  assert.deepEqual(executed, [combined, verify]);
});

test('retaining the original Verify does not bypass missing deliverables', async (t) => {
  const { dir, save } = await setup(t);
  const verify = 'node --version';
  await save('01-setup.md', (await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'))
    .replace('Status: pending', `Verify: ${verify}\nStatus: pending`));
  const proposal = [{ ...tasks.tasks[0], files: [] }];
  await assert.rejects(createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent) => ({ text: agent === 'tech-lead' ? 'Keep the required file and check.' : JSON.stringify({ tasks: proposal }) }),
  }), /Original required files missing: package\.json/);
  assert.equal(await hasAtomicPlan(dir), false);
});

test('command-only repair retains an omitted original Verify after repairing other checks', async (t) => {
  const { dir, save } = await setup(t);
  const verify = 'node --version';
  await save('01-setup.md', (await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'))
    .replace('Status: pending', `Verify: ${verify}\nStatus: pending`));
  const proposal = [tasks.tasks[0], { ...tasks.tasks[1], verify: 'cat package.json' }];
  await createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), save, run: async (agent, prompt) => {
    if (agent === 'tech-lead') return { text: 'Use supported checks.' };
    if (prompt.startsWith('ATOMIC TICKETING RECOVERY. Correct only')) {
      return { text: JSON.stringify({ verifications: [{ index: 1, verify: 'npm list three' }] }) };
    }
    return { text: JSON.stringify({ tasks: proposal }) };
  } });
  const atomic = await readPlan(path.join(dir, 'atomic'));
  assert.deepEqual(atomic.steps.map(({ step }) => step.verify), ['', 'npm list three', verify]);
});

test('unsupported verifications are repaired before an oversized inspection ticket is narrowed', async (t) => {
  const { dir, save } = await setup(t);
  const paths = ['package.json', 'index.html', 'style.css'];
  const command = 'node -e "for (const p of process.argv.slice(1)) require(\'node:fs\').accessSync(p)"';
  const verify = `${command} ${paths.join(' ')}`;
  const proposal = { tasks: [
    ...paths.map((file) => ({ ...tasks.tasks[0], title: `Create ${file}`, files: [file], verify: `cat ${file}` })),
    { title: 'Verify setup', agent: 'developer', type: 'verification', review: 'qa', files: paths,
      verify: paths.map((file) => `cat ${file}`).join(' && '), doneWhen: 'All setup files exist.',
      context: 'Inspect the existing setup files.' },
  ] };
  const original = await fs.readFile(path.join(dir, '01-setup.md'), 'utf8');
  const labels = [];
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (agent, prompt, label) => {
      labels.push(label);
      if (agent === 'tech-lead') {
        assert.match(prompt, /Local execution capabilities:.*node -e/);
        assert.match(prompt, /Do not propose CI services or new tooling/);
        return { text: 'Use the supplied inline node check, and inspect earlier files without listing them as writes.' };
      }
      if (prompt.startsWith('ATOMIC TICKETING RECOVERY. Correct only')) {
        assert.match(prompt, /Correct only the unsupported Verify commands/);
        return { text: JSON.stringify({ verifications: proposal.tasks.map((_task, index) => ({
          index, verify: index < paths.length ? `${command} ${paths[index]}` : verify,
        })) }) };
      }
      if (prompt.startsWith('ATOMIC TICKETING RECOVERY')) {
        assert.match(prompt, /one verification ticket with files: \[\]/);
        assert.match(prompt, /node -e/);
        return { text: JSON.stringify({ tasks: [{ ...proposal.tasks[3], files: [], verify }] }) };
      }
      assert.match(prompt, /implementation tickets do not need a redundant Verify/);
      return { text: JSON.stringify(proposal) };
    },
  });
  assert.equal(labels.length, 6);
  assert.match(labels[4], /Repairing plan step 1 verification commands/);
  assert.match(labels[5], /Splitting oversized ticket/);
  const tickets = await listTickets(dir);
  assert.deepEqual(tickets.map((ticket) => ticket.title), proposal.tasks.map((task) => task.title));
  const first = await fs.readFile(path.join(dir, 'atomic/01-task.md'), 'utf8');
  assert.ok(first.includes(`Verify: ${command} package.json\n`));
  assert.match(first, /Files: package\.json/);
  const final = await fs.readFile(path.join(dir, 'atomic/04-task.md'), 'utf8');
  assert.match(final, /Files: none/);
  assert.match(final, /Inspect every original path: package\.json, index\.html, style\.css/);
  assert.ok(final.includes(`Verify: ${verify}`));
  assert.equal(await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'), original);
});

test('verification repair is bounded and cannot accept missing or unsupported replacements', async (t) => {
  for (const verifications of [
    [],
    [{ index: 0, verify: 'cat package.json' }],
    [{ index: 1, verify: 'npm list' }],
  ]) {
    await t.test(JSON.stringify(verifications), async (t) => {
      const { dir, save } = await setup(t);
      let calls = 0;
      await assert.rejects(createAtomicPlan({
        dir, executors: EXECUTORS, writers: new Set(['developer']), save,
        run: async (agent, prompt) => {
          calls++;
          if (agent === 'tech-lead') return { text: 'Use a supported local command.' };
          if (prompt.startsWith('ATOMIC TICKETING RECOVERY. Correct only')) return { text: JSON.stringify({ verifications }) };
          return { text: JSON.stringify({ tasks: [{ ...tasks.tasks[0], verify: 'cat package.json' }] }) };
        },
      }), /Verification recovery must return exactly one supported command/);
      assert.equal(calls, 5);
      await assert.rejects(fs.access(path.join(dir, 'atomic')), { code: 'ENOENT' });
    });
  }
});

test('interruption preserves completed tickets and resume executes only remaining work', async (t) => {
  const { root, dir, save } = await setup(t);
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async () => ({ text: JSON.stringify(tasks) }),
  });
  let first = 0;
  const runner = (fail) => async (agent, prompt) => {
    if (agent === 'developer' && /Configure package/.test(prompt)) {
      first++;
      fsSync.writeFileSync(path.join(root, 'package.json'), '{}');
      return { text: 'Configured.', files: ['package.json'], commands: [] };
    }
    if (agent === 'developer') {
      if (fail) throw new Error('Agent made no model or tool progress.');
      return { text: 'Installed.', files: [], commands: [{ ...RUN, command: 'npm install three', output: 'installed' }] };
    }
    if (agent === 'qa-reviewer') return {
      text: 'GOOD\nTests: not applicable; verified.', commands: [],
      inspections: [{ tool: 'read_file', path: first && /^Step 2: Install dependency$/m.test(prompt) ? 'planning/atomic/02-task.md' : 'package.json' }],
    };
    if (agent === 'planner') return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE', commands: [], files: [] };
    throw new Error(`unexpected agent ${agent}`);
  };
  const options = { dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), saveFile: save, coordinators: true };
  assert.match(await runAtomicPlan({ ...options, run: runner(true) }), /execution_incomplete/);
  assert.deepEqual((await listTickets(dir)).map((ticket) => ticket.status), ['done', 'blocked']);
  assert.match(await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'), /Status: in progress/);
  assert.match(await runAtomicPlan({ ...options, run: runner(false) }), /All 1 remaining step/);
  assert.equal(first, 1);
  assert.deepEqual((await listTickets(dir)).map((ticket) => ticket.status), ['done', 'done']);
});

test('changed parent plan cannot silently reuse stale tickets', async (t) => {
  const { dir, save } = await setup(t);
  await createAtomicPlan({ dir, executors: EXECUTORS, writers: new Set(['developer']), save, run: async () => ({ text: JSON.stringify(tasks) }) });
  const step = await fs.readFile(path.join(dir, '01-setup.md'), 'utf8');
  await save('01-setup.md', step.replace('Create package.json', 'Create a different package.json'));
  await assert.rejects(runAtomicPlan({ dir, saveFile: save, run: async () => { throw new Error('must not execute'); } }), /original plan changed/);
  assert.deepEqual((await listTickets(dir)).map((ticket) => ticket.status), ['pending', 'pending']);
});

test('a timed-out atomic task retains successful writes and resumes without rewriting them', async (t) => {
  const { root, dir, save } = await setup(t);
  const proposal = { tasks: [{
    title: 'Create configuration', agent: 'developer', review: 'qa', files: ['package.json', 'config.json'],
    doneWhen: 'Both configuration files exist.', context: 'Create both configuration files.',
  }] };
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async () => ({ text: JSON.stringify(proposal) }),
  });
  let executions = 0;
  const run = async (agent, prompt) => {
    if (agent === 'developer') {
      executions++;
      if (executions === 1) {
        fsSync.writeFileSync(path.join(root, 'package.json'), '{}');
        return { text: '', error: 'Agent made no model or tool progress.', files: ['package.json'], commands: [] };
      }
      assert.match(prompt, /previous execution was interrupted after saving: package\.json/);
      fsSync.writeFileSync(path.join(root, 'config.json'), '{}');
      return { text: 'Finished configuration.', files: ['config.json'], commands: [] };
    }
    if (agent === 'qa-reviewer') return {
      text: 'GOOD\nTests: not applicable; configuration checked.', commands: [],
      inspections: [{ tool: 'read_file', path: 'package.json' }],
    };
    if (agent === 'planner') return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE', commands: [], files: [] };
    throw new Error(`unexpected agent ${agent}`);
  };
  const options = { dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), saveFile: save, coordinators: true, run };
  assert.match(await runAtomicPlan(options), /execution_incomplete/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'atomic/run-state.json'), 'utf8'))[1].partialFiles, ['package.json']);
  assert.match(await runAtomicPlan(options), /All 1 remaining step/);
  assert.equal(executions, 2);
  assert.equal(await fs.readFile(path.join(root, 'package.json'), 'utf8'), '{}');
  assert.equal(await fs.readFile(path.join(root, 'config.json'), 'utf8'), '{}');
});

test('a recovery split preserves parent grouping and later steps complete independently', async (t) => {
  const { root, dir, save } = await setup(t);
  await save('plan.md', '# Plan: Setup\nGoal: Prepare the project.\n## Steps\n1. [ ] [Setup](01-setup.md)\n2. [ ] [Application](02-app.md)\n');
  await save('01-setup.md', '# Step 1: Setup\nAgent: developer\nReview: qa\nFiles: package.json, config.json\nStatus: pending\nDone when: Configuration is ready.\n## Context\nCreate both configuration files.\n');
  await save('02-app.md', '# Step 2: Application\nAgent: developer\nReview: qa\nFiles: app.js\nStatus: pending\nDone when: The application exists.\n## Context\nCreate app.js.\n');
  const proposal = (files, title) => ({ tasks: [{
    title, agent: 'developer', review: 'qa', files,
    doneWhen: `${title} is complete.`, context: `Create ${files.join(' and ')}.`,
  }] });
  await createAtomicPlan({
    dir, executors: EXECUTORS, writers: new Set(['developer']), save,
    run: async (_agent, prompt) => ({ text: JSON.stringify(
      prompt.includes('Original step (01-setup.md)') ? proposal(['package.json', 'config.json'], 'Setup') : proposal(['app.js'], 'Application'),
    ) }),
  });
  await save('atomic/run-state.json', JSON.stringify({
    1: { attempts: 3, files: ['package.json', 'config.json'], fingerprint: 'old', feedback: 'Setup incomplete.',
      budget: { id: 'setup', attempts: 3, elapsedMs: 600006 } },
  }));
  const split = {
    action: 'split', reason: 'Separate the configuration files.',
    steps: [
      { title: 'Create package', agent: 'developer', review: 'qa', files: ['package.json'], doneWhen: 'Package exists.', context: 'Create package.json.' },
      { title: 'Create config', agent: 'developer', review: 'qa', files: ['config.json'], doneWhen: 'Config exists.', context: 'Create config.json.' },
    ],
  };
  const run = async (agent, prompt) => {
    if (agent === 'tech-lead') return { text: 'Separate the configuration files.', searches: [{ success: true }], inspections: [{ tool: 'read_file', path: 'package.json' }] };
    if (agent === 'scrum-master') return { text: 'Create each configuration file separately.' };
    if (agent === 'planner') return { text: prompt.startsWith('REASSESS') ? JSON.stringify(split) : 'RESULT:\nVerified.\nCONTEXT:\nNONE' };
    if (agent === 'developer') {
      const file = prompt.includes('Create package') ? 'package.json' : prompt.includes('Create config') ? 'config.json' : 'app.js';
      if (file === 'config.json') assert.match(await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'), /Status: in progress/);
      if (file === 'app.js') {
        assert.match(await fs.readFile(path.join(dir, '01-setup.md'), 'utf8'), /Status: done/);
        assert.match(await fs.readFile(path.join(dir, '02-app.md'), 'utf8'), /Status: pending/);
      }
      fsSync.writeFileSync(path.join(root, file), 'configured');
      return { text: `Saved ${file}.`, files: [file], commands: [] };
    }
    if (agent === 'qa-reviewer') return { text: 'GOOD\nTests passed.', commands: [RUN], inspections: [{ tool: 'read_file', path: 'package.json' }] };
    throw new Error(`unexpected agent ${agent}`);
  };
  const result = await runAtomicPlan({ dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), saveFile: save, coordinators: true, run });
  assert.match(result, /Planner split step 1 into 2 smaller steps/);
  assert.deepEqual((await listTickets(dir)).map(({ id, step, status }) => [id, step, status]), [
    ['TASK-1', 1, 'done'], ['TASK-2', 1, 'done'], ['TASK-3', 2, 'done'],
  ], result);
  assert.match(await fs.readFile(path.join(dir, '02-app.md'), 'utf8'), /Status: done/);
  assert.match(await runAtomicPlan({ dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), saveFile: save, coordinators: true, run }), /already done/);
});

test('folder evidence recovers a stalled review, preserves a follow-up and reaches combined acceptance', async (t) => {
  const { root, dir, save } = await setup(t);
  await save('01-setup.md', `# Step 1: Setup
Agent: developer
Type: scaffold
Review: qa
Files: src/, public/, index.html
Status: pending
Done when: The page and both directories are present.
## Context
Create the project layout.
`);
  const proposal = { tasks: [
    { title: 'Create directories', files: ['src/', 'public/'], doneWhen: 'Both folders exist.', context: 'Create src/ and public/.' },
    { title: 'Create entry page', files: ['index.html'], doneWhen: 'Page has a main element.', context: 'Write index.html.' },
  ].map((task) => ({ ...task, agent: 'developer', review: 'qa' })) };
  const options = { dir, executors: EXECUTORS, writers: new Set(['developer']), coordinators: true, saveFile: save };
  await createAtomicPlan({ ...options, save, run: async () => ({ text: JSON.stringify(proposal) }) });
  const prompts = [];
  let executions = 0;
  const run = async (agent, prompt) => {
    if (agent === 'developer') {
      if (++executions === 1) {
        await fs.mkdir(path.join(root, 'src'));
        await fs.mkdir(path.join(root, 'public'));
        return { text: 'Created folders.', files: ['src/', 'public/'] };
      }
      await fs.writeFile(path.join(root, 'index.html'), '<main></main>');
      return { text: 'Created page.', files: ['index.html'] };
    }
    if (agent === 'qa-reviewer') {
      prompts.push(prompt);
      if (prompts.length === 1) return { text: 'BLOCKED\nReview incomplete: Step 1 is marked as in progress, but there is no evidence provided to confirm that the folders src/ and public/ were actually created.' };
      if (prompts.length === 2) return { text: 'GOOD\nTests: not applicable; both folders confirmed.\nFollow-up: [low] Document the public folder in README.' };
      return { text: 'GOOD\nTests: not applicable; layout checked.' };
    }
    if (agent === 'planner') return { text: 'RESULT:\nLayout saved.\nCONTEXT:\nNONE' };
    throw new Error(agent);
  };
  const result = await runAtomicPlan({ ...options, run });
  assert.match(result, /All 2 remaining steps/);
  assert.equal(executions, 2);
  assert.equal(prompts.length, 3);
  assert.match(prompts[0], /Type: scaffold/);
  assert.doesNotMatch(prompts[0], /Status: in progress|The page and both directories are present/);
  assert.match(prompts[1], /Recheck the saved work once[\s\S]*confirmed these paths are directories: src\/, public\//);
  assert.match(prompts[2], /TASK-1: Both folders exist.*src\/ \(present\), public\/ \(present\)/);
  assert.match(prompts[2], /The page and both directories are present/);
  const read = (file) => fs.readFile(path.join(dir, file), 'utf8');
  assert.match(await read('atomic/01-task.md'), /Status: done[\s\S]*confirmed these paths are directories: src\/, public\//);
  assert.match(await read('atomic/tickets/BUG-1.md'), /Priority: low\nStatus: open[\s\S]*Document the public folder/);
  assert.match(await read('atomic/02-task.md'), /BUG-1 \(low\)/);
  assert.match(await read('01-setup.md'), /Status: done/);
  assert.match(await runAtomicPlan({ ...options, run }), /already done/);
  assert.equal(executions, 2);
});

test('combined review catches a lost parent deliverable and repairs it without replaying accepted tickets', async (t) => {
  const { root, dir, save } = await setup(t);
  const proposal = { tasks: [
    tasks.tasks[0],
    { title: 'Save settings', agent: 'developer', review: 'qa', files: ['settings.json'],
      doneWhen: 'Settings are saved.', context: 'Save settings and retain configuration.' },
  ] };
  const options = { dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), coordinators: true, saveFile: save };
  await createAtomicPlan({ ...options, save, run: async () => ({ text: JSON.stringify(proposal) }) });
  const calls = [];
  const config = path.join(root, 'package.json');
  const run = async (agent, prompt) => {
    if (agent === 'developer') {
      calls.push(prompt);
      if (calls.length === 2) {
        await fs.unlink(config);
        await fs.writeFile(path.join(root, 'settings.json'), '{}');
        return { text: 'Saved settings.', files: ['settings.json'] };
      }
      await fs.writeFile(config, '{}');
      return { text: 'Saved config.', files: ['package.json'] };
    }
    if (agent === 'qa-reviewer') return { text: 'GOOD\nTests: not applicable; checked JSON.' };
    if (agent === 'planner') return { text: 'RESULT:\nSaved.\nCONTEXT:\nNONE' };
    throw new Error(agent);
  };
  const result = await runAtomicPlan({ ...options, run });
  assert.match(result, /All 2 remaining steps/);
  assert.equal(calls.length, 3);
  assert.match(calls[2], /CURRENT TASK: Step 2:[\s\S]*Parent acceptance failed.*package.json/);
  assert.equal(await fs.readFile(config, 'utf8'), '{}');
});

test('a real failing feature test returns only the feature to development and QA closes the fix', async (t) => {
  const { root, dir, save } = await setup(t);
  await save('01-setup.md', `# Step 1: Addition
Agent: developer
Type: feature
Review: qa
Files: index.html, add.mjs
Status: pending
Done when: A page with a result element exists and add(2, 3) returns 5.
## Context
Create a page and a separate addition module.
`);
  const proposal = { tasks: [
    { title: 'Page', type: 'scaffold', files: ['index.html'], doneWhen: 'Page has a result element.', context: 'Add the output element.' },
    { title: 'Addition', type: 'feature', files: ['add.mjs'], doneWhen: 'add(2, 3) returns 5.', context: 'Implement add.' },
  ].map((task) => ({ ...task, agent: 'developer', review: 'qa' })) };
  const options = { dir, workDir: root, executors: EXECUTORS, writers: new Set(['developer']), coordinators: true, saveFile: save };
  await createAtomicPlan({ ...options, save, run: async () => ({ text: JSON.stringify(proposal) }) });
  const prompts = [];
  const exits = [];
  const run = async (agent, prompt) => {
    if (agent === 'developer') {
      prompts.push(prompt);
      if (prompts.length === 1) {
        await fs.writeFile(path.join(root, 'index.html'), '<output id="result"></output>');
        return { text: 'Page saved.', files: ['index.html'] };
      }
      const op = prompts.length === 2 ? '-' : '+';
      await fs.writeFile(path.join(root, 'add.mjs'), `export const add = (a,b) => a ${op} b;`);
      return { text: 'Module saved.', files: ['add.mjs'] };
    }
    if (agent === 'planner') return { text: 'RESULT:\nVerified.\nCONTEXT:\nNONE' };
    if (agent !== 'qa-reviewer') throw new Error(agent);
    if (prompts.length === 1) return { text: 'GOOD\nTests: not applicable; inspected output.' };
    if (!exits.length) await fs.writeFile(path.join(root, 'add.test.mjs'), `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { add } from './add.mjs';
      test('add', () => assert.equal(add(2, 3), 5));
    `);
    const result = await runCommand({ argv: [process.execPath, '--test', 'add.test.mjs'], cwd: root });
    exits.push(result.exitCode);
    return {
      text: result.exitCode ? 'NEEDS WORK\nBug: [blocking] add.mjs, add(2,3) returned -1 instead of 5, use addition and rerun add.test.mjs.'
        : 'GOOD\nTests: 1 passed, 0 failed\nTicket: BUG-1 FIXED',
      commands: [{ command: 'node --test add.test.mjs', folder: '.', ...result }],
      inspections: [{ tool: 'read_file', path: 'add.mjs' }],
    };
  };
  const result = await runAtomicPlan({ ...options, run });
  assert.match(result, /All 2 remaining steps/);
  assert.deepEqual(exits, [1, 0]);
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /CURRENT TASK: Step 2:[\s\S]*BUG-1[\s\S]*returned -1/);
  assert.match(await fs.readFile(path.join(dir, 'atomic/tickets/BUG-1.md'), 'utf8'), /Status: fixed/);
});
