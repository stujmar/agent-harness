import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_AGENT_DEADLINE_MS = 30 * 60_000;
export const DEFAULT_MODEL_START_MS = 300_000;
export const DEFAULT_AGENT_IDLE_MS = 120_000;
export const MAX_MODEL_OUTPUT_TOKENS = 2048;

const policyStorage = new AsyncLocalStorage();

export function withInvocationPolicy(policy, callback) {
  return policyStorage.run({ ...policyStorage.getStore(), ...policy }, callback);
}

export function currentInvocationPolicy() {
  return policyStorage.getStore() ?? {};
}

export async function assertWriteAllowed(file, workDir) {
  const { protectedPaths = [] } = currentInvocationPolicy();
  if (!protectedPaths.length) return;

  const root = await fs.realpath(workDir);
  let candidate = path.resolve(workDir, file);
  const unresolved = [];
  let resolved;
  for (;;) {
    try {
      resolved = path.resolve(await fs.realpath(candidate), ...unresolved);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      unresolved.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
  const target = path.relative(root, resolved).split(path.sep).join('/').toLowerCase();
  for (const protectedPath of protectedPaths) {
    const protectedRoot = path.posix.normalize(String(protectedPath).replaceAll('\\', '/'))
      .replace(/^\.\/+/, '').replace(/\/+$/, '').toLowerCase();
    if (protectedRoot && (target === protectedRoot || target.startsWith(`${protectedRoot}/`))) {
      throw new Error(`path is protected by this invocation policy: ${protectedPath}`);
    }
  }
}

export class InvocationDeadlineError extends Error {
  constructor(timeoutMs) {
    super(`Agent invocation exceeded its ${timeoutMs} ms deadline.`);
    this.name = 'TimeoutError';
    this.code = 'AGENT_DEADLINE';
    this.timeoutMs = timeoutMs;
  }
}

export class InvocationCancelledError extends Error {
  constructor(cause) {
    super('Agent invocation was cancelled.', { cause });
    this.name = 'InvocationCancelledError';
  }
}

export class InvocationIdleError extends Error {
  constructor(timeoutMs, phase) {
    super(phase === 'waiting'
      ? `No model output received for ${timeoutMs / 1000}s. Check Ollama availability and load before resuming.`
      : `Agent made no model or tool progress for ${timeoutMs} ms (${phase}).`);
    this.phase = phase;
    this.name = 'TimeoutError';
    this.code = 'AGENT_IDLE';
  }
}

export function boundedDeadlineMs(timeoutMs, defaultMs = DEFAULT_AGENT_DEADLINE_MS) {
  return Number.isFinite(timeoutMs) && timeoutMs >= 0
    ? Math.min(timeoutMs, defaultMs)
    : defaultMs;
}

export async function invokeWithDeadline(agent, input, {
  timeoutMs = DEFAULT_AGENT_DEADLINE_MS,
  cancelSignal,
  onSignal,
  idleTimeoutMs = DEFAULT_AGENT_IDLE_MS,
  modelStartMs = Number(process.env.MODEL_START_TIMEOUT_MS ?? DEFAULT_MODEL_START_MS),
  onCancellationError = (error) => console.error('Agent cancellation failed:', error),
} = {}) {
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) throw new Error('idleTimeoutMs must be positive.');
  if (!Number.isFinite(modelStartMs) || modelStartMs <= 0) throw new Error('MODEL_START_TIMEOUT_MS must be positive.');
  const parentPolicy = currentInvocationPolicy();
  cancelSignal ??= parentPolicy.cancelSignal;
  const boundedMs = Math.max(0, Math.min(boundedDeadlineMs(timeoutMs),
    parentPolicy.deadlineAt === undefined ? Infinity : parentPolicy.deadlineAt - Date.now()));
  if (cancelSignal?.aborted) throw new InvocationCancelledError(cancelSignal.reason);
  if (boundedMs === 0) throw new InvocationDeadlineError(boundedMs);

  const deadlineController = new AbortController();
  const signal = cancelSignal
    ? AbortSignal.any([deadlineController.signal, cancelSignal])
    : deadlineController.signal;
  const deadlineAt = Date.now() + boundedMs;
  onSignal?.(signal, { deadlineAt, timeoutMs: boundedMs });

  let rejectDeadline;
  let rejectCancelled;
  const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
  const cancelled = new Promise((_, reject) => { rejectCancelled = reject; });
  let timer;
  let idleTimer;
  let finished = false;
  const stop = (error, reject) => {
    reject(error);
    deadlineController.abort(error);
    try {
      agent.cancel?.({ message: error.message, cancelBackgroundTasks: true });
    } catch (cancelError) {
      onCancellationError(cancelError);
    }
  };
  const cancel = (reason) => {
    stop(new InvocationCancelledError(reason), rejectCancelled);
  };
  const onExternalAbort = () => cancel(cancelSignal.reason);
  cancelSignal?.addEventListener('abort', onExternalAbort, { once: true });

  let statusTimer;
  const reportProgress = (phase = 'active', onSilence) => {
    if (finished || signal.aborted) return;
    clearTimeout(idleTimer);
    clearTimeout(statusTimer);
    const limit = Math.min(phase === 'waiting' ? modelStartMs : idleTimeoutMs, boundedMs);
    idleTimer = setTimeout(() => stop(new InvocationIdleError(limit, phase), rejectDeadline), limit);
    // Arm the child first so it can report a timeout before its parent cancels it.
    // Only the innermost invocation sends waiting notices.
    parentPolicy.reportProgress?.(phase);
    if (!onSilence) return;
    const started = Date.now();
    const notify = () => {
      if (finished || signal.aborted) return;
      const now = Date.now();
      const remaining = Math.min(deadlineAt, started + limit) - now;
      if (remaining <= 0) return;
      onSilence(phase, Math.floor((now - started) / 1000), Math.ceil(remaining / 1000));
      statusTimer = setTimeout(notify, 15_000);
    };
    statusTimer = setTimeout(notify, 15_000);
  };
  timer = setTimeout(() => stop(new InvocationDeadlineError(boundedMs), rejectDeadline),
    Math.max(0, deadlineAt - Date.now()));
  reportProgress();

  try {
    const invocation = Promise.resolve().then(() => withInvocationPolicy({
      cancelSignal: signal, deadlineAt, reportProgress,
    }, () => agent.invoke(input, { cancelSignal: signal })));
    return await Promise.race([invocation, deadline, cancelled]);
  } finally {
    finished = true;
    clearTimeout(statusTimer);
    clearTimeout(timer);
    clearTimeout(idleTimer);
    cancelSignal?.removeEventListener('abort', onExternalAbort);
  }
}
