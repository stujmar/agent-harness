import fs from 'node:fs/promises';
import path from 'node:path';
import { readPlan } from './plan-runner.js';
import { stepInstructions, validatePlan } from './plan.js';
import { ensureTicketDirectory, renderTaskTicket } from './tickets.js';

// TASK tickets link to authoritative step files; BUG tickets remain QA findings.
export async function createTaskTickets({ dir, executors, writers, save }) {
  const plan = await readPlan(dir);
  if (!plan) throw new Error('No planning/plan.md exists to translate into tickets.');
  const problems = validatePlan(plan, executors, writers);
  if (problems.length) throw new Error(`Cannot create task tickets: ${problems.join('; ')}`);
  await ensureTicketDirectory(dir);
  const files = [];
  for (const { file, text, step } of plan.steps) {
    const ticketFile = `tickets/TASK-${step.number}.md`;
    const full = path.join(dir, ticketFile);
    try {
      const stat = await fs.lstat(full);
      if (!stat.isFile()) throw new Error(`${ticketFile}: task ticket must be a regular file.`);
      // Preserve human edits and existing ticket state on repeated planning requests.
      await fs.readFile(full, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await save(ticketFile, renderTaskTicket(step, file, stepInstructions(text)), 'scrum-master');
    }
    files.push(ticketFile);
  }
  return files;
}
