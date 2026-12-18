// Command-line flags and logging for the harness.
//
//   node server.js                 log every request that reaches /api/chat and /api/fanout
//   node server.js --verbose       also log what each Strands agent does: model calls,
//                                  tool calls (including handoffs to sub-agents) and timings
//
// Detailed traces are always persisted; --verbose also prints them to stdout.

import { parseArgs } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  AfterInvocationEvent,
  AfterModelCallEvent,
  AfterToolCallEvent,
  BeforeInvocationEvent,
  BeforeModelCallEvent,
  BeforeToolCallEvent,
  MessageAddedEvent,
} from '@strands-agents/sdk';

export const USAGE = `Usage: node server.js [options]

Options:
  -v, --verbose   log agent activity: model calls, tool calls and sub-agent handoffs
  -h, --help      show this help and exit

Detailed, redacted traces are saved in <working folder>/logs/YYYY-MM-DD_<ULID>.jsonl (UTC date),
with the values that stay the same for the whole run (pid, working folder, model, agent prompts
and tools) in <working folder>/logs/session.json.
Without --verbose stdout shows requests and outcomes only.
With pnpm:  pnpm start -- --verbose   (or: pnpm start --verbose)`;

const PREVIEW_CHARS = 120;
const MAX_TRACE_CHARS = 12_000;
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// The folder inside the working folder that holds traces and session.json.
export const LOG_FOLDER = 'logs';
const SESSION_FILE = 'session.json';
export const traceContext = new AsyncLocalStorage();
let traceFile;
let sessionFile;
let sessionKey;
let session = {};
let verboseConsole = false;

// Starts a new log session in `dir`: one trace file, plus its entry in session.json. Values that do not
// change between requests belong in `details` (for example workDir and model), not in every trace line.
export function initializeLogging({ dir, verbose = false, details = {} }) {
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date();
  let value = (BigInt(now.getTime()) << 80n) | BigInt(`0x${randomBytes(10).toString('hex')}`);
  let id = '';
  for (let i = 0; i < 26; i += 1) {
    id = ULID_ALPHABET[Number(value & 31n)] + id;
    value >>= 5n;
  }
  traceFile = path.join(dir, `${now.toISOString().slice(0, 10)}_${id}.jsonl`);
  fs.writeFileSync(traceFile, '', { flag: 'wx', mode: 0o600 });
  verboseConsole = verbose;
  sessionFile = path.join(dir, SESSION_FILE);
  sessionKey = path.basename(traceFile);
  session = { pid: process.pid, startedAt: now.toISOString(), verbose, ...details };
  saveSession();
  return traceFile;
}

// session.json maps each trace file name to its session. Other sessions in the folder are kept.
function saveSession() {
  let sessions = {};
  try {
    sessions = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  sessions[sessionKey] = session;
  const temp = `${sessionFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(sessions, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, sessionFile);
}

// Agent prompts and tool lists are the same on every request for an agent, so they are stored once per session.
export function recordAgentConfig(name, config) {
  if (!sessionKey || session.agents?.[name]) return;
  session.agents = { ...session.agents, [name]: redact(config) };
  saveSession();
}

function redact(value, key = '', depth = 0) {
  if (/password|secret|authorization|cookie|api[_-]?key|access[_-]?token|refresh[_-]?token/i.test(key)) return '[REDACTED]';
  if (value instanceof Error) return redact({ name: value.name, message: value.message, stack: value.stack, cause: value.cause }, '', depth + 1);
  if (typeof value === 'string') {
    const text = value
      .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [REDACTED]')
      .replace(/((?:password|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[REDACTED]');
    return text.length > MAX_TRACE_CHARS ? `${text.slice(0, MAX_TRACE_CHARS)} [truncated; ${text.length} characters total]` : text;
  }
  if (depth > 8) return '[depth limit]';
  if (Array.isArray(value)) return value.slice(0, 100).map((entry) => redact(entry, '', depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, redact(entry, name, depth + 1)]));
  }
  return value;
}

export function parseCliArgs(argv) {
  // pnpm may pass a bare "--" through to the script; it is not a flag, so drop it.
  const args = argv.filter((arg) => arg !== '--');
  const { values } = parseArgs({
    args,
    options: {
      verbose: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  return values;
}

export function timestamp() {
  return new Date().toISOString();
}

export function log(scope, message, details = {}, level = 'info') {
  const record = redact({ at: timestamp(), level, ...traceContext.getStore(), scope, message, details });
  if (traceFile) {
    try {
      fs.appendFileSync(traceFile, JSON.stringify(record) + '\n', 'utf8');
    } catch (err) {
      console.error(`Diagnostic log write failed: ${err.message}`);
      throw err;
    }
  }
  if (level !== 'debug' || verboseConsole) console.log(`${record.at} [${scope}] ${record.message}`);
}

export function preview(text) {
  const oneLine = String(text).replace(/\s+/g, ' ').trim();
  return oneLine.length > PREVIEW_CHARS ? `${oneLine.slice(0, PREVIEW_CHARS)}…` : oneLine;
}

// Attach trace hooks to every agent. Hooks are per agent instance,
// and an agent used via asTool() is the same instance, so sub-agent calls show up too.
export function observe(agent) {
  const name = agent.name;
  const toolStarted = new Map(); // toolUseId -> start time
  const modelStarted = new Map(); // agent name -> start time
  const invocationStarted = new Map(); // agent name -> start time

  agent.addHook(BeforeInvocationEvent, (event) => {
    invocationStarted.set(name, Date.now());
    log(name, 'invocation start', { messages: event.messages }, 'debug');
  });

  agent.addHook(BeforeModelCallEvent, () => {
    modelStarted.set(name, Date.now());
    log(name, 'model call start', {}, 'debug');
  });

  agent.addHook(AfterModelCallEvent, (event) => {
    const ms = Date.now() - (modelStarted.get(name) ?? Date.now());
    if (event.error) {
      log(name, `model call failed after ${ms}ms: ${event.error.message}`, { ms, error: event.error }, 'error');
    } else {
      log(name, `model call done in ${ms}ms, stopReason=${event.stopData?.stopReason ?? 'unknown'}`, { ms, stopData: event.stopData }, 'debug');
    }
  });

  agent.addHook(BeforeToolCallEvent, (event) => {
    const { name: toolName, toolUseId, input } = event.toolUse;
    toolStarted.set(toolUseId, Date.now());
    log(name, `tool call ${toolName}`, { toolName, toolUseId, input }, 'debug');
  });

  agent.addHook(AfterToolCallEvent, (event) => {
    const { name: toolName, toolUseId } = event.toolUse;
    const ms = Date.now() - (toolStarted.get(toolUseId) ?? Date.now());
    toolStarted.delete(toolUseId);
    const reportedFailure = event.result?.content?.some((block) =>
      typeof block.text === 'string' && /^(?:Could not\b|Did not run\b|Web search failed\b)/i.test(block.text));
    const outcome = event.error ? `error: ${event.error.message}` : reportedFailure ? 'reported failure' : event.result?.status ?? 'unknown';
    log(name, `tool ${toolName} finished in ${ms}ms (${outcome})`,
      { toolName, toolUseId, ms, reportedFailure, error: event.error, result: event.result },
      event.error || reportedFailure || outcome === 'error' ? 'error' : 'debug');
  });

  agent.addHook(MessageAddedEvent, (event) => {
    log(name, 'conversation message', { message: event.message }, 'debug');
  });

  agent.addHook(AfterInvocationEvent, () => {
    const ms = Date.now() - (invocationStarted.get(name) ?? Date.now());
    log(name, `invocation done in ${ms}ms`, { ms }, 'debug');
  });

  return agent;
}
