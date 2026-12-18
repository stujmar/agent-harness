// Express server for the local agent chat page.
//
//   GET  /            the chat page (../index.html)
//   POST /log         saves one reply's stats as a timestamped JSON file in <working folder>/logs
//
// Plus a harness that sends requests to a local Ollama model through Strands agents.
//
//   POST /api/chat    { message, sessionId? }
//     One router agent per session. It answers directly, or calls the web search
//     agent (a Strands agent with a web_search tool) when the question needs the web.
//     Web search uses a local SearXNG instance (docker-compose.yml, SEARXNG_URL).
//     It can also call the file agent, which reads and writes files in ../working (and nowhere else).
//     The planner writes a planning/ folder there (plan.md and one markdown file per step) and run_plan
//     works through it: each step's agent, then the reviews the planner asked for (the QA reviewer can
//     write tests and run them with run_command), then the planner cleans up and hands context on
//     (plan-runner.js).
//
//   POST /api/chat/stream  same request as /api/chat, but streams newline-delimited JSON:
//     status events while the agents work ("searching", "reading", ...), agent events
//     ({ type: "agent", agent, phase: "start" | "end" }) when the web search or file agent runs,
//     then the reply.
//
//   POST /api/fanout  { task, agents?: [{ name, systemPrompt? }] }
//     Spins up several fresh agents in parallel on the same task and returns each reply.
//     Without `agents`, every built-in specialist runs.
//
// Run:  pnpm start                    (starts SearXNG in Docker, then this server; needs Docker, Node 22+)
//       node server.js --verbose      (also log what each agent does; see trace.js)
// Env:  PORT (8000), OLLAMA_BASE_URL (http://localhost:11434/v1), MODEL_ID (qwen3:14b),
//       SEARXNG_URL (http://localhost:8080), WORK_DIR (../working). Logs go to <WORK_DIR>/logs.

import express from 'express';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent, AfterInvocationEvent, BeforeInvocationEvent, BeforeModelCallEvent, AfterModelCallEvent, AfterToolCallEvent, BeforeToolCallEvent, ModelStreamUpdateEvent, tool } from '@strands-agents/sdk';
import { SequentialToolCallsModel } from './ollama-stream.js';
import {
  assertWriteAllowed, currentInvocationPolicy, invokeWithDeadline, MAX_MODEL_OUTPUT_TOKENS, withInvocationPolicy,
} from './invocation.js';
import { z } from 'zod';
import { LOG_FOLDER, USAGE, initializeLogging, log, observe, parseCliArgs, preview, recordAgentConfig, traceContext } from './trace.js';
import { loadAgentSettings } from './agents.js';
import { OVERVIEW_FILE, PLAN_DIR } from './plan.js';
import { assignFileStepsToWriters, checkPlan, executorNames, inspectPlan, missingStepPrompts, readPlan, runPlan } from './plan-runner.js';
import { createLoopGuard } from './loop-guard.js';
import { COMMAND_HELP, DEFAULT_TIMEOUT_SECONDS, MAX_COMMAND_CHARS, MAX_TIMEOUT_SECONDS, describeRun, normalizeCommand, parseCommand, runCommand } from './terminal.js';
import { fetchPageText } from './web.js';
import { archiveWorkspaceContents, createWorkspaceTools, listWorkspaceDirectory, resolveWorkspacePath, WORKSPACE_PROMPT } from './workspace-tools.js';
import { updatePlanSnapshot } from './plan-view.js';
import { requestedCoordinator, wantsTickets, wantsPlanExecution } from './chat-routing.js';
import { createTaskTickets } from './task-tickets.js';
import { createAtomicPlan, hasAtomicPlan, runAtomicPlan, ATOMIC_DIR, TicketBreakdownError } from './atomic-plan.js';
import { listTickets } from './tickets.js';
import { assertTextFile, createAssetTools } from './assets.js';
import { createWriteBudget } from './write-budget.js';
import { openChatHistory } from './chat-history.js';
import { classifyChanges, watchWorkspace } from './workspace-watch.js';

let cli;
try {
  cli = parseCliArgs(process.argv.slice(2));
} catch (err) {
  console.error(`${err.message}\n\n${USAGE}`);
  process.exit(1);
}
if (cli.help) {
  console.log(USAGE);
  process.exit(0);
}
const VERBOSE = cli.verbose;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = path.join(ROOT, 'index.html');
// Traces and session.json live in <working folder>/logs (see startLogSession). The repo's own logs/
// folder is only read: older chat journals were copied from there.
const LEGACY_LOG_DIR = path.join(ROOT, LOG_FOLDER);
const MAX_BODY = '64kb';

const PORT = Number(process.env.PORT ?? 8000);
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1';
const MODEL_ID = process.env.MODEL_ID ?? 'qwen3:14b';

// The folder the file agent may touch. Starts as ../working (or WORK_DIR); the page's folder button
// changes it (POST /api/workdir/pick).
const DEFAULT_WORK_DIR = process.env.WORK_DIR ? path.resolve(process.env.WORK_DIR) : path.join(ROOT, 'working');
let WORK_DIR = DEFAULT_WORK_DIR;
let activeRequests = 0;
let planRunning = false;
let clearingWorkspace = false;
const MAX_WRITE_CHARS = 100_000;

const MAX_MESSAGE_CHARS = 8000;
const MAX_FANOUT_AGENTS = 8; // must be at least the number of built-in specialists

// Ollama exposes an OpenAI-compatible API under /v1, so Strands' OpenAI provider can talk to it.
// Ollama ignores the API key, but the client needs a non-empty one.
// Thinking is turned off: qwen3 otherwise writes hundreds of hidden reasoning tokens before every
// reply and tool call, which made each model call 10 to 30 s slower (set THINK=1 to turn it back on).
// SequentialToolCallsModel keeps every tool call when the model makes several in one turn.
function makeModel() {
  return new SequentialToolCallsModel({
    api: 'chat',
    params: process.env.THINK ? {} : { reasoning_effort: 'none' },
    modelId: MODEL_ID,
    maxTokens: MAX_MODEL_OUTPUT_TOKENS,
    apiKey: 'ollama',
    clientConfig: { baseURL: OLLAMA_BASE_URL },
  });
}

// Agents are defined in ../agents/<name>/settings.json; the chat page reads the same files.
let AGENT_SETTINGS;
try {
  AGENT_SETTINGS = loadAgentSettings(path.join(ROOT, 'agents'));
} catch (error) {
  log('server', 'agent settings could not be loaded', { error }, 'error');
  throw error;
}
// The agents /api/fanout runs when no list is given: the ones whose settings say "fanout": true.
const FANOUT_AGENTS = new Map([...AGENT_SETTINGS].filter(([, spec]) => spec.fanout));

// Web search via the local SearXNG instance (docker-compose.yml). No API key and no usage fees.
// If SearXNG is unreachable, the tool returns an error message to the model instead of throwing.
const SEARXNG_URL = process.env.SEARXNG_URL ?? 'http://localhost:8080';
const MAX_SEARCH_RESULTS = 5;

const webSearch = tool({
  name: 'web_search',
  description: 'Search the web and return the top results (title, url, snippet).',
  inputSchema: z.object({ query: z.string().min(1).max(300) }),
  callback: async ({ query }) => {
    const search = { query, success: false };
    activityLog.getStore()?.searches.push(search);
    const url = new URL('/search', SEARXNG_URL);
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) return `Web search failed: HTTP ${res.status} from SearXNG at ${SEARXNG_URL}`;
      const data = await res.json();
      const results = (data.results ?? []).slice(0, MAX_SEARCH_RESULTS);
      if (VERBOSE) {
        log('web_search', `query="${query}" -> ${results.length} results`);
        results.forEach((r, i) => log('web_search', `  ${i + 1}. ${r.url}`));
      }
      if (results.length === 0) return 'No results.';
      search.success = true;
      return results
        .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.content ?? ''}`)
        .join('\n');
    } catch (err) {
      return `Web search failed (is SearXNG running at ${SEARXNG_URL}?): ${errorMessage(err)}`;
    }
  },
});

// Search results are only titles and short snippets, so the agent opens a page to read the real figures.
const fetchPage = tool({
  name: 'fetch_page',
  description: 'Open a web page by URL and return its text content. Use it on a promising search result to read the actual data.',
  inputSchema: z.object({ url: z.string().min(1).max(2000) }),
  callback: async ({ url }) => {
    try {
      const text = await fetchPageText(url);
      if (VERBOSE) {
        // Shows what the model actually received: a short or empty text usually means a
        // JavaScript-rendered page, a block page or a consent wall.
        const flag = text.length < 300 ? ' (very little text)' : '';
        log('fetch_page', `${url} -> ${text.length} chars${flag}`);
        log('fetch_page', `  opening: ${JSON.stringify(text.slice(0, 300))}`);
      }
      // Too little text to hold any data (usually a JavaScript-only page). Say so now, so the
      // model moves on to another result instead of reasoning over almost nothing.
      if (text.length < 300) {
        return `${url} returned almost no readable text (${text.length} chars); it probably needs JavaScript. Try a different result.`;
      }
      return text;
    } catch (err) {
      if (VERBOSE) log('fetch_page', `${url} failed: ${errorMessage(err)}`);
      return `Could not open ${url}: ${errorMessage(err)}. Try a different result.`;
    }
  },
});

// File tools: read and write inside WORK_DIR only. Paths are relative to it. Anything that
// resolves outside it (.., absolute paths, symlinks pointing out) is refused with a message
// the model can read, rather than thrown.
try {
  await fs.mkdir(WORK_DIR, { recursive: true });
  WORK_DIR = await fs.realpath(WORK_DIR);
  await fs.access(WORK_DIR, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
} catch (error) {
  log('server', 'workspace access failed', { workDir: WORK_DIR, error }, 'error');
  throw error;
}
startLogSession();
log('server', 'workspace access verified');

// Points the file agent at another folder. The folder must already exist.
// Live updates for the open page. The harness watches the working folder once and pushes the changed
// paths over one Server-Sent Events stream, so each view refetches only what a change touches instead
// of polling on a timer. Every change lands on disk (agent tools, the plan runner, chat journals, or
// someone editing in their own editor), so the watcher sees all of them.
const eventClients = new Set();
let workspaceRevision = 0;
let stopWatchingWorkDir = () => {};

function sendEvent(res, name, data) {
  res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcastWorkspaceChange({ paths, all }) {
  workspaceRevision++;
  const kinds = all ? { plan: true, chat: true } : classifyChanges(paths);
  const payload = { revision: workspaceRevision, workDir: WORK_DIR, all, paths: all ? [] : paths, ...kinds };
  for (const res of eventClients) sendEvent(res, 'changed', payload);
}

function watchWorkDir() {
  stopWatchingWorkDir();
  try {
    const watcher = watchWorkspace(WORK_DIR, broadcastWorkspaceChange, {
      onError: (error) => log('workspace', `folder watch failed; live updates paused until the folder changes: ${errorMessage(error)}`, {}, 'error'),
    });
    stopWatchingWorkDir = () => watcher.close();
  } catch (error) {
    log('workspace', `could not watch the working folder: ${errorMessage(error)}`, {}, 'error');
  }
}

// Each working folder gets its own log session: <folder>/logs/<date>_<ULID>.jsonl, plus its entry in
// <folder>/logs/session.json. Changing the folder starts a new session in the new folder.
function startLogSession() {
  initializeLogging({ dir: path.join(WORK_DIR, LOG_FOLDER), verbose: VERBOSE, details: { workDir: WORK_DIR, model: MODEL_ID } });
}

async function setWorkDir(dir) {
  const real = await fs.realpath(dir);
  if (!(await fs.stat(real)).isDirectory()) throw new Error('that is not a folder');
  await fs.access(real, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  if (clearingWorkspace) throw Object.assign(new Error('Wait for the working folder clear to finish.'), { status: 409 });
  if (activeRequests || planRunning) {
    const error = new Error('An agent request started while choosing a folder. Try again after it finishes.');
    error.status = 409;
    throw error;
  }
  log('/api/workdir', 'working folder changed', { next: real });
  WORK_DIR = real;
  startLogSession();
  watchWorkDir();
  for (const res of eventClients) sendEvent(res, 'folder', { workDir: WORK_DIR });
}

// Shows the macOS folder chooser and resolves with the chosen absolute path, or null if cancelled.
// A browser file input can't give a real path, so the dialog runs here, on the machine that
// owns the files.
const PICK_SCRIPT = `on run argv
  set chosen to choose folder with prompt "Choose the working folder for the agents" default location (POSIX file (item 1 of argv))
  return POSIX path of chosen
end run`;
function chooseFolder(startAt) {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-e', PICK_SCRIPT, startAt], (err, stdout, stderr) => {
      if (!err) return resolve(stdout.trim());
      if (stderr.includes('-128')) return resolve(null); // user pressed Cancel
      reject(new Error(stderr.trim() || errorMessage(err)));
    });
  });
}

// Returns the absolute path for `rel`, or throws if it would leave the working folder.
async function resolveInWorkDir(rel = '.') {
  return resolveWorkspacePath(WORK_DIR, rel);
}

const workspaceTools = createWorkspaceTools(() => WORK_DIR, (entry) => activityLog.getStore()?.inspections.push(entry));
const assetTools = createAssetTools(() => WORK_DIR, {
  beforeWrite: (file) => {
    if (currentInvocationPolicy().cancelSignal?.aborted) {
      throw new Error('invocation was cancelled before the asset could be written');
    }
    activityLog.getStore()?.claimWrite?.(file);
  },
  written: (file) => {
    activityLog.getStore()?.files.add(file);
    log('assets', 'asset saved', { file }, 'debug');
  },
  inspected: (entry) => activityLog.getStore()?.inspections.push(entry),
  failed: (file, error) => log('assets', 'asset validation or rendering failed', { file, error }, 'error'),
});

// What an agent did during one call: the files it wrote and the commands it ran with run_command.
// The plan runner puts these in the plan (and shows reviewers the files) without trusting what the
// model says it did. runAgentOnce sets the store; calls outside it are not recorded.
const activityLog = new AsyncLocalStorage();
const planAuthors = new Map();

async function readPlanSnapshot(file = 'plan.md') {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(file)) throw new Error('Use a plain markdown file name.');
  const abs = await resolveInWorkDir(`${PLAN_DIR}/${file}`);
  let content;
  try {
    const stat = await fs.stat(abs);
    if (stat.size > MAX_WRITE_CHARS * 4) throw new Error('The plan file is too large to display.');
    content = await fs.readFile(abs, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    planAuthors.delete(abs);
    return null;
  }
  const snapshot = updatePlanSnapshot(planAuthors.get(abs), content);
  planAuthors.set(abs, snapshot);
  return { file, ...snapshot };
}

async function writeWorkspaceText(file, content, append = false, owner = null) {
  await assertWriteAllowed(file, WORK_DIR);
  if (currentInvocationPolicy().cancelSignal?.aborted) {
    throw new Error('invocation was cancelled before the file could be written');
  }
  assertTextFile(file);
  const abs = await resolveInWorkDir(file);
  const rel = path.relative(WORK_DIR, abs).split(path.sep).join('/');
  if (/^(?:\d{2,}-task|(?:TASK|BUG)-[1-9]\d*)\.md$/i.test(rel)) {
    throw new Error('Task files belong under planning/. Use the planner for plan steps or the ticket workflow for tickets.');
  }
  activityLog.getStore()?.claimWrite?.(file);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  // Re-check now that the parent folders exist, in case one of them is a symlink.
  await resolveInWorkDir(file);
  await assertWriteAllowed(file, WORK_DIR);
  const planFile = path.posix.dirname(rel) === PLAN_DIR && PLAN_FILE_NAME.test(path.posix.basename(rel))
    ? path.posix.basename(rel) : null;
  const previous = planFile ? await readPlanSnapshot(planFile) : null;
  if (currentInvocationPolicy().cancelSignal?.aborted) {
    throw new Error('invocation was cancelled before the file could be written');
  }
  await (append ? fs.appendFile(abs, content, 'utf8') : fs.writeFile(abs, content, 'utf8'));
  if (planFile) {
    planAuthors.set(abs, updatePlanSnapshot(previous, append ? (previous?.content ?? '') + content : content, owner));
  }
  log('write_file', `${file} ${append ? 'appended' : 'wrote'} ${content.length} chars`, { owner, file, append }, 'debug');
  activityLog.getStore()?.files.add(path.relative(WORK_DIR, abs).split(path.sep).join('/'));
}

async function createWorkspaceFolder(folder, owner = null) {
  if (currentInvocationPolicy().cancelSignal?.aborted) {
    throw new Error('invocation was cancelled before the folder could be created');
  }
  const abs = await resolveInWorkDir(folder);
  const existing = await fs.stat(abs).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (existing && !existing.isDirectory()) {
    throw new Error(`${folder.replace(/[\\/]+$/, '')} already exists as a file, so it cannot become a folder; report this instead of deleting it`);
  }
  const activity = activityLog.getStore();
  activity?.claimWrite?.(folder);
  await fs.mkdir(abs, { recursive: true });
  // Re-check now that the folders exist, in case one of them is a symlink.
  await resolveInWorkDir(folder);
  const relative = path.relative(WORK_DIR, abs).split(path.sep).join('/');
  if (relative) activity?.files.add(`${relative}/`);
  log('write_file', `${folder} created folder`, { owner, file: folder }, 'debug');
}

// Writes `content` to `file` inside the working folder. Resolves with the message for the model.
async function saveText(file, content, append = false, owner = null) {
  try {
    await assertWriteAllowed(file, WORK_DIR);
    // A trailing slash names a folder. Writing it as a file would leave an empty file that
    // blocks the folder, so honour the intent instead.
    if (/[\\/]$/.test(file)) {
      if (content.trim()) throw new Error('a path ending in "/" is a folder; give a file name to save content');
      await createWorkspaceFolder(file, owner);
      return `Created folder ${file} (write_file with a trailing "/" creates a folder, not a file).`;
    }
    await writeWorkspaceText(file, content, append, owner);
    return `${append ? 'Appended to' : 'Wrote'} ${file} (${content.length} characters).`;
  } catch (err) {
    log('write_file', `Could not write ${file}: ${errorMessage(err)}`, { file, owner, error: err }, 'error');
    return `Could not write ${file}: ${errorMessage(err)}`;
  }
}

const makeWriteFile = (owner = null) => tool({
  name: 'write_file',
  description:
    'Write a text file in the working folder, creating it (and any folders) if needed. ' +
    'Replaces the file if it exists, unless append is true. A path ending in "/" with empty content creates that folder.',
  inputSchema: z.object({
    file: z.string().min(1).max(300).describe('File path relative to the working folder.'),
    content: z.string().max(MAX_WRITE_CHARS),
    append: z.boolean().optional().describe('Add to the end of the file instead of replacing it.'),
  }),
  callback: ({ file, content, append }) => saveText(file, content, append, owner),
});
const writeFile = makeWriteFile();

// The planner's own write tool: markdown files in the planning folder and nowhere else.
const PLAN_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

const makeWritePlanFile = (owner = null) => tool({
  name: 'write_plan_file',
  description:
    `Write a markdown file in the ${PLAN_DIR} folder of the working folder, replacing it if it exists. ` +
    'Use it for plan.md and for each step file (01-short-name.md, 02-short-name.md, ...).',
  inputSchema: z.object({
    file: z.string().min(1).max(100).describe(`File name inside ${PLAN_DIR}, for example plan.md or 01-set-up.md.`),
    content: z.string().max(MAX_WRITE_CHARS),
  }),
  callback: async ({ file, content }) => {
    const name = file.replace(new RegExp(`^${PLAN_DIR}/`), '');
    if (!PLAN_FILE_NAME.test(name)) {
      return `Could not write ${file}: use a plain markdown file name such as plan.md or 01-set-up.md (letters, digits, "-", "_" and "." only, ending in .md).`;
    }
    return saveText(`${PLAN_DIR}/${name}`, content, false, owner);
  },
});
const writePlanFile = makeWritePlanFile();

// The QA reviewer's write tool: test files only, so it cannot "fix" the code it is judging.
const TEST_PATHS = [
  /(^|\/)(tests?|__tests__|spec)\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)test_[^/]*\.py$/,
  /_test\.(py|go)$/,
];

const writeTestFile = tool({
  name: 'write_test_file',
  description:
    'Write a test file in the working folder, replacing it if it exists. Only test files are accepted: ' +
    'a file under a tests/ folder, or one named *.test.js, *.test.mjs, *.spec.js, test_*.py or *_test.go.',
  inputSchema: z.object({
    file: z.string().min(1).max(300).describe('File path relative to the working folder, for example tests/add.test.mjs.'),
    content: z.string().max(MAX_WRITE_CHARS),
  }),
  callback: async ({ file, content }) => {
    let rel;
    try {
      rel = path.relative(WORK_DIR, await resolveInWorkDir(file)).split(path.sep).join('/');
    } catch (err) {
      return `Could not write ${file}: ${errorMessage(err)}`;
    }
    if (!TEST_PATHS.some((pattern) => pattern.test(rel))) {
      return `Could not write ${file}: only test files can be written. Put it under tests/ (for example tests/add.test.mjs) or name it *.test.mjs, test_*.py or *_test.go.`;
    }
    return saveText(rel, content);
  },
});

const runCommandTool = tool({
  name: 'run_command',
  description:
    'Run one command or an && sequence in the working folder (or a sub-folder) and return its exit code and output. ' +
    `Use it to run tests. ${COMMAND_HELP}`,
  inputSchema: z.object({
    command: z.string().min(1).max(MAX_COMMAND_CHARS).describe('Use the exact Verify command from the ticket when provided. For example: node --test'),
    folder: z.string().max(300).optional().describe('Sub-folder of the working folder to run in. Omit for the working folder itself.'),
    timeout_seconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS).optional()
      .describe(`Stop the command after this long. Default ${DEFAULT_TIMEOUT_SECONDS}, at most ${MAX_TIMEOUT_SECONDS}.`),
  }),
  callback: async ({ command: requested, folder, timeout_seconds: timeout = DEFAULT_TIMEOUT_SECONDS }) => {
    // Run (and record) the converted form, so a near-miss runs and matches its Verify line.
    const command = normalizeCommand(requested);
    const converted = command !== requested ? `Converted to a runnable form: ${command}\n` : '';
    const parsed = parseCommand(command);
    if (parsed.error) return `Did not run it: ${parsed.error}`;
    try {
      const cwd = await resolveInWorkDir(folder || '.');
      if (!(await fs.stat(cwd)).isDirectory()) return `Did not run it: ${folder} is not a folder.`;
      await assertWriteAllowed(folder || '.', WORK_DIR);
      const deadlineAt = currentInvocationPolicy().deadlineAt;
      const remainingMs = deadlineAt === undefined ? Infinity : deadlineAt - Date.now();
      if (remainingMs <= 0) return 'Did not run it: the agent invocation deadline has expired.';
      const result = await runCommand({ ...parsed, cwd, timeoutMs: Math.min(timeout * 1000, remainingMs) });
      log('run_command', `${command} in ${folder || '.'} -> exit ${result.exitCode ?? result.signal} in ${result.ms}ms`,
        { command, folder: folder || '.', ...result }, result.exitCode === 0 && !result.timedOut ? 'debug' : 'error');
      activityLog.getStore()?.commands.push({ command, folder: folder || '.', ...result });
      return converted + describeRun(command, folder, result);
    } catch (err) {
      log('run_command', `Did not run ${command}: ${errorMessage(err)}`, { command, folder, error: err }, 'error');
      return `Did not run it: ${err.code === 'ENOENT' ? `${folder} does not exist` : errorMessage(err)}`;
    }
  },
});

// Asset writers can execute asset-producing steps as well as text writers.
const writerNames = () => new Set([...AGENT_SETTINGS.values()]
  .filter((spec) => spec.tools.some((name) => ['write_file', 'render_png', 'write_svg'].includes(name)))
  .map((spec) => spec.name));

const checkPlanTool = tool({
  name: 'check_plan',
  description: `Check the files in the ${PLAN_DIR} folder. Call it after writing them; it says OK or lists what to fix.`,
  inputSchema: z.object({}),
  callback: async () => {
    try {
      return await checkPlan(await resolveInWorkDir(PLAN_DIR), executorNames(AGENT_SETTINGS.keys()), writerNames());
    } catch (err) {
      return `Could not check the plan: ${errorMessage(err)}`;
    }
  },
});

// Progress events for the streaming chat route. Each session's agents share one `events`
// object; /api/chat/stream points `events.emit` at the open response for the length of a request.
// Everywhere else emit is a no-op. States: searching, reading, analyzing (web search agent),
// listing, opening, writing (file agent), working and done (any agent called as a tool; the text
// comes from its settings.json "steps"). Each status names the agent it came from, if any.
function makeEvents() {
  return { emit: () => {} };
}

function hostOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

// The built-in tools an agent's settings.json can list under "tools". Any other name in that list
// must be another agent, which is then called as a tool.
const TOOLS = {
  ...Object.fromEntries(workspaceTools.map((entry) => [entry.name, entry])),
  ...Object.fromEntries(assetTools.map((entry) => [entry.name, entry])),
  web_search: webSearch,
  fetch_page: fetchPage,
  write_file: writeFile,
  write_plan_file: writePlanFile,
  write_test_file: writeTestFile,
  run_command: runCommandTool,
  check_plan: checkPlanTool,
};

// Tools that need the chat session's events, so each agent that lists them gets its own copy.
const TOOL_FACTORIES = {
  'scrum-master': (events) => tool({
    name: 'scrum-master',
    description: AGENT_SETTINGS.get('scrum-master').description,
    inputSchema: z.object({ input: z.string() }),
    callback: async ({ input }) => wantsTickets(input)
      ? translatePlanToTickets(events)
      : textOf(await invokeAgent(makeAgent('scrum-master', events), input)),
  }),
  // The planner as the router's tool. The model does not reliably call check_plan itself, so the
  // folder is checked here, problems go back to the planner once, and the steps reported to the
  // router are the ones on disk.
  planner: (events) => tool({
    name: 'planner',
    description: AGENT_SETTINGS.get('planner').description,
    inputSchema: z.object({ input: z.string().describe('The goal to plan, with every detail the user gave.') }),
    callback: async ({ input }) => {
      const dir = await resolveInWorkDir(PLAN_DIR);
      const executors = executorNames(AGENT_SETTINGS.keys());
      const writers = writerNames();
      const inspect = () => inspectPlan(dir, executors, writers);
      const saveStep = (file, text, agent) => writeWorkspaceText(`${PLAN_DIR}/${file}`, text, false, agent);
      const goal = `Save a plan for this goal using write_plan_file. Check for an existing plan first; do not replace it without permission.\n\nGoal: ${input}`;
      const progress = AGENT_SETTINGS.get('planner').steps;
      let { text: reply } = await runAgentOnce('planner', goal, events, progress?.start ?? 'Planning');
      if (!await readPlan(dir)) {
        log('plan', 'planner did not save the overview; retrying once', { reply }, 'warn');
        const retry = `REPAIR. ${PLAN_DIR}/${OVERVIEW_FILE} is missing. Call write_plan_file now with file: "${OVERVIEW_FILE}" and the complete overview including the goal and numbered step links. Write only this file; the harness will request each missing step separately. Do not call check_plan.\n\nGoal: ${input}`;
        await runAgentOnce('planner', retry, events, `Writing ${OVERVIEW_FILE}`, { blockedTools: ['check_plan'] });
        reply = '';
      }
      await writeMissingSteps(dir, executors, events);
      const reassigned = await assignFileStepsToWriters(dir, executors, writers, saveStep);
      if (reassigned.length) reply += `\n\nReassigned so the files can be saved:\n${reassigned.map((line) => `- ${line}`).join('\n')}`;
      let found = await inspect();
      if (found?.problems.length) {
        const fix = `REPAIR. The existing planning folder has validation problems. Fix only these problems with write_plan_file; do not replace the plan or discard completed work.\n${found.problems.map((p) => `- ${p}`).join('\n')}`;
        reply = (await runAgentOnce('planner', fix, events, 'Repairing plan validation problems')).text;
        found = await inspect();
      }
      if (!found || found.problems.length) {
        events.terminalReply = !found
          ? `Planning failed: the planner did not save ${PLAN_DIR}/${OVERVIEW_FILE} after one retry. There is no plan to run.`
          : `The plan in ${PLAN_DIR}/ still has problems, so it cannot be run yet:\n${found.problems.map((p) => `- ${p}`).join('\n')}`;
        throw new Error(events.terminalReply);
      }
      if (progress?.done) events.emit({ type: 'status', agent: 'planner', state: 'done', detail: progress.done });
      const tickets = await translatePlanToTickets(events);
      return `${reply}\n\nThe plan in ${PLAN_DIR}/ has these steps:\n${found.outline}\n\n${tickets}\nTell the user these steps and the saved tickets, then ask whether to run the plan.`;
    },
  }),
  run_plan: (events) => tool({
    name: 'run_plan',
    description:
      `Carry out the plan in the ${PLAN_DIR} folder, step by step. Each step is done by its agent and checked by the reviews ` +
      'the planner asked for (QA writes and runs tests; design reads the work), then the planner cleans up the result and ' +
      'passes what the next step needs on. Steps already done are skipped.',
    inputSchema: z.object({}),
    callback: async () => {
      if (planRunning) {
        events.terminalReply = 'Could not run the plan: another plan run is active. Wait for it to finish before retrying.';
        return events.terminalReply;
      }
      planRunning = true;
      try {
        const dir = await resolveInWorkDir(PLAN_DIR);
        const executors = executorNames(AGENT_SETTINGS.keys());
        const writers = writerNames();
        const saveFile = (file, text, agent) => writeWorkspaceText(`${PLAN_DIR}/${file}`, text, false, agent);
        await writeMissingSteps(dir, executors, events);
        await assignFileStepsToWriters(dir, executors, writers, saveFile);
        const found = await inspectPlan(dir, executors, writers);
        if (found?.problems.length) {
          log('plan', 'repairing validation problems', { problems: found.problems });
          await runAgentOnce('planner',
            `REPAIR. Fix only these existing plan validation problems; preserve the goal, order and completed work:\n${found.problems.join('\n')}`,
            events, 'Repairing plan capabilities');
        }
        if (await inspectPlan(dir, executors, writers)) {
          await prepareTicketPlan({ dir, executors, writers, save: saveFile, events });
        }
        const options = {
          dir,
          workDir: WORK_DIR,
          executors,
          writers,
          coordinators: true,
          run: (name, prompt, label, policy) => runAgentOnce(name, prompt, events, label, policy),
          progress: (agent, detail) => events.emit({ type: 'status', agent, state: 'working', detail }),
          saveFile,
          trace: (phase, details) => log('plan', phase, details, phase === 'stopped' ? 'error' : 'debug'),
        };
        const result = await (await hasAtomicPlan(dir) ? runAtomicPlan(options) : runPlan(options));
        // A router-initiated run ends the turn just like direct plan execution.
        // Do not dispatch another specialist around a pause or a review limit.
        events.terminalReply = result;
        return result;
      } catch (err) {
        log('plan', `Could not run the plan: ${errorMessage(err)}`, { error: err }, 'error');
        events.terminalReply ??= `Could not run the plan: ${errorMessage(err)}`;
        return events.terminalReply;
      } finally {
        planRunning = false;
      }
    },
  }),
};

// Fail at startup, not on the first chat, if a settings.json lists a tool that does not exist.
for (const spec of AGENT_SETTINGS.values()) {
  for (const toolName of spec.tools) {
    if (!TOOLS[toolName] && !TOOL_FACTORIES[toolName] && !AGENT_SETTINGS.has(toolName)) {
      const error = new Error(`agents/${spec.name}/settings.json: unknown tool "${toolName}"`);
      log('server', 'agent tool validation failed', { error }, 'error');
      throw error;
    }
  }
}

// Map a tool call to a status event (or null for tools the UI doesn't need to show).
// `agent` names the panel the step belongs to: the agent that owns the tool. File tools belong to the
// file agent's panel, unless the agent using them has a panel of its own (the planner, QA, developer).
function statusFor(phase, toolName, input, owner) {
  const start = phase === 'start';
  // Agent invocation hooks own their lifecycle, including direct and nested calls.
  if (AGENT_SETTINGS.has(toolName)) return null;
  const ownPanel = AGENT_SETTINGS.get(owner)?.frontend?.title ? owner : null;
  const filePanel = ownPanel ?? 'file_agent';
  if (toolName === 'web_search') return start ? { agent: 'web_search_agent', state: 'searching', detail: preview(input?.query ?? '') } : { agent: 'web_search_agent', state: 'analyzing' };
  if (toolName === 'fetch_page') return start ? { agent: 'web_search_agent', state: 'reading', detail: hostOf(input?.url ?? '') } : { agent: 'web_search_agent', state: 'analyzing' };
  if (toolName === 'list_files') return start ? { agent: filePanel, state: 'listing', detail: input?.folder ?? '' } : null;
  if (toolName === 'get_working_directory') return start ? { agent: filePanel, state: 'listing', detail: 'Working root' } : null;
  if (toolName === 'search_files') return start ? { agent: filePanel, state: 'opening', detail: `Search: ${input?.pattern ?? ''}` } : null;
  if (toolName === 'read_file') return start ? { agent: filePanel, state: 'opening', detail: input?.file ?? '' } : null;
  if (toolName === 'write_file') return start ? { agent: filePanel, state: 'writing', detail: input?.file ?? '' } : null;
  if (toolName === 'render_png' || toolName === 'write_svg') return start ? { agent: filePanel, state: 'writing', detail: input?.file ?? '' } : null;
  if (toolName === 'validate_assets') return start ? { agent: filePanel, state: 'checking', detail: input?.files?.join(', ') ?? '' } : null;
  if (toolName === 'write_plan_file' || toolName === 'write_test_file') return start ? { agent: filePanel, state: 'writing', detail: input?.file ?? '' } : null;
  if (toolName === 'run_command') return start ? { agent: filePanel, state: 'running', detail: preview(input?.command ?? '') } : null;
  if (toolName === 'check_plan') return start ? { agent: filePanel, state: 'checking' } : null;
  return null;
}

function announce(agent, events, owner) {
  const forward = (phase) => (event) => {
    const { name, input } = event.toolUse;
    const status = statusFor(phase, name, input, owner);
    if (status) events.emit({ type: 'status', ...status });
  };
  agent.addHook(BeforeToolCallEvent, forward('start'));
  agent.addHook(AfterToolCallEvent, forward('end'));
  if (owner !== 'router') {
    agent.addHook(BeforeInvocationEvent, () => {
      events.emit({ type: 'agent', agent: owner, phase: 'start' });
      const detail = currentInvocationPolicy().progressDetail ? null : AGENT_SETTINGS.get(owner)?.steps?.start;
      if (detail) events.emit({ type: 'status', agent: owner, state: 'working', detail });
    });
    agent.addHook(AfterInvocationEvent, () => {
      events.emit({ type: 'agent', agent: owner, phase: 'end' });
      const detail = currentInvocationPolicy().progressDetail ? null : AGENT_SETTINGS.get(owner)?.steps?.done;
      if (detail) events.emit({ type: 'status', agent: owner, state: 'done', detail });
    });
  }
  return agent;
}

// Build an agent from its settings. The agents it lists under "tools" are built too and passed in
// as tools. With `events`, an agent that has tools reports its tool calls to the chat page.
function makeAgent(name, events, chain = [], messages) {
  if (chain.includes(name)) throw new Error(`agents call each other in a loop: ${[...chain, name].join(' -> ')}`);
  const spec = AGENT_SETTINGS.get(name);
  const { allowedTools, blockedTools = [] } = currentInvocationPolicy();
  const tools = [...new Set([...workspaceTools.map((entry) => entry.name), ...spec.tools])]
    .filter((toolName) => (!allowedTools || allowedTools.includes(toolName)) && !blockedTools.includes(toolName))
    .map((toolName) => {
      if (toolName === 'write_file') return makeWriteFile(name);
      if (toolName === 'write_plan_file') return makeWritePlanFile(name);
      if (TOOLS[toolName]) return TOOLS[toolName];
      if (TOOL_FACTORIES[toolName]) return TOOL_FACTORIES[toolName](events);
      return makeAgent(toolName, events, [...chain, name]).asTool({ preserveContext: false });
    });
  const agent = observe(new Agent({
    name,
    description: spec.description,
    model: makeModel(),
    systemPrompt: `${spec.systemPrompt}\n\n${WORKSPACE_PROMPT}\n\nYour available tools: ${tools.map((entry) => entry.name).join(', ')}. ` +
      'Use only these tools. Ask an available specialist tool for focused help when needed, including the relevant paths, constraints and failure output. ' +
      'Tool failures are not proof of success; correct the inputs or report the exact limitation. Do not ask the user to do work your tools can perform.',
    ...(tools.length ? { tools } : {}),
    messages,
    // Tool calls in one model turn often depend on each other (remove a file, then create a folder
    // in its place); running them concurrently makes the outcome depend on timing.
    toolExecutor: 'sequential',
    printer: false,
  }));
  reportModelProgress(agent, events, name);
  const guard = createLoopGuard();
  if (name === 'router') agent.addHook(AfterToolCallEvent, (event) => {
    if (events?.terminalReply) event.agent.cancel({ message: 'Plan processing finished; return the recorded result.' });
  });
  agent.addHook(BeforeToolCallEvent, async (event) => {
    const { name: toolName, input } = event.toolUse;
    if (name === 'router' && events?.terminalReply) {
      event.cancel = 'Plan processing finished; use the recorded result.';
      return;
    }
    const activity = activityLog.getStore();
    if (['render_png', 'write_svg'].includes(toolName)) {
      try {
        await assertWriteAllowed(input.file, WORK_DIR);
      } catch (error) {
        event.cancel = `Could not write ${input.file}: ${errorMessage(error)}`;
        log(name, `protected asset write ${input.file}`, { error }, 'warn');
        return;
      }
    }
    if (activity?.writeLimitExceeded) {
      event.cancel = 'Stopped: this invocation exceeded its file-write budget.';
      event.agent.cancel({ message: 'Stopped after exceeding the file-write budget for this plan step.' });
      return;
    }
    if (activity?.blockedTools?.has(toolName)) {
      event.cancel = `${toolName} is unavailable for this investigation. Diagnose the reported issue and provide implementation guidance without changing the plan.`;
      log(name, `blocked tool ${toolName} for this invocation`, { toolName, input }, 'warn');
      return;
    }
    const verdict = guard(toolName, input);
    if (verdict.action === 'run') return;
    log(name, `repeated tool call ${toolName} x${verdict.count}: ${verdict.action}`, { toolName, input }, 'error');
    if (verdict.action === 'skip') {
      event.cancel = verdict.message;
    } else {
      event.cancel = 'Stopped: repeated call.';
      event.agent.cancel({ message: `Stopped after calling ${toolName} ${verdict.count} times in a row without doing anything else.` });
    }
  });
  recordAgentConfig(name, { tools: tools.map((entry) => entry.name), systemPrompt: agent.systemPrompt });
  log(name, 'agent configured', {}, 'debug');
  return events ? announce(agent, events, name) : agent;
}

function reportModelProgress(agent, events, owner) {
  let modelStarted;
  const onSilence = (phase, seconds, remaining) => {
    const state = phase === 'waiting' ? 'Waiting for first model output' : 'No new model output';
    const detail = `${state} for ${seconds}s (${remaining}s until timeout)`;
    events?.emit({ type: 'status', agent: owner, state: 'working', detail, progress: true });
    log(owner, 'model waiting', { phase, seconds, remaining }, 'debug');
  };
  agent.addHook(BeforeModelCallEvent, () => {
    modelStarted = Date.now();
    currentInvocationPolicy().reportProgress?.('waiting', onSilence);
  });
  agent.addHook(AfterModelCallEvent, () => currentInvocationPolicy().reportProgress?.());
  let outputCharacters = 0;
  let reportedCharacters = 0;
  let lastReportedAt = 0;
  agent.addHook(BeforeInvocationEvent, () => {
    currentInvocationPolicy().reportProgress?.();
    outputCharacters = 0;
    reportedCharacters = 0;
    lastReportedAt = 0;
  });
  agent.addHook(BeforeToolCallEvent, () => currentInvocationPolicy().reportProgress?.());
  agent.addHook(AfterToolCallEvent, () => currentInvocationPolicy().reportProgress?.());
  agent.addHook(ModelStreamUpdateEvent, ({ event }) => {
    if (event.type !== 'modelContentBlockDeltaEvent') return;
    const chunk = event.delta.text ?? event.delta.input;
    if (!chunk?.length) return;
    currentInvocationPolicy().reportProgress?.('streaming', onSilence);
    const now = Date.now();
    if (modelStarted !== undefined) {
      log(owner, 'first model output', { ms: now - modelStarted }, 'debug');
      modelStarted = undefined;
    }
    outputCharacters += chunk.length;
    if (lastReportedAt && now - lastReportedAt < 1000 && outputCharacters - reportedCharacters < 160) return;
    lastReportedAt = now;
    reportedCharacters = outputCharacters;
    const phase = currentInvocationPolicy().progressDetail;
    const generating = outputCharacters ? `generating response (${outputCharacters} chars)…` : 'generating response…';
    const detail = phase ? `${phase} — ${generating}` : generating.replace(/^g/, 'G');
    events?.emit({ type: 'status', agent: owner, state: 'working', detail, progress: true });
    log(owner, 'model stream progress', { outputCharacters }, 'debug');
  });
}

function invokeAgent(agent, input, options = {}) {
  const policy = currentInvocationPolicy();
  return invokeWithDeadline(agent, input, {
    timeoutMs: options.timeoutMs ?? policy.timeoutMs,
    cancelSignal: options.cancelSignal ?? policy.cancelSignal,
    onSignal: options.onSignal,
    onCancellationError: (error) => log('agent', 'cancellation failed', { error }, 'error'),
  });
}

// --- Plans -----------------------------------------------------------------------------------
// The planner writes the planning folder; plan-runner.js works through it. This is only the part
// that needs the model: running one agent on one prompt.

// Runs one agent on one prompt with a fresh conversation, and reports it to the chat page.
// Resolves with the reply, the commands the agent ran with run_command (for QA's test runs) and
// the files it wrote.
async function runAgentOnce(name, prompt, events, detail, policy = {}) {
  events.emit({ type: 'status', agent: name, state: 'working', detail });
  const activity = { commands: [], files: new Set(), searches: [], inspections: [] };
  if (Number.isInteger(policy.maxWrites)) {
    activity.claimWrite = createWriteBudget(policy.maxWrites, (file) => {
      activity.writeLimitExceeded = true;
      log(name, 'file-write budget exceeded', { file, limit: policy.maxWrites }, 'error');
    });
  }
  if (policy.blockedTools?.length) activity.blockedTools = new Set(policy.blockedTools);
  log(name, 'step invocation', { prompt, detail }, 'debug');
  try {
    const result = await withInvocationPolicy({ ...policy, progressDetail: detail }, () => activityLog.run(activity, () =>
      invokeAgent(makeAgent(name, events), prompt, { timeoutMs: policy.timeoutMs })));
    return {
      text: textOf(result), commands: activity.commands, files: [...activity.files],
      searches: activity.searches, inspections: activity.inspections,
      writeLimitExceeded: activity.writeLimitExceeded ?? false,
    };
  } catch (err) {
    log(name, 'step invocation failed', { error: err, commands: activity.commands, files: [...activity.files] }, 'error');
    if (policy.captureError) return {
      text: '', error: errorMessage(err),
      timedOut: err.code === 'AGENT_IDLE' || err.code === 'AGENT_DEADLINE',
      waitingForModel: err.phase === 'waiting',
      commands: activity.commands, files: [...activity.files],
      searches: activity.searches, inspections: activity.inspections,
      writeLimitExceeded: activity.writeLimitExceeded ?? false,
    };
    throw err;
  }
}

// Step files plan.md lists but the planner never wrote: asked for one at a time.
async function writeMissingSteps(dir, executors, events) {
  for (const { file, prompt } of await missingStepPrompts(dir, executors)) {
    log('plan', `asking the planner for missing step file ${file}`, { file }, 'debug');
    await runAgentOnce('planner', prompt, events, `Writing ${file}`);
  }
}

async function translatePlanToTickets(events) {
  const dir = await resolveInWorkDir(PLAN_DIR);
  const files = await prepareTicketPlan({
    dir, executors: executorNames(AGENT_SETTINGS.keys()), writers: writerNames(), events,
    save: (file, text, owner) => writeWorkspaceText(`${PLAN_DIR}/${file}`, text, false, owner),
  });
  const result = await runAgentOnce('scrum-master',
    `TICKETING. The validated plan has been translated into these persisted task tickets:\n${files.map((file) => `${PLAN_DIR}/${file}`).join('\n')}\nSummarize the backlog briefly. Do not execute the plan.`,
    events, 'Translating the plan into tickets');
  return `${result.text}\n\nSaved task tickets:\n${files.map((file) => `- ${PLAN_DIR}/${file}`).join('\n')}`;
}

async function prepareTicketPlan({ dir, executors, writers, events, save }) {
  if (!await hasAtomicPlan(dir)) {
    let names = [];
    try { names = await fs.readdir(path.join(dir, 'tickets')); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const plan = await readPlan(dir);
    if (names.some((name) => /^(?:TASK|BUG)-[1-9]\d*\.md$/.test(name)) ||
        plan?.steps.some(({ step }) => step && step.status !== 'pending') ||
        await fs.access(path.join(dir, 'run-state.json')).then(() => true, (error) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        })) {
      return createTaskTickets({ dir, executors, writers, save });
    }
    try {
      await createAtomicPlan({
        dir, executors, writers, save,
        run: (name, prompt, label, policy) => runAgentOnce(name, prompt, events, label, policy),
        progress: (detail) => events.emit({ type: 'status', agent: 'scrum-master', state: 'working', detail }),
      });
    } catch (error) {
      events.terminalReply = error instanceof TicketBreakdownError
        ? error.message
        : `Ticket breakdown could not finish: ${errorMessage(error)}\nCheck the plan and any existing ticket files before retrying.`;
      events.emit({ type: 'status', agent: 'scrum-master', state: 'working', detail: 'Ticket breakdown paused; see the failure details.' });
      throw error;
    }
  }
  const names = await fs.readdir(path.join(dir, ATOMIC_DIR, 'tickets'));
  return names.filter((name) => /^TASK-[1-9]\d*\.md$/.test(name))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    .map((name) => `${ATOMIC_DIR}/tickets/${name}`);
}

async function invokeChat(session, message) {
  session.events.terminalReply = null;
  try {
    const result = await routeChat(session, message);
    return session.events.terminalReply
      ? { lastMessage: { content: [{ type: 'textBlock', text: session.events.terminalReply }] }, stopReason: 'endTurn' }
      : result;
  } catch (error) {
    if (session.events.terminalReply) return {
      lastMessage: { content: [{ type: 'textBlock', text: session.events.terminalReply }] }, stopReason: 'endTurn',
    };
    throw error;
  } finally {
    session.events.terminalReply = null;
  }
}

async function routeChat(session, message) {
  const coordinator = requestedCoordinator(message);
  if (!coordinator && wantsPlanExecution(message) && await inspectPlan(await resolveInWorkDir(PLAN_DIR), executorNames(AGENT_SETTINGS.keys()), writerNames())) {
    log('chat', 'tracked plan execution requested', { message }, 'debug');
    const reply = await TOOL_FACTORIES.run_plan(session.events).invoke({});
    return { lastMessage: { content: [{ type: 'textBlock', text: reply }] }, stopReason: 'endTurn' };
  }
  if (!coordinator) return invokeAgent(session.router, message);
  log('chat', 'explicit coordinator request', { coordinator, message }, 'debug');
  const result = await invokeAgent(session.router.tool[coordinator], { input: message });
  const reply = result.content.map((block) => block.text ?? '').join('\n');
  if (result.status === 'error') throw new Error(reply || `${coordinator} failed.`);
  return { lastMessage: { content: result.content }, stopReason: 'endTurn' };
}

// session id -> { router, events }. The router Agent holds that session's conversation history.
const sessions = new Map();

function getSession(sessionId, initialMessages, pool = sessions) {
  let session = pool.get(sessionId);
  const isNew = !session;
  if (!session) {
    const events = makeEvents();
    session = { router: makeAgent('router', events, [], initialMessages), events };
    pool.set(sessionId, session);
  }
  if (session.busy) {
    const error = new Error('This session already has an active request. Wait for it to finish before retrying.');
    error.status = 409;
    throw error;
  }
  session.busy = true;
  activeRequests++;
  return { session, isNew };
}

function releaseSession(session) {
  session.busy = false;
  activeRequests--;
}

function textOf(result) {
  return result.lastMessage.content
    .filter((block) => block.type === 'textBlock')
    .map((block) => block.text)
    .join('');
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function bindResponseCancellation(res) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableFinished && !controller.signal.aborted) {
      controller.abort(new Error('Client disconnected.'));
    }
  };
  res.on('close', onClose);
  if (res.destroyed && !res.writableFinished) onClose();
  return {
    signal: controller.signal,
    cleanup: () => res.off('close', onClose),
  };
}

const app = express();
app.use((req, res, next) => {
  const context = { requestId: randomUUID(), route: req.path };
  traceContext.run(context, () => {
    const started = Date.now();
    const planPoll = req.method === 'GET' && ['/api/plan', '/api/tickets', '/api/workspace', '/api/chat/history'].includes(req.path);
    res.setHeader('X-Request-Id', context.requestId);
    if (!planPoll) log('http', 'request received', { method: req.method }, 'debug');
    res.on('finish', () => {
      if (planPoll && res.statusCode < 400) return;
      log('http', 'request finished', { status: res.statusCode, ms: Date.now() - started },
        res.statusCode >= 400 ? 'error' : 'debug');
    });
    res.on('close', () => {
      // A live-updates stream never finishes; closing it is normal (page reload, tab closed).
      if (!res.writableFinished && req.path !== '/api/events') log('http', 'client disconnected before completion', { ms: Date.now() - started }, 'error');
    });
    next();
  });
});
app.use(express.json({ limit: MAX_BODY, strict: false }));
app.post(['/api/chat', '/api/chat/stream', '/api/chat/history', '/api/chat/history/new', '/api/fanout', '/api/workdir/pick'], (_req, res, next) => {
  if (clearingWorkspace) return res.status(409).json({ error: 'Wait for the working folder clear to finish.' });
  next();
});

// The file agent's working folder. POST /api/workdir/pick opens the macOS folder chooser.
app.get('/api/workdir', (_req, res) => {
  res.json({ path: WORK_DIR });
});

// Working-folder changes as a stream. The page subscribes once and refetches only what each batch touches.
app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  // Comment lines keep idle connections open through proxies and sleep.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
  eventClients.add(res);
  req.on('close', () => {
    clearInterval(heartbeat);
    eventClients.delete(res);
  });
});

app.get('/api/workspace', async (req, res) => {
  const folder = req.query.folder ?? '';
  if (typeof folder !== 'string' || folder.length > 1000 ||
      (folder && folder.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) ||
      folder.split('/')[0] === PLAN_DIR) {
    return res.status(400).json({ error: 'Use a workspace-relative folder outside planning/.' });
  }
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await listWorkspaceDirectory(WORK_DIR, folder));
  } catch (err) {
    log('/api/workspace', `could not list workspace: ${errorMessage(err)}`);
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.delete('/api/workspace', async (req, res) => {
  if (req.body?.workDir !== WORK_DIR) {
    return res.status(409).json({ error: 'The working folder changed. Confirm the current folder before clearing it.' });
  }
  if (activeRequests || planRunning || clearingWorkspace) {
    return res.status(409).json({ error: 'Wait for active work to finish before clearing the working folder.' });
  }
  const dir = WORK_DIR;
  clearingWorkspace = true;
  try {
    const home = await fs.realpath(homedir());
    const result = await archiveWorkspaceContents(dir, path.join(home, '.local-agent-workspace-trash'), [home, ROOT]);
    res.json(result);
  } catch (error) {
    log('/api/workspace', 'could not clear the working folder', { error }, 'error');
    res.status(error.status ?? 500).json({ error: errorMessage(error) });
  } finally {
    clearingWorkspace = false;
  }
});

app.get('/api/plan', async (req, res) => {
  const file = req.query.file ?? 'plan.md';
  if (typeof file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(file)) {
    return res.status(400).json({ error: 'Use a plain markdown file name.' });
  }
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ plan: await readPlanSnapshot(file) });
  } catch (err) {
    log('/api/plan', `could not read plan: ${errorMessage(err)}`);
    res.status(500).json({ error: errorMessage(err) });
  }
});

// The TASK and BUG tickets in the planning folder, as cards for the ticket board.
app.get('/api/tickets', async (_req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ tickets: await listTickets(await resolveInWorkDir(PLAN_DIR)) });
  } catch (err) {
    log('/api/tickets', `could not read tickets: ${errorMessage(err)}`);
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/workdir/pick', async (_req, res) => {
  if (activeRequests || planRunning) return res.status(409).json({ error: 'Wait for active agent requests to finish before changing the working folder.' });
  if (process.platform !== 'darwin') {
    return res.status(501).json({ error: 'The folder picker only works on macOS. Set the folder in server.js instead.' });
  }
  try {
    const picked = await chooseFolder(WORK_DIR);
    if (picked === null) return res.json({ cancelled: true, path: WORK_DIR });
    if (activeRequests || planRunning) return res.status(409).json({ error: 'An agent request started while choosing a folder. Try again after it finishes.' });
    await setWorkDir(picked);
    res.json({ path: WORK_DIR });
  } catch (err) {
    log('/api/workdir', `could not set working folder: ${errorMessage(err)}`);
    res.status(err.status ?? 500).json({ error: errorMessage(err) });
  }
});

app.get(['/', '/index.html'], (_req, res) => {
  res.sendFile(PAGE);
});

app.post('/log', async (req, res) => {
  if (req.body === undefined || req.body === null || (typeof req.body === 'object' && Object.keys(req.body).length === 0)) {
    return res.status(400).json({ error: 'Empty body' });
  }
  const now = new Date();
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const name =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_` +
    `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}_` +
    `${pad(now.getMilliseconds(), 3)}.json`;
  const logDir = path.join(WORK_DIR, LOG_FOLDER);
  await fs.mkdir(logDir, { recursive: true });
  await fs.writeFile(path.join(logDir, name), JSON.stringify(req.body, null, 2) + '\n', 'utf8');
  res.status(201).json({ file: name });
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, model: MODEL_ID, ollama: OLLAMA_BASE_URL, specialists: [...FANOUT_AGENTS.keys()] });
});

function validChatText(text) {
  return typeof text === 'string' && text.trim() !== '' && text.length <= MAX_MESSAGE_CHARS;
}

// Validate a chat request body. Sends the 400 and returns null when it is invalid.
function parseChatRequest(req, res) {
  const { message, sessionId = randomUUID() } = req.body ?? {};
  if (!validChatText(message)) {
    res.status(400).json({ error: `message must be a non-empty string of at most ${MAX_MESSAGE_CHARS} chars` });
    return null;
  }
  if (typeof sessionId !== 'string' || sessionId.length > 100) {
    res.status(400).json({ error: 'sessionId must be a string of at most 100 chars' });
    return null;
  }
  Object.assign(traceContext.getStore(), { sessionId });
  log('chat', 'validated input', { message }, 'debug');
  return { message, sessionId };
}

const workspaceChats = new Map();
const workspaceSessions = new Map();

function workspaceChat() {
  if (!workspaceChats.has(WORK_DIR)) {
    workspaceChats.set(WORK_DIR, openChatHistory(WORK_DIR, LEGACY_LOG_DIR, (message) => log('chat history', message, {}, 'warn')));
  }
  return workspaceChats.get(WORK_DIR);
}

app.get('/api/chat/history', (req, res) => {
  const history = workspaceChat();
  const id = req.query.workDir === WORK_DIR ? req.query.id : undefined;
  if (id !== undefined && !history.has(id)) return res.status(404).json({ error: 'Conversation not found in this working folder.' });
  res.setHeader('Cache-Control', 'no-cache, private');
  res.json(history.snapshot(id));
});

function activeWorkspaceChat(req, res) {
  const history = workspaceChat();
  // Another tab can change the folder or start a new conversation after this one last refreshed.
  if (req.body?.workDir !== WORK_DIR || req.body?.id !== history.activeId) {
    res.status(409).json({ error: 'The working folder or conversation changed. Wait for history to refresh and try again.' });
    return null;
  }
  if (history.pending) {
    res.status(409).json({ error: 'Wait for the current agent reply to finish.' });
    return null;
  }
  return history;
}

app.post('/api/chat/history/new', (req, res) => {
  const history = activeWorkspaceChat(req, res);
  if (!history) return;
  const oldId = history.activeId;
  history.newConversation();
  workspaceSessions.delete(oldId);
  res.json(history.snapshot());
});

app.post('/api/chat/history', async (req, res) => {
  const { text, message } = req.body ?? {};
  if (!validChatText(text) || !validChatText(message)) {
    return res.status(400).json({ error: `text and message must be non-empty strings of at most ${MAX_MESSAGE_CHARS} chars` });
  }
  const history = activeWorkspaceChat(req, res);
  if (!history) return;
  const id = history.activeId ?? history.newConversation();
  Object.assign(traceContext.getStore(), { sessionId: id });
  log('chat', 'validated input', { message }, 'debug');
  const { session } = getSession(id, workspaceSessions.has(id) ? undefined : history.modelMessages(id), workspaceSessions);
  try {
    history.start(id, text, message);
    session.events.emit = (event) => history.event(id, event);
    res.status(202).json(history.snapshot());
    // The browser polls the journal; closing a tab does not cancel workspace chat.
    let result;
    try {
      const reply = await invokeChat(session, message);
      result = { reply: textOf(reply), stopReason: reply.stopReason };
    } catch (error) {
      log('chat history', 'agent reply failed', { error }, 'error');
      workspaceSessions.delete(id);
      result = { error: errorMessage(error) };
    }
    session.events.emit = () => {};
    history.finish(id, result);
  } finally {
    session.events.emit = () => {};
    releaseSession(session);
  }
});

app.post('/api/chat', async (req, res) => {
  const parsed = parseChatRequest(req, res);
  if (!parsed) return;
  const { message, sessionId } = parsed;
  const { session, isNew } = getSession(sessionId);

  const started = Date.now();
  const request = bindResponseCancellation(res);
  log('/api/chat', `triggered session=${sessionId} new_session=${isNew} chars=${message.length}` +
    (VERBOSE ? ` message="${preview(message)}"` : ''));
  try {
    const result = await withInvocationPolicy({ cancelSignal: request.signal }, () => invokeChat(session, message));
    log('/api/chat', `replied session=${sessionId} in ${Date.now() - started}ms stopReason=${result.stopReason}`);
    if (!res.destroyed) res.json({ sessionId, reply: textOf(result), stopReason: result.stopReason });
  } catch (err) {
    log('/api/chat', `failed session=${sessionId} after ${Date.now() - started}ms: ${errorMessage(err)}`);
    if (!res.destroyed) res.status(500).json({ sessionId, error: errorMessage(err) });
  } finally {
    request.cleanup();
    releaseSession(session);
  }
});

// Same as /api/chat, but streams newline-delimited JSON while the agents work, so the page can
// show what is happening ("Searching the web…") instead of a generic spinner. Lines:
//   {"type":"status","state":"thinking|searching|reading|analyzing","detail":"..."}   zero or more
//   {"type":"reply","sessionId":"...","reply":"...","stopReason":"..."}               or
//   {"type":"error","sessionId":"...","error":"..."}                                  exactly one, last
app.post('/api/chat/stream', async (req, res) => {
  const parsed = parseChatRequest(req, res);
  if (!parsed) return;
  const { message, sessionId } = parsed;
  const { session, isNew } = getSession(sessionId);

  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const request = bindResponseCancellation(res);
  let open = true;
  res.on('close', () => { open = false; });
  const send = (event) => {
    if (open) res.write(`${JSON.stringify(event)}\n`);
  };

  const started = Date.now();
  log('/api/chat/stream', `triggered session=${sessionId} new_session=${isNew} chars=${message.length}` +
    (VERBOSE ? ` message="${preview(message)}"` : ''));
  session.events.emit = send;
  send({ type: 'status', state: 'thinking' });
  try {
    const result = await withInvocationPolicy({ cancelSignal: request.signal }, () => invokeChat(session, message));
    log('/api/chat/stream', `replied session=${sessionId} in ${Date.now() - started}ms stopReason=${result.stopReason}`);
    send({ type: 'reply', sessionId, reply: textOf(result), stopReason: result.stopReason });
  } catch (err) {
    log('/api/chat/stream', `failed session=${sessionId} after ${Date.now() - started}ms: ${errorMessage(err)}`);
    send({ type: 'error', sessionId, error: errorMessage(err) });
  } finally {
    session.events.emit = () => {};
    request.cleanup();
    releaseSession(session);
    if (!res.destroyed) res.end();
  }
});

app.post('/api/fanout', async (req, res) => {
  const { task, agents } = req.body ?? {};
  if (typeof task !== 'string' || task.trim() === '' || task.length > MAX_MESSAGE_CHARS) {
    return res.status(400).json({ error: `task must be a non-empty string of at most ${MAX_MESSAGE_CHARS} chars` });
  }

  const requested = agents ?? [...FANOUT_AGENTS.keys()].map((name) => ({ name }));
  if (!Array.isArray(requested) || requested.length === 0 || requested.length > MAX_FANOUT_AGENTS) {
    return res.status(400).json({ error: `agents must be an array of 1 to ${MAX_FANOUT_AGENTS} entries` });
  }

  const specs = [];
  for (const entry of requested) {
    const name = entry?.name;
    const systemPrompt = entry?.systemPrompt ?? FANOUT_AGENTS.get(name)?.systemPrompt;
    if (typeof name !== 'string' || !/^[a-z0-9-]{1,40}$/.test(name)) {
      return res.status(400).json({ error: 'each agent needs a name: lowercase letters, digits or dashes, max 40 chars' });
    }
    if (typeof systemPrompt !== 'string' || systemPrompt.length > 4000) {
      return res.status(400).json({ error: `agent "${name}" needs a systemPrompt (max 4000 chars) unless it is a built-in specialist` });
    }
    specs.push({ name, systemPrompt });
  }

  log('/api/fanout', `triggered agents=${specs.map((s) => s.name).join(',')} chars=${task.length}` +
    (VERBOSE ? ` task="${preview(task)}"` : ''));
  const started = Date.now();
  log('fanout', 'validated input', { task, agents: specs }, 'debug');
  activeRequests++;
  const request = bindResponseCancellation(res);
  let runs;
  try {
    runs = await Promise.allSettled(
      specs.map(async ({ name, systemPrompt }) => {
        const agent = observe(
          new Agent({ name, model: makeModel(), systemPrompt: `${systemPrompt}\n\n${WORKSPACE_PROMPT}`, tools: workspaceTools, toolExecutor: 'sequential', printer: false }),
        );
        reportModelProgress(agent, null, name);
        const result = await invokeWithDeadline(agent, task, { cancelSignal: request.signal });
        return textOf(result);
      }),
    );
  } finally {
    request.cleanup();
    activeRequests--;
  }
  const failed = runs.filter((run) => run.status === 'rejected').length;
  runs.forEach((run, index) => log('fanout', run.status,
    { agent: specs[index].name, ...(run.status === 'fulfilled' ? { reply: run.value } : { error: run.reason }) },
    run.status === 'fulfilled' ? 'debug' : 'error'));
  log('/api/fanout', `finished in ${Date.now() - started}ms, ${runs.length - failed} ok, ${failed} failed`);

  if (!res.destroyed) res.json({
    task,
    results: runs.map((run, i) =>
      run.status === 'fulfilled'
        ? { agent: specs[i].name, ok: true, reply: run.value }
        : { agent: specs[i].name, ok: false, error: errorMessage(run.reason) },
    ),
  });
});

// Turn body-parser failures (bad JSON, too large) into JSON errors instead of HTML pages.
app.use((err, _req, res, next) => {
  log('http', 'request failed', { error: err }, 'error');
  if (res.headersSent) return next(err);
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Body too large' });
  res.status(err.status ?? 500).json({ error: errorMessage(err) });
});

const server = app.listen(PORT, '127.0.0.1');
server.once('listening', () => {
  watchWorkDir();
  console.log(`Serving on http://127.0.0.1:${PORT} — chat page, /log and the agent harness (${MODEL_ID} via ${OLLAMA_BASE_URL})`);
  log('server', 'detailed diagnostic logging enabled');
});
server.on('error', (error) => {
  log('server', `listener failed: ${errorMessage(error)}`, { error }, 'error');
  process.exitCode = 1;
});
