import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { OVERVIEW_FILE, parseStep, setField, setSection, stepInstructions, validatePlan, markIndexDone } from './plan.js';
import { readPlan, renderStepFile, runPlan } from './plan-runner.js';
import { createTaskTickets } from './task-tickets.js';
import { COMMAND_HELP, normalizeTicketVerify, parseCommand, sameCommand } from './terminal.js';

export const ATOMIC_DIR = 'atomic';
const MANIFEST = 'manifest.json';
const CHECKPOINT = 'breakdown-checkpoint.json';
const MAX_TASKS_PER_STEP = 8;
const TICKET_TYPE_GUIDANCE = 'Choose a type from this ticket’s acceptance criteria: "scaffold" creates a usable starting structure, "feature" implements specified behavior, "verification" checks existing work without rewriting it, and "decision" records a choice. "implementation" remains valid for existing or other file-producing work. A scaffold must not stand in for unfinished features: assign those to tracked feature tickets. When a scaffold must load, initialize, or otherwise behave, specify a supported Verify command that checks that behavior; syntax alone is not proof. "design" is a review, not a type.';
const TICKET_JSON = 'Reply with JSON only: {"tasks":[{"title":"...","agent":"developer","type":"implementation","review":"qa","files":["path"],"doneWhen":"checkable outcome","context":"specific work"}]}. A verification ticket must include a "verify" field, for example "verify":"npm list example-package"; do not put the command only in "context".';

function ticketType(spec) {
  if (String(spec.agent ?? '').trim().toLowerCase() === 'designer' &&
      String(spec.type ?? '').trim().toLowerCase() === 'design') return 'implementation';
  return spec.type;
}

// Models sometimes echo the rendered heading into the title ("# Step 22: Verify UI").
const ticketTitle = (title) => (typeof title === 'string' ? title.replace(/^\s*#*\s*Step\s+\d+\s*:\s*/i, '').trim() : title);

function withReviews(review, required) {
  const listed = (Array.isArray(review) ? review : String(review ?? '').split(/[,\s]+/))
    .map((kind) => String(kind).trim().toLowerCase()).filter((kind) => kind && kind !== 'none');
  const merged = [...new Set([...listed, ...required])];
  return merged.length ? merged.join(', ') : review;
}

function ticketVerify(spec, type) {
  const verification = String(type ?? '').trim().toLowerCase() === 'verification';
  if (typeof spec.verify === 'string') {
    const verify = spec.verify.trim();
    if (!verification && /^(none|n\/a)$/i.test(verify)) return '';
    if (verify) return normalizeTicketVerify(verify);
  } else if (spec.verify != null) {
    return spec.verify;
  }
  if (verification && typeof spec.context === 'string') {
    // Recover literal, read-only dependency checks, never executable instructions from prose.
    const command = spec.context.trim();
    const parsed = parseCommand(command);
    if (!parsed.error && (parsed.commands ?? [parsed.argv]).every(([program, sub, ...args]) =>
      program === 'npm' && ['list', 'ls'].includes(sub) &&
      args.every((arg) => /^(?:@[\w.-]+\/)?[\w.-][\w.@-]*$/.test(arg)))) return command;
  }
  return spec.verify;
}

export class TicketBreakdownError extends Error {
  constructor(step, errors, saved = 0, draft = 0) {
    super(`Ticket breakdown for plan step ${step} failed after agent-assisted recovery:\n${errors.map((error) =>
      `- ${error.replace(/ Allowed programs:.*$/, '')}`).join('\n')}\n${saved
      ? `${saved} validated tickets are checkpointed. Retry to resume at plan step ${step}; no partial backlog is executable.`
      : draft ? 'No partial backlog is executable; the original plan is preserved.' : 'No ticket backlog was saved; the original plan is preserved.'}` +
      (draft ? ` The unfinished proposal (${draft} tickets) is saved for correction on retry.` : ''));
    this.name = 'TicketBreakdownError';
  }
}

function parentFingerprint(plan) {
  const overview = plan.overviewText.replace(/\[[xX]\]/g, '[ ]');
  const steps = plan.steps.map(({ file, text }) => [file, stepInstructions(setField(text, 'Status', 'pending'))]);
  return createHash('sha256').update(JSON.stringify({ overview, steps })).digest('hex');
}

async function validateAtomicParent(dir) {
  const manifest = JSON.parse(await fs.readFile(path.join(dir, ATOMIC_DIR, MANIFEST), 'utf8'));
  const plan = await readPlan(dir);
  if (manifest.version !== 1 || typeof manifest.parentFingerprint !== 'string' || !plan ||
      manifest.parentFingerprint !== parentFingerprint(plan)) {
    throw new Error('The original plan changed after ticket breakdown; preserve the existing tickets and reconcile the plan before execution.');
  }
}

function objectFrom(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

// Small models sometimes reply with a bare array instead of {"tasks": [...]}.
function tasksFrom(text) {
  const object = objectFrom(text);
  if (Array.isArray(object?.tasks)) return object.tasks;
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return object?.tasks;
  try {
    const parsed = JSON.parse(match[0]);
    return Array.isArray(parsed) ? parsed : object?.tasks;
  } catch { return object?.tasks; }
}

const OVERSIZED = /lists more than two deliverables/;

function isDependencyPath(name) {
  const normalized = path.posix.normalize(name.replaceAll('\\', '/'));
  return /(?:^|\/)(?:node_modules|\.venv)(?:\/|$)/.test(normalized);
}

async function exists(file) {
  try { await fs.access(file); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function hasAtomicPlan(dir) {
  const atomicDir = path.join(dir, ATOMIC_DIR);
  try {
    if (!(await fs.lstat(atomicDir)).isDirectory()) throw new Error('Atomic plan must be a directory, not a symlink or file.');
    if (!(await fs.lstat(path.join(atomicDir, MANIFEST))).isFile()) throw new Error('Atomic plan manifest must be a regular file.');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Generate and validate all task specifications before writing any execution records.
export async function createAtomicPlan({ dir, executors, writers, run, save, progress = () => {} }) {
  if (await hasAtomicPlan(dir)) return validateAtomicParent(dir);
  const plan = await readPlan(dir);
  if (!plan) throw new Error('No plan exists to break down into tickets.');
  const problems = validatePlan(plan, executors, writers);
  if (problems.length) throw new Error(`Cannot break down invalid plan: ${problems.join('; ')}`);
  const checkpointPath = path.join(dir, CHECKPOINT);
  const fingerprint = parentFingerprint(plan);
  let checkpoint = { version: 1, parentFingerprint: fingerprint, groups: [] };
  if (await exists(checkpointPath)) {
    if (!(await fs.lstat(checkpointPath)).isFile()) throw new Error(`${CHECKPOINT} must be a regular file.`);
    checkpoint = JSON.parse(await fs.readFile(checkpointPath, 'utf8'));
    if (checkpoint?.version !== 1 || !Array.isArray(checkpoint.groups) || checkpoint.groups.length > plan.steps.length) {
      throw new Error(`Invalid ${CHECKPOINT}; preserve it for inspection before retrying.`);
    }
    if (checkpoint.parentFingerprint !== fingerprint) {
      throw new Error(`The original plan changed; archive ${CHECKPOINT} before starting a new breakdown.`);
    }
    if ('draft' in checkpoint && (checkpoint.groups.length === plan.steps.length ||
        checkpoint.draft?.step !== plan.steps[checkpoint.groups.length].step.number ||
        typeof checkpoint.draft?.expanded !== 'boolean' || !Array.isArray(checkpoint.draft.tasks) ||
        !checkpoint.draft.tasks.length || checkpoint.draft.tasks.length > 99)) {
      throw new Error(`Invalid unfinished proposal in ${CHECKPOINT}; preserve it for inspection before retrying.`);
    }
  }
  const persist = async () => {
    const temp = `${checkpointPath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(checkpoint), { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, checkpointPath);
    } finally {
      await fs.rm(temp, { force: true });
    }
  };
  const entries = [];
  for (const [index, { file, text, step }] of plan.steps.entries()) {
    if (step.status === 'done') throw new Error('Existing completed steps cannot be automatically reticketed.');
    const dependencies = step.files.filter(isDependencyPath);
    const authored = step.files.filter((name) => !isDependencyPath(name));
    const instructions = dependencies.length
      ? `${setField(stepInstructions(text), 'Files', authored.join(', ') || 'none')}\nVerify installation rather than writing these package-managed paths: ${dependencies.join(', ')}.`
      : stepInstructions(text);
    const base = [
      'Choose the fewest tickets that deliver this increment. Prefer a working end-to-end slice over scaffolding. Preserve the prototype smoke check before refinements; use its actual result to guide the next iteration. Do not duplicate earlier creation or verification work.',
      'Use separate tickets for distinct implementation and setup activities, such as configuring package.json and installing a dependency. Combine only tightly coupled work. Each ticket must be achievable in one invocation and have its own checkable acceptance criterion. Do not expand a structure-only step into application implementation, asset creation, or optional build/test/lint configuration.',
      'Preserve all original requirements, required files, verification commands and reviews across the tickets. The final ticket must also verify the original Done when against all completed work. Do not invent optional architecture, dependencies or features. A command-only task has Files: none and a concrete Verify command; a file task lists only files it actually creates or changes. Do not list dependency caches as deliverables.',
      'Each ticket lists at most two files it creates or changes, not files it only inspects. List a folder deliverable with a trailing slash, such as "src/"; use "./" for the selected working folder, which already exists. A final verification of earlier deliverables uses files: []. Include QA review for developer work or design review for designer work. The last ticket must include all original reviews.',
      `Only set verify to an actual supported command, not "none" or a description. Omit it otherwise; verification tasks require a command. ${COMMAND_HELP}`,
      'File existence is already checked for listed deliverables, so implementation tickets do not need a redundant Verify command. Decision tickets must save a decision document and omit verify. Include a supported Verify command for any behavior the scaffold itself promises; do not claim a browser smoke test if no executable browser check is available. For a combined file-existence verification, use the single node -e command above with all required paths as arguments; do not make a separate ticket per existence check.',
      'Use write_file to save package.json; npm init is not supported. Use npm list or npm ls to verify installed dependencies without reinstalling them.',
      `Plan goal: ${plan.overview.goal}`,
      `Original step (${file}):\n${instructions}`,
      `Available executors: ${[...executors].join(', ')}.`,
      TICKET_TYPE_GUIDANCE,
      TICKET_JSON,
    ].join('\n\n');
    const evaluate = (tasks, maxTasks = MAX_TASKS_PER_STEP) => {
      const errors = [];
      let fresh;
      if (!Array.isArray(tasks)) {
        errors.push('Reply with a valid JSON object containing a "tasks" array.');
      } else if (!tasks.length || tasks.length > maxTasks) {
        errors.push(`Provide 1-${maxTasks} tasks; received ${tasks.length}. Combine tightly coupled work without dropping requirements or truncating the backlog.`);
      } else if (tasks.some((task) => !task || typeof task !== 'object' || Array.isArray(task))) {
        tasks.forEach((task, i) => {
          if (!task || typeof task !== 'object' || Array.isArray(task)) {
            errors.push(`${String(entries.length + i + 1).padStart(2, '0')}-task.md must be a task object.`);
          }
        });
      } else {
        fresh = tasks.map((spec, i) => {
          const number = entries.length + i + 1;
          const taskFile = `${String(number).padStart(2, '0')}-task.md`;
          const context = `${String(spec.context ?? '').trim()}\n\nParent step ${step.number}: ${step.title}` +
            (dependencies.length && i === tasks.length - 1 ? `\nConfirm installation of these package-managed paths without writing them directly: ${dependencies.join(', ')}.` : '') +
            (i === tasks.length - 1 ? `\nOriginal acceptance criteria for all tasks together: ${step.doneWhen}\nVerify the original acceptance criteria against all completed work before passing this final ticket.`
              : '\nReview only this ticket. The final ticket checks the combined outcome.');
          const type = ticketType(spec) ?? (step.type === 'scaffold' && spec.files?.length ? 'scaffold' : 'implementation');
          const verify = ticketVerify(spec, type);
          // The final ticket must carry every original review; add any it left out rather than retry.
          const review = i === tasks.length - 1 ? withReviews(spec.review, step.reviews) : spec.review;
          let taskText = setField(renderStepFile(number, { ...spec, title: ticketTitle(spec.title), type, verify, review, context }, []), 'Parent step', String(step.number));
          let parsed = parseStep(taskText, taskFile);
          if (parsed.files.some(isDependencyPath)) {
            if (!dependencies.length && !parsed.verify) {
              errors.push(`${taskFile} must verify package-managed paths with a supported command instead of listing them as deliverables.`);
            }
            taskText = setField(taskText, 'Files', parsed.files.filter((name) => !isDependencyPath(name)).join(', ') || 'none');
            parsed = parseStep(taskText, taskFile);
          }
          return { file: taskFile, text: taskText, step: parsed };
        });
        errors.push(...validatePlan({ overview: plan.overview, steps: fresh }, executors, writers));
        const files = new Set(fresh.flatMap((entry) => entry.step.files));
        if (step.type === 'feature' && fresh.some(({ step: task }) => task.type === 'scaffold') &&
            !fresh.some(({ step: task }) => ['feature', 'implementation'].includes(task.type))) {
          errors.push('A feature cannot be replaced solely by scaffolding; retain an implementation or feature task.');
        }
        const missing = authored.filter((name) => !files.has(name));
        if (missing.length) errors.push(`Original required files missing: ${missing.join(', ')}.`);
        const reviews = step.reviews.filter((kind) => !fresh.some((entry) => entry.step.reviews.includes(kind)));
        if (reviews.length) errors.push(`Original reviews missing: ${reviews.join(', ')}.`);
        const finalReviews = step.reviews.filter((kind) => !fresh.at(-1).step.reviews.includes(kind));
        if (finalReviews.length) errors.push(`The final task must include original reviews: ${finalReviews.join(', ')}.`);
        for (const entry of fresh) {
          if (entry.step.files.length > 2) errors.push(`${entry.file} lists more than two deliverables; break it into smaller tasks.`);
          const review = entry.step.agent === 'developer' ? 'qa' : entry.step.agent === 'designer' ? 'design' : null;
          if (review && !entry.step.reviews.includes(review)) errors.push(`${entry.file} needs ${review} review.`);
        }
        if (step.verify && !fresh.some((entry) => sameCommand(entry.step.verify, step.verify))) errors.push(`Original Verify command missing: ${step.verify}.`);
        if (dependencies.length && !fresh.some(({ step }) => step.verify)) {
          errors.push(`Verify installation of ${dependencies.join(', ')} with a supported command, not a file write.`);
        }
      }
      return { fresh, errors };
    };
    if (index < checkpoint.groups.length) {
      const restored = evaluate(checkpoint.groups[index], 99 - entries.length);
      if (restored.errors.length) throw new Error(`Invalid checkpoint for plan step ${step.number}: ${restored.errors.join('; ')}`);
      entries.push(...restored.fresh);
      progress(`Plan step ${step.number}: reused ${restored.fresh.length} checkpointed tickets.`);
      continue;
    }
    let accepted;
    let errors = [];
    let tasks;
    let lastReply = '';
    let recoveryGuidance = '';
    let expanded = checkpoint.draft?.expanded ?? false;
    let replyProblem = '';
    const saveDraft = async () => {
      checkpoint.draft = { step: step.number, expanded, tasks };
      await persist();
    };
    const checkProposal = (proposal) => {
      tasks = proposal;
      let checked = evaluate(tasks, expanded ? 99 - entries.length : MAX_TASKS_PER_STEP);
      if (checked.fresh && tasks.length < 99 - entries.length && step.verify && !parseCommand(step.verify).error &&
          checked.errors.length && checked.errors.every((error) => error === `Original Verify command missing: ${step.verify}.`)) {
        tasks = [...tasks, {
          title: `Verify ${step.title}`,
          agent: step.agent,
          type: 'verification',
          review: step.reviews.join(', ') || 'none',
          files: [],
          verify: step.verify,
          doneWhen: step.doneWhen,
          context: `After all tickets for "${step.title}" complete, run the retained original Verify command and check the original acceptance criteria.\n` +
            `Inspect the completed deliverables without rewriting them: ${authored.join(', ') || 'none'}.\n\n${step.context}`,
        }];
        expanded = true;
        checked = evaluate(tasks, 99 - entries.length);
      }
      errors = checked.errors;
      if (!errors.length) accepted = checked.fresh;
      else if (executors.has('developer') && errors.every((error) =>
        /^\d+-task\.md is a decision: move installation\/runtime verification to a separate verification step\.$/.test(error))) {
        const separated = tasks.flatMap((task, i) => {
          const decision = checked.fresh[i].step;
          if (decision.type !== 'decision' || !decision.verify) return [task];
          return [{ ...task, verify: '' }, {
            ...task, title: `Verify ${decision.title}`, agent: 'developer', review: [...new Set([...decision.reviews, 'qa'])].join(', '),
            type: 'verification', files: [], verify: decision.verify,
            context: `After the decision is saved, verify ${decision.files.join(', ')}: ${decision.context}`,
          }];
        });
        const split = evaluate(separated, 99 - entries.length);
        if (!split.errors.length) {
          tasks = separated;
          accepted = split.fresh;
        }
      }
    };
    if (checkpoint.draft) {
      checkProposal(checkpoint.draft.tasks);
      lastReply = JSON.stringify({ tasks });
      progress(`Plan step ${step.number}: resuming the checkpointed proposal (${tasks.length} tickets).`);
    }
    const requestProposal = async (label, guidance = '') => {
      const rejected = [];
      (tasks ?? []).forEach((_, i) => {
        const file = `${String(entries.length + i + 1).padStart(2, '0')}-task.md`;
        if (errors.some((error) => error.startsWith(`${file} `))) rejected.push(i);
      });
      const scoped = rejected.length > 0 && rejected.length < tasks.length;
      const instruction = scoped
        ? `ATOMIC TICKETING RECOVERY. Return only corrected replacements for the listed tickets. The "tasks" array must contain exactly ${rejected.length} replacement objects, in the order shown. All other tickets are kept unchanged.`
        : `ATOMIC TICKETING. Break plan step ${step.number} into 1-${MAX_TASKS_PER_STEP} ordered, independently reviewable development or design tickets.`;
      const prompt = [instruction, base, !scoped && lastReply && `Previous proposal:\n${lastReply.slice(0, 16000)}`,
        errors.length && `Correct every error:\n${errors.join('\n')}`, replyProblem, guidance,
        scoped && `Tickets to replace:\n${JSON.stringify(rejected.map((i) => ({
          file: `${String(entries.length + i + 1).padStart(2, '0')}-task.md`, task: tasks[i],
        })))}`,
      ].filter(Boolean).join('\n\n');
      const reply = await run('scrum-master', prompt, label, { allowedTools: [] });
      if (reply.error) throw new Error(`Cannot break down step ${step.number}: ${reply.error}`);
      const proposal = tasksFrom(reply.text ?? '');
      if (scoped && (!Array.isArray(proposal) || proposal.length !== rejected.length ||
          proposal.some((task) => !task || typeof task !== 'object' || Array.isArray(task)))) {
        replyProblem = `Expected ${rejected.length} replacement ticket objects; kept the checkpointed proposal.`;
        return;
      }
      if (tasks?.length && (!Array.isArray(proposal) || !proposal.length || (!scoped && proposal.length > MAX_TASKS_PER_STEP))) {
        replyProblem = `${evaluate(proposal).errors[0]} Kept the checkpointed proposal.`;
        return;
      }
      replyProblem = '';
      if (!scoped) expanded = false;
      if (scoped) {
        const revised = [...tasks];
        rejected.forEach((index, i) => { revised[index] = proposal[i]; });
        checkProposal(revised);
      } else {
        checkProposal(Array.isArray(proposal) ? proposal : undefined);
      }
      lastReply = tasks ? JSON.stringify({ tasks }) : reply.text ?? '';
      if (!accepted && tasks?.length && tasks.length <= 99) await saveDraft();
    };
    // An expanded draft has already passed through scoped split recovery. Resume that
    // recovery rather than asking Scrum to reduce the group to the initial proposal limit.
    // A scoped retry must return one object per rejected ticket, so it cannot split an
    // oversized ticket; leave those errors to the dedicated split recovery below.
    const onlyOversized = () => Array.isArray(tasks) && errors.length > 0 && errors.every((error) => OVERSIZED.test(error));
    for (let attempt = 0; attempt < 2 && !accepted && !expanded && !onlyOversized(); attempt++) {
      const correction = attempt ? `; correcting ${errors[0].replace(/ Allowed programs:.*$/, '').slice(0, 160)}` : '';
      await requestProposal(`Breaking down plan step ${step.number}: ${step.title} (attempt ${attempt + 1} of 2${correction})`);
      if (!accepted && attempt === 0 && !onlyOversized()) progress(`Plan step ${step.number} breakdown needs correction: ${errors[0].replace(/ Allowed programs:.*$/, '')} Retrying once.`);
    }
    if (!accepted) {
      progress(`Plan step ${step.number} needs more help; the tech lead is reviewing the rejected tickets.`);
      const guidance = await run('tech-lead', [
        'BREAKDOWN RECOVERY. Advise the scrum master how to correct this ticket proposal without changing the plan or implementing work.',
        `Original step:\n${instructions}`,
        `Rejected proposal:\n${lastReply.slice(0, 16000)}`,
        `Validation errors:\n${errors.map((error) => `- ${error}`).join('\n')}`,
        `Local execution capabilities: ${COMMAND_HELP}`,
        'Distinguish files to inspect from files a ticket must save. Preserve all requirements and reviews; give concise practical guidance using only the supplied local capabilities. Do not propose CI services or new tooling, write files, or use web search.',
      ].join('\n\n'), `Tech lead reviewing plan step ${step.number} ticket breakdown`, {
        allowedTools: [],
        blockedTools: ['write_plan_file', 'check_plan', 'web_search', 'fetch_page'],
      });
      if (guidance.error) throw new Error(`Cannot review ticket breakdown for step ${step.number}: ${guidance.error}`);
      recoveryGuidance = guidance.text ?? '';
      if (!onlyOversized()) {
        progress(`Plan step ${step.number}: Scrum is correcting the proposal with tech-lead guidance.`);
        await requestProposal(`Correcting plan step ${step.number} tickets with tech-lead guidance`, `Tech-lead guidance:\n${recoveryGuidance}`);
      }
    }
    if (!accepted && Array.isArray(tasks)) {
      const limit = expanded ? 99 - entries.length : MAX_TASKS_PER_STEP;
      const invalid = evaluate(tasks, limit).fresh?.flatMap(({ step }, i) => {
        if (!step.verify) return step.type === 'verification'
          ? [{ index: i, task: tasks[i], error: 'Missing required Verify command.' }] : [];
        const command = parseCommand(step.verify);
        return command.error ? [{ index: i, task: tasks[i], error: command.error }] : [];
      }) ?? [];
      if (invalid.length) {
        progress(`Plan step ${step.number}: Scrum is repairing missing or unsupported verification commands without rewriting the tickets.`);
        const reply = await run('scrum-master', [
          'ATOMIC TICKETING RECOVERY. Correct only the unsupported Verify commands or supply the missing commands listed below.',
          'Return one replacement command per index. Preserve what each command checks; do not replace file-existence checks with test discovery or run application assets as tests. Do not change tickets, deliverables, reviews or acceptance criteria.',
          `Local execution capabilities: ${COMMAND_HELP}`,
          `Rejected verifications:\n${JSON.stringify(invalid)}`,
          'Reply with JSON only: {"verifications":[{"index":0,"verify":"one supported command"}]}.',
        ].join('\n\n'), `Repairing plan step ${step.number} verification commands`, { allowedTools: [] });
        if (reply.error) throw new Error(`Cannot repair verification commands for step ${step.number}: ${reply.error}`);
        const proposed = objectFrom(reply.text ?? '')?.verifications;
        const fixes = Array.isArray(proposed) ? proposed.map((fix) => ({ ...fix, verify: normalizeTicketVerify(fix?.verify) })) : [];
        if (Array.isArray(fixes) && fixes.length === invalid.length &&
            new Set(fixes.map((fix) => fix?.index)).size === invalid.length &&
            fixes.every((fix) => invalid.some((item) => item.index === fix?.index) &&
              typeof fix.verify === 'string' && !parseCommand(fix.verify).error)) {
          tasks = tasks.map((task, index) => {
            const fix = fixes.find((item) => item.index === index);
            return fix ? { ...task, verify: fix.verify } : task;
          });
          checkProposal(tasks);
          if (!accepted) await saveDraft();
        } else {
          errors.push('Verification recovery must return exactly one supported command for each rejected index.');
          for (const fix of fixes) {
            if (typeof fix.verify !== 'string') continue;
            const { error } = parseCommand(fix.verify);
            if (error) errors.push(`Replacement for index ${fix.index} still cannot run: ${error}`);
          }
        }
      }
    }
    if (!accepted && onlyOversized()) {
      for (let i = 0; i < tasks.length; i++) {
        const checked = evaluate(tasks, 99 - entries.length);
        const item = checked.fresh?.[i];
        if (!item || item.step.files.length <= 2) continue;
        const earlierFiles = new Set(checked.fresh.slice(0, i).flatMap((entry) => entry.step.files));
        const canInspectExisting = item.step.type === 'verification' && item.step.files.every((file) => earlierFiles.has(file));
        progress(`Plan step ${step.number}: Scrum is repairing oversized ticket "${item.step.title}" without rewriting the other tickets.`);
        const reply = await run('scrum-master', [
          'ATOMIC TICKETING RECOVERY. Replace only this oversized ticket with 2-4 ordered, independently reviewable tickets.',
          'Together they must retain every listed deliverable, reviews and acceptance criteria. Each lists at most two files. Do not change any other ticket or add optional work. Use per-ticket verification for each portion; if the original combined Verify command is omitted, the harness will retain it in a final verification-only ticket after the replacements.',
          'A verification ticket that only inspects files created by earlier tickets must use files: [] and identify those paths in its context. Preserve scaffold type for scaffold-only creation tickets.',
          canInspectExisting ? 'Alternatively, if this ticket only inspects the existing files, return one verification ticket with files: [], the same Verify command and reviews, and context explicitly requiring inspection of every original path. All listed paths are already deliverables of earlier tickets.' : '',
          `Original plan step:\n${instructions}`,
          `Tech-lead guidance (advisory; preserve the ticket's scope):\n${recoveryGuidance}`,
          `Ticket to split:\n${JSON.stringify(tasks[i])}`,
          `Available executors: ${[...executors].join(', ')}.`,
          TICKET_TYPE_GUIDANCE,
          `${TICKET_JSON} ${COMMAND_HELP}`,
        ].join('\n\n'), `Splitting oversized ticket ${item.step.title}`, { allowedTools: [] });
        if (reply.error) throw new Error(`Cannot split ticket ${item.step.title}: ${reply.error}`);
        const trySplit = (replacements) => {
          if (!Array.isArray(replacements) || !replacements.length || replacements.length > 4 ||
              replacements.some((task) => !task || typeof task !== 'object' || Array.isArray(task))) {
            return { problems: [`${item.file} could not be repaired with valid replacement tickets.`] };
          }
          // Do not copy the generated final-parent review instructions onto
          // every child of a split. Re-attach combined acceptance only once.
          const sourceContext = String(tasks[i].context ?? '').trim();
          const scoped = replacements.map((replacement) => ({
            ...replacement,
            type: ticketType(replacement) ?? (item.step.type === 'scaffold' ? 'scaffold' : undefined),
            context: `${String(replacement.context ?? '').trim()}\n\nOriginal ticket context (reference; do only this ticket's portion): ${sourceContext}`,
          }));
          const inspectingExisting = canInspectExisting && scoped.length === 1 &&
            String(scoped[0].type ?? '').trim().toLowerCase() === 'verification' &&
            Array.isArray(scoped[0].files) && scoped[0].files.length === 0;
          if (inspectingExisting) scoped[0].context += `\nInspect every original path: ${item.step.files.join(', ')}.`;
          if (item.step.verify && !scoped.some((replacement) => sameCommand(replacement.verify, item.step.verify))) {
            scoped.push({
              title: `Verify ${item.step.title}`,
              agent: item.step.agent,
              type: 'verification',
              review: item.step.reviews.join(', ') || 'none',
              files: [],
              verify: item.step.verify,
              doneWhen: item.step.doneWhen,
              context: `After all replacement tickets for "${item.step.title}" complete, run the retained original Verify command and check the original acceptance criteria.\n` +
                `Inspect the completed deliverables without rewriting them: ${item.step.files.join(', ')}.\n\n${sourceContext}`,
            });
          }
          scoped.at(-1).context += `\nOriginal ticket acceptance across the replacement tickets: ${item.step.doneWhen}`;
          const candidate = [...tasks.slice(0, i), ...scoped, ...tasks.slice(i + 1)];
          const parsed = evaluate(candidate, 99 - entries.length).fresh;
          for (let offset = 0; offset < scoped.length && parsed; offset++) {
            const index = i + offset;
            const current = parsed[index].step;
            const earlierFiles = new Set(parsed.slice(0, index)
              .filter(({ step }) => step.type !== 'verification')
              .flatMap(({ step }) => step.files));
            if (current.type !== 'verification' || !current.verify || !current.files.length ||
                !current.files.every((file) => earlierFiles.has(file))) continue;
            scoped[offset] = {
              ...scoped[offset],
              files: [],
              context: `${scoped[offset].context}\nInspect every original path: ${current.files.join(', ')}.`,
            };
            candidate[index] = scoped[offset];
          }
          const next = evaluate(candidate, 99 - entries.length);
          const replacementSteps = next.fresh?.slice(i, i + scoped.length).map((entry) => entry.step) ?? [];
          const files = new Set(replacementSteps.flatMap((entry) => entry.files));
          const missing = inspectingExisting ? [] : item.step.files.filter((file) => !files.has(file));
          const added = [...files].filter((file) => !item.step.files.includes(file));
          const missingReviews = item.step.reviews.filter((kind) => replacementSteps.some((entry) => !entry.reviews.includes(kind)));
          const missingVerify = item.step.verify && !replacementSteps.some((entry) => sameCommand(entry.verify, item.step.verify));
          const otherErrors = next.errors.filter((error) => !OVERSIZED.test(error));
          const problems = [
            ...(!inspectingExisting && replacements.length < 2 ? [`Split of ${item.file} needs at least two tickets.`] : []),
            ...(missing.length ? [`Split of ${item.file} omitted deliverables: ${missing.join(', ')}.`] : []),
            ...(added.length ? [`Split of ${item.file} added out-of-scope deliverables: ${added.join(', ')}.`] : []),
            ...(missingReviews.length ? [`Split of ${item.file} omitted reviews: ${missingReviews.join(', ')}.`] : []),
            ...(missingVerify ? [`Split of ${item.file} omitted Verify command: ${item.step.verify}.`] : []),
            ...otherErrors,
            ...(replacementSteps.some((entry) => entry.files.length > 2) ? [`Split of ${item.file} still has oversized tickets.`] : []),
          ];
          return { problems, scoped, candidate, next };
        };
        // Drop tickets the model echoed back from the existing proposal (including the
        // oversized ticket itself); they are not replacements.
        const ticketKey = (task) => `${String(task?.title ?? '').trim().toLowerCase()}|${JSON.stringify(task?.files ?? [])}`;
        const existing = new Set(tasks.map(ticketKey));
        const proposed = tasksFrom(reply.text ?? '');
        let split = trySplit(Array.isArray(proposed) ? proposed.filter((task) => !existing.has(ticketKey(task))) : proposed);
        if (split.problems.length && ['implementation', 'scaffold'].includes(item.step.type) && item.step.files.length <= 8) {
          // Deterministic fallback: partition the deliverables into tickets of at most two.
          const chunks = [];
          for (let start = 0; start < item.step.files.length; start += 2) chunks.push(item.step.files.slice(start, start + 2));
          const fallback = trySplit(chunks.map((chunk, n) => ({
            ...tasks[i],
            title: `${item.step.title} (part ${n + 1} of ${chunks.length})`,
            review: item.step.reviews.join(', ') || 'none',
            files: chunk,
            verify: '',
            doneWhen: `${chunk.join(' and ')} ${chunk.length > 1 ? 'are' : 'is'} created with the structure required for these paths.`,
            context: `Create only ${chunk.join(' and ')}.`,
          })));
          if (!fallback.problems.length) {
            progress(`Plan step ${step.number}: Scrum's split was invalid (${split.problems[0]}); partitioned "${item.step.title}" into ${chunks.length} tickets by deliverable.`);
            split = fallback;
          }
        }
        if (split.problems.length) {
          errors = split.problems;
          break;
        }
        const { scoped, candidate, next } = split;
        tasks = candidate;
        expanded = true;
        errors = next.errors;
        if (!errors.length) { accepted = next.fresh; break; }
        await saveDraft();
        i += scoped.length - 1;
      }
    }
    if (!accepted) throw new TicketBreakdownError(step.number, [...errors, replyProblem].filter(Boolean), entries.length, checkpoint.draft?.tasks.length);
    entries.push(...accepted);
    if (entries.length > 99) throw new Error('Atomic plan exceeds the 99-ticket limit.');
    checkpoint.groups.push(tasks.map((task, i) => ({
      ...task, title: ticketTitle(task.title), type: ticketType(task),
      files: accepted[i].step.files, verify: accepted[i].step.verify || undefined,
    })));
    delete checkpoint.draft;
    await persist();
    progress(`Plan step ${step.number}: ${accepted.length} tickets validated. ${entries.length} checkpointed.`);
  }
  const atomicDir = path.join(dir, ATOMIC_DIR);
  if (await exists(atomicDir)) throw new Error('An incomplete atomic plan already exists; preserve it and resolve it before retrying.');
  await fs.mkdir(atomicDir);
  const saveAtomic = (file, text, owner) => save(`${ATOMIC_DIR}/${file}`, text, owner);
  for (const entry of entries) await saveAtomic(entry.file, entry.text, 'scrum-master');
  const overview = `# Plan: ${plan.overview.title}\nGoal: ${plan.overview.goal}\n## Steps\n` +
    entries.map((entry, i) => `${i + 1}. [ ] [${entry.step.title}](${entry.file})`).join('\n') + '\n';
  await saveAtomic(OVERVIEW_FILE, overview, 'scrum-master');
  await createTaskTickets({ dir: atomicDir, executors, writers, save: saveAtomic });
  await saveAtomic(MANIFEST, JSON.stringify({ version: 1, parentFingerprint: parentFingerprint(plan) }, null, 2) + '\n', 'scrum-master');
  await fs.unlink(checkpointPath);
}

export async function runAtomicPlan(options) {
  const { dir, run, saveFile } = options;
  await validateAtomicParent(dir);
  const atomicDir = path.join(dir, ATOMIC_DIR);
  const saveAtomic = (file, text, owner) => saveFile(`${ATOMIC_DIR}/${file}`, text, owner);
  const normalize = (text) => text.replace(/planning\/(?=(?:\d{2}-|tickets\/|bugs\.md|run-state\.json|plan\.md))/g, 'planning/atomic/');
  const runAtomicAgent = async (agent, prompt, label, policy) => {
    const reply = await run(agent, normalize(prompt), label, { ...policy, captureError: true });
    return {
      ...reply,
      inspections: reply.inspections?.map((entry) => ({
        ...entry, path: entry.path?.replace(/^planning\/atomic\//, 'planning/'),
      })),
    };
  };
  // Only the final child owns combined acceptance. Its predecessors have
  // already passed by the time the sequential runner reaches that review.
  const parentReviews = new Map();
  const syncParents = async () => {
    const [parent, children] = await Promise.all([readPlan(dir), readPlan(atomicDir)]);
    let overview = parent.overviewText;
    for (const item of parent.steps) {
      const childrenOfStep = children.steps.filter((child) =>
        Number(child.text.match(/^Parent step:\s*(\d+)\s*$/m)?.[1]) === item.step.number);
      if (!childrenOfStep.length) throw new Error(`Plan step ${item.step.number} has no atomic tickets.`);
      const last = childrenOfStep.at(-1).step;
      parentReviews.set(last.number, {
        required: item.step.files.filter((name) => !isDependencyPath(name)),
        previous: childrenOfStep.slice(0, -1).map(({ step }) => step),
      });
      if (childrenOfStep.every((child) => child.step.status === 'done')) {
        if (item.step.status !== 'done') {
          let text = setField(item.text, 'Status', 'done');
          text = setSection(text, 'Result', childrenOfStep.map((child) => `- ${child.step.title}: ${child.step.result || 'Reviewed and completed.'}`).join('\n'));
          await saveFile(item.file, text, 'planner');
        }
        overview = markIndexDone(overview, item.file);
      } else if (childrenOfStep.some((child) => child.step.status !== 'pending') && item.step.status === 'pending') {
        await saveFile(item.file, setField(item.text, 'Status', 'in progress'), 'scrum-master');
      }
    }
    if (overview !== parent.overviewText) await saveFile(OVERVIEW_FILE, overview, 'planner');
  };
  await syncParents();
  const result = await runPlan({
    ...options, parentReviews, workDir: options.workDir ?? path.dirname(dir),
    dir: atomicDir, run: runAtomicAgent, saveFile: saveAtomic, onStepCompleted: syncParents,
    skipPreparation: true, pauseOnIncompleteReview: true,
  });
  await syncParents();
  return result.replace(/planning\/(?!atomic\/)/g, 'planning/atomic/');
}
