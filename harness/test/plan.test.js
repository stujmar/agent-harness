import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  markIndexDone, parseHandoff, parseOverview, parseStep, sectionBody, setField, setSection, validatePlan,
  stepInstructions,
} from '../plan.js';

const OVERVIEW = `# Plan: Checkers
Goal: A checkers game in a web page.
## Risks
- Rules are fiddly.
## Steps
1. [ ] [Design the board](01-design-the-board.md)
2. [ ] [Build the rules](02-build-the-rules.md)
`;

const STEP = `# Step 2: Build the rules
Agent: developer
Review: QA and design
Status: pending
Done when: every kind of move has a test.
## Context
Write src/rules.js.
\`\`\`
## not a heading
\`\`\`
`;

test('parseOverview reads the goal and the step files in order', () => {
  assert.deepEqual(parseOverview(OVERVIEW), {
    title: 'Checkers',
    goal: 'A checkers game in a web page.',
    files: ['01-design-the-board.md', '02-build-the-rules.md'],
  });
});

test('parseStep reads the header, takes the number from the file name and ignores fenced headings', () => {
  const step = parseStep(STEP, '02-build-the-rules.md');
  assert.equal(step.number, 2);
  assert.equal(step.title, 'Build the rules');
  assert.equal(step.agent, 'developer');
  assert.deepEqual(step.reviews, ['qa', 'design']);
  assert.equal(step.status, 'pending');
  assert.match(step.context, /not a heading/);
});

test('folder deliverables listed without a trailing slash are treated as directories', () => {
  const folders = parseStep('# Step 1: X\nAgent: developer\nFiles: src, config, Makefile, notes.md\n## Context\nCreate the src and config folders.', '01-x.md');
  assert.deepEqual(folders.files, ['src/', 'config/', 'Makefile', 'notes.md']);
  const plain = parseStep('# Step 1: X\nAgent: developer\nFiles: bin/cli\n## Context\nWrite the CLI.', '01-x.md');
  assert.deepEqual(plain.files, ['bin/cli']);
});

test('working directory deliverables are normalized as directories', () => {
  for (const name of ['.', './', '.\\']) {
    const parsed = parseStep(`# Step 1: Setup\nAgent: developer\nFiles: ${name}\n## Context\nCreate the project folder.`, '01-x.md');
    assert.deepEqual(parsed.files, ['./']);
  }
});

test('"Review: none" means no reviews and is not an unknown review', () => {
  const step = parseStep('# Step 1: X\nAgent: writer\nReview: none\n## Context\nhi', '01-x.md');
  assert.deepEqual(step.reviews, []);
  assert.deepEqual(step.unknownReviews, []);
  assert.equal(step.hasReviewLine, true);
});

test('decision and verification contracts reject ambiguous deliverables and runner-owned paths', () => {
  const check = (header) => validatePlan({
    overview: parseOverview(OVERVIEW),
    steps: [{ file: '02-build-the-rules.md', step: parseStep(STEP.replace('Status:', `${header}\nStatus:`), '02-build-the-rules.md') }],
  }, new Set(['developer']));
  assert.match(check('Type: decision\nFiles: none').join('\n'), /saved decision document/);
  assert.match(check('Type: decision\nFiles: decision.md\nVerify: node --version').join('\n'), /separate verification step/);
  assert.match(check('Type: verification').join('\n'), /specify its checkable command/);
  assert.match(check('Files: planning/tickets/TASK-2.md').join('\n'), /runner-owned planning records/);
  assert.match(check('Files: docs/../planning/run-state.json').join('\n'), /runner-owned planning records/);
  assert.deepEqual(check('Type: decision\nFiles: framework.md'), []);
  assert.deepEqual(check('Type: verification\nVerify: node --version'), []);
  assert.deepEqual(check('Type: scaffold\nFiles: app.js, app.css'), []);
  assert.deepEqual(check('Type: scaffold\nFiles: app.js\nVerify: node --version'), []);
  assert.deepEqual(check('Type: feature\nFiles: app.js'), []);
  const withoutQa = parseStep(STEP.replace('Review: QA and design', 'Review: none').replace('Status:', 'Type: feature\nStatus:'), '02-build-the-rules.md');
  assert.match(validatePlan({ overview: parseOverview(OVERVIEW), steps: [{ file: '02-build-the-rules.md', step: withoutQa }] }, new Set(['developer'])).join('\n'), /QA/i);
});

test('setField replaces a header line and adds a missing one above the first section', () => {
  const replaced = setField(STEP, 'Status', 'done');
  assert.match(replaced, /^Status: done$/m);
  assert.doesNotMatch(replaced, /Status: pending/);
  const added = setField('# Step 1: X\nAgent: writer\n## Context\nhi', 'Status', 'in progress');
  assert.equal(added, '# Step 1: X\nAgent: writer\nStatus: in progress\n## Context\nhi');
});

test('step instructions exclude old outcomes but preserve later handoffs and fenced headings', () => {
  const markdown = `${STEP}\n## Result\nOld result.\n## Reviews\nOld review.\n## From step 1\nUse add(a, b).\n## Bugs\nOld bug.\n`;
  const instructions = stepInstructions(markdown);
  assert.match(instructions, /Write src\/rules.js/);
  assert.match(instructions, /## From step 1\nUse add\(a, b\)/);
  assert.match(instructions, /## not a heading/);
  assert.doesNotMatch(instructions, /Old result|Old review|Old bug/);
});

test('setSection replaces a section, adds a new one at the end, and keeps headings in the inserted text from starting sections', () => {
  const withResult = setSection(STEP, 'Result', '# Big\n## Medium\nplain');
  assert.equal(sectionBody(withResult, 'Result'), '**Big**\n**Medium**\nplain');
  assert.match(sectionBody(withResult, 'Context'), /Write src\/rules.js/);
  const replaced = setSection(withResult, 'Result', 'new');
  assert.equal(sectionBody(replaced, 'Result'), 'new');
  assert.equal(replaced.match(/^## Result$/gm).length, 1);
});

test('markIndexDone ticks only the line for that file', () => {
  const ticked = markIndexDone(OVERVIEW, '01-design-the-board.md');
  assert.match(ticked, /1\. \[x\] \[Design the board\]/);
  assert.match(ticked, /2\. \[ \] \[Build the rules\]/);
});

test('validatePlan lists what the planner must fix', () => {
  const executors = new Set(['developer', 'writer']);
  const overview = parseOverview(OVERVIEW);
  const good = parseStep(STEP, '02-build-the-rules.md');
  assert.deepEqual(validatePlan({ overview, steps: [{ file: '02-build-the-rules.md', step: good }] }, executors), []);

  const bad = parseStep('# Step 1: X\nAgent: qa-reviewer\nReview: tests\n## Context\n', '01-design-the-board.md');
  const problems = validatePlan({
    overview,
    steps: [{ file: '01-design-the-board.md', step: bad }, { file: '02-build-the-rules.md', step: null }],
  }, executors).join('\n');
  assert.match(problems, /qa-reviewer.*cannot do steps/);
  assert.match(problems, /unknown reviews \(tests\)/);
  assert.match(problems, /no "Done when:" line/);
  assert.match(problems, /empty "## Context"/);
  assert.match(problems, /02-build-the-rules.md is listed .* does not exist/);
});

test('validatePlan rejects a path listed as a file in one step and a folder in another', () => {
  const overview = parseOverview(OVERVIEW);
  const step = (n, files) => parseStep(`# Step ${n}: X\nAgent: developer\nReview: qa\nFiles: ${files}\nDone when: done.\n## Context\nhi`, `0${n}-x.md`);
  const problems = validatePlan({
    overview,
    steps: [{ file: '01-x.md', step: step(1, 'src') }, { file: '02-x.md', step: step(2, 'src/') }],
  }, new Set(['developer'])).join('\n');
  assert.match(problems, /^01-x\.md lists src as a file, but 02-x\.md lists it as a folder/m);
  assert.match(problems, /^02-x\.md lists src\/ as a folder, but 01-x\.md lists it as a file/m);
});

test('parseHandoff reads RESULT and CONTEXT, and NONE means no context', () => {
  assert.deepEqual(parseHandoff('RESULT:\nWrote src/a.js\n3 tests pass\nCONTEXT:\nUse add(a, b).'), {
    result: 'Wrote src/a.js\n3 tests pass',
    context: 'Use add(a, b).',
  });
  assert.deepEqual(parseHandoff('**RESULT:** done\n**CONTEXT:** NONE'), { result: 'done', context: '' });
  assert.equal(parseHandoff('All done, nothing more.'), null);
  assert.equal(parseHandoff('RESULT:\nCONTEXT:\nx'), null);
});

test('parseStep reads the Files line, ignoring quotes, ./ and none', () => {
  const header = (files) => parseStep(`# Step 1: X\nAgent: developer\nFiles: ${files}\n## Context\nhi`, '01-x.md');
  assert.deepEqual(header("src/a.js, `./b.md`, 'c.css'").files, ['src/a.js', 'b.md', 'c.css']);
  assert.deepEqual(header('none').files, []);
  assert.equal(parseStep('# Step 1: X\nAgent: writer\n## Context\nhi', '01-x.md').hasFilesLine, false);
});

test('validatePlan checks Files against the agents that can save files', () => {
  const executors = new Set(['developer', 'writer']);
  const writers = new Set(['developer']);
  const overview = parseOverview(OVERVIEW);
  const problemsFor = (markdown) => validatePlan({ overview, steps: [{ file: '01-x.md', step: parseStep(markdown, '01-x.md') }] }, executors, writers).join('\n');
  const make = (agent, files) => `# Step 1: X\nAgent: ${agent}\nReview: none\n${files === null ? '' : `Files: ${files}\n`}Done when: x\n## Context\nhi`;

  assert.match(problemsFor(make('writer', 'README.md')), /agent "writer" cannot save the listed file types. Use one of: developer/);
  assert.match(problemsFor(make('developer', null)), /no "Files:" line/);
  assert.equal(problemsFor(make('developer', 'README.md')), '');
  assert.equal(problemsFor(make('writer', 'none')), '');
  writers.add('writer');
  assert.equal(problemsFor(make('writer', 'README.md')), '');
  assert.match(problemsFor(make('writer', 'art.png')), /agent "writer" cannot save the listed file types/);

  executors.add('designer');
  writers.add('designer');
  assert.equal(problemsFor(make('designer', 'theme.css, tokens.json, art.PNG, icon.svg')), '');
  assert.match(problemsFor(make('designer', 'art.webp')), /agent "designer" cannot save the listed file types/);
  assert.match(problemsFor(make('designer', 'assets/')), /agent "designer" cannot save the listed file types/);
});

test('a code fence that is never closed, or has a ```js line inside, does not hide the sections added after it', () => {
  const nested = '# Step 1: X\nAgent: developer\n## Context\n```\n# readme\n```js\nrun()\n```\n';
  assert.match(sectionBody(nested, 'Context'), /run\(\)/);
  assert.equal(sectionBody(setSection(nested, 'Result', 'ok'), 'Result'), 'ok');

  const unclosed = '# Step 1: X\nAgent: developer\n## Context\n```\nnever closed';
  const done = setSection(unclosed, 'Result', 'ok');
  assert.equal(sectionBody(done, 'Result'), 'ok');
  assert.match(sectionBody(done, 'Context'), /never closed/);
});

test('explicit folders and later reviews preserve extensionless file paths', () => {
  const task = '# Step 1: Create folders\nAgent: developer\nFiles: bin/, bin/run, .env.example\n## Context\nCreate the folder and files.';
  assert.deepEqual(parseStep(task, '01-x.md').files, ['bin/', 'bin/run', '.env.example']);
  const reviewed = '# Step 1: Create launcher\nFiles: run\n## Context\nCreate run.\n## Reviews\nThe folder contains run.';
  assert.deepEqual(parseStep(reviewed, '01-x.md').files, ['run']);
});
