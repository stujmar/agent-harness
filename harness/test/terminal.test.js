import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { describeRun, normalizeTicketVerify, parseCommand, runCommand, sameCommand } from '../terminal.js';

test('parseCommand accepts the test runners and splits quoted arguments', () => {
  assert.deepEqual(parseCommand('node --test').argv, ['node', '--test']);
  assert.deepEqual(parseCommand("node --test 'my tests/a.test.mjs'").argv, ['node', '--test', 'my tests/a.test.mjs']);
  assert.deepEqual(parseCommand('npm test').argv, ['npm', 'test']);
  assert.deepEqual(parseCommand('npm list three').argv, ['npm', 'list', 'three']);
  assert.deepEqual(parseCommand('npm ls --depth=0 --json @scope/package').argv, ['npm', 'ls', '--depth=0', '--json', '@scope/package']);
  assert.deepEqual(parseCommand('pytest -q').argv, ['pytest', '-q']);
});

test('parseCommand refuses other programs, shell syntax and package-manager escapes', () => {
  assert.match(parseCommand('rm -rf .').error, /"rm" is not allowed/);
  assert.match(parseCommand('node --test && curl x').error, /"curl" is not allowed/);
  assert.match(parseCommand('node a.js > out.txt').error, /Shell syntax/);
  assert.match(parseCommand('npm exec cowsay').error, /npm may only be run with/);
  assert.match(parseCommand('pnpm dlx cowsay').error, /pnpm may only be run with/);
  assert.match(parseCommand('npm --prefix /tmp test').error, /npm may only be run with/);
  assert.match(parseCommand('npm list --global').error, /does not allow option/);
  assert.match(parseCommand('npm ls -g').error, /does not allow option/);
  assert.match(parseCommand('npm ls --prefix /tmp').error, /does not allow option/);
  assert.match(parseCommand('npm ls --depth nope').error, /does not allow option/);
  assert.match(parseCommand("node 'a.js").error, /quote/);
  assert.match(parseCommand('   ').error, /empty/);
  assert.match(parseCommand('constructor').error, /not allowed/);
});

test('quoted program arguments accept punctuation literally without shell expansion', () => {
  const script = "console.log('$HOME; | & < > ` () {} \\\\')";
  assert.deepEqual(parseCommand(`node -e "${script}"`).argv, ['node', '-e', script.replace('\\\\', '\\')]);
  assert.deepEqual(parseCommand(`node -p '""'`).argv, ['node', '-p', '""']);
  assert.deepEqual(parseCommand('node -e "console.log(1)" && npm test').commands, [
    ['node', '-e', 'console.log(1)'], ['npm', 'test'],
  ]);
  assert.deepEqual(parseCommand('node -p "\'one && two\'"').argv, ['node', '-p', "'one && two'"]);
  assert.match(parseCommand('node -e "console.log(1)"\nnpm test').error, /one line/);
  assert.match(parseCommand('node -e "line\nbreak"').error, /one line/);
  assert.match(parseCommand('node -e "console.log(1)" > output.txt').error, /Shell syntax/);
  assert.match(parseCommand('node -e $(echo hi)').error, /Shell syntax/);
});

test('sequences validate every command and reject empty commands and other shell operators', () => {
  assert.deepEqual(parseCommand('node --version&&npm ls three').commands, [['node', '--version'], ['npm', 'ls', 'three']]);
  assert.match(parseCommand('node --version && npm exec example').error, /npm may only/);
  assert.match(parseCommand('npm exec example && node --version').error, /npm may only/);
  assert.match(parseCommand('node --version && npm ls --global').error, /does not allow option/);
  for (const command of ['&& node --version', 'node --version &&', 'node --version && && npm test']) {
    assert.match(parseCommand(command).error, /Each side of &&/);
  }
  for (const command of ['node --version; npm test', 'node --version || npm test', 'node --version | npm test', 'node --version & npm test']) {
    assert.match(parseCommand(command).error, /Shell syntax/);
  }
});

test('inline node verification checks every required path and fails for a missing file', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'terminal-file-check-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'index.html'), '<html></html>');
  await fs.writeFile(path.join(dir, 'my style.css'), 'body {}');
  const command = 'node -e "for (const p of process.argv.slice(1)) require(\'node:fs\').accessSync(p)" index.html "my style.css" script.js';
  const parsed = parseCommand(command);
  assert.equal(parsed.error, undefined);
  const missing = await runCommand({ argv: parsed.argv, cwd: dir });
  assert.notEqual(missing.exitCode, 0);
  assert.match(missing.output, /ENOENT.*script\.js/);
  await fs.writeFile(path.join(dir, 'script.js'), 'const application = true;');
  const complete = await runCommand({ argv: parsed.argv, cwd: dir });
  assert.equal(complete.exitCode, 0, complete.output);
});

test('ticket path-list repair retains every literal argument and never broadens command parsing', async (t) => {
  const command = String.raw`node -e "for (const p of [\".", \"my file.md\", \"src\"] ) require('node:fs').accessSync(p)"`;
  assert.notEqual(normalizeTicketVerify(command), command);
  const parsed = parseCommand(normalizeTicketVerify(command));
  assert.deepEqual(parsed.argv.slice(3), ['.', 'my file.md', 'src']);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quoted-path-check-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'my file.md'), '');
  assert.notEqual((await runCommand({ ...parsed, cwd: dir })).exitCode, 0);
  await fs.mkdir(path.join(dir, 'src'));
  assert.equal((await runCommand({ ...parsed, cwd: dir })).exitCode, 0);
  for (const other of [command + ' | cat', command.replace('src', '../src'), command.replace('src', 'src; pwd'),
    command.replace('accessSync(p)', 'unlinkSync(p)'), command.replace('my file.md', 'a,b')]) {
    assert.equal(normalizeTicketVerify(other), other);
  }
});

test('ticket repair handles overescaped single-path checks even when the tokenizer accepts them', () => {
  const command = String.raw`node -e "require(\'node:fs\').accessSync(\'package.json\')"`;
  assert.ok(parseCommand(command).argv);
  const parsed = parseCommand(normalizeTicketVerify(command));
  assert.deepEqual(parsed.argv, ['node', '-e',
    "for (const p of process.argv.slice(1)) require('node:fs').accessSync(p)", 'package.json']);
  for (const suffix of [' && npm exec example', ' && npm ls three | cat', ' &&', ' > out.txt']) {
    const invalid = command + suffix;
    assert.equal(normalizeTicketVerify(invalid), invalid);
    assert.ok(parseCommand(invalid).error);
  }
});

test('bash-style commands are converted into runnable checks with the same meaning', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'terminal-convert-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'src'));
  await fs.writeFile(path.join(dir, 'a.md'), '');
  // A generated verification from a real failed breakdown: \" escapes inside double quotes, well over 300 characters.
  const paths = ['design/wireframes/data-input-wireframe.png', 'design/components/data-input-components.json',
    'design/components/visualization-preview-components.json', 'src/styles/responsive-layout.css',
    'src/components/DataInputForm.jsx', 'src/components/VisualizationPreview.jsx'];
  const generated = `node -e "for (const p of [${paths.map((p) => `\\"${p}\\"`).join(', ')}]) require('node:fs').accessSync(p)"`;
  const runs = async (command) => (await runCommand({ ...parseCommand(command), cwd: dir })).exitCode;
  assert.ok(generated.length > 300);
  assert.equal(parseCommand(generated).error, undefined);
  assert.notEqual(await runs(generated), 0);
  for (const file of paths) {
    await fs.mkdir(path.join(dir, path.dirname(file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), '');
  }
  assert.equal(await runs(generated), 0);
  for (const [command, passes] of [
    ['test -f a.md', true], ['test -f missing.md', false], ['[ -d src ]', true], ['[ -d a.md ]', false],
    ['ls a.md src', true], ['$ test -e a.md && npm ls', true], ['`test -e a.md`', true],
  ]) {
    assert.equal(parseCommand(command).error, undefined, command);
    assert.notEqual(normalizeTicketVerify(command), command);
    if (!command.includes('npm')) assert.equal((await runs(command)) === 0, passes, command);
  }
  assert.ok(sameCommand('test -f a.md', normalizeTicketVerify('test -f a.md')));
  // ls is converted to a listing, not just an existence check: its output matches the real ls.
  const listed = await runCommand({ ...parseCommand('ls a.md src'), cwd: dir });
  assert.equal(listed.output.trim(), execFileSync('ls', ['a.md', 'src'], { cwd: dir, encoding: 'utf8' }).trim());
  assert.notEqual((await runCommand({ ...parseCommand('ls a.md missing'), cwd: dir })).exitCode, 0);
  for (const unsafe of ['test -f ../secret', 'ls -la src', 'test -f a.md | cat', 'test -f a.md; rm -rf .', 'cat a.md']) {
    assert.equal(normalizeTicketVerify(unsafe), unsafe);
    assert.ok(parseCommand(unsafe).error, unsafe);
  }
  assert.equal(normalizeTicketVerify('npm test'), 'npm test');
  assert.match(parseCommand(`node -e "${'x'.repeat(1001)}"`).error, /longer than 1000/);
});

test('file and dependency checks execute sequentially without installing dependencies', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'terminal-npm-list-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: { three: '1.0.0' } }));
  await fs.writeFile(path.join(dir, '.gitignore'), 'node_modules/\n');
  const generated = String.raw`node -e "for (const p of [\'package.json\', \'.gitignore\', \"README.md\"]) require(\'node:fs\').accessSync(p)" && npm ls three`;
  assert.notEqual(normalizeTicketVerify(generated), generated);
  const command = normalizeTicketVerify(generated);
  const missingPath = await runCommand({ ...parseCommand(command), cwd: dir });
  assert.notEqual(missingPath.exitCode, 0);
  assert.match(missingPath.output, /ENOENT.*README\.md/);
  assert.equal(missingPath.runs.length, 1);
  await fs.writeFile(path.join(dir, 'README.md'), '# Fixture\n');
  const missing = await runCommand({ ...parseCommand(command), cwd: dir });
  assert.notEqual(missing.exitCode, 0);
  assert.equal(missing.runs.length, 2);
  await fs.mkdir(path.join(dir, 'node_modules/three'), { recursive: true });
  await fs.writeFile(path.join(dir, 'node_modules/three/package.json'), JSON.stringify({ name: 'three', version: '1.0.0' }));
  const installed = await runCommand({ ...parseCommand(command), cwd: dir });
  assert.equal(installed.exitCode, 0);
  assert.match(installed.output, /three@1\.0\.0/);
});

test('sequences stop at the first failure and never expand quoted shell text', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'terminal-sequence-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const command = 'node -e "console.log(\'$HOME && literal\')" && node -e "process.exit(7)" && node -e "require(\'node:fs\').writeFileSync(\'unexpected.txt\', \'bad\')"';
  const result = await runCommand({ ...parseCommand(command), cwd: dir });
  assert.equal(result.exitCode, 7);
  assert.equal(result.timedOut, false);
  assert.match(result.output, /\n\$HOME && literal\n/);
  assert.match(result.output, /Command 2\/3/);
  assert.doesNotMatch(result.output, /Command 3\/3/);
  await assert.rejects(fs.access(path.join(dir, 'unexpected.txt')), { code: 'ENOENT' });
});

test('sequences share one timeout instead of giving each command a fresh budget', async () => {
  const command = 'node -e "setTimeout(() => console.log(\'first-finished\'), 200)" && node -e "setTimeout(() => console.log(\'second-finished\'), 200)"';
  const result = await runCommand({ ...parseCommand(command), cwd: os.tmpdir(), timeoutMs: 350 });
  assert.equal(result.timedOut, true);
  assert.match(result.output, /\nfirst-finished\n/);
  assert.doesNotMatch(result.output, /\nsecond-finished\n/);
});

test('a later startup failure reports the command and retains earlier output', async () => {
  await assert.rejects(runCommand({
    commands: [[process.execPath, '-e', "console.log('earlier-check-passed')"], ['missing-sequence-test-program']],
    cwd: os.tmpdir(),
  }), /Could not start command 2\/2: missing-sequence-test-program is not installed[\s\S]*earlier-check-passed/);
});

test('runCommand reports the exit code and output of a real node --test run, passing and failing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'terminal-'));
  try {
    await fs.mkdir(path.join(dir, 'tests'));
    await fs.writeFile(path.join(dir, 'add.js'), 'export const add = (a, b) => a + b;\n');
    const spec = (expected) => `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { add } from '../add.js';
test('adds', () => assert.equal(add(1, 2), ${expected}));
`;
    const testFile = path.join(dir, 'tests', 'add.test.mjs');

    await fs.writeFile(testFile, spec(3));
    const pass = await runCommand({ argv: ['node', '--test'], cwd: dir });
    assert.equal(pass.exitCode, 0);
    assert.match(pass.output, /pass 1/);
    assert.match(describeRun('node --test', '.', pass), /^\$ node --test\nexit code 0 \(succeeded\)/);

    await fs.writeFile(testFile, spec(4));
    const fail = await runCommand({ argv: ['node', '--test'], cwd: dir });
    assert.equal(fail.exitCode, 1);
    assert.match(fail.output, /fail 1/);
    assert.match(describeRun('node --test', '.', fail), /exit code 1 \(failed\)/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('runCommand stops a program that runs too long', async () => {
  const run = await runCommand({ argv: ['node', '-e', 'setInterval(() => {}, 1000)'], cwd: os.tmpdir(), timeoutMs: 300 });
  assert.equal(run.timedOut, true);
  assert.match(describeRun('node -e ...', '.', run), /timed out/);
});

test('runCommand keeps the start and end of very long output', async () => {
  const argv = ['node', '-e', "console.log('START' + 'x'.repeat(20000) + 'END')"];
  const run = await runCommand({
    argv,
    cwd: os.tmpdir(),
  });
  assert.match(run.output, /^START/);
  assert.match(run.output.trim(), /END$/);
  assert.match(run.output, /characters left out/);
  assert.ok(run.output.length < 7000);
  const sequence = await runCommand({
    commands: [argv, ['node', '-e', "console.log('y'.repeat(20000) + 'FINAL')"]],
    cwd: os.tmpdir(),
  });
  assert.equal(sequence.exitCode, 0);
  assert.match(sequence.output, /START/);
  assert.match(sequence.output.trim(), /FINAL$/);
  assert.match(sequence.output, /characters left out/);
  assert.ok(sequence.output.length < 6100);
});
