// The terminal the QA reviewer and the developer use to run tests. Programs are started
// directly (no shell, pipes, redirects or expansion), only from a short list, in a folder
// the caller has already checked is inside the working folder, with a timeout and capped output.
//
// This is a guard against mistakes, not a sandbox: a program it starts (node, python, a test
// runner, an npm script) runs with your permissions and can do anything your user can.

import { spawn } from 'node:child_process';

// Program -> the sub-commands it may be given (the first argument), or null for any arguments.
// Package managers are limited so that "npm exec" / "pnpm dlx" cannot download and run a package,
// and a leading flag such as "--prefix" cannot point them at another folder.
const PROGRAMS = {
  node: null,
  python: null,
  python3: null,
  pytest: null,
  npm: new Set(['test', 't', 'run', 'run-script', 'install', 'i', 'ci', 'list', 'ls', 'webpack']),
  pnpm: new Set(['test', 't', 'run', 'install', 'i', 'add', 'webpack']),
  go: new Set(['test', 'vet', 'build']),
};

export const DEFAULT_TIMEOUT_SECONDS = 240;
export const MAX_TIMEOUT_SECONDS = 600;
// One limit shared by plan validation, ticket Verify lines and the run_command tool, so a command
// that validates can always be run.
export const MAX_COMMAND_CHARS = 1000;

const CHECK_PATHS_JS = "for (const p of process.argv.slice(1)) require('node:fs').accessSync(p)";
const CHECK_DIRS_JS = "for (const p of process.argv.slice(1)) if (!require('node:fs').statSync(p).isDirectory()) throw new Error(p + ' is not a folder')";
const CHECK_PATHS = `node -e "${CHECK_PATHS_JS}"`;
// Plain `ls a b` without a shell: files first, then each folder's visible entries (with "name:"
// headers when several paths are given); a missing path is reported and the exit status is 2.
const LIST_PATHS_JS = [
  "const fs = require('node:fs'); const args = process.argv.slice(1); const files = []; const dirs = [];",
  "for (const p of args) { try { (fs.statSync(p).isDirectory() ? dirs : files).push(p); } catch { console.error('ls: ' + p + ': No such file or directory'); process.exitCode = 2; } }",
  "files.sort(); dirs.sort(); if (files.length) console.log(files.join('\\n'));",
  "dirs.forEach((d, i) => { if (args.length > 1) console.log((files.length || i ? '\\n' : '') + d + ':');",
  "const names = fs.readdirSync(d).filter((n) => !n.startsWith('.')).sort(); if (names.length) console.log(names.join('\\n')); });",
].join(' ');
export const COMMAND_HELP =
  `Allowed programs: ${Object.entries(PROGRAMS).map(([name, subs]) => (subs ? `${name} (${[...subs].join(', ')})` : name)).join('; ')}. ` +
  'Use one line. Separate commands with && to run them in order, stopping at the first failure. Every command must use an allowed program and subcommand. ' +
  'Commands run directly without a shell: no pipes, redirects, other shell operators or expansion. The whole sequence shares one timeout. ' +
  'Quote arguments containing spaces or punctuation the way a POSIX shell does: single quotes are fully literal; inside double quotes \\" and \\\\ are escapes. Nothing is expanded. ' +
  `For file/directory existence checks, copy this template and change only the path arguments: ${CHECK_PATHS} index.html style.css script.js. ` +
  'Do not put paths inside the JavaScript or put backslashes before its single quotes. ' +
  'Node\'s built-in runner needs no install: "node --test" ' +
  'runs every *.test.js / *.test.mjs file below the folder. Use it for actual tests, not to check that HTML, CSS or other application files exist.';

// --- Command conversion -------------------------------------------------------------------
// Models write commands for bash. Rather than reject every near miss, a few common shapes are
// rewritten into an allowed command with the same meaning. Only exact, meaning-preserving
// rewrites are made: arbitrary JavaScript is never reinterpreted and shell operators are never
// dropped. A command no rewrite applies to is returned unchanged.

const SAFE_PATH = /^[A-Za-z0-9._][A-Za-z0-9._ /@+-]*$/;
const safePath = (p) => SAFE_PATH.test(p) && !p.split('/').includes('..');

// The path literals inside a generated accessSync check, or null if it is anything else.
function accessSyncPaths(code) {
  const text = code.trim().replace(/;$/, '');
  const loop = /^for \(const p of \[([^\[\]]*)\] *\) require\(\\?'node:fs\\?'\)\.accessSync\(p\)$/.exec(text);
  const single = !loop && /^require\(\\?['"]node:fs\\?['"]\)\.accessSync\(([^()]+)\)$/.exec(text);
  const check = loop || single;
  if (!check) return null;
  const paths = [];
  for (const literal of (loop ? check[1].split(',') : [check[1]]).map((entry) => entry.trim()).filter(Boolean)) {
    const match = /^\\?(["'])(.*?)\\?\1$/.exec(literal);
    if (!match || !safePath(match[2])) return null;
    paths.push(match[2]);
  }
  return paths.length ? paths : null;
}

// One command's argv -> an allowed argv with the same meaning, or null if none applies.
function rewriteArgv(argv) {
  const [program, ...args] = argv;
  if (program === 'node' && ['-e', '--eval'].includes(args[0]) && args.length === 2) {
    const paths = accessSyncPaths(args[1]);
    if (paths) return ['node', '-e', CHECK_PATHS_JS, ...paths];
  }
  // test -f x / [ -d x ]: existence checks from shell scripts.
  const bracket = program === '[' && args.at(-1) === ']';
  if ((program === 'test' || bracket)) {
    const [flag, target, ...rest] = bracket ? args.slice(0, -1) : args;
    if (!rest.length && target && safePath(target)) {
      if (['-e', '-f', '-s'].includes(flag)) return ['node', '-e', CHECK_PATHS_JS, target];
      if (flag === '-d') return ['node', '-e', CHECK_DIRS_JS, target];
    }
  }
  if (program === 'ls' && args.length && args.every(safePath)) return ['node', '-e', LIST_PATHS_JS, ...args];
  return null;
}

const quoteWord = (word) => (/^[A-Za-z0-9._/:=@+,-]+$/.test(word) ? word : `"${word.replace(/["\\$`]/g, '\\$&')}"`);

// Old-style generated checks whose escaping does not even tokenize, e.g. [\".", \"src\"].
function rewriteMalformedCheck(command) {
  const match = /^node -e "(for \(const p of \[[^\[\]]*\] *\) require\(\\?'node:fs\\?'\)\.accessSync\(p\)|require\(\\?'node:fs\\?'\)\.accessSync\([^()]+\))"(\s*&&.*)?$/.exec(command);
  const paths = match && accessSyncPaths(match[1]);
  return paths ? `${CHECK_PATHS} ${paths.map(quoteWord).join(' ')}${match[2] ?? ''}` : null;
}

// Converts a command into the runnable form it means, or returns it unchanged.
export function normalizeCommand(command) {
  if (typeof command !== 'string' || /[\r\n]/.test(command.trim())) return command;
  let text = command.trim();
  const wrapped = /^`([^`]+)`$/.exec(text);
  if (wrapped) text = wrapped[1].trim();
  text = text.replace(/^\$\s+/, '');
  // Leave commands that already run alone; \' inside JavaScript is the one runnable-but-broken case.
  if (!parseStrict(text).error && !text.includes("\\'")) return text === command.trim() ? command : text;
  let rewritten = text !== command;
  const legacy = rewriteMalformedCheck(text);
  if (legacy && !parseStrict(legacy).error) return legacy;
  const parsed = splitWords(text);
  if (!parsed.error) {
    const commands = parsed.commands.map((argv) => {
      const next = argv.length ? rewriteArgv(argv) : null;
      if (next) rewritten = true;
      return next ?? argv;
    });
    if (rewritten) text = commands.map((argv) => argv.map(quoteWord).join(' ')).join(' && ');
  }
  return rewritten && !parseStrict(text).error ? text : command;
}

// Kept for callers that normalise ticket Verify lines.
export const normalizeTicketVerify = normalizeCommand;

// True when two commands run the same thing once converted.
export function sameCommand(a, b) {
  return String(normalizeCommand(a ?? '')).trim() === String(normalizeCommand(b ?? '')).trim();
}

// Outside quotes, reject shell syntax rather than passing it to a program as accidental arguments.
const SHELL_ONLY = /[;|&<>`$(){}\n\r]/;
const SHELL_ERROR = 'Shell syntax is not supported outside quoted arguments, except && between commands. Use one line; no pipes, redirects or expansion.';

// POSIX quoting without expansion: single quotes are literal; in double quotes a backslash
// escapes only " \ $ and `; outside quotes a backslash makes the next character literal.
function splitWords(line) {
  const commands = [];
  const words = [];
  let current = '';
  let started = false;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"' && ch === '\\' && /["\\$`]/.test(line[i + 1] ?? '')) {
      current += line[++i];
    } else if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '\\') {
      if (i + 1 >= line.length || /[\n\r]/.test(line[i + 1])) return { error: SHELL_ERROR };
      current += line[++i];
      started = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === '&' && line[i + 1] === '&') {
      if (started) words.push(current);
      commands.push(words.splice(0));
      current = '';
      started = false;
      i++;
    } else if (SHELL_ONLY.test(ch)) {
      return { error: SHELL_ERROR };
    } else if (/\s/.test(ch)) {
      if (started) words.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote) return { error: 'A quote is not closed.' };
  if (started) words.push(current);
  commands.push(words);
  return { commands };
}

// Returns { argv } or { commands } for supported input, or { error } saying why not. Common
// near-miss shapes are converted first (see normalizeCommand), so the argv may differ from the text.
export function parseCommand(line) {
  return parseStrict(normalizeCommand(line));
}

function parseStrict(line) {
  if (typeof line !== 'string') return { error: 'The command is empty.' };
  if (/[\n\r]/.test(line)) return { error: SHELL_ERROR };
  if (line.length > MAX_COMMAND_CHARS) {
    return { error: `The command is longer than ${MAX_COMMAND_CHARS} characters. Split it into shorter checks or list paths as arguments.` };
  }
  const parsed = splitWords(line);
  if (parsed.error) return parsed;
  const { commands } = parsed;
  if (commands.length === 1 && !commands[0].length) return { error: 'The command is empty.' };
  if (commands.some((argv) => !argv.length)) return { error: 'Each side of && must contain a command.' };
  for (const argv of commands) {
    const checked = validateProgram(argv);
    if (checked.error) return checked;
  }
  return commands.length === 1 ? { argv: commands[0] } : { commands };
}

function validateProgram(argv) {
  const [program, sub] = argv;
  if (!Object.hasOwn(PROGRAMS, program)) {
    return { error: `"${program}" is not allowed. ${COMMAND_HELP}` };
  }
  const allowed = PROGRAMS[program];
  if (allowed && !allowed.has(sub)) {
    return { error: `${program} may only be run with ${[...allowed].join(', ')} as its first argument.` };
  }
  if (program === 'npm' && ['list', 'ls'].includes(sub)) {
    const options = new Set(['--json', '--all', '-a', '--long', '-l', '--parseable', '-p']);
    for (let i = 2; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--depth' && /^\d+$/.test(argv[i + 1] ?? '')) { i++; continue; }
      if (arg.startsWith('-') && !options.has(arg) && !/^--depth=\d+$/.test(arg)) {
        return { error: `npm ${sub} does not allow option "${arg}". Use local package names, --depth, --json, --all, --long or --parseable.` };
      }
    }
  }
  return { argv };
}

// A sequence shares its deadline and stops at the first nonzero exit, signal or timeout.
export async function runCommand({ argv, commands, cwd, timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1000 }) {
  if (!commands) return runProgram({ argv, cwd, timeoutMs });
  if (argv || !Array.isArray(commands) || !commands.length || commands.some((args) => !Array.isArray(args) || !args.length)) {
    throw new Error('Provide either one argv or a non-empty command sequence.');
  }
  const started = Date.now();
  const output = makeOutput();
  const runs = [];
  let result;
  for (let i = 0; i < commands.length; i++) {
    const remainingMs = timeoutMs - (Date.now() - started);
    if (remainingMs <= 0) {
      output.add('\nSequence timed out; remaining commands were not started.\n');
      return { exitCode: null, signal: null, timedOut: true, output: output.text(), ms: Date.now() - started, runs };
    }
    output.add(`\n[Command ${i + 1}/${commands.length}] ${commands[i].join(' ')}\n`);
    try {
      result = await runProgram({ argv: commands[i], cwd, timeoutMs: remainingMs });
    } catch (error) {
      throw new Error(`Could not start command ${i + 1}/${commands.length}: ${error.message}\n${output.text()}`, { cause: error });
    }
    runs.push({ argv: commands[i], ...result });
    output.add(result.output);
    if (result.exitCode !== 0 || result.timedOut) break;
  }
  return { ...result, output: output.text(), ms: Date.now() - started, runs };
}

// Runs one program directly. Rejects if it cannot be started (for instance, it is not installed).
function runProgram({ argv, cwd, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    // CI=1 stops test runners from starting watch mode; no color keeps the output readable. Node's own
    // test runner refuses to run inside another one (it sees NODE_TEST_CONTEXT), so that is dropped.
    const { NODE_TEST_CONTEXT: _inherited, ...inherited } = process.env;
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: { ...inherited, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // its own process group, so a timeout can stop npm's children too
    });

    const out = makeOutput();
    child.stdout.setEncoding('utf8').on('data', out.add);
    child.stderr.setEncoding('utf8').on('data', out.add);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err.code === 'ENOENT' ? new Error(`${argv[0]} is not installed on this machine`) : err);
    });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal, timedOut, output: out.text(), ms: Date.now() - started });
    });
  });
}

// Collects a program's output, keeping the first and last parts when there is a lot of it.
function makeOutput(headMax = 2000, tailMax = 4000) {
  let head = '';
  let tail = '';
  let total = 0;
  return {
    add(chunk) {
      total += chunk.length;
      const room = Math.max(0, headMax - head.length);
      head += chunk.slice(0, room);
      tail = (tail + chunk.slice(room)).slice(-tailMax);
    },
    text() {
      const omitted = total - head.length - tail.length;
      return omitted > 0 ? `${head}\n[... ${omitted} characters left out ...]\n${tail}` : head + tail;
    },
  };
}

// What the model reads after a command ran.
export function describeRun(command, folder, run) {
  const where = folder && folder !== '.' ? ` (in ${folder})` : '';
  const how = run.timedOut
    ? `timed out and was stopped after ${(run.ms / 1000).toFixed(0)}s`
    : run.exitCode === 0
      ? 'exit code 0 (succeeded)'
      : `exit code ${run.exitCode ?? run.signal} (failed)`;
  return `$ ${command}${where}\n${how}, took ${(run.ms / 1000).toFixed(1)}s\n${run.output.trim() || '[no output]'}`;
}
