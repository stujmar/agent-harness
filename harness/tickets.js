import fs from 'node:fs/promises';
import path from 'node:path';
import { sectionBody, setField, setSection } from './plan.js';

export const TICKET_DIR = 'tickets';
const FILE = /^BUG-([1-9]\d*)\.md$/;
const PRIORITIES = ['critical', 'blocking', 'high', 'medium', 'low'];

export function ticketPath(id) {
  return `${TICKET_DIR}/BUG-${id}.md`;
}

export function newTicket(bug) {
  return [
    `# BUG-${bug.id}`,
    `Priority: ${bug.priority}`,
    `Status: ${bug.status}`,
    `Step: ${bug.step}`,
    'Assigned: developer',
    'Blocked by: none',
    '',
    '## Finding',
    '',
    bug.finding.replace(/\s+/g, ' ').trim(),
    '',
    '## Technical review',
    '',
    'Pending',
    '',
  ].join('\n');
}

export function parseTicket(text, file) {
  const fileMatch = FILE.exec(file);
  const field = (name) => text.match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1].trim();
  const id = Number(fileMatch?.[1]);
  const priority = field('Priority');
  const status = field('Status');
  const step = field('Step');
  const assigned = field('Assigned');
  const blockedBy = field('Blocked by');
  const links = blockedBy === 'none' ? [] : blockedBy?.split(',').map((part) => part.trim());
  const dependencies = [];
  for (const link of links ?? []) {
    const match = /^\[BUG-([1-9]\d*)\]\(BUG-\1\.md\)$/.exec(link);
    if (!match) throw new Error(`${file}: invalid Blocked by link "${link}".`);
    dependencies.push(Number(match[1]));
  }
  if (!fileMatch || !text.startsWith(`# BUG-${id}\n`) || !PRIORITIES.includes(priority) ||
      !['open', 'in progress', 'review', 'fixed', 'superseded'].includes(status) || !/^[1-9]\d*$/.test(step ?? '') ||
      assigned !== 'developer' || !links || !sectionBody(text, 'Finding') || !sectionBody(text, 'Technical review')) {
    throw new Error(`${file}: invalid ticket fields or sections.`);
  }
  return { id, priority, status, step: Number(step), assigned, dependencies, finding: sectionBody(text, 'Finding'), text };
}

export async function readTickets(dir) {
  const folder = path.join(dir, TICKET_DIR);
  try {
    const stat = await fs.lstat(folder);
    if (!stat.isDirectory()) throw new Error(`${folder}: tickets must be a directory, not a symlink or file.`);
  } catch (err) {
    if (err.code === 'ENOENT') return new Map();
    throw err;
  }
  const tickets = new Map();
  for (const file of await fs.readdir(folder)) {
    if (!FILE.test(file)) continue;
    const full = path.join(folder, file);
    if (!(await fs.lstat(full)).isFile()) throw new Error(`${full}: ticket must be a regular file.`);
    const ticket = parseTicket(await fs.readFile(full, 'utf8'), file);
    tickets.set(ticket.id, ticket);
  }
  return tickets;
}

export async function ensureTicketDirectory(dir) {
  const folder = path.join(dir, TICKET_DIR);
  try {
    await fs.mkdir(folder);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (!(await fs.lstat(folder)).isDirectory()) throw new Error(`${folder}: tickets must be a directory, not a symlink or file.`);
  }
}

export function validateDependencies(tickets) {
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error(`Ticket dependency cycle at BUG-${id}.`);
    if (visited.has(id)) return;
    const ticket = tickets.get(id);
    if (!ticket) throw new Error(`Ticket dependency BUG-${id} does not exist.`);
    visiting.add(id);
    ticket.dependencies.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  tickets.forEach((ticket) => visit(ticket.id));
}

export function readyTickets(tickets, step) {
  return [...tickets.values()].filter((ticket) => ticket.step === step && ticket.status === 'open' &&
    ticket.dependencies.every((id) => ['fixed', 'superseded'].includes(tickets.get(id).status)));
}

export function taskTicketPath(step) {
  return `${TICKET_DIR}/TASK-${step}.md`;
}

// A fresh TASK ticket for a parsed plan step whose instructions live in `file` (inside planning/).
export function renderTaskTicket(step, file, instructions) {
  const parentStep = instructions.match(/^Parent step:\s*(\d+)\s*$/m)?.[1];
  return [
    `# TASK-${step.number}: ${step.title}`,
    `Status: ${step.status}`,
    `Assigned: ${step.agent}`,
    `Step: [${step.title}](../${file})`,
    ...(parentStep ? [`Parent step: ${parentStep}`] : []),
    `Blocked by: ${step.number > 1 ? `[TASK-${step.number - 1}](TASK-${step.number - 1}.md)` : 'none'}`,
    '', '## Acceptance criteria', '', step.doneWhen,
    '', '## Instructions', '', instructions, '',
  ].join('\n');
}

// Moves a plan step's TASK ticket between swim lanes and owners. Steps without a ticket are skipped,
// so plans that were never ticketed still run. Resolves with the new text, or null when there is none.
export async function updateTaskTicket(dir, step, { status, assigned, notes } = {}, save) {
  const file = taskTicketPath(step);
  let text;
  try {
    const full = path.join(dir, file);
    if (!(await fs.lstat(full)).isFile()) return null;
    text = await fs.readFile(full, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let updated = text;
  if (status) updated = setField(updated, 'Status', status);
  if (assigned) updated = setField(updated, 'Assigned', assigned);
  if (notes) updated = setSection(updated, 'Tech lead notes', notes);
  if (updated !== text) await save(file, updated, assigned ?? 'scrum-master');
  return updated;
}

// Every TASK and BUG ticket as a card for the board. Unreadable tickets are skipped rather than
// failing the whole board.
export async function listTickets(dir) {
  try {
    const atomicDir = path.join(dir, 'atomic');
    if (!(await fs.lstat(atomicDir)).isDirectory()) throw new Error(`${atomicDir}: atomic plan must be a directory.`);
    const manifest = path.join(atomicDir, 'manifest.json');
    if ((await fs.lstat(manifest)).isFile()) return listTickets(path.join(dir, 'atomic'));
    throw new Error(`${manifest}: manifest must be a regular file.`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const folder = path.join(dir, TICKET_DIR);
  let names;
  try {
    if (!(await fs.lstat(folder)).isDirectory()) return [];
    names = await fs.readdir(folder);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const cards = [];
  for (const name of names) {
    const match = /^(TASK|BUG)-([1-9]\d*)\.md$/.exec(name);
    if (!match) continue;
    let text;
    try {
      const full = path.join(folder, name);
      if (!(await fs.lstat(full)).isFile()) continue;
      text = await fs.readFile(full, 'utf8');
    } catch {
      continue;
    }
    const field = (key) => text.match(new RegExp(`^${key}: (.+)$`, 'm'))?.[1].trim() ?? '';
    const [, kind, id] = match;
    const heading = text.match(/^# (.+)$/m)?.[1] ?? `${kind}-${id}`;
    const stepField = field('Step');
    cards.push({
      id: `${kind}-${id}`,
      kind: kind.toLowerCase(),
      number: Number(id),
      title: kind === 'TASK'
        ? heading.replace(/^TASK-\d+:\s*/, '')
        : sectionBody(text, 'Finding').replace(/\s+/g, ' ').slice(0, 140),
      status: field('Status').toLowerCase() || 'pending',
      assigned: field('Assigned'),
      priority: field('Priority') || null,
      step: Number(field('Parent step')) || Number(stepField.match(/^\d+/)?.[0]) || (kind === 'TASK' ? Number(id) : null),
    });
  }
  const parentSteps = new Map(cards.filter((card) => card.kind === 'task').map((card) => [card.number, card.step]));
  for (const card of cards) {
    if (card.kind === 'bug' && parentSteps.has(card.step)) card.step = parentSteps.get(card.step);
  }
  return cards.sort((a, b) => (a.step ?? 0) - (b.step ?? 0) || a.kind.localeCompare(b.kind) || a.number - b.number);
}

export function updateTicket(ticket, { status, priority, review } = {}) {
  let text = ticket.text;
  if (status) text = setField(text, 'Status', status);
  if (priority) text = setField(text, 'Priority', priority);
  if (review) text = setSection(text, 'Technical review', review);
  return parseTicket(text, `BUG-${ticket.id}.md`);
}
