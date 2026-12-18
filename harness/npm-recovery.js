import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveWorkspacePath } from './workspace-tools.js';
import { runCommand } from './terminal.js';

// Never turn a reviewer-suggested command into executable input.
export function auditInstall(commands, feedback = '') {
  const install = commands.findLast(c => /^npm\s+(?:install|i|ci)(?:\s|$)/.test(c.command));
  if (!install || install.exitCode !== 0 || install.signal || install.timedOut ||
      /&&|--prefix|--workspace|(?:^|\s)-w\b|--global|(?:^|\s)-g\b/.test(install.command)) return;
  if (/\b[1-9]\d* (?:\w+ ){0,3}vulnerabilit(?:y|ies)\b|npm audit fix/i.test(install.output) ||
      /\bvulnerabilit(?:y|ies)\b|npm audit/i.test(feedback)) return install;
}

function auditCount(result) {
  if (result.signal || result.timedOut || ![0, 1].includes(result.exitCode)) return null;
  // The terminal retains the tail of long reports, including npm's summary.
  const summary = result.output.match(/"metadata"\s*:\s*\{\s*"vulnerabilities"\s*:\s*(\{[^{}]*\})/);
  if (!summary) return null;
  try {
    const { total } = JSON.parse(summary[1]);
    return Number.isSafeInteger(total) && total >= 0 && (total > 0 || result.exitCode === 0) ? total : null;
  } catch { return null; }
}

export async function recoverInstall({ workDir, folder, execute = runCommand, remaining, beforeFix }) {
  if (typeof folder !== 'string' || path.isAbsolute(folder)) throw new Error('Expected a relative npm folder.');
  const cwd = await resolveWorkspacePath(workDir, folder);
  const relative = path.relative(await fs.realpath(workDir), await fs.realpath(cwd));
  if (relative.split(path.sep)[0].toLowerCase() === 'planning') throw new Error('Invalid dependency directory.');
  // Avoid npm walking up to a different project or updating a linked lockfile.
  for (const file of ['package.json', 'package-lock.json']) {
    if (!(await fs.lstat(path.join(cwd, file))).isFile()) throw new Error(`Expected regular ${file} in ${folder}.`);
  }
  const checks = [];
  const run = async (...args) => {
    const timeoutMs = Math.min(30_000, remaining());
    if (timeoutMs <= 0) throw new Error('Dependency recovery time limit reached.');
    const argv = ['npm', ...args];
    const result = await execute({ argv, cwd, timeoutMs });
    checks.push(`${argv.join(' ')} (exit ${result.exitCode ?? result.signal ?? 'unknown'})`);
    return result;
  };
  const audit = async () => auditCount(await run('audit', '--json', '--loglevel=silent'));
  let count = await audit();
  if (count > 0 && await beforeFix()) {
    await run('audit', 'fix', '--ignore-scripts', '--no-force');
    count = await audit();
  }
  const tree = await run('ls', '--depth=0');
  const installed = tree.exitCode === 0 && !tree.timedOut && !tree.signal;
  const summary = count === null ? 'Current audit unavailable.' : `Current audit: ${count} vulnerabilities.`;
  return { count, installed, summary: `${checks.join('; ')}. ${summary} Dependency tree check ${installed ? 'passed' : 'failed'}.` };
}
