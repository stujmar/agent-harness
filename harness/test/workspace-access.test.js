import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test('nested QA and fan-out agents can discover, list, read and search the working root', { timeout: 30_000 }, async (t) => {
  const base = path.join(path.dirname(fileURLToPath(import.meta.url)), `.workspace-access-${process.pid}`);
  await fs.rm(base, { recursive: true, force: true });
  await fs.mkdir(base, { recursive: true });
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'working');
  const logDir = path.join(root, 'logs');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'index.html'), 'ROOT_FILE_MARKER\n');
  const requests = [];
  const overview = '# Plan: Test\nGoal: Review a page.\n## Steps\n1. [ ] [Review style](01-style.md)\n';
  const stepText = '# Step 1: Review style\nAgent: designer\nReview: none\nFiles: none\nStatus: pending\nDone when: Style is decided.\n## Context\nInspect index.html.\n';
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  t.after(release);
  const model = http.createServer(async (req, res) => {
    if (req.url.startsWith('/search?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [{ title: 'Canvas documentation', url: 'https://developer.mozilla.org/en-US/docs/Web/API/CanvasRenderingContext2D', content: 'Use a Canvas 2D context to draw and encode PNG images.' }] }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const tools = body.tools ?? [];
    const router = tools.some((entry) => entry.function.name === 'qa-reviewer');
    const developer = tools.some((entry) => entry.function.name === 'designer') && !router;
    const collaborating = body.messages.some((entry) => JSON.stringify(entry.content).includes('Collaborate'));
    const sequential = body.messages.some((entry) => JSON.stringify(entry.content).includes('Verify sequential checks'));
    const drawing = body.messages.some((entry) => JSON.stringify(entry.content).includes('Create image assets'));
    const protecting = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('Protect runner state'));
    const recovering = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('Recover local setup'));
    const continuingSetup = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('Already saved:'));
    const technical = body.messages.some((entry) => entry.role === 'system' && entry.content.includes('You are a technical lead.'));
    const investigating = body.messages.some((entry) => entry.role === 'user' && /Research best practices|Review the following QA tickets|ESCALATION/.test(JSON.stringify(entry.content)));
    const reviewing = body.messages.some((entry) => entry.role === 'system' &&
      /You are (?:a QA reviewer|an independent design QA reviewer)/.test(entry.content));
    const handoff = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('HAND-OFF'));
    const atomicTicketing = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('ATOMIC TICKETING'));
    const atomicSmoke = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('Atomic server smoke'));
    const writerSmoke = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('Writer document smoke'));
    const writing = body.messages.some((entry) => entry.role === 'system' && entry.content.includes('You are a writing specialist.'));
    const breakdownFailure = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('Breakdown failure'));
    const planning = body.messages.some((entry) => entry.role === 'system' && entry.content.includes('You are a planner.'));
    const userText = JSON.stringify(body.messages.filter((entry) => entry.role === 'user'));
    const planRequest = userText.match(/Plan the style(?: without writing| after retry| with no steps)?|Breakdown failure/)?.[0];
    const missingOverview = planning && planRequest?.includes('without writing');
    const recoverOverview = planning && planRequest?.includes('after retry');
    const repairing = planning && userText.includes('REPAIR.');
    const misplacedTask = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('Try saving a root task'));
    const folderWrite = body.messages.some((entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('Create folder deliverables'));
    const results = body.messages.filter((entry) => entry.role === 'tool');
    if (router && !results.length && body.messages.some((entry) => JSON.stringify(entry.content).includes('Hold request'))) {
      entered();
      await gate;
    }
    const calls = handoff ? []
      : misplacedTask ? (router
        ? [['file_agent', { input: 'Try saving a root task' }]]
        : [['write_file', { file: './06-task.md', content: '' }],
          ['write_file', { file: 'planning/notes.md', content: 'Planning notes.' }]])
      : folderWrite ? (router
        ? [['file_agent', { input: 'Create folder deliverables' }]]
        : [['write_file', { file: 'src/', content: '' }],
          ['write_file', { file: 'blocked/', content: '' }]])
      : sequential && reviewing ? [['run_command', {
        command: 'node -e "console.log(\'sequence-one\')" && node -e "console.log(\'sequence-two\')"',
      }]]
      : reviewing && writerSmoke ? [['read_file', { file: 'game-design.md' }]]
      : writing && writerSmoke ? [['write_file', { file: 'planning/atomic/tickets/TASK-1.md', content: 'FORGED_STATUS' }],
        ['write_file', { file: 'game-design.md', content: 'A complete game design.' }]]
      : reviewing && atomicSmoke ? [['read_file', { file: 'planning/atomic/01-task.md' }]]
      : recovering && developer
      ? continuingSetup
        ? [['read_file', { file: 'setup/first.md' }],
          ['write_file', { file: 'setup/third.md', content: 'Final setup instructions.' }]]
        : [['write_file', { file: 'setup/first.md', content: 'Initial setup instructions.' }],
          ['write_file', { file: 'setup/second.md', content: 'More setup instructions.' }],
          ['write_file', { file: 'setup/third.md', content: 'Final setup instructions.' }]]
      : recovering && reviewing
      ? [['read_file', { file: 'setup/third.md' }]]
      : protecting && developer
      ? [['write_file', { file: 'planning/tickets/TASK-2.md', content: 'FORGED_STATUS' }],
        ['write_file', { file: 'decision.md', content: 'Use plain JavaScript for the browser.' }]]
      : protecting && reviewing
      ? [['read_file', { file: 'decision.md' }]]
      : technical && investigating
      ? [['read_file', { file: 'index.html' }], ['web_search', { query: 'Canvas 2D render binary PNG validation' }]]
      : technical
      ? [['read_file', { file: 'planning/01-style.md' }],
        ['write_plan_file', { file: '01-style.md', content: stepText.replace('Inspect index.html.', 'Inspect index.html. Use accessible contrast.') }],
        ['check_plan', {}]]
      : missingOverview || (recoverOverview && !repairing) || (repairing && userText.includes('lists no step files')) ? []
      : planning && planRequest?.includes('with no steps') ? [['write_plan_file', { file: 'plan.md', content: '# Plan: Empty\nGoal: Review a page.\n' }]]
      : recoverOverview ? [['write_plan_file', { file: 'plan.md', content: overview }]]
      : repairing && userText.includes('01-style.md is missing')
      ? [['write_plan_file', { file: '01-style.md', content: stepText }]]
      : planning ? [['write_plan_file', { file: 'plan.md', content: breakdownFailure ? overview.replace('Review a page.', 'Breakdown failure.') : overview }],
        ['write_plan_file', { file: '01-style.md', content: stepText }], ['check_plan', {}]]
      : router
      ? [[planRequest ? 'planner' : collaborating || drawing ? 'developer' : 'qa-reviewer', { input: sequential ? 'Verify sequential checks' : planRequest || (drawing ? 'Create image assets' : 'Read and review index.html at the working root.') }]]
      : developer ? [['designer', { input: drawing ? 'Create image assets' : 'Inspect index.html and recommend its visual style.' }]]
        : reviewing && drawing ? [['read_file', { file: 'index.html' }], ['validate_assets', { files: ['assets/tile.png', 'assets/tile.svg'] }]]
        : drawing ? [
          ['render_png', { file: 'assets/tile.png', width: 16, height: 16, code: "ctx.fillStyle = '#0088aa'; ctx.fillRect(0, 0, width, height);" }],
          ['write_svg', { file: 'assets/tile.svg', source: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>' }],
          ['validate_assets', { files: ['assets/tile.png', 'assets/tile.svg'] }],
        ] : [['get_working_directory', {}], ['list_files', {}], ['read_file', { file: 'index.html' }],
          ['search_files', { pattern: 'ROOT_FILE_MARKER' }]];
    const done = results.length >= calls.length;
    const delta = missingOverview || (recoverOverview && !repairing)
      ? { content: repairing ? 'The plan was saved.' : 'PLANNING' }
      : technical && breakdownFailure
      ? { content: 'Use an allowed verification command.' }
      : atomicTicketing
      ? { content: JSON.stringify({ tasks: [writerSmoke
        ? { title: 'Write design', agent: 'writer', review: 'qa', files: ['game-design.md'], doneWhen: 'Design is saved.', context: 'Write the design document.' }
        : { title: 'Choose style', agent: 'designer', review: 'design', files: [], ...(breakdownFailure ? { type: 'verification', verify: 'npm exec example' } : {}), doneWhen: 'Style is decided.', context: 'Inspect the page and choose a style.' }] }) }
      : done
      ? { content: handoff ? 'RESULT:\nRendered and verified tile assets.\nCONTEXT:\nNONE' : `GOOD\nTests: not applicable\n${results.map((entry) => entry.content).join('\n')}` }
      : { tool_calls: [{
        index: 0, id: `call_${results.length}`, type: 'function',
        function: { name: calls[results.length][0], arguments: JSON.stringify(calls[results.length][1]) },
      }] };
    const chunk = (value, finish) => ({
      id: 'mock-completion', object: 'chat.completion.chunk', created: 0, model: 'test',
      choices: [{ index: 0, delta: value, finish_reason: finish }],
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk(delta, null))}\n\ndata: ${JSON.stringify(chunk({}, done || atomicTicketing || (technical && breakdownFailure) ? 'stop' : 'tool_calls'))}\n\ndata: [DONE]\n\n`);
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => {
    model.closeAllConnections();
    return new Promise((resolve) => model.close(resolve));
  });
  const portReservation = net.createServer();
  portReservation.listen(0, '127.0.0.1');
  await once(portReservation, 'listening');
  const port = portReservation.address().port;
  await new Promise((resolve) => portReservation.close(resolve));
  const startHarness = () => spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, HOME: base, PORT: String(port), WORK_DIR: root, OLLAMA_BASE_URL: `http://127.0.0.1:${model.address().port}/v1`, SEARXNG_URL: `http://127.0.0.1:${model.address().port}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  async function stopHarness(child) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  }
  async function waitForHarness(child) {
    let logs = '';
    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code) => reject(new Error(`Server exited (${code}): ${logs}`)));
      child.stderr.on('data', (data) => { logs += data; });
      child.stdout.on('data', (data) => {
        logs += data;
        if (logs.includes('Serving on')) resolve();
      });
    });
  }
  const child = startHarness();
  t.after(() => stopHarness(child));
  await waitForHarness(child);
  const post = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
    return response.json();
  };
  const clearWorkspace = (workDir) => fetch(`http://127.0.0.1:${port}/api/workspace`, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workDir }),
  });
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  for (let i = 0; i < 3; i++) {
    const poll = await fetch(`http://127.0.0.1:${port}/api/plan?file=plan.md`);
    assert.equal(poll.status, 200);
    assert.deepEqual(await poll.json(), { plan: null });
  }
  const beforeMissing = requests.length;
  const missing = await post('/api/chat', { message: 'Plan the style without writing' });
  assert.match(missing.reply, /Planning failed: .*planning\/plan\.md/);
  assert.doesNotMatch(missing.reply, /PLANNING|The plan was saved/);
  assert.equal(requests.length - beforeMissing, 3, 'only the router, planner and one retry should run');
  await assert.rejects(fs.access(path.join(root, 'planning/plan.md')), { code: 'ENOENT' });

  const invalid = await post('/api/chat', { message: 'Plan the style with no steps' });
  assert.match(invalid.reply, /plan\.md lists no step files/);
  await assert.rejects(fs.access(path.join(root, 'planning/atomic')), { code: 'ENOENT' });
  await fs.unlink(path.join(root, 'planning/plan.md'));

  const recovered = await post('/api/chat', { message: 'Plan the style after retry' });
  assert.match(recovered.reply, /Review style \(designer; review: none\)/);
  assert.doesNotMatch(recovered.reply, /PLANNING/);
  assert.equal(await fs.readFile(path.join(root, 'planning/plan.md'), 'utf8'), overview);
  assert.equal(await fs.readFile(path.join(root, 'planning/01-style.md'), 'utf8'), stepText);
  await fs.access(path.join(root, 'planning/atomic/tickets/TASK-1.md'));
  await fs.rename(path.join(root, 'planning'), path.join(base, 'recovered-plan'));
  await fs.mkdir(path.join(root, 'planning'));
  await fs.writeFile(path.join(root, 'planning', 'plan.md'), '# Plan: Test\n');
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'app.js'), 'export {};\n');
  const workspace = await fetch(`http://127.0.0.1:${port}/api/workspace`);
  assert.equal(workspace.status, 200);
  assert.deepEqual((await workspace.json()).entries.map((entry) => entry.name), ['src', 'index.html']);
  const nested = await fetch(`http://127.0.0.1:${port}/api/workspace?folder=src`);
  assert.deepEqual((await nested.json()).entries, [{ name: 'app.js', type: 'file' }]);
  const forbidden = await fetch(`http://127.0.0.1:${port}/api/workspace?folder=planning`);
  assert.equal(forbidden.status, 400);
  const existingPoll = await fetch(`http://127.0.0.1:${port}/api/plan?file=plan.md`);
  assert.equal(existingPoll.status, 200);
  assert.equal((await existingPoll.json()).plan.content, '# Plan: Test\n');
  const invalidPoll = await fetch(`http://127.0.0.1:${port}/api/plan?file=invalid.txt`);
  assert.equal(invalidPoll.status, 400);
  await invalidPoll.json();
  const chat = await post('/api/chat', { message: 'Ask QA to review index.html.' });
  assert.match(chat.reply, /ROOT_FILE_MARKER/);
  assert.match(chat.reply, /index\.html:1:/);
  const sequence = await post('/api/chat', { message: 'Verify sequential checks' });
  assert.match(sequence.reply, /\nsequence-one\n/);
  assert.match(sequence.reply, /\nsequence-two(?:\n|$)/);
  const collaboration = await post('/api/chat', { message: 'Collaborate on the visual style.' });
  assert.match(collaboration.reply, /ROOT_FILE_MARKER/);
  const images = await post('/api/chat', { message: 'Create image assets' });
  assert.match(images.reply, /"valid":true/);
  assert.equal((await fs.readFile(path.join(root, 'assets/tile.png'))).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.match(await fs.readFile(path.join(root, 'assets/tile.svg'), 'utf8'), /<svg/);
  const fanout = await post('/api/fanout', { task: 'Read the root file.' });
  for (const result of fanout.results) {
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.reply, /ROOT_FILE_MARKER/);
    assert.match(result.reply, /index\.html:1:/);
  }
  const custom = await post('/api/fanout', {
    task: 'Read the root file.', agents: [{ name: 'custom', systemPrompt: 'Inspect the files.' }],
  });
  assert.equal(custom.results[0].ok, true);
  assert.match(custom.results[0].reply, /ROOT_FILE_MARKER/);
  const misplaced = await post('/api/chat', { message: 'Try saving a root task' });
  assert.match(misplaced.reply, /Task files belong under planning/);
  await assert.rejects(fs.access(path.join(root, '06-task.md')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(root, 'planning/notes.md'), 'utf8'), 'Planning notes.');
  await fs.writeFile(path.join(root, 'blocked'), 'keep me');
  const folders = await post('/api/chat', { message: 'Create folder deliverables' });
  assert.match(folders.reply, /Created folder src\//);
  assert.match(folders.reply, /blocked already exists as a file/);
  assert.ok((await fs.stat(path.join(root, 'src'))).isDirectory());
  assert.equal(await fs.readFile(path.join(root, 'blocked'), 'utf8'), 'keep me');
  const stream = await fetch(`http://127.0.0.1:${port}/api/chat/stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Review index.html.', sessionId: 'stream-test' }),
  });
  assert.equal(stream.status, 200);
  const events = (await stream.text()).trim().split('\n').map(JSON.parse);
  assert.ok(events.some((event) => event.type === 'status' && event.detail?.startsWith('Generating response')));
  assert.match(events.find((event) => event.type === 'reply').reply, /ROOT_FILE_MARKER/);
  const nestedStream = await fetch(`http://127.0.0.1:${port}/api/chat/stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Collaborate on the visual style.' }),
  });
  const nestedEvents = (await nestedStream.text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(nestedEvents.filter((event) => event.type === 'agent').map(({ agent, phase }) => [agent, phase]),
    [['developer', 'start'], ['designer', 'start'], ['designer', 'end'], ['developer', 'end']]);
  const beforeFailure = requests.length;
  const failedStream = await fetch(`http://127.0.0.1:${port}/api/chat/stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Breakdown failure', sessionId: 'breakdown-failure' }),
  });
  const failedEvents = (await failedStream.text()).trim().split('\n').map(JSON.parse);
  assert.match(failedEvents.find((event) => event.type === 'reply').reply, /Ticket breakdown for plan step 1 failed after agent-assisted recovery/);
  assert.match(failedEvents.find((event) => event.type === 'reply').reply, /npm may only be run/);
  assert.ok(failedEvents.some((event) => event.detail?.includes('needs correction')));
  assert.ok(failedEvents.some((event) => event.progress && event.detail?.includes('Breaking down plan step 1')));
  const breakdownStarts = failedEvents.filter((event) => event.type === 'status' && !event.progress &&
    event.detail?.startsWith('Breaking down plan step 1:'));
  assert.equal(breakdownStarts.length, 2, 'each breakdown attempt must announce its start exactly once');
  assert.notEqual(breakdownStarts[0].detail, breakdownStarts[1].detail);
  assert.equal(requests.slice(beforeFailure).filter((body) => body.messages.some((entry) =>
    entry.role === 'user' && JSON.stringify(entry.content).includes('ATOMIC TICKETING'))).length, 4);
  for (const body of requests.slice(beforeFailure).filter((body) => body.messages.some((entry) =>
    entry.role === 'user' && /ATOMIC TICKETING|BREAKDOWN RECOVERY/.test(JSON.stringify(entry.content))))) {
    assert.deepEqual(body.tools ?? [], [], 'ticketing and local breakdown advice must not expose tools');
  }
  assert.ok(failedEvents.some((event) => event.type === 'agent' && event.agent === 'scrum-master' && event.phase === 'start'));
  assert.equal(requests.slice(beforeFailure).filter((body) => body.tools?.some((entry) =>
    entry.function.name === 'qa-reviewer')).length, 1, 'router must stop instead of trying another agent');
  await assert.rejects(fs.access(path.join(root, 'planning/atomic')), { code: 'ENOENT' });
  const beforeRetry = requests.length;
  const retry = await post('/api/chat', { message: 'proceed', sessionId: 'breakdown-failure' });
  assert.match(retry.reply, /Ticket breakdown for plan step 1 failed after agent-assisted recovery/);
  assert.equal(requests.slice(beforeRetry).filter((body) => body.messages.some((entry) =>
    entry.role === 'user' && JSON.stringify(entry.content).includes('ATOMIC TICKETING'))).length, 4,
  'an explicit new request can retry without resetting the per-request bound');
  await fs.rename(path.join(root, 'planning/breakdown-checkpoint.json'), path.join(root, 'failed-breakdown.json'));
  await fs.writeFile(path.join(root, 'planning/plan.md'), '# Plan: Smoke\nGoal: Atomic server smoke.\n## Steps\n1. [ ] [Style](01-style.md)\n');
  await fs.writeFile(path.join(root, 'planning/01-style.md'), stepText.replace('Review: none', 'Review: design'));
  const atomicRun = await post('/api/chat', { message: 'proceed', sessionId: 'atomic-smoke' });
  assert.match(atomicRun.reply, /All 1 remaining step/);
  assert.match(await fs.readFile(path.join(root, 'planning/01-style.md'), 'utf8'), /Status: done/);
  const atomicBoard = await (await fetch(`http://127.0.0.1:${port}/api/tickets`)).json();
  assert.equal(atomicBoard.tickets[0].status, 'done');
  assert.equal(atomicBoard.tickets[0].title, 'Choose style');
  await fs.rm(path.join(root, 'planning/atomic'), { recursive: true, force: true });
  await fs.writeFile(path.join(root, 'planning/plan.md'), '# Plan: Writer\nGoal: Writer document smoke.\n## Steps\n1. [ ] [Write design](01-style.md)\n');
  await fs.writeFile(path.join(root, 'planning/01-style.md'),
    '# Step 1: Write design\nAgent: writer\nReview: qa\nFiles: game-design.md\nStatus: pending\nDone when: Design is saved.\n## Context\nWriter document smoke.\n');
  const writerRun = await post('/api/chat', { message: 'proceed', sessionId: 'writer-smoke' });
  assert.match(writerRun.reply, /All 1 remaining step/);
  assert.equal(await fs.readFile(path.join(root, 'game-design.md'), 'utf8'), 'A complete game design.');
  const writerTicket = await fs.readFile(path.join(root, 'planning/atomic/tickets/TASK-1.md'), 'utf8');
  assert.match(writerTicket, /Status: done/);
  assert.doesNotMatch(writerTicket, /FORGED_STATUS/);
  await fs.rm(path.join(root, 'planning/atomic'), { recursive: true, force: true });
  await fs.mkdir(path.join(root, 'planning/tickets'));
  await fs.writeFile(path.join(root, 'planning/tickets/TASK-1.md'),
    '# TASK-1: Review style\nStatus: pending\nAssigned: designer\nStep: [Review style](../01-style.md)\nBlocked by: none\n');
  const planned = await post('/api/chat', { message: 'Plan the style' });
  assert.match(planned.reply, /planning\/tickets\/TASK-1.md/);
  assert.match(await fs.readFile(path.join(root, 'planning/tickets/TASK-1.md'), 'utf8'), /Assigned: designer/);
  const beforeTechnical = requests.length;
  const technicalResponse = await post('/api/chat', {
    message: 'Have the tech lead look over the plan and make any needed adjustments', sessionId: 'technical',
  });
  assert.match(technicalResponse.reply, /OK:/);
  assert.match(await fs.readFile(path.join(root, 'planning/01-style.md'), 'utf8'), /accessible contrast/);
  assert.ok(!requests.slice(beforeTechnical).some((body) => body.tools.some((entry) => entry.function.name === 'designer')));
  const technicalStream = await fetch(`http://127.0.0.1:${port}/api/chat/stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Have the tech lead review and adjust the plan', sessionId: 'technical-stream' }),
  });
  const technicalEvents = (await technicalStream.text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(technicalEvents.filter((event) => event.type === 'agent').map(({ agent, phase }) => [agent, phase]),
    [['tech-lead', 'start'], ['tech-lead', 'end']]);
  assert.match(technicalEvents.find((event) => event.type === 'reply').reply, /OK:/);
  const scrum = await post('/api/chat', {
    message: 'Ask the scrum master to translate the plan into tickets', sessionId: 'technical',
  });
  assert.match(scrum.reply, /planning\/tickets\/TASK-1.md/);
  await post('/api/chat', { message: 'Summarize the guidance', sessionId: 'technical' });
  const continued = requests.at(-1);
  assert.ok(continued.messages.some((entry) => entry.role === 'tool' && entry.content.includes('Saved task tickets:')));
  const completedStep = await fs.readFile(path.join(root, 'planning/01-style.md'), 'utf8');
  await fs.writeFile(path.join(root, 'planning/01-style.md'), completedStep.replace('Status: pending', 'Status: done'));
  const beforeProceed = requests.length;
  assert.match((await post('/api/chat', { message: 'proceed', sessionId: 'technical' })).reply, /Every step.*already done/);
  assert.equal(requests.length, beforeProceed, 'proceed must invoke the runner directly, without a model-routed developer call');
  await fs.writeFile(path.join(root, 'planning/plan.md'), '# Plan: Asset creation\nGoal: Create image assets.\n## Steps\n1. [ ] [Create image assets](01-assets.md)\n');
  await fs.writeFile(path.join(root, 'planning/01-assets.md'),
    '# Step 1: Create image assets\nAgent: developer\nReview: qa\nFiles: assets/tile.png, assets/tile.svg\nStatus: pending\nDone when: Original tile assets decode at 16 by 16 pixels.\n## Context\nCreate image assets using the designer.\n');
  const assetRun = await post('/api/chat', { message: 'proceed', sessionId: 'asset-run' });
  assert.match(assetRun.reply, /All 1 remaining step/);
  const assetStep = await fs.readFile(path.join(root, 'planning/01-assets.md'), 'utf8');
  assert.match(assetStep, /Status: done/);
  assert.match(assetStep, /Files saved: assets\/tile\.png, assets\/tile\.svg/);
  assert.match(assetStep, /### Design: GOOD/);
  assert.match(await fs.readFile(path.join(root, 'planning/tickets/TASK-1.md'), 'utf8'), /Status: done/);
  await fs.writeFile(path.join(root, 'planning/plan.md'), '# Plan: Protect runner state\nGoal: Protect runner state.\n## Steps\n1. [ ] [Save decision](02-decision.md)\n');
  await fs.writeFile(path.join(root, 'planning/02-decision.md'),
    '# Step 2: Save decision\nAgent: developer\nType: decision\nReview: qa\nFiles: decision.md\nStatus: pending\nDone when: The browser framework rationale is saved.\n## Context\nProtect runner state while saving a browser framework decision.\n');
  const protectedRun = await post('/api/chat', { message: 'proceed', sessionId: 'protected-run' });
  assert.match(protectedRun.reply, /All 1 remaining step/);
  assert.equal(await fs.readFile(path.join(root, 'decision.md'), 'utf8'), 'Use plain JavaScript for the browser.');
  const protectedTicket = await fs.readFile(path.join(root, 'planning/tickets/TASK-2.md'), 'utf8');
  assert.match(protectedTicket, /Status: done/);
  assert.doesNotMatch(protectedTicket, /FORGED_STATUS/);
  await fs.writeFile(path.join(root, 'planning/plan.md'), '# Plan: Recover local setup\nGoal: Recover local setup.\n## Steps\n1. [ ] [Write setup](03-setup.md)\n');
  await fs.writeFile(path.join(root, 'planning/03-setup.md'),
    '# Step 3: Write setup\nAgent: developer\nReview: qa\nFiles: none\nStatus: pending\nDone when: Three setup documents are saved.\n## Context\nRecover local setup by saving setup/first.md, setup/second.md and setup/third.md.\n');
  const recoveredRun = await post('/api/chat', { message: 'proceed', sessionId: 'write-limit-run' });
  assert.match(recoveredRun.reply, /All 1 remaining step/);
  assert.equal(await fs.readFile(path.join(root, 'setup/first.md'), 'utf8'), 'Initial setup instructions.');
  assert.equal(await fs.readFile(path.join(root, 'setup/third.md'), 'utf8'), 'Final setup instructions.');
  assert.match(await fs.readFile(path.join(root, 'planning/03-setup.md'), 'utf8'), /Status: done/);
  const holding = post('/api/chat', { message: 'Hold request', sessionId: 'busy-test' });
  await started;
  try {
    const overlapping = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Another request', sessionId: 'busy-test' }),
    });
    assert.equal(overlapping.status, 409);
    assert.match((await overlapping.json()).error, /already has an active request/);
    const picker = await fetch(`http://127.0.0.1:${port}/api/workdir/pick`, { method: 'POST' });
    assert.equal(picker.status, 409);
    assert.equal((await clearWorkspace(await fs.realpath(root))).status, 409);
  } finally {
    release();
  }
  await holding;
  assert.ok(requests.some((body) => body.tools?.some((entry) => entry.function.name === 'write_test_file')));
  for (const body of requests) {
    assert.equal(body.max_completion_tokens, 2048);
    const names = (body.tools ?? []).map((entry) => entry.function.name);
    assert.equal(names.length, new Set(names).size);
    if (body.messages.some((entry) => entry.role === 'user' && /ATOMIC TICKETING|BREAKDOWN RECOVERY/.test(JSON.stringify(entry.content)))) {
      assert.deepEqual(names, []);
    } else {
      for (const name of ['get_working_directory', 'list_files', 'read_file', 'search_files']) assert.ok(names.includes(name), name);
    }
    assert.ok(body.messages.some((entry) => entry.role === 'system' && entry.content.includes('selected working folder')));
  }
  const traceFiles = (await fs.readdir(logDir)).filter((name) => name.endsWith('.jsonl'));
  assert.equal(traceFiles.length, 1);
  const session = JSON.parse(await fs.readFile(path.join(logDir, 'session.json'), 'utf8'));
  assert.deepEqual(Object.keys(session), traceFiles);
  assert.equal(session[traceFiles[0]].workDir, root);
  assert.ok(session[traceFiles[0]].agents?.developer?.systemPrompt);
  const records = (await fs.readFile(path.join(logDir, traceFiles[0]), 'utf8')).trim().split('\n').map(JSON.parse);
  const pollRecords = records.filter((record) => record.route === '/api/plan');
  assert.equal(pollRecords.length, 1);
  assert.equal(pollRecords[0].message, 'request finished');
  assert.equal(pollRecords[0].details.status, 400);
  assert.equal(pollRecords[0].level, 'error');
  assert.ok(records.some((record) => record.scope === 'qa-reviewer' && record.message === 'invocation start'));
  assert.ok(records.some((record) => record.details.toolName === 'read_file' && record.details.result));
  assert.ok(records.some((record) => record.scope === 'http' && record.details.status === 200 && record.requestId));
  assert.ok(records.some((record) => record.scope === 'qa-reviewer' && record.sessionId === chat.sessionId && record.requestId));
  assert.ok(records.some((record) => record.scope === 'http' && record.details.status === 409));
  assert.ok(records.some((record) => record.scope === 'developer'
    && record.details.toolName === 'designer' && record.details.result && record.sessionId === collaboration.sessionId));
  assert.ok(records.some((record) => record.scope === 'plan' && record.message === 'execution'
    && record.sessionId === 'asset-run' && record.details.files.includes('assets/tile.png')));
  assert.ok(records.some((record) => record.scope === 'design-qa' && record.details.toolName === 'validate_assets'
    && record.sessionId === 'asset-run'));
  assert.ok(records.some((record) => record.sessionId === 'protected-run'
    && record.message.includes('Could not write planning/tickets/TASK-2.md')
    && record.message.includes('protected by this invocation policy')));
  const setupExecutions = records.filter((record) => record.sessionId === 'write-limit-run'
    && record.scope === 'plan' && record.message === 'execution');
  assert.equal(setupExecutions.length, 2);
  assert.equal(setupExecutions[0].details.writeLimitExceeded, true);
  assert.equal(setupExecutions[1].details.writeLimitExceeded, false);
  const setupReview = records.find((record) => record.sessionId === 'write-limit-run'
    && record.scope === 'qa-reviewer' && record.message === 'step invocation');
  assert.ok(setupReview);
  assert.ok(setupReview.at >= setupExecutions[1].at);
  const developerConfig = records.find((record) => record.scope === 'developer' && record.message === 'agent configured');
  assert.ok(developerConfig.details.tools.includes('designer'));
  assert.ok(developerConfig.details.tools.includes('web_search_agent'));
  assert.ok(!developerConfig.details.tools.includes('qa-reviewer'));
  assert.ok(!developerConfig.details.tools.includes('write_test_file'));
  const qaConfig = records.find((record) => record.scope === 'qa-reviewer' && record.message === 'agent configured');
  assert.ok(!qaConfig.details.tools.includes('write_file'));

  const historyUrl = `http://127.0.0.1:${port}/api/chat/history`;
  const getHistory = async (suffix = '') => {
    const response = await fetch(historyUrl + suffix);
    assert.equal(response.status, 200);
    return response.json();
  };
  const emptyHistory = await getHistory();
  const { workDir } = emptyHistory;
  const send = async (body) => fetch(historyUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = 'Review the workspace file';
  const message = `Private attachment context\n\n${text}`;
  assert.equal((await send({ workDir: '/different-workspace', id: null, text, message })).status, 409);
  const accepted = await send({ workDir, id: null, text, message });
  assert.equal(accepted.status, 202);
  let saved = await accepted.json();
  const { id } = saved;
  assert.deepEqual(saved.turns.map((turn) => [turn.text, turn.result]), [[text, null]]);
  async function waitForReply(snapshot) {
    for (let attempt = 0; attempt < 50 && !snapshot.turns.at(-1).result; attempt++) {
      await delay(20);
      snapshot = await getHistory();
    }
    return snapshot;
  }
  saved = await waitForReply(saved);
  assert.match(saved.turns[0].result?.reply ?? '', /ROOT_FILE_MARKER/);
  assert.ok(saved.turns[0].events.some((event) => event.type === 'agent' && event.agent === 'qa-reviewer'));
  assert.doesNotMatch(JSON.stringify(saved), /Private attachment context/);

  await stopHarness(child);
  const restarted = startHarness();
  t.after(() => stopHarness(restarted));
  await waitForHarness(restarted);
  assert.deepEqual(await getHistory(), saved);
  const requestIndex = requests.length;
  const followup = await send({ workDir, id, text: 'What did you find?', message: 'What did you find?' });
  assert.equal(followup.status, 202);
  saved = await waitForReply(await followup.json());
  assert.match(saved.turns[1].result?.reply ?? '', /ROOT_FILE_MARKER/);
  assert.ok(requests.at(requestIndex).messages.some((entry) => entry.role === 'assistant'
    && JSON.stringify(entry.content).includes('ROOT_FILE_MARKER')));

  await post('/api/chat/history/new', { workDir, id });
  assert.deepEqual((await getHistory()).turns, []);
  const archived = await getHistory(`?${new URLSearchParams({ workDir, id })}`);
  assert.deepEqual(archived.turns, saved.turns);
  assert.equal((await send({ workDir, id, text, message })).status, 409);

  const outside = path.join(base, 'outside.txt');
  await fs.writeFile(outside, 'outside workspace');
  await fs.symlink(outside, path.join(root, 'outside-link'));
  await fs.writeFile(path.join(root, '.hidden'), 'hidden file');
  assert.equal((await clearWorkspace(base)).status, 409);
  assert.equal(await fs.readFile(path.join(root, 'index.html'), 'utf8'), 'ROOT_FILE_MARKER\n');
  await fs.mkdir(path.join(root, '.git'));
  assert.equal((await clearWorkspace(workDir)).status, 403);
  await fs.rmdir(path.join(root, '.git'));

  const clear = await clearWorkspace(workDir);
  assert.equal(clear.status, 200);
  const { moved, archive } = await clear.json();
  assert.equal(path.dirname(archive), path.join(await fs.realpath(base), '.local-agent-workspace-trash'));
  assert.equal((await fs.readdir(archive)).length, moved);
  assert.equal(await fs.readFile(path.join(archive, 'index.html'), 'utf8'), 'ROOT_FILE_MARKER\n');
  assert.equal(await fs.readFile(path.join(archive, '.hidden'), 'utf8'), 'hidden file');
  assert.ok((await fs.stat(path.join(archive, 'planning'))).isDirectory());
  assert.equal(await fs.readlink(path.join(archive, 'outside-link')), outside);
  assert.equal(await fs.readFile(outside, 'utf8'), 'outside workspace');
  const clearedWorkspace = await fetch(`http://127.0.0.1:${port}/api/workspace`);
  assert.equal(clearedWorkspace.status, 200);
  assert.deepEqual((await clearedWorkspace.json()).entries, []);
  assert.deepEqual((await getHistory(`?${new URLSearchParams({ workDir, id })}`)).turns, saved.turns);
  assert.deepEqual(await (await clearWorkspace(workDir)).json(), { moved: 0 });
});
