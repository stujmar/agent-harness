// One owner implements a ticket. Reviewers check it. Confirmed blockers go straight
// back for one correction. Only a persistent implementation failure can request
// one technical diagnosis and one last correction. Never rewrite or rerun a plan
// on failure. Preserve unverified work for review and pause at a hard limit.
// All runs persist the budget, including across atomic-plan resumes.

import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  OVERVIEW_FILE, PLAN_DIR,
  canSaveFiles, isStructurePartition, markIndexDone, parseHandoff, parseOverview, parseStep, setField, setSection, validatePlan,
  sectionBody, stepInstructions,
} from './plan.js';
import { BUG_LOG_FILE, isUrgent, parseBugLog, qaFindings, renderBugLog } from './qa-findings.js';
import {
  ensureTicketDirectory, newTicket, parseTicket, readTickets, readyTickets, taskTicketPath,
  ticketPath, updateTaskTicket, updateTicket, validateDependencies,
} from './tickets.js';
import { isVisualAsset, referencedAssets, validateAsset } from './assets.js';
import { auditInstall, recoverInstall } from './npm-recovery.js';
import { isDirectoryDeliverable, reviewFiles, workspaceEntry } from './review-files.js';
import { normalizeCommand, parseCommand, sameCommand, runCommand } from './terminal.js';

export const MAX_STEP_ATTEMPTS = 2; // initial execution and one direct correction
export const MAX_ESCALATIONS = 1;
export const MAX_TOTAL_STEP_ATTEMPTS = MAX_STEP_ATTEMPTS + MAX_ESCALATIONS;
export const MAX_STEP_DURATION_MS = 10 * 60 * 1000;
const MAX_REVIEW_PASSES = 2; // first review plus one explicit resume of unchanged work
const RUN_STATE_FILE = 'run-state.json';
const MAX_STEP_CHARS = 6000;
const MAX_OUTPUT_CHARS = 4000;
const MAX_REVIEW_CHARS = 2500;
const MAX_FEEDBACK_CHARS = 1500;
const MAX_RUN_OUTPUT_CHARS = 1500;
const MAX_LISTED_RUNS = 5;
const CODE_PATH = /\.(?:[cm]?[jt]sx?|py|go)(?=[\s,.:;)\]`]|$)/i;
const RECOVERY_SCOPE =
  'The original Context, Done when and required files are authoritative. Recovery guidance is advisory, not new acceptance criteria. ' +
  'Do only what is necessary to meet the original requirements or fix a verified blocker. Do not add optional restructuring, framework migrations, build tooling or scalability work. ' +
  'Keep local setup and missing implementation as executable work, never an external user dependency.';

// Agents that can be reviewers or planners, or are the router, are never given a step to do.
export const NOT_EXECUTORS = new Set(['router', 'qa-reviewer', 'design-qa', 'planner', 'scrum-master', 'tech-lead']);

const REVIEWERS = {
  qa: { agent: 'qa-reviewer', label: 'QA' },
  design: { agent: 'design-qa', label: 'Design' },
};

export function executorNames(agentNames) {
  return new Set([...agentNames].filter((name) => !NOT_EXECUTORS.has(name)));
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// The reviewer's verdict is the first GOOD, NEEDS WORK or BLOCKED on its first non-empty line.
// Anything else counts as NEEDS WORK, so an unclear review never passes a step.
export function verdictOf(review) {
  const firstLine = review.split('\n').find((line) => line.trim()) ?? '';
  return firstLine.trim().toUpperCase().match(/^(GOOD|NEEDS WORK|BLOCKED)$/)?.[1] ?? 'NEEDS WORK';
}

// plan.md and the step files it lists -> { overviewText, overview, steps: [{ file, text, step }] },
// or null if there is no plan.md. A listed file that does not exist has text and step set to null.
export async function readPlan(dir) {
  let overviewText;
  try {
    overviewText = await fs.readFile(path.join(dir, OVERVIEW_FILE), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const overview = parseOverview(overviewText);
  const steps = [];
  for (const file of overview.files) {
    let text = null;
    try {
      text = await fs.readFile(path.join(dir, file), 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    steps.push({ file, text, step: text === null ? null : parseStep(text, file) });
  }
  return { overviewText, overview, steps };
}

// What is on disk in the planning folder: null if there is no plan.md, otherwise
// { problems, outline }, the outline being one line per step as written in the step files.
export async function inspectPlan(dir, executors, writers) {
  const plan = await readPlan(dir);
  if (!plan) return null;
  const outline = plan.steps.map(({ file, step }, i) => (
    step ? `${i + 1}. ${step.title} (${step.agent}; review: ${step.reviews.join(', ') || 'none'})` : `${i + 1}. ${file} (missing)`
  )).join('\n');
  return { problems: validatePlan(plan, executors, writers), outline };
}

// The text the planner's check_plan tool returns.
// A step that lists files to save but names an agent that cannot save files (such as the designer)
// can never pass, so it is handed to an agent that can: the developer when there is one, with QA
// review added and any design review kept so the original agent still judges the work. Done steps
// are left alone. Returns one line per step changed.
export async function assignFileStepsToWriters(dir, executors, writers, save) {
  if (!writers) return [];
  const overview = await readPlan(dir);
  if (!overview) return [];
  const write = save ?? ((file, text) => fs.writeFile(path.join(dir, file), text, 'utf8'));
  const changed = [];
  for (const { file, step } of overview.steps) {
    if (!step || step.status === 'done' || !step.files.length) continue;
    if (!executors.has(step.agent) || canSaveFiles(step.agent, step.files, writers)) continue;
    const writer = ['developer', ...writers].find((name) => executors.has(name) && canSaveFiles(name, step.files, writers));
    if (!writer) continue;
    const reviews = new Set(step.reviews);
    if (writer === 'developer') reviews.add('qa');
    if (step.agent === 'designer') reviews.add('design');
    const review = ['qa', 'design'].filter((kind) => reviews.has(kind)).join(', ') || 'none';
    let text = await fs.readFile(path.join(dir, file), 'utf8');
    text = text.replace(/^Reviews?:.*$/im, `Review: ${review}`);
    text = setField(setField(text, 'Agent', writer), 'Review', review);
    await write(file, text, null);
    changed.push(`${file}: moved from ${step.agent}, which cannot save the listed files, to ${writer} (Review: ${review}).`);
  }
  return changed;
}

// One focused REPAIR prompt per step file that plan.md lists but that does not exist. Small models
// handle "write this one file" far better than a list of every missing file.
export async function missingStepPrompts(dir, executors) {
  const plan = await readPlan(dir);
  if (!plan) return [];
  const agents = [...executors].join(', ');
  return plan.steps.flatMap(({ file, step }, i) => {
    if (step) return [];
    const title = plan.overviewText.split('\n').find((line) => line.includes(`(${file})`))?.match(/\[([^\]]+)\]\(/)?.[1] ?? file;
    return [{
      file,
      prompt: [
        `REPAIR. The step file ${file} is missing. Write it now with ONE call to write_plan_file (file: "${file}"). Do not call check_plan first and do not change any other file.`,
        `It is step ${i + 1} of this plan:\n${plan.overviewText.trim()}`,
        `Write exactly this form:\n# Step ${i + 1}: ${title}\nAgent: <one of: ${agents}>\nReview: <qa, design | qa | design | none>\nFiles: <files this step saves, comma-separated, or none>\nStatus: pending\nDone when: <one checkable line>\n## Context\n<what to do, with exact names, values and file paths; use ### for sub-headings>`,
        'After writing it, reply with one short sentence.',
      ].join('\n\n'),
    }];
  });
}

export async function checkPlan(dir, executors, writers) {
  const found = await inspectPlan(dir, executors, writers);
  if (!found) return `${PLAN_DIR}/${OVERVIEW_FILE} does not exist yet. Write it first.`;
  const { problems, outline } = found;
  if (problems.length) return `Fix these, then call check_plan again:\n${problems.map((p) => `- ${p}`).join('\n')}`;
  const count = outline.split('\n').length;
  return `OK: ${count} step${count === 1 ? '' : 's'}, ready to run.`;
}

// Scrum's pieces for a step that ran out of time. The developer does the first unfinished piece now.
function timeoutSplitPrompt({ file, text, error, saved }) {
  return [
    'TIMEOUT SPLIT. The developer ran out of time on this step before it could finish, so the remaining work must be split into smaller pieces. Read the saved files first.',
    `Error: ${error}`,
    `Original step (${PLAN_DIR}/${file}):\n${clip(stepInstructions(text), MAX_STEP_CHARS)}`,
    saved.size ? `Files already saved, to reuse and not redo: ${[...saved].join(', ')}.` : 'No files were saved before the timeout.',
    'Split the remaining work into 2-4 ordered pieces the developer can finish one at a time. Each piece names its files, what it must do and its check. Keep every required file, behavior and check from the original step; add nothing new. Say which piece to do first.',
    'Do not execute work, edit records or change the plan.',
  ].join('\n\n');
}

function executorPrompt({ goal, file, step, text, feedback, guidance, breakdown, tickets = [] }) {
  return [
    `CURRENT TASK: Step ${step.number}: ${step.title} (${step.type})`,
    `Acceptance: ${step.doneWhen}`,
    'Complete only the current task. Preserve accepted work.',
    `Goal of the plan: ${goal}`,
    `Your step instructions (${PLAN_DIR}/${file}), including incoming handoff context:\n${clip(stepInstructions(text), MAX_STEP_CHARS)}`,
    feedback ? `Outstanding work and evidence from the last attempt:\n${clip(feedback, MAX_FEEDBACK_CHARS)}` : '',
    breakdown ? `Scrum split this step after a timeout. Start with the first unfinished piece. Reuse saved files and work through the remaining pieces in order. The original acceptance criteria still apply:\n${clip(breakdown, MAX_FEEDBACK_CHARS)}` : '',
    guidance ? `Technical lead guidance (advisory; the current step remains authoritative):\n${clip(guidance, MAX_FEEDBACK_CHARS)}` : '',
    step.type === 'decision'
      ? 'This is a decision deliverable, not environment setup. Save one consistent decision and rationale in the listed document. Do not install/configure the selected technology or claim runtime verification.'
      : '',
    step.type === 'scaffold'
      ? 'Create the starting structure for this task only. Preserve existing work. Do not claim that syntax checks prove runtime behavior; run the specified Verify command when present.'
      : step.type === 'feature'
        ? 'Implement the behavior specified for this task; preserve earlier work and verify the behavior with focused tests.'
        : '',
    step.verify ? `Required verification command: ${normalizeCommand(step.verify)}. Run it and report its actual result.` : '',
    'Planning files, tickets, statuses and run state are runner-owned. Do not write anything under planning/. Save only the requested project artifacts.',
    step.files.some(isVisualAsset) ? 'Use designer asset tools for original PNG/SVG files and validate them. Never use placeholders.' : '',
    tickets.length ? `Correct these ready QA tickets together. Preserve dependencies. Ignore pending advisory review fields:\n${tickets.map((ticket) => `${PLAN_DIR}/${ticketPath(ticket.id)}\n${ticket.text}`).join('\n\n')}` : '',
    step.files.length || tickets.length || !isTextOnlyStep(step, tickets)
      ? 'Use your tools to do the work, not just describe it. Save missing or changed files, reuse previously saved work, create listed directories (paths ending in /), and implement assigned tickets against their affected files. For setup or verification without files, run commands and report their actual results. Use available specialist tools for focused help, then finish this step yourself.'
      : 'This is a file-free step. The deliverable is your complete response; do not create files or assets unless the step explicitly requires them. Use available specialist tools for focused help, then finish this step yourself.',
    'The current task and Done when take priority over incoming handoff suggestions and historical results. Complete this task now; do not defer it to the next step or substitute supporting assets for the required implementation.',
    'Reply with what you did: the files you wrote or changed (paths) and anything the next step needs to know. Do not repeat the step file.',
  ].filter(Boolean).join('\n\n');
}

function isTextOnlyStep(step, tickets = []) {
  return step.type === 'decision' || (!step.files.length && tickets.length === 0 &&
    ['writer', 'researcher', 'designer', 'web_search_agent'].includes(step.agent));
}

// A step stays in progress until all reviewers sign off. Its bookkeeping and
// previous verdicts are not inputs to a fresh acceptance decision.
function reviewInstructions(text) {
  return stepInstructions(text).replace(/^Status:[^\n]*\n/im, '');
}

function reviewPrompt({ evidence, scaffold, kind, goal, file, step, text, output, filesText, executorCommands, tickets = [], guidance = '', followups = '' }) {
  const ask = [
    'Check only the current Done when and Context. Check parent acceptance across all work only on the final ticket when instructed.',
    'First line exactly GOOD, NEEDS WORK or BLOCKED. GOOD means all required checks passed. Optional suggestions never block.',
    step.agent === 'developer' ? 'When all requirements pass, use GOOD with Follow-up: [low] <location, change and check> for optional improvements. Use high, medium or low. Do not duplicate planned work or defer unmet requirements.' : '',
    'For observed defects use NEEDS WORK and one Bug: [blocking] line per unmet requirement with location, expected vs observed result and a recheck. Use [critical] for severe failures. Reuse unchanged findings.',
    'Missing review evidence: BLOCKED and Review incomplete: <check and reason>. External prerequisite: BLOCKED and Dependency: [credential|decision|input|service] <specific need>. Never file bugs for reviewer problems.',
    kind === 'qa' ? 'Use recorded test results. Never edit the implementation.' : 'Judge the saved design or the supplied response for a file-free design. Do not modify it.',
  ].join(' ');
  const look = step.files.length && step.files.every(isDirectoryDeliverable) && !filesText
    ? 'Use the runner directory checks for existence. Use list_files only if contents are required.'
    : filesText ? 'The files are below; read any other file you need with read_file.' : 'Use the recorded checks and inspect any missing evidence.';
  const todo = kind === 'qa'
    ? scaffold
      ? `${look} Review only this scaffold against its acceptance criteria. Syntax checks do not prove browser loading or initialization. Require recorded runtime checks for any behavior promised by this task; do not require features assigned to later tickets.`
      : `${look} For behavior, run relevant existing tests and add only missing coverage. For verification, inspect the recorded Verify result.`
    : look;
  return [
    ask,
    evidence,
    `Goal of the plan: ${goal}`,
    `Step ${step.number}: ${step.title}`,
    step.doneWhen ? `Done when: ${step.doneWhen}` : '',
    step.type === 'decision'
      ? 'Review this as a saved decision and rationale. Check consistency with the plan and handoff; installation, runtime setup and implementation tests belong to later steps. Tests: not applicable is appropriate for this document.'
      : '',
    scaffold
      ? 'This is an initial scaffold, not the finished application. The runner checks syntax of listed JavaScript and Python files. Check each current-task requirement, including any required runtime or browser smoke check; never claim syntax alone proves it. Tests for future functionality belong to later tickets.'
      : '',
    step.type === 'feature' ? 'This task implements behavior: verify its acceptance criteria with focused, recorded behavioral tests.' : '',
    followups ? `Later tasks (not requirements of this task):\n${followups}` : '',
    step.files.length ? `Files it should have saved: ${step.files.join(', ')}` : '',
    `Step instructions and incoming hand-off context (${PLAN_DIR}/${file}, a planning record, not the completed deliverable):\n${clip(reviewInstructions(text), MAX_STEP_CHARS)}`,
    kind === 'design' && !step.files.length && !filesText
      ? 'The reply below is the design deliverable. Do not ask the user to confirm prior approval. Check the decisions against the current criteria.'
      : '',
    `What the agent replied:\n${clip(output, MAX_OUTPUT_CHARS)}`,
    executorCommands.length ? `Recorded executor command results (not claims in its reply):\n${renderRuns(executorCommands)}` : '',
    kind === 'qa' && step.verify
      ? `Required check: ${step.verify}. Explain what the recorded result proves. Inspect any acceptance criteria it does not cover.`
      : '',
    kind === 'qa' && step.files.some((name) => /\.(?:md|markdown|txt)$/i.test(name))
      ? 'When document contents are required, review them for accuracy and usability, not just section headings. Check setup commands, links and technology claims against the project and plan. Report concrete quality issues as Bug lines; use non-blocking priorities for improvements that can wait.'
      : '',
    kind === 'qa' && tickets.length
      ? `Verify each attempted ticket against the actual code and tests. For each, include exactly one line "Ticket: BUG-<id> FIXED" or "Ticket: BUG-<id> OPEN". Never mark a ticket fixed without verifying it.\n${tickets.map((ticket) => ticket.text).join('\n\n')}`
      : '',
    filesText,
    guidance ? `Tech lead review recovery guidance:\n${clip(guidance, MAX_FEEDBACK_CHARS)}\n${RECOVERY_SCOPE}\nInspect the saved work and record the required evidence before returning a verdict. Do not assume the previous review was valid.` : '',
    todo,
  ].filter(Boolean).join('\n\n');
}

const commandFailed = (c) => c.timedOut || c.signal || c.exitCode !== 0;
const ticketReports = (text, id) => [...text.matchAll(new RegExp(`^Ticket: BUG-${id} (FIXED|OPEN)\\s*$`, 'gim'))]
  .map((match) => match[1].toUpperCase());

// Re-stat earlier outputs at the combined review. Previous acceptance is
// evidence of history, not a guarantee that later edits preserved the files.
async function inspectParent(workDir, parent) {
  if (!parent) return { prior: [], missing: [] };
  const prior = [];
  const missing = [];
  for (const task of parent.previous) {
    const paths = [];
    for (const name of task.files) {
      const stat = (await workspaceEntry(workDir, name))?.stat;
      const present = isDirectoryDeliverable(name) ? stat?.isDirectory() : stat?.isFile();
      if (!present && parent.required.includes(name)) missing.push(name);
      paths.push(`${name} (${present ? 'present' : 'missing or wrong type'})`);
    }
    prior.push(`TASK-${task.number}: ${task.doneWhen} — ${paths.join(', ') || 'no files'}` +
      (task.verify ? `; previously passed: ${task.verify}` : ''));
  }
  return { prior, missing: [...new Set(missing)] };
}

// Scrum sometimes labels a structure-only ticket "implementation". Require
// both the criterion and the local instructions to describe the listed paths
// exclusively. A parent acceptance check or any extra instruction opts out.
function creationOnly(step) {
  if (!['implementation', 'scaffold'].includes(step.type) || step.verify || !step.files.length) return false;
  const context = step.context.replace(/\n+Parent step \d+: [^\n]+\nReview only this ticket\. The final ticket checks the combined outcome\.$/, '');
  const criterion = step.doneWhen.match(/^(.+?) (?:is created|are created|exists?|is present|are present)\.?$/i);
  const request = context.match(/^Create (.+?)(?: (?:which (?:will serve|serves) )?as (?:the |an )?entry point(?: for the (?:application|app|project))?)?\.?$/i);
  const listsPaths = (list) => {
    const names = list.replaceAll('`', '').split(/,\s*(?:and )?| and /i);
    return names.length === step.files.length && step.files.every((path) => names.some((name) => {
      const plain = name.replace(/^the /i, '');
      if (isDirectoryDeliverable(path)) {
        return plain.replace(/ (folder|directory)$/i, '').replace(/\/$/, '') === path.slice(0, -1);
      }
      return plain.replace(/ file$/i, '') === path;
    }));
  };
  return Boolean(criterion && request && listsPaths(criterion[1]) && listsPaths(request[1]));
}

// Some file-free tickets put the whole command in Done when. Match only a
// recorded execution on this ticket. Never execute acceptance text or infer
// completion from a similar task, a handoff or the agent's duplicate label.
function recordedCriterion(step, commands) {
  if (step.verify || step.files.length || step.type !== 'implementation' ||
      !step.doneWhen || parseCommand(step.doneWhen).error) return;
  const result = commands.findLast(c => sameCommand(c.command, step.doneWhen));
  if (result && !commandFailed(result) && (!isTestCommand(result) || ranTests(result))) return result;
}

// Runs the step's reviews in order. Resolves with each review and the overall verdict:
// BLOCKED if any review says so, else NEEDS WORK if any does, else GOOD (also when none were asked for).
async function reviewStep({ run, auditEvidence, goal, file, step, text: stepText, output, workDir, files, prior, requireTests, executorCommands, tickets = [], coordinators = false, guidance = '', followups = '' }) {
  const reviews = [];
  const deliverables = [...new Set([...files, ...step.files])];
  const structureOnly = !tickets.length && !prior.length && creationOnly(step) &&
    deliverables.every((name) => step.files.includes(name));
  const scaffold = step.type === 'scaffold' || structureOnly || (!tickets.length && isStructurePartition(step));
  const scaffoldChecks = [];
  if (scaffold) {
    for (const name of step.files.filter((file) => /\.(?:cjs|mjs|js|py)$/i.test(file))) {
      const entry = await workspaceEntry(workDir, name);
      if (!entry?.stat.isFile()) {
        const error = `Scaffold file ${name} is missing or is not a regular file.`;
        return { reviews: [{ kind: 'qa', label: 'QA', text: `BLOCKED\n${error}`, verdict: 'BLOCKED', effectiveVerdict: 'BLOCKED', commands: [], findings: [], error, outcome: 'review_incomplete' }], verdict: 'BLOCKED' };
      }
      const python = /\.py$/i.test(name);
      // Compile without importing the program or writing __pycache__ in the project.
      const argv = python
        ? ['python3', '-I', '-c', 'import sys; p=sys.argv[1]; compile(open(p,"rb").read(),p,"exec")', entry.abs]
        : [process.execPath, '--check', entry.abs];
      const command = python ? `python3 compile() ${name}` : `node --check ${name}`;
      try {
        const result = await runCommand({ argv, cwd: workDir, timeoutMs: 15000 });
        scaffoldChecks.push({ command, folder: '.', ...result });
      } catch (error) {
        const message = `Could not check scaffold syntax: ${error.message}`;
        return { reviews: [{ kind: 'qa', label: 'QA', text: `BLOCKED\n${message}`, verdict: 'BLOCKED', effectiveVerdict: 'BLOCKED', commands: [], findings: [], error: message, outcome: 'review_incomplete' }], verdict: 'BLOCKED' };
      }
      const check = scaffoldChecks.at(-1);
      if (check.signal || check.timedOut) {
        const error = `Syntax check for ${name} ${check.timedOut ? 'timed out' : `was interrupted by ${check.signal}`}.`;
        return { reviews: [{ kind: 'qa', label: 'QA', text: `BLOCKED\n${error}`, verdict: 'BLOCKED', effectiveVerdict: 'BLOCKED', commands: scaffoldChecks, findings: [], error, outcome: 'review_incomplete' }], verdict: 'BLOCKED' };
      }
      if (check.exitCode !== 0) {
        const finding = `${name}: ${python ? 'Python' : 'JavaScript'} syntax check failed: ${check.output.trim() || 'no diagnostic output'}`;
        return { reviews: [{ kind: 'qa', label: 'QA', text: `NEEDS WORK\nBug: [blocking] ${finding}`, verdict: 'NEEDS WORK', effectiveVerdict: 'NEEDS WORK', commands: scaffoldChecks, findings: [{ priority: 'blocking', finding }], outcome: 'product_defect' }], verdict: 'NEEDS WORK' };
      }
    }
  }
  const { files: checkedFiles, directories: checkedDirectories, documents, binary, inventory, filesText } =
    await reviewFiles(workDir, deliverables);
  // The execution gate checks the exact Verify command and its result before review.
  const verifiedCommand = step.verify && executorCommands.findLast((command) => sameCommand(command.command, step.verify));
  const criterionRun = !tickets.length && !deliverables.length && recordedCriterion(step, executorCommands);
  const verified = verifiedCommand && !commandFailed(verifiedCommand) && (!isTestCommand(verifiedCommand) || ranTests(verifiedCommand));
  const pendingInspection = deliverables.filter(name =>
    !checkedDirectories.includes(name) && !documents.has(name) && !(binary.has(name) && verified));
  const existenceEvidence = deliverables.length && !tickets.length &&
    deliverables.every((name) => checkedDirectories.includes(name) || checkedFiles.includes(name));
  const pathsSufficient = structureOnly && existenceEvidence && !deliverables.some(isVisualAsset);
  const runnerInspected = deliverables.length ? pathsSufficient || !pendingInspection.length : !tickets.length &&
    Boolean(verified || criterionRun || auditEvidence);
  const existenceCriterion = /^(?:the |a |an )?(?:new |empty )?(?:[a-z0-9_./-]+(?:\s+files?)?|files?(?:\s+[a-z0-9_./-]+)?)\s+(?:exists?(?:\s+in\s+the\s+project\s+directory)?|(?:is|are)\s+(?:created|present|in place))(?:\s+and\s+(?:exists?(?:\s+in\s+the\s+project\s+directory)?|(?:is\s+)?placed\s+in\s+the\s+project\s+structure))?\.?$/i.test(step.doneWhen.trim());
  const fileEvidence = checkedFiles.length
    ? `Runner filesystem inspection: confirmed these paths are regular files: ${checkedFiles.join(', ')}. ` +
      'Existence alone does not establish file contents or behavior.'
    : '';
  const directoryEvidence = checkedDirectories.length
    ? `Runner filesystem inspection: confirmed these paths are directories: ${checkedDirectories.join(', ')}. ` +
      'Use list_files, not read_file, if you need to inspect their contents.'
    : '';
  const criterionEvidence = criterionRun ? `Recorded Done when command result:\n${renderRuns([criterionRun])}` : '';
  const evidence = [
    'Runner evidence for this review. The runner updates status after acceptance.',
    auditEvidence ? `Latest dependency evidence (supersedes install-time audit warnings): ${auditEvidence}
Check the actual acceptance criteria. For installation alone, a successful install and passing dependency tree check are sufficient. Audit findings already have a separate ticket. Do not duplicate it or require a forced upgrade. Enforce explicit security requirements.` : '',
    directoryEvidence, fileEvidence, inventory, criterionEvidence,
    verifiedCommand ? `Required Verify result:\n${renderRuns([verifiedCommand])}` : '',
    scaffoldChecks.length ? `Structure checks only:\n${renderRuns(scaffoldChecks)}` : '',
    prior.length ? `Previously accepted tickets for this parent. Paths were rechecked now. Inspect contents or rerun checks as needed for combined acceptance:\n${prior.join('\n')}` : '',
  ].filter(Boolean).join('\n');
  const assets = await referencedAssets(workDir, deliverables);
  const kinds = [...step.reviews];
  if (coordinators && tickets.length && !kinds.includes('qa')) kinds.unshift('qa');
  if (coordinators && assets.length && !kinds.includes('design')) kinds.push('design');
  for (const kind of kinds) {
    const { agent, label } = REVIEWERS[kind];
    const assetPrompt = assets.length
      ? `\nDecode these actual assets with validate_assets and check them against the design: ${assets.join(', ')}.`
      : '';
    let inspection = '';
    if (!pendingInspection.length && documents.size) {
      inspection = '\nReview the complete files supplied directly. No duplicate read_file call is required. For static markup or styling alone, Tests: not applicable is appropriate unless the task requires tests.';
    } else if (kind === 'qa' && auditEvidence && runnerInspected && !deliverables.length) {
      inspection = '\nUse the refreshed dependency checks as inspection evidence. Do not rely on superseded installation warnings.';
    } else if (kind === 'qa' && criterionRun) {
      inspection = '\nThe recorded command matches Done when and is inspection evidence. An up-to-date result can satisfy the task without new writes. Check the working folder, output and remaining requirements. No duplicate step-file read is required.';
    } else if (kind === 'qa' && runnerInspected && !deliverables.length) {
      inspection = '\nThe recorded successful Verify command is inspection evidence; no duplicate step-file read is required. Check whether its output proves every current requirement.';
    } else if (coordinators && !runnerInspected && deliverables.length) {
      inspection = `\nInspect the remaining paths before your verdict: ${pendingInspection.join(', ')}. Use read_file for omitted text, validate_assets for images or an appropriate check for binary contents.`;
    }
    const allowExistenceOnly = kind === 'qa' && existenceEvidence && existenceCriterion && step.type !== 'feature' && !assets.length;
    if (allowExistenceOnly) {
      inspection += '\nIf the only current requirement is that the listed paths exist, the runner filesystem inspection is sufficient; include exactly "Evidence: existence only" on its own line. Never use this for content, behavior, or other requirements.';
    }
    if (binary.size && !pathsSufficient) {
      inspection += '\nFor binary contents, require a relevant recorded check. A text read cannot validate binary data.';
    }
    if (structureOnly) inspection += '\nThis ticket only creates the listed paths. Check their types and the supplied syntax results. Tests: not applicable is valid for this structure-only work.';
    const codeFiles = deliverables.some((file) => CODE_PATH.test(file));
    const criterion = structureOnly || isStructurePartition(step) ? '' : step.doneWhen;
    const scaffoldBehavior = scaffold && !step.verify &&
      /\b(?:loads?|loaded|initiali[sz](?:e[sd]?|ing|ation)|executes?|runs?|renders?|responds?|logs?)\b/i.test(criterion);
    const needsTests = kind === 'qa' && requireTests && !['decision', 'verification'].includes(step.type) &&
      (step.type === 'feature' || (!scaffold && (codeFiles || tickets.some((t) => CODE_PATH.test(t.text)))) ||
        scaffoldBehavior || /\b(?:tested|tests?)\b/i.test(criterion));
    if (needsTests && !allowExistenceOnly) {
      inspection += '\nQA must run focused behavioral tests with run_command and record a nonzero passing result. Report a specific failing cause as a blocking Bug.';
    }
    const prompt = reviewPrompt({
      evidence, kind, goal, file, step, text: stepText, output, filesText, tickets, guidance, followups, scaffold,
      executorCommands: executorCommands.filter((c) => c !== verifiedCommand && c !== criterionRun),
    }) + inspection + assetPrompt;
    const inspections = [];
    const commands = [];
    let text = '', error = '', correction = '';
    const detail = `${label} review of step ${step.number}`;
    for (let turn = 0; turn < 2; turn++) {
      const reply = await run(agent, prompt + correction, detail, { protectedPaths: [`${PLAN_DIR}/`] });
      text = reply.text ?? '';
      inspections.push(...(reply.inspections ?? []));
      commands.push(...(reply.commands ?? []));
      error = reply.error || text.match(/^\s*Review incomplete:\s*(.+)$/im)?.[1] || '';
      if (error) {
        // Reuse the single correction turn for a reviewer who overlooked evidence.
        // Never turn a missing check into an automatic pass or rerun the developer.
        if (turn || reply.error || kind !== 'qa' || !runnerInspected || /^\s*Dependency:/im.test(text)) break;
        correction = `\n\nRecheck the saved work once. You reported: ${clip(error, 600)}\n${evidence}\n` +
          'Use these observations directly. Inspect any remaining requirement with your tools. If still unverified, report Review incomplete with the precise missing check.\n' +
          (commands.length ? renderRuns(commands) : '');
        continue;
      }
      const verdict = verdictOf(text);
      const parsed = qaFindings(text, verdict, commands);
      if (parsed.external) break;
      const missing = [];
      if (!/^(GOOD|NEEDS WORK|BLOCKED)$/im.test(text.trimStart().split('\n')[0].trim())) {
        missing.push('put GOOD, NEEDS WORK or BLOCKED alone on line one');
      }
      if (verdict === 'BLOCKED') {
        missing.push('give a specific Dependency or Review incomplete line');
      }
      if (verdict === 'NEEDS WORK' && !parsed.explicit) missing.push('give an observed Bug with severity and a recheck');
      if (parsed.explicit && parsed.findings.some((f) => /^(Unclassified bug:|Unrecognized priority )/.test(f.finding))) {
        missing.push('use a valid severity on each observed Bug line');
      }
      if (verdict === 'GOOD' && /^\s*Tests:.*\b[1-9]\d*\s+failed\b/im.test(text)) {
        missing.push('resolve the contradictory failed test count before declaring GOOD');
      }
      if (/^\s*(?:[-*]\s*)?(?:Bug|Follow[- ]up):\s*\[[^\]]+\]\s*[^,\n]+,\s*<?problem>?,\s*<?suggested fix>?\.?\s*$/im.test(text)) {
        missing.push('replace placeholder Bug findings with observed evidence');
      }
      const existenceOnly = allowExistenceOnly && !scaffoldBehavior && !/\b(?:tested|tests?)\b/i.test(criterion) &&
        /^\s*Evidence: existence only\s*$/im.test(text);
      const inspected = deliverables.length
        ? existenceOnly || runnerInspected || pendingInspection.every(name => binary.has(name)
          ? commands.some(ranTests)
          : inspections.some(entry => ISSUE_INSPECTION_TOOLS.includes(entry.tool) && entry.path === name))
        : (kind === 'qa' && runnerInspected) || inspections.some(entry =>
          typeof entry.path === 'string' && ISSUE_INSPECTION_TOOLS.includes(entry.tool) &&
          (entry.path === `${PLAN_DIR}/${file}` || tickets.some(t => entry.path === `${PLAN_DIR}/${ticketPath(t.id)}`) ||
            (step.type === 'verification' && !entry.path.startsWith(`${PLAN_DIR}/`))));
      if (coordinators && ((kind === 'qa' && requireTests) || deliverables.length || tickets.length) && !inspected) {
        const binaryPaths = pendingInspection.filter(name => binary.has(name));
        missing.push(binaryPaths.length ? `run a relevant test or provide a Verify command to validate binary contents: ${binaryPaths.join(', ')}`
          : deliverables.length ? `inspect affected project files with read_file or validate_assets: ${pendingInspection.join(', ')}`
          : `read the step with read_file at ${PLAN_DIR}/${file}`);
      }
      if (coordinators && assets.some((asset) => !inspections.some((e) => e.tool === 'validate_assets' && e.path === asset))) {
        missing.push('call validate_assets for every listed image');
      }
      const defect = parsed.explicit && parsed.findings.some(isUrgent);
      if (kind === 'qa' && !defect) {
        if (needsTests && !existenceOnly && !commands.some(ranTests)) {
          const reason = commands.some(isTestCommand) ? 'no nonzero passing test run was recorded' : 'no tests were run';
          missing.push(`${reason}; record a nonzero passing behavioral test run or report the observed failure`);
        }
        if (commands.some(commandFailed)) missing.push('explain the failed command with an observed blocker or report Review incomplete');
        if (!needsTests && !commands.length && tickets.length && !/Tests:\s*not applicable/i.test(text)) {
          missing.push('report Tests: not applicable with a reason for a non-executable correction');
        }
        for (const ticket of tickets) {
          const reports = ticketReports(text, ticket.id);
          if (reports.length !== 1 || reports[0] !== 'FIXED') missing.push(`confirm Ticket: BUG-${ticket.id} FIXED only if verified, otherwise report the blocker and OPEN`);
        }
      }
      if (!missing.length) break;
      error = `Evidence missing: ${missing.join('; ')}.`;
      correction = `\n\n${error} Correct the review once, preserving valid evidence. Do not modify the product.\nPrevious review:\n${clip(text, MAX_FEEDBACK_CHARS)}\n${commands.length ? renderRuns(commands) : ''}`;
    }
    if (error) text = `BLOCKED\nReview incomplete: ${error}`;
    if (kind === 'qa') commands.push(...scaffoldChecks);
    const verdict = verdictOf(text);
    const { findings, external } = error ? { findings: [], external: false } : qaFindings(text, verdict, commands);
    const effectiveVerdict = error || external ? 'BLOCKED' : findings.some(isUrgent) ? 'NEEDS WORK' : 'GOOD';
    reviews.push({
      kind, label, text, verdict, effectiveVerdict, commands, findings, error, needsTests,
      evidence: kind === kinds[0] ? [auditEvidence, directoryEvidence, fileEvidence, inventory, criterionEvidence, ...prior].filter(Boolean).join('\n').trim() : '',
      verification: kind === kinds[0] ? verifiedCommand : null,
      outcome: error ? 'review_incomplete' : external ? 'external_dependency' : findings.some(isUrgent) ? 'product_defect' : 'accepted',
    });
    if (effectiveVerdict === 'BLOCKED' || (kind === 'qa' && findings.some(isUrgent) && !(coordinators && assets.length))) break;
  }
  // Decode assets independently of the model's verdict, even when QA reports another blocker.
  if (coordinators && assets.length) {
    const results = await Promise.all(assets.map((asset) => validateAsset(workDir, asset)));
    const invalid = results.filter((result) => !result.valid);
    if (invalid.length) {
      reviews.push({
        kind: 'qa', label: 'Asset validation', verdict: 'NEEDS WORK', effectiveVerdict: 'NEEDS WORK', commands: [],
        text: `NEEDS WORK\n${invalid.map((result) => `Bug: [blocking] ${result.file}: ${result.error}`).join('\n')}`,
        findings: invalid.map((result) => ({ priority: 'blocking', finding: `${result.file}: ${result.error}` })),
      });
    }
  }
  const verdicts = reviews.map((r) => r.effectiveVerdict);
  const verdict = verdicts.includes('BLOCKED') ? 'BLOCKED' : verdicts.includes('NEEDS WORK') ? 'NEEDS WORK' : 'GOOD';
  return { reviews, verdict };
}

// A check the runner made itself (an empty reply, a file that was not saved), shaped like a review.
const failedCheck = (label, text) => ({
  reviews: [{ kind: 'check', label, text: `NEEDS WORK\n${text}`, verdict: 'NEEDS WORK', commands: [] }],
  verdict: 'NEEDS WORK',
});

const unfence = (text) => text.replaceAll('```', "'''");

// The "Test runs" part of a QA review, from what run_command actually did (not what the model says).
function renderRuns(commands) {
  if (commands.length === 0) return '#### Test runs\n\nNone recorded.';
  const shown = commands.slice(-MAX_LISTED_RUNS);
  const lines = shown.map((c) => {
    const where = c.folder && c.folder !== '.' ? ` in ${c.folder}` : '';
    const result = c.timedOut ? 'timed out' : `exit code ${c.exitCode ?? c.signal}`;
    return `- \`${c.command}\`${where}: ${result} (${(c.ms / 1000).toFixed(1)}s)`;
  });
  const last = shown[shown.length - 1];
  return [
    '#### Test runs',
    '',
    ...lines,
    '',
    'Output of the last run:',
    '',
    '```text',
    unfence(clip(last.output.trim() || '[no output]', MAX_RUN_OUTPUT_CHARS)),
    '```',
  ].join('\n');
}

// The Reviews section of a step file.
export function renderReviews(reviews) {
  if (reviews.length === 0) return 'No review was asked for.';
  return reviews
    .map(({ kind, label, verdict, effectiveVerdict, text, commands, evidence, verification }) => [
      `### ${label}: ${verdict}${effectiveVerdict === 'GOOD' && verdict !== 'GOOD' ? ' (non-blocking; proceeding)' : ''}`,
      clip(text.trim(), MAX_REVIEW_CHARS),
      evidence,
      verification ? `Required Verify result:\n${renderRuns([verification])}` : '',
      kind === 'qa' && commands.length ? renderRuns(commands) : '',
    ].filter(Boolean).join('\n\n'))
    .join('\n\n');
}

function handOffPrompt({ goal, file, text, output, reviews, files, next }) {
  return [
    `HAND-OFF. A step of the plan has finished with no unresolved blocking findings. Non-blocking bugs may remain in ${PLAN_DIR}/${BUG_LOG_FILE}; do not describe them as fixed or all tests as passing. Do not write files and do not make a new plan: reply with RESULT and CONTEXT as your instructions say.`,
    `Goal of the plan: ${goal}`,
    `The finished step (${PLAN_DIR}/${file}):\n${clip(text, MAX_STEP_CHARS)}`,
    `What the agent replied:\n${clip(output, MAX_OUTPUT_CHARS)}`,
    `Files the agent actually saved: ${files.length ? files.join(', ') : 'none'}`,
    'Pass on verified file paths, APIs and decisions only. Do not invent prerequisites, redirect the next step to a different task, or say its own Done when should be implemented in a later step.',
    `What the reviewers said, with the test runs:\n${clip(renderReviews(reviews), MAX_STEP_CHARS)}`,
    next
      ? `The next step (${PLAN_DIR}/${next.file}):\n${clip(next.text, MAX_STEP_CHARS / 2)}`
      : 'There is no next step. Write NONE under CONTEXT.',
  ].join('\n\n');
}

// The planner's clean Result for the finished step and the Context for the next one. If the planner
// does not answer in the expected form, the agent's own reply stands in, and the file says so.
async function handOff({ run, step, ...rest }) {
  let reply = '';
  try {
    const handoff = await run('planner', handOffPrompt({ ...rest }), `Cleaning up step ${step.number}`, { blockedTools: ['write_plan_file', 'check_plan'] });
    if (!handoff.error) reply = handoff.text;
  } catch {
    // Fall through to the stand-in below: a failed clean-up should not lose a finished step.
  }
  const parsed = parseHandoff(reply);
  if (parsed) return parsed;
  const raw = clip(rest.output.trim(), MAX_FEEDBACK_CHARS);
  return {
    result: `(The planner's clean-up did not come back in the expected form, so this is the agent's own reply.)\n\n${raw}`,
    context: raw,
  };
}

// A tool invocation may have already changed the workspace. Do not replay it blindly.
async function runSafely(run, name, prompt, label, policy = {}) {
  try {
    const reply = await run(name, prompt, label, policy);
    return { ...reply, text: reply.text ?? '', commands: reply.commands ?? [], files: reply.files ?? [] };
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || ['AGENT_DEADLINE', 'AGENT_IDLE'].includes(err?.code);
    return { text: '', commands: [], files: [], error: err?.message || String(err), timedOut };
  }
}

const firstLine = (text) => text.split('\n').find((line) => line.trim() && !line.startsWith('('))?.trim() ?? '';

async function dependencyFingerprint(workDir, folder = '.') {
  return workspaceFingerprint(workDir, '', ['package.json', 'package-lock.json'].map(name => path.join(folder, name)));
}

async function workspaceFingerprint(workDir, text, files) {
  const hash = createHash('sha256').update(stepInstructions(setField(text, 'Status', 'pending')));
  for (const file of artifactFiles(files).sort()) {
    hash.update(file);
    const entry = await workspaceEntry(workDir, file);
    if (!entry) {
      hash.update('[missing]');
      continue;
    }
    if (entry.stat.isDirectory()) {
      hash.update('[directory]');
      continue;
    }
    if (!entry.stat.isFile() || isDirectoryDeliverable(file)) {
      hash.update('[not a regular file or directory]');
      continue;
    }
    try {
      for await (const chunk of createReadStream(entry.abs)) hash.update(chunk);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') hash.update('[missing]');
      else if (error.code === 'EISDIR') hash.update('[directory]');
      else throw error;
    }
  }
  return hash.digest('hex');
}

function artifactFiles(files) {
  return files.filter((file) => !/^planning(?:\/|$)/i.test(path.posix.normalize(file.replaceAll('\\', '/'))));
}

function blockerKey(reviews) {
  return reviews.filter((review) => (review.effectiveVerdict ?? review.verdict) !== 'GOOD')
    .map((review) => `${review.outcome ?? review.kind}:${review.findings?.length
      ? review.findings.map((finding) => finding.finding.replace(/\s+/g, ' ').trim().toLowerCase()).sort().join('|')
      : review.error ?? review.text.replace(/\s+/g, ' ').trim().toLowerCase()}`)
    .sort().join('\n');
}

async function readRunState(dir) {
  let state;
  try {
    state = JSON.parse(await fs.readFile(path.join(dir, RUN_STATE_FILE), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`Cannot read ${RUN_STATE_FILE}: ${error.message}`);
  }
  if (!state || Array.isArray(state) || typeof state !== 'object' ||
      Object.values(state).some((entry) => !entry || !Number.isInteger(entry.attempts) || entry.attempts < 0 ||
        !Array.isArray(entry.files) || !entry.files.every((file) => typeof file === 'string') ||
        typeof entry.fingerprint !== 'string' || typeof entry.feedback !== 'string' ||
        (entry.budget !== undefined && (!entry.budget || typeof entry.budget.id !== 'string' ||
          !Number.isInteger(entry.budget.attempts) || entry.budget.attempts < 0 ||
          !Number.isFinite(entry.budget.elapsedMs) || entry.budget.elapsedMs < 0 ||
          (entry.budget.recovery !== undefined && (!entry.budget.recovery ||
            !['planning', 'execution', 'failed'].includes(entry.budget.recovery.stage) ||
            !Number.isInteger(entry.budget.recovery.startAttempts) || entry.budget.recovery.startAttempts < 0 ||
            !Number.isFinite(entry.budget.recovery.startElapsedMs) || entry.budget.recovery.startElapsedMs < 0)) ||
          (entry.budget.startedAt !== undefined && !Number.isFinite(entry.budget.startedAt)) ||
          (entry.budget.repeats !== undefined && (!Number.isInteger(entry.budget.repeats) || entry.budget.repeats < 0)) ||
          (entry.budget.blocker !== undefined && typeof entry.budget.blocker !== 'string'))) ||
        (entry.reviewPending !== undefined && (!entry.reviewPending || typeof entry.reviewPending.text !== 'string' ||
          !Array.isArray(entry.reviewPending.commands) || !Array.isArray(entry.reviewPending.files) ||
          !entry.reviewPending.files.every((file) => typeof file === 'string') ||
          !Array.isArray(entry.reviewPending.ticketIds) || !entry.reviewPending.ticketIds.every(Number.isInteger) ||
          (entry.reviewPending.writeLimitExceeded !== undefined && typeof entry.reviewPending.writeLimitExceeded !== 'boolean') ||
          (entry.reviewPending.guidance !== undefined && typeof entry.reviewPending.guidance !== 'string') ||
          typeof entry.reviewPending.executor !== 'string')) ||
        (entry.diagnosed !== undefined && typeof entry.diagnosed !== 'boolean') ||
        (entry.reviewRecoveries !== undefined && (!Number.isInteger(entry.reviewRecoveries) || entry.reviewRecoveries < 0)) ||
        (entry.partialFiles !== undefined && (!Array.isArray(entry.partialFiles) || !entry.partialFiles.every((file) => typeof file === 'string'))) ||
        (entry.stagnant !== undefined && (!Number.isInteger(entry.stagnant) || entry.stagnant < 0)) ||
        (entry.reassessed !== undefined && (!Number.isInteger(entry.reassessed) || entry.reassessed < 0)))) {
    throw new Error(`Invalid ${RUN_STATE_FILE}; repair the recovery history before resuming.`);
  }
  return state;
}

function isTestCommand({ command }) {
  return /^(?:node\s+(?:.*\s)?--test(?:\s|$)|node\s+\S*(?:\.test\.|\.spec\.|\/tests?\/)|(?:npm|pnpm)\s+(?:test|t|run(?:-script)?\s+test)(?:\s|$)|(?:python3?|python)\s+-m\s+(?:pytest|unittest)(?:\s|$)|pytest(?:\s|$)|go\s+test(?:\s|$))/i.test(command.trim());
}

function ranTests(command) {
  if (command.runs) return command.runs.some((run) => ranTests({ ...run, command: run.argv.join(' ') }));
  return command.exitCode === 0 && !command.signal && !command.timedOut &&
    isTestCommand(command) && command.output.trim() !== '' &&
    !/(?:#\s*tests?\s+0\b|#\s*pass\s+0\b|\b0\s+(?:tests?|passed|collected)\b|no tests? (?:found|ran|collected|to run|files?))/i.test(command.output);
}

async function ensureTickets(bugs, tickets, save) {
  for (const bug of bugs) {
    if (tickets.has(bug.id)) continue;
    const text = setSection(newTicket(bug), 'Technical review', 'Direct QA routing. No technical opinion recorded.');
    await save(ticketPath(bug.id), text, 'qa-reviewer');
    tickets.set(bug.id, parseTicket(text, `BUG-${bug.id}.md`));
  }
  validateDependencies(tickets);
}

// Technical review is advisory. The ready queue already validates dependencies.
function neededTickets(tickets, stepNumber) {
  const needed = new Set();
  function include(id) {
    if (needed.has(id)) return;
    needed.add(id);
    for (const dependency of tickets.get(id).dependencies) {
      if (tickets.get(dependency).status === 'open') include(dependency);
    }
  }
  for (const ticket of tickets.values()) {
    if (ticket.step === stepNumber && ticket.status === 'open' && isUrgent(ticket)) include(ticket.id);
  }
  return readyTickets(tickets, stepNumber).filter((ticket) => needed.has(ticket.id));
}

function parseJsonObject(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

// One diagnosis after a direct repair failed. The current owner stays responsible.
async function escalateToTechLead({ run, plan, step, file, text, bugs, feedback, current, round, progress, updateTask }) {
  const candidates = [current];
  await updateTask({ status: 'escalated', assigned: 'tech-lead' });
  progress('tech-lead', `Escalated step ${step.number} for a technical decision (round ${round} of ${MAX_ESCALATIONS})`);
  const reply = await run('tech-lead', [
    `ESCALATION. Step ${step.number} "${step.title}" did not pass review after its retries and its ticket (${PLAN_DIR}/${taskTicketPath(step.number)}) has been handed to you.`,
    'Inspect the affected project file or named task. Identify one likely cause and a materially different fix with an exact recheck. No routine web research, edits or replanning.',
    RECOVERY_SCOPE,
    `Plan overview:\n${clip(plan.overviewText, MAX_STEP_CHARS)}`,
    `Current step (${PLAN_DIR}/${file}):\n${clip(stepInstructions(text), MAX_STEP_CHARS)}`,
    `Open bugs for this step:\n${clip(JSON.stringify(bugs.filter((bug) => bug.step === step.number && bug.status === 'open')), MAX_FEEDBACK_CHARS)}`,
    `Latest review feedback:\n${clip(feedback || 'See the saved step reviews.', MAX_FEEDBACK_CHARS)}`,
    `Eligible executors: ${candidates.join(', ')}.`,
    'Reply with only a JSON object: {"agent":"<eligible executor>","instructions":"<adjusted ticket instructions>"}. ' +
      'Use {"action":"stop","reason":"<prerequisite>"} only when the user must supply a private credential, a decision, user-owned data or an unavailable external service; never for code, setup or test problems.',
  ].join('\n\n'), `Escalation for step ${step.number}`, {
    evidence: {
      purpose: 'escalation investigation', search: false,
      inspect: 'issue',
      allowedPlanningPaths: [
        `${PLAN_DIR}/${file}`,
        `${PLAN_DIR}/${taskTicketPath(step.number)}`,
        ...bugs.filter((bug) => bug.step === step.number).map((bug) => `${PLAN_DIR}/${ticketPath(bug.id)}`),
      ],
    },
  });
  if (reply.error) return { error: `Tech lead escalation failed: ${reply.error}` };
  const decision = parseJsonObject(reply.text);
  if (decision?.action === 'stop' && typeof decision.reason === 'string' && decision.reason.trim()) {
    return { error: `Tech lead needs user input: ${decision.reason.trim()}`, needsUser: true };
  }
  if (decision?.agent !== current || typeof decision.instructions !== 'string' || !decision.instructions.trim()) {
    return { error: 'Tech lead did not return a valid diagnosis for the current owner. The task is unchanged.' };
  }
  return { agent: current, instructions: decision.instructions.trim() };
}

// Evidence a tech-lead reply must record. `inspect` is 'issue' (bug or escalation work: a non-planning
// file must be read, searched or validated), 'workspace' (the step saves files: any look at the
// working folder counts) or null (a file-free conceptual step: the supplied context is enough).
const ISSUE_INSPECTION_TOOLS = ['read_file', 'search_files', 'validate_assets'];
const WORKSPACE_INSPECTION_TOOLS = ['list_files', ...ISSUE_INSPECTION_TOOLS];

export function missingEvidence(reply, { inspect = null, search = true, allowedPlanningPaths = [] } = {}) {
  const missing = [];
  if (inspect) {
    const tools = inspect === 'issue' ? ISSUE_INSPECTION_TOOLS : WORKSPACE_INSPECTION_TOOLS;
    // Listing a specific project folder (not the root) also inspects the affected files, e.g. a folder deliverable.
    const listsProjectFolder = (entry) => inspect === 'issue' && entry.tool === 'list_files' &&
      entry.path && !/^\.?[\\/]?$/.test(entry.path) && !entry.path.startsWith(`${PLAN_DIR}/`);
    const inspected = reply.inspections?.some((entry) => listsProjectFolder(entry) || (tools.includes(entry.tool) &&
      (inspect !== 'issue' || !entry.path?.startsWith(`${PLAN_DIR}/`) || allowedPlanningPaths.includes(entry.path))));
    if (!inspected) {
      missing.push(inspect === 'issue'
        ? allowedPlanningPaths.length
          ? 'inspection of affected files or the step/QA ticket in planning/ (read_file, search_files or validate_assets)'
          : 'inspection of the affected project files within the selected working directory (not planning/) (read_file, search_files, validate_assets, or list_files on a project folder)'
        : 'inspection of the step files or working folder (list_files, read_file, search_files or validate_assets)');
    }
  }
  if (search && !reply.searches?.length) missing.push('a web_search attempt');
  return missing;
}

export function searchOutcome(searches = []) {
  if (!searches.length) return 'no web search was attempted';
  const succeeded = searches.filter((search) => search.success).length;
  return succeeded
    ? `web search succeeded: ${succeeded} of ${searches.length}`
    : `web search was attempted ${searches.length} time${searches.length === 1 ? '' : 's'} but failed`;
}

export function renderStepFile(n, spec, extra) {
  const files = Array.isArray(spec.files) ? spec.files : String(spec.files ?? '').split(',');
  const list = files.map((f) => String(f).trim()).filter((f) => f && !/^(none|n\/a)$/i.test(f));
  let text = [
    `# Step ${n}: ${String(spec.title ?? '').trim()}`,
    `Agent: ${String(spec.agent ?? '').trim()}`,
    `Type: ${String(spec.type ?? 'implementation').trim()}`,
    `Review: ${String(spec.review ?? 'none').trim() || 'none'}`,
    `Files: ${list.join(', ') || 'none'}`,
    'Status: pending',
    `Done when: ${String(spec.doneWhen ?? '').trim()}`,
    ...(spec.verify ? [`Verify: ${String(spec.verify).trim()}`] : []),
    '',
  ].join('\n');
  text = setSection(text, 'Context', String(spec.context ?? '').trim() || ' ');
  for (const [name, body] of extra) text = setSection(text, name, body);
  return text;
}

// Works through unfinished steps in order. Stops with the reason if a step cannot pass within the
// retry limits. Steps already done are skipped, so another run carries on where it stopped.
//   dir        the planning folder (absolute; the caller has checked it is inside the working folder)
//   workDir    the working folder the step's files are saved in
//   executors  names of the agents that may do a step
//   writers    names of the agents that can save files
//   run        async (agentName, prompt, label) => { text, commands, files }  runs an agent on one prompt;
//              `files` are the paths (relative to workDir) it saved with the file tools
//   progress   (agentName, text) => void  tells the chat page what just happened
//   saveFile   optional async (file, text, agentName) => void, to track the runner's actual writes
export async function runPlan(options) {
  const { dir, workDir = path.dirname(dir), executors, writers, run: runAgent, progress = () => {}, saveFile, trace = () => {}, coordinators = false } = options;
  const now = options.now ?? Date.now;
  const stepTimeoutMs = options.stepTimeoutMs ?? MAX_STEP_DURATION_MS;
  if (!Number.isFinite(stepTimeoutMs) || stepTimeoutMs <= 0) throw new Error('stepTimeoutMs must be positive.');
  let activeBudget = null;
  let persistState = async () => {};
  // `evidence` ({ purpose, inspect, search }) states what a tech-lead reply must record; see missingEvidence.
  const run = async (name, prompt, label, runOptions = {}) => {
    const remaining = () => stepTimeoutMs - (activeBudget?.elapsedMs ?? 0);
    if (activeBudget && remaining() <= 0) {
      return { text: '', commands: [], files: [], error: 'Shared step time budget exhausted.', outcome: 'budget_exhausted' };
    }
    const policy = {
      ...runOptions,
      ...(activeBudget ? { timeoutMs: Math.min(runOptions.timeoutMs ?? remaining(), remaining()) } : {}),
      ...(name === 'tech-lead'
        ? { blockedTools: [...new Set([...(runOptions.blockedTools ?? []), 'write_plan_file', 'check_plan'])] }
        : {}),
    };
    const invoke = async (input) => {
      const started = now();
      if (activeBudget) {
        activeBudget.startedAt = started;
        await persistState();
      }
      try {
        return await runSafely((agent, text, detail, config) => {
          const left = remaining() - Math.max(0, now() - started);
          if (activeBudget && left <= 0) {
            return { text: '', commands: [], files: [], error: 'Shared step time budget exhausted.' };
          }
          return runAgent(agent, text, detail, { ...config, ...(activeBudget ? { timeoutMs: Math.min(config.timeoutMs, left) } : {}) });
        }, name, input, label, policy);
      } finally {
        if (activeBudget) {
          activeBudget.elapsedMs += Math.max(0, now() - started);
          delete activeBudget.startedAt;
          await persistState();
        }
      }
    };
    const reply = await invoke(prompt);
    if (activeBudget && remaining() <= 0) {
      return { ...reply, error: 'Shared step time budget exhausted.', outcome: 'budget_exhausted' };
    }
    const evidence = runOptions.evidence;
    if (!coordinators || name !== 'tech-lead' || !evidence || reply.error) return reply;
    const missing = missingEvidence(reply, evidence);
    if (missing.length) {
      return { ...reply, error: `Tech lead ${evidence.purpose} is missing ${missing.join(' and ')}` };
    }
    return reply;
  };
  let plan = await readPlan(dir);
  if (!plan) return `There is no plan in the ${PLAN_DIR} folder yet. Ask the planner to write one first.`;
  const reassigned = await assignFileStepsToWriters(dir, executors, writers, saveFile);
  if (reassigned.length) {
    for (const line of reassigned) progress('planner', line);
    plan = await readPlan(dir);
  }
  const problems = validatePlan(plan, executors, writers);
  if (problems.length) {
    return `The plan in ${PLAN_DIR}/ cannot be run yet:\n${problems.map((p) => `- ${p}`).join('\n')}\nAsk the planner to fix these.`;
  }
  const pending = plan.steps.filter(({ step }) => step.status !== 'done');

  const { goal } = plan.overview;
  const save = saveFile ?? (async (file, text) => {
    const target = path.join(dir, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text, 'utf8');
  });
  if (coordinators) {
    for (const { step } of plan.steps) {
      if (step.status === 'done') await updateTaskTicket(dir, step.number, { status: 'done' }, save);
    }
  }
  if (pending.length === 0) return `Every step in ${PLAN_DIR}/ is already done.`;
  const runState = await readRunState(dir);
  persistState = () => save(RUN_STATE_FILE, JSON.stringify(runState, null, 2) + '\n', 'scrum-master');
  const budgets = new Map();
  for (const [key, entry] of Object.entries(runState)) {
    const candidate = entry.budget ?? { id: `step-${key}`, attempts: entry.attempts, elapsedMs: 0 };
    if (candidate.startedAt !== undefined) {
      candidate.elapsedMs += Math.max(0, now() - candidate.startedAt);
      delete candidate.startedAt;
    }
    const shared = budgets.get(candidate.id);
    if (shared) {
      shared.attempts = Math.max(shared.attempts, candidate.attempts);
      shared.elapsedMs = Math.max(shared.elapsedMs, candidate.elapsedMs);
    } else budgets.set(candidate.id, candidate);
    entry.budget = budgets.get(candidate.id);
  }
  if (Object.keys(runState).length) await persistState();
  let bugs = [];
  try {
    bugs = parseBugLog(await fs.readFile(path.join(dir, BUG_LOG_FILE), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const tickets = coordinators ? await readTickets(dir) : new Map();
  if (coordinators) {
    await ensureTicketDirectory(dir);
    for (const ticket of tickets.values()) {
      if (!['in progress', 'review'].includes(ticket.status)) continue;
      const updated = updateTicket(ticket, { status: 'open' });
      await save(ticketPath(ticket.id), updated.text, 'scrum-master');
      tickets.set(ticket.id, updated);
    }
    await ensureTickets(bugs, tickets, save);
    let changed = false;
    for (const bug of bugs) {
      const ticket = tickets.get(bug.id);
      for (const field of ['status', 'priority', 'step', 'finding']) {
        if (bug[field] !== ticket[field]) {
          bug[field] = ticket[field];
          changed = true;
        }
      }
    }
    if (changed) await save(BUG_LOG_FILE, renderBugLog(bugs), 'qa-reviewer');
  }
  let overviewText = plan.overviewText;
  const summaries = [];

  for (const [index, { file }] of plan.steps.entries()) {
    // Read again: the previous step's hand-off may have added to this file.
    let text = await fs.readFile(path.join(dir, file), 'utf8');
    const step = parseStep(text, file);
    if (step.status === 'done') continue;

    const updateTask = (fields) => coordinators ? updateTaskTicket(dir, step.number, fields, save) : null;
    let history = runState[step.number];
    const canDiagnose = () => coordinators && options.technicalEscalation !== false &&
      step.agent === 'developer' && step.type !== 'verification' &&
      !history.diagnosed && history.outcome === 'product_defect';
    {
      const current = await workspaceFingerprint(workDir, text, history?.files ?? step.files);
      if (history?.reviewPending && step.type === 'scaffold' && history.fingerprint !== current &&
          history.fingerprint === await workspaceFingerprint(workDir, setField(text, 'Type', 'implementation'), history.files)) {
        history.fingerprint = current;
        await persistState();
      }
      // Older runs treated the working directory itself as an unwritable file.
      const legacyRootFailure = history && history.fingerprint === current &&
        !history.reviewPending && history.outcome === 'product_defect' && step.status === 'needs work' &&
        step.files.length === 1 && step.files[0] === './' && !step.verify &&
        history.files.includes('.') &&
        history.feedback.startsWith('Files: NEEDS WORK\nThese files were not saved: .. Describing code in a reply does not save it.') &&
        /^### Files: NEEDS WORK\s+NEEDS WORK\nThese files were not saved: \.\. Describing code in a reply does not save it\. Call write_file for each file with its full content\.(?:\s+### Planner recovery[\s\S]*)?$/i.test(sectionBody(text, 'Reviews')) &&
        ![...tickets.values()].some((ticket) => ticket.step === step.number && ticket.status === 'open' && isUrgent(ticket));
      const previousReply = sectionBody(text, 'Result').match(/^Not accepted yet\. The agent's last reply:\s*\n+([\s\S]+)$/)?.[1]?.trim();
      if (legacyRootFailure && previousReply && (await workspaceEntry(workDir, '.'))?.stat.isDirectory()) {
        history.reviewPending = { text: previousReply, commands: [], files: [], executor: step.agent, ticketIds: [] };
        history.feedback = 'The previous file check incorrectly treated the working directory as a file. Review the saved work against this task.';
        history.outcome = 'review_incomplete';
        await persistState();
      }
      if (!history || history.fingerprint !== current) {
        history = {
          attempts: history?.attempts ?? 0, files: artifactFiles(step.files), fingerprint: current, feedback: history?.feedback ?? '',
          diagnosed: history?.diagnosed ?? false,
          budget: history?.budget ?? { id: file, attempts: history?.attempts ?? 0, elapsedMs: 0 },
          ...(history?.reassessed ? { reassessed: history.reassessed } : {}),
        };
        runState[step.number] = history;
      }
      // A deliberate, step-specific restart is separate from ordinary resume.
      // Retain the work, previous findings, cumulative attempts and pending reviews.
      if (options.retryStep === step.number) {
        history.budget = { id: file, attempts: 0, elapsedMs: 0 };
        history.stagnant = 0;
        history.reviewRecoveries = 0;
        delete history.diagnosed;
        await persistState();
      }
      activeBudget = history.budget;
      // A file-free install has no deliverables in its normal fingerprint.
      // Permit a fresh read after a manual dependency change, without renewing
      // execution budgets or repeating an automatic repair.
      if (history.reviewPending && history.auditRecovered && history.auditFingerprint) {
        const install = auditInstall(history.reviewPending.commands, history.feedback);
        if (install && history.auditFingerprint !== await dependencyFingerprint(workDir, install.folder)) {
          history.auditRecovered = false;
        }
      }
      const auditResume = coordinators && history.outcome === 'review_incomplete' &&
        !history.auditRecovered && (history.auditBlocked || /vulnerabilit|npm audit/i.test(history.feedback)) &&
        history.reviewPending && auditInstall(history.reviewPending.commands, history.feedback);
      // One review of a pre-inventory checkpoint can use the new evidence.
      // The original fingerprint and shared time budget must still match.
      const legacyEvidence = history.reviewPending && !history.reviewPending.inventoryVersion &&
        history.outcome === 'review_incomplete' && (
          (step.files.length && /Evidence missing: inspect affected project files/i.test(history.feedback)) ||
          (isStructurePartition(step) && /behavioral test run/i.test(history.feedback)) ||
          (history.auditRecovered && !history.auditBlocked && /vulnerabilit|npm audit/i.test(history.feedback))
        );
      // Allow one corrected review of an unchanged checkpoint from the old
      // step-read gate. Do not renew execution attempts or the time budget.
      const pending = history.reviewPending;
      const criterionResume = pending && (pending.inventoryVersion ?? 0) < 2 &&
        history.outcome === 'review_incomplete' && !pending.files.length && !pending.ticketIds.length &&
        history.feedback.endsWith(`Evidence missing: read the step with read_file at ${PLAN_DIR}/${file}.`) &&
        recordedCriterion(step, pending.commands);
      if (pending && history.reviewRecoveries >= MAX_REVIEW_PASSES && !auditResume && !legacyEvidence && !criterionResume) {
        return `Step ${step.number} review paused. Review limit reached. Saved work is unaccepted. ` +
          `Resolve the review issue before explicitly renewing this step's budget.\n${clip(history.feedback, MAX_FEEDBACK_CHARS)}`;
      }
      if (activeBudget.elapsedMs >= stepTimeoutMs || (!history.reviewPending &&
          (activeBudget.attempts >= MAX_TOTAL_STEP_ATTEMPTS ||
           (activeBudget.attempts >= MAX_STEP_ATTEMPTS && !canDiagnose())))) {
        return `Step ${step.number} paused. Retry/time limit reached (${activeBudget.attempts} executions). No automatic restart. ` +
          `Inspect ${PLAN_DIR}/${file} and resolve the cause before explicitly renewing this step's budget.\n${clip(history.feedback, MAX_FEEDBACK_CHARS)}`;
      }
    }

    async function checkInstallation(install) {
      const folder = install.folder || '.';
      const finding = `Review npm vulnerabilities in ${folder}. Verify compatible updates with npm audit and npm ls --depth=0.`;
      let bug = bugs.find(b => b.step === step.number && b.finding === finding);
      if (!bug) {
        const id = Math.max(0, ...bugs.map(b => b.id), ...tickets.keys()) + 1;
        bug = { id, finding, step: step.number, priority: 'high', status: 'open' };
        bugs.push(bug);
        await ensureTickets(bugs, tickets, save);
        await save(BUG_LOG_FILE, renderBugLog(bugs), 'qa-reviewer');
      }
      progress('developer', `BUG-${bug.id}: checking installed dependencies in ${folder}`);
      const started = now();
      activeBudget.startedAt = started;
      await persistState();
      let result;
      try {
        result = await recoverInstall({
          workDir, folder, execute: options.runNpm,
          remaining: () => Math.min(90_000, stepTimeoutMs - activeBudget.elapsedMs) - (now() - started),
          beforeFix: async () => {
            if (history.auditFixAttempted) return false;
            history.auditFixAttempted = true;
            await persistState();
            progress('developer', `BUG-${bug.id}: trying compatible npm updates without lifecycle scripts`);
            return true;
          },
        });
      } catch (error) {
        result = { summary: `Dependency recheck incomplete: ${error.message}` };
      } finally {
        activeBudget.elapsedMs += Math.max(0, now() - started);
        delete activeBudget.startedAt;
      }
      bug.status = result.installed && result.count === 0 ? 'fixed' : 'open';
      const updated = updateTicket(tickets.get(bug.id), { status: bug.status, review: result.summary });
      tickets.set(bug.id, updated);
      await save(ticketPath(bug.id), updated.text, 'developer');
      await save(BUG_LOG_FILE, renderBugLog(bugs), 'qa-reviewer');
      history.auditRecovered = true;
      history.auditFingerprint = await dependencyFingerprint(workDir, folder);
      const requireClean = /\b(?:no|zero|0) (?:known )?vulnerabilities|vulnerability[- ]free|clean (?:npm )?audit|audit (?:must )?pass(?:es)?\b/i
        .test(step.doneWhen + '\n' + step.context);
      history.auditBlocked = !result.installed || (requireClean && result.count !== 0);
      history.auditEvidence = `BUG-${bug.id} (${bug.status}) in ${folder}. ${result.summary}`;
      history.fingerprint = await workspaceFingerprint(workDir, text, history.files);
      trace('dependency-recovery', { step: step.number, ...result });
      await persistState();
    }

    const existingUrgent = () => [...tickets.values()].filter((ticket) =>
      ticket.step === step.number && ticket.status === 'open' && isUrgent(ticket));
    const label = `Step ${step.number}: ${step.title}`;
    let output = '';
    let reviews = [];
    let verdict = 'NEEDS WORK';
    let feedback = history.feedback || (step.status === 'needs work' ? sectionBody(text, 'Reviews') : '');
    let attempts = 0;
    let escalations = 0;
    let guidance = '';
    let breakdown = history.breakdown ?? '';
    let pendingReview = history.reviewPending;
    let executor = pendingReview?.executor ?? step.agent;
    const saved = new Set(pendingReview?.files ?? history.partialFiles ?? []);
    if (saved.size && !pendingReview) feedback = `Reuse previously saved files: ${[...saved].join(', ')}.\n${feedback}`;
    text = setField(text, 'Status', 'in progress');
    await save(file, text, step.agent);

    while (verdict !== 'GOOD') {
      if (activeBudget.elapsedMs >= stepTimeoutMs || (!pendingReview && activeBudget.attempts >= MAX_TOTAL_STEP_ATTEMPTS)) {
        feedback = `Retry/time limit reached after ${activeBudget.attempts} executions.\n${feedback}`;
        break;
      }
      let activeTickets = [];
      if (pendingReview) activeTickets = pendingReview.ticketIds.map((id) => tickets.get(id)).filter(Boolean);
      if (coordinators && existingUrgent().length && !pendingReview) {
        activeTickets = neededTickets(tickets, step.number);
        if (!activeTickets.length) {
          verdict = 'BLOCKED';
          feedback = `Open QA tickets have unresolved dependencies: ${existingUrgent().map((ticket) =>
            `BUG-${ticket.id} blocked by ${ticket.dependencies.filter((id) => !['fixed', 'superseded'].includes(tickets.get(id).status)).map((id) => `BUG-${id}`).join(', ') || 'unavailable work'}`).join('; ')}.`;
          reviews = [{ kind: 'check', label: 'Tickets', text: `BLOCKED\n${feedback}`, verdict: 'BLOCKED', commands: [] }];
          break;
        }
        if (!executors.has('developer') || (writers && !writers.has('developer'))) {
          verdict = 'BLOCKED';
          feedback = 'No developer with file-writing tools is available to implement QA tickets.';
          reviews = [{ kind: 'check', label: 'Tickets', text: `BLOCKED\n${feedback}`, verdict: 'BLOCKED', commands: [] }];
          break;
        }
        executor = 'developer';
      }
      const fixingBugs = activeTickets.length > 0 || activeBudget.attempts > 0;
      if (!pendingReview && activeBudget.attempts >= MAX_STEP_ATTEMPTS) {
        if (!canDiagnose()) break;
        history.diagnosed = true;
        escalations++;
        await persistState();
        const decision = await escalateToTechLead({
          run, plan: { ...plan, overviewText }, step, file, text, bugs, feedback, current: executor,
          round: escalations, progress, updateTask,
        });
        trace('escalation', { step: step.number, round: escalations, ...decision });
        if (decision.error) {
          feedback += `\n${decision.error}`;
          if (decision.needsUser) verdict = 'BLOCKED';
          break;
        }
        guidance = decision.instructions;
        await updateTask({ assigned: executor, notes: guidance });
        if (activeBudget.elapsedMs >= stepTimeoutMs) break;
      }
      if (!pendingReview) {
        attempts++;
        await updateTask({ status: 'in progress', assigned: executor });
      }
      for (const ticket of pendingReview ? [] : activeTickets) {
        const updated = updateTicket(ticket, { status: 'in progress' });
        await save(ticketPath(ticket.id), updated.text, 'developer');
        tickets.set(ticket.id, updated);
      }
      if (!pendingReview) {
        history.attempts++;
        activeBudget.attempts++;
        await persistState();
      }
      const prompt = executorPrompt({ goal, file, step, text, feedback, guidance, breakdown, tickets: activeTickets });
      const previousFingerprint = history.fingerprint;
      const reviewingSaved = Boolean(pendingReview);
      const reply = pendingReview ?? await run(executor, fixingBugs
        ? `Correct only the current unmet requirements. Read saved work first, preserve working parts and repeat the failed check.\n\n${prompt}`
        : prompt, fixingBugs ? `Correcting step ${step.number}` : label,
      { maxWrites: step.files.length + 2, protectedPaths: [`${PLAN_DIR}/`] });
      pendingReview = null;
      output = reply.text;
      trace(reviewingSaved ? 'review-resumed' : 'execution', { step: step.number, file, executor, attempts, fixingBugs, ...reply });
      if (reply.error) {
        for (const ticket of activeTickets) {
          const updated = updateTicket(tickets.get(ticket.id), { status: 'open' });
          tickets.set(ticket.id, updated);
          await save(ticketPath(ticket.id), updated.text, executor);
        }
        artifactFiles(reply.files ?? []).forEach((f) => saved.add(f));
        if (saved.size) {
          history.partialFiles = [...saved];
          history.files = [...new Set([...step.files, ...saved])];
          history.fingerprint = await workspaceFingerprint(workDir, text, history.files);
        }
        // A timeout with budget left gets one Scrum split per step. The developer then resumes
        // with the first unfinished piece. Cancellations never reach here as timeouts.
        if (reply.timedOut && !reply.waitingForModel && coordinators && !history.timeoutSplit && activeBudget.elapsedMs < stepTimeoutMs) {
          history.timeoutSplit = true;
          await persistState();
          progress('scrum-master', `Step ${step.number} ran out of time; Scrum is splitting it into smaller tasks`);
          const split = await run('scrum-master', timeoutSplitPrompt({ file, text, error: reply.error, saved }), `Splitting timed-out step ${step.number}`);
          trace('timeout-split', { step: step.number, error: split.error, text: split.text });
          if (!split.error && split.text.trim() && activeBudget.elapsedMs < stepTimeoutMs) {
            breakdown = clip(split.text.trim(), MAX_FEEDBACK_CHARS);
            feedback = `The previous attempt ran out of time: ${reply.error}\nContinue with the first unfinished piece below.`;
            history.breakdown = breakdown;
            history.feedback = feedback;
            await updateTask({ status: 'in progress', assigned: executor });
            await persistState();
            continue;
          }
        }
        const timedOut = Boolean(reply.timedOut);
        history.outcome = activeBudget.elapsedMs >= stepTimeoutMs ? 'budget_exhausted' : timedOut ? 'timed_out' : 'execution_incomplete';
        history.feedback = [history.feedback, reply.error, saved.size ? `The previous execution was interrupted after saving: ${[...saved].join(', ')}. Inspect and reuse those paths; finish the remaining work.` : ''].filter(Boolean).join('\n');
        await updateTask({ status: 'blocked' });
        await save(file, setSection(setField(text, 'Status', 'blocked'), 'Result', `Execution could not finish: ${reply.error}`), 'scrum-master');
        await persistState();
        trace('paused', { step: step.number, outcome: history.outcome, error: reply.error });
        const message = `Step ${step.number} paused (${history.outcome}): ${reply.error}. No product bug was created.`;
        return `${message} No replanning was triggered.`;
      }
      delete history.partialFiles;
      artifactFiles(reply.files ?? []).forEach((f) => saved.add(f));
      if (!output.trim() && !isTextOnlyStep(step, activeTickets) &&
          (artifactFiles(reply.files ?? []).length || reply.commands.length)) {
        output = 'The executor returned no final text. Review the recorded files and command results; do not assume the work is complete.';
      }
      const reuseStructure = step.reviews.includes('qa') && !activeTickets.length &&
        (step.type === 'scaffold' || creationOnly(step) || isStructurePartition(step));
      const missingFiles = [];
      for (const f of step.files.filter((f) => !isDirectoryDeliverable(f))) {
        if ((!saved.has(f) && !reuseStructure && step.type !== 'verification' && !activeTickets.length) ||
            !(await workspaceEntry(workDir, f))?.stat.isFile()) missingFiles.push(f);
      }
      const missingDirectories = [];
      const checkedDirectories = [];
      const blockedDirectories = [];
      for (const folder of step.files.filter(isDirectoryDeliverable)) {
        const entry = await workspaceEntry(workDir, folder);
        if (entry?.stat.isDirectory()) checkedDirectories.push(folder);
        else missingDirectories.push(folder);
        if (entry && !entry.stat.isDirectory()) blockedDirectories.push(folder.replace(/[\\/]+$/, ''));
      }
      const { prior, missing: lostPaths } = await inspectParent(workDir, options.parentReviews?.get(step.number));
      const missing = [...missingFiles, ...missingDirectories, ...lostPaths];
      const requiredRun = step.verify && reply.commands.filter((c) => sameCommand(c.command, step.verify)).at(-1);
      const emptyTestRun = requiredRun && isTestCommand(requiredRun) && !commandFailed(requiredRun) && !ranTests(requiredRun);
      if (reply.writeLimitExceeded) {
        ({ reviews, verdict } = failedCheck('File-write budget',
          'This invocation reached its file-write budget before finishing the step. ' +
          `Already saved: ${[...saved].join(', ') || 'none'}. ` +
          'Continue the unfinished implementation within the selected working directory on this attempt; ' +
          'read and reuse the saved files instead of recreating them. Do not defer required work to another step. ' +
          'This is local unfinished work, not an external dependency or a request for user input.'));
      } else if (!output.trim()) {
        ({ reviews, verdict } = failedCheck('Reply', reply.error
          ? `The agent failed: ${reply.error}`
          : 'Your last reply was empty. Do the step and reply with what you did.'));
      } else if (missing.length) {
        ({ reviews, verdict } = failedCheck('Files',
          [
            lostPaths.length ? `Parent acceptance failed. Previously accepted paths are missing or have the wrong type: ${lostPaths.join(', ')}. Preserve existing work. Restore missing deliverables before repeating the check. Report any path conflict instead of overwriting it.` : '',
            missingFiles.length ? `These files were not saved: ${missingFiles.join(', ')}. Describing code in a reply does not save it. Call write_file for each file with its full content.` : '',
            missingDirectories.length ? `These directories do not exist: ${missingDirectories.join(', ')}. Create them in the working folder, for example with run_command: node -e "for (const p of process.argv.slice(1)) require('node:fs').mkdirSync(p, { recursive: true })" ${missingDirectories.join(' ')}` : '',
            blockedDirectories.length ? `A regular file occupies each of these directory paths: ${blockedDirectories.join(', ')}. Do not write a file with a folder's name; preserve it and report the conflict.` : '',
          ].filter(Boolean).join(' ')));
      } else if (step.verify && (!requiredRun || commandFailed(requiredRun) || emptyTestRun)) {
        const note = emptyTestRun ? 'No passing tests were recorded. ' : '';
        ({ reviews, verdict } = failedCheck('Verification', `${note}Required check: ${step.verify}\n${requiredRun ? renderRuns([requiredRun]) : 'The command was not recorded.'}`));
      } else if (!isTextOnlyStep(step, activeTickets) &&
          writers?.has(executor) && saved.size === 0 && reply.commands.length === 0 &&
          (!checkedDirectories.length || activeTickets.length) && !reuseStructure) {
        ({ reviews, verdict } = failedCheck('Activity',
          'No files were saved and no commands were run. Do the work with write_file or verify setup with run_command. ' +
          'For assets, save usable SVG, CSS or JavaScript assets with concrete paths; do not claim they exist without creating them.'));
      } else {
        history.reviewRecoveries = reviewingSaved ? (history.reviewRecoveries ?? 0) + 1 : 1;
        history.reviewPending = {
          inventoryVersion: 2, text: output, commands: reply.commands, files: [...saved], executor,
          ticketIds: activeTickets.map((ticket) => ticket.id),
        };
        history.files = [...new Set([...step.files, ...saved])];
        history.fingerprint = await workspaceFingerprint(workDir, text, history.files);
        await persistState();
        await updateTask({ status: 'review' });
        for (const ticket of activeTickets) {
          const updated = updateTicket(tickets.get(ticket.id), { status: 'review' });
          await save(ticketPath(ticket.id), updated.text, 'qa-reviewer');
          tickets.set(ticket.id, updated);
        }
        const install = coordinators && auditInstall(reply.commands, reviewingSaved ? history.feedback : '');
        if (install && (!reviewingSaved || !history.auditRecovered || !reply.inventoryVersion)) {
          await checkInstallation(install);
        }
        // Keep the original reply and command output in the checkpoint/trace.
        // Do not feed superseded audit advice back into QA or the planner.
        let reviewCommands = reply.commands;
        if (install && history.auditEvidence && !history.auditBlocked) {
          const current = `Installed with ${install.command} (exit 0). ${history.auditEvidence}`;
          if (!step.files.length && !activeTickets.length) output = current;
          reviewCommands = reply.commands.map(command => command === install
            ? { ...command, output: '[Install-time audit superseded by the dependency check above.]' }
            : command);
        }
        if (install && history.auditBlocked) {
          verdict = 'BLOCKED';
          const error = `Required dependency check did not pass. ${history.auditEvidence}`;
          reviews = [{ kind: 'qa', label: 'Dependency verification', verdict, commands: [], error,
            text: `BLOCKED\nReview incomplete: ${error}`, outcome: 'review_incomplete' }];
        } else ({ reviews, verdict } = await reviewStep({
          run, auditEvidence: install && history.auditEvidence, goal, file, step, text, output, workDir, files: [...saved], prior,
          requireTests: (executor === 'developer' && step.type !== 'decision') || step.type === 'feature', executorCommands: reviewCommands, tickets: activeTickets,
          coordinators, guidance: reply.guidance ?? '',
          followups: clip(plan.steps.slice(index + 1).filter(({ step: next }) => next && next.status !== 'done')
            .map(({ step: next }) => `- Step ${next.number}: ${next.title} — ${next.doneWhen}`).join('\n'), MAX_STEP_CHARS / 2),
        }));
      }
      trace('review', { step: step.number, file, executor, verdict, reviews });
      const incomplete = reviews.find((r) => r.outcome === 'review_incomplete' || r.outcome === 'external_dependency');
      if (incomplete) {
        for (const ticket of activeTickets) {
          const updated = updateTicket(tickets.get(ticket.id), { status: 'open' });
          tickets.set(ticket.id, updated);
          await save(ticketPath(ticket.id), updated.text, 'qa-reviewer');
        }
        const external = incomplete.outcome === 'external_dependency';
        history.feedback = incomplete.text;
        history.outcome = incomplete.outcome;
        text = setSection(setField(text, 'Status', external ? 'blocked' : 'in progress'), 'Reviews', renderReviews(reviews));
        text = setSection(text, 'Result', `Saved work awaiting verification, not accepted:\n${clip(output, MAX_OUTPUT_CHARS)}\n\nFiles saved: ${[...saved].join(', ') || 'none'}`);
        await updateTask({ status: external ? 'blocked' : 'review', assigned: REVIEWERS[incomplete.kind].agent });
        await save(file, text, 'scrum-master');
        await persistState();
        trace('review-recovery', { step: step.number, outcome: history.outcome, error: incomplete.error });
        const nextAction = history.auditBlocked
          ? 'Resolve the dependency check and say "proceed" after updating the manifest or lockfile.'
          : history.reviewRecoveries >= MAX_REVIEW_PASSES || activeBudget.elapsedMs >= stepTimeoutMs
          ? "Resolve the review issue before explicitly renewing this step's budget."
          : 'Resolve the missing prerequisite or evidence, then retry review of the saved work with "proceed".';
        return `Step ${step.number} review paused (${history.outcome}): ${incomplete.text}\nWork is saved and unaccepted. ${nextAction}`;
      }
      delete history.reviewPending;
      delete history.reviewRecoveries;
      for (const ticket of activeTickets) {
        const current = tickets.get(ticket.id);
        const updated = updateTicket(current, { status: 'open' });
        await save(ticketPath(ticket.id), updated.text, 'qa-reviewer');
        tickets.set(ticket.id, updated);
      }
      const qa = reviews.find((review) => review.kind === 'qa');
      if (qa && !qa.error) {
        if (coordinators) {
          const verified = qa.effectiveVerdict !== 'BLOCKED' && (!qa.needsTests || qa.commands.some(ranTests)) &&
            !qa.commands.some(commandFailed);
          for (const ticket of activeTickets) {
            const reports = ticketReports(qa.text, ticket.id);
            if (!verified || reports.length !== 1 || reports[0] !== 'FIXED') continue;
            const updated = updateTicket(ticket, { status: 'fixed' });
            await save(ticketPath(ticket.id), updated.text, 'qa-reviewer');
            tickets.set(ticket.id, updated);
          }
        }
        if (!coordinators && qa.effectiveVerdict === 'GOOD') {
          for (const bug of bugs.filter((bug) => bug.step === step.number && isUrgent(bug))) bug.status = 'fixed';
        }
      }
      // BUG tickets have a fixed developer owner. Keep a specialist's own corrections
      // in the TASK review so a design-only repair cannot turn into a code task.
      const findings = executor === 'developer'
        ? reviews.filter((review) => !review.error).flatMap((review) => review.findings ?? []) : [];
      for (const finding of findings) {
        const description = finding.finding.replace(/\s+/g, ' ').trim();
        const existing = bugs.find((bug) => bug.step === step.number && bug.finding === description);
        if (existing) {
          existing.priority = finding.priority;
          existing.status = 'open';
        } else {
          bugs.push({ id: Math.max(0, ...bugs.map((bug) => bug.id), ...tickets.keys()) + 1, step: step.number, status: 'open', ...finding, finding: description });
        }
        if (coordinators && existing) {
          const ticket = tickets.get(existing.id);
          if (ticket && (ticket.status !== 'open' || ticket.priority !== finding.priority)) {
            const updated = updateTicket(ticket, { status: 'open', priority: finding.priority, review: 'Direct QA routing. Recheck the current finding.' });
            await save(ticketPath(ticket.id), updated.text, 'qa-reviewer');
            tickets.set(ticket.id, updated);
          }
        }
        progress('qa-reviewer', `Logged ${finding.priority} bug for step ${step.number}: ${description}`);
      }
      if (coordinators) {
        await ensureTickets(bugs, tickets, save);
        for (const bug of bugs) bug.status = tickets.get(bug.id).status;
      }
      if (bugs.length) await save(BUG_LOG_FILE, renderBugLog(bugs), 'qa-reviewer');
      feedback = reviews
        .filter((r) => (r.effectiveVerdict ?? r.verdict) !== 'GOOD')
        .map((r) => `${r.label}: ${r.text.trim()}`)
        .join('\n\n');
      if (coordinators && verdict === 'GOOD' && existingUrgent().length) {
        verdict = 'NEEDS WORK';
        feedback = `Open QA tickets still require implementation, an explicit FIXED line and successful applicable test commands: ${existingUrgent().map((ticket) => `BUG-${ticket.id}`).join(', ')}.`;
      }
      const files = artifactFiles([...new Set([...history.files, ...saved])]);
      const fingerprint = await workspaceFingerprint(workDir, text, files);
      const blocker = blockerKey(reviews) || feedback;
      activeBudget.repeats = verdict === 'NEEDS WORK' && blocker === activeBudget.blocker ? (activeBudget.repeats ?? 0) + 1 : 1;
      activeBudget.blocker = blocker;
      const unchanged = !reviewingSaved && files.length && previousFingerprint === fingerprint;
      history.stagnant = verdict === 'NEEDS WORK' && unchanged ? (history.stagnant ?? 0) + 1 : 0;
      history.outcome = verdict === 'GOOD' ? 'accepted' : verdict === 'BLOCKED' ? 'blocked' : 'product_defect';
      if (verdict !== 'GOOD') history.partialFiles = [...saved];
      Object.assign(history, { files, fingerprint, feedback });
      await persistState();
      if (verdict !== 'NEEDS WORK') break;
      if (step.type === 'verification' && (lostPaths.length || (requiredRun && (commandFailed(requiredRun) || emptyTestRun)))) {
        feedback = `Verification failed. Resolve the failing check before running this read-only step again.\n${feedback}`;
        break;
      }
      if (activeBudget.attempts >= MAX_STEP_ATTEMPTS && (unchanged || activeBudget.repeats > 1)) {
        feedback = `No verified progress after correction. Do not repeat the previous approach.\n${feedback}`;
      }
      if (activeBudget.attempts < MAX_STEP_ATTEMPTS) progress(executor, `Direct correction for step ${step.number}`);
    }

    if (verdict !== 'GOOD') {
      history.feedback = feedback || history.feedback;
      await persistState();
      await updateTask({ status: verdict === 'BLOCKED' ? 'blocked' : 'needs work', assigned: executor });
      text = setField(text, 'Status', verdict === 'BLOCKED' ? 'blocked' : 'needs work');
      text = setSection(text, 'Result', `Not accepted yet. The agent's last reply:\n\n${clip(output.trim() || '[empty]', MAX_OUTPUT_CHARS)}`);
      text = setSection(text, 'Reviews', renderReviews(reviews));
      if (bugs.some((bug) => bug.step === step.number && bug.status === 'open')) {
        text = setSection(text, 'Bugs', `Unresolved QA bugs are logged with priorities in [QA bug log](${BUG_LOG_FILE}).${coordinators ? ' See [tickets](tickets/) for assignments and dependencies.' : ''}`);
      }
      await save(file, text, step.agent);
      trace('stopped', { step: step.number, file, verdict, attempts, feedback });
      return (`The plan stopped at step ${step.number} "${step.title}": it was not accepted (${verdict}) ` +
        `after ${attempts} attempt${attempts === 1 ? '' : 's'}` +
        `${escalations ? ` and ${escalations} tech lead escalation${escalations === 1 ? '' : 's'}` : ''}.\n\nNotes:\n${clip(feedback || 'none', MAX_FEEDBACK_CHARS)}\n\n` +
        `Steps before this one are done and saved in ${PLAN_DIR}/; this step's notes are in ${PLAN_DIR}/${file}. ` +
        (bugs.some((bug) => bug.step === step.number) ? `QA bugs and their priorities are in ${PLAN_DIR}/${BUG_LOG_FILE}. ` : '') +
        'The step remains unfinished. Review the saved evidence before resuming.');
    }

    history.outcome = 'accepted';
    await persistState();
    const nextEntry = plan.steps[index + 1];
    const nextText = nextEntry ? await fs.readFile(path.join(dir, nextEntry.file), 'utf8') : null;
    const next = nextEntry && parseStep(nextText, nextEntry.file).status !== 'done'
      ? { file: nextEntry.file, text: nextText }
      : null;

    const handed = await handOff({ run, step, goal, file, text, output, reviews, files: [...saved], next });
    activeBudget = null;
    const openBugs = bugs.filter((bug) => bug.step === step.number && bug.status === 'open');
    const deferred = openBugs.length ? `Open non-blocking QA bugs: ${openBugs.map((bug) => `BUG-${bug.id} (${bug.priority})`).join(', ')}. See [QA bug log](${BUG_LOG_FILE}).` : '';

    text = setField(text, 'Status', 'done');
    text = setSection(text, 'Result', saved.size ? `${handed.result}\n\nFiles saved: ${[...saved].join(', ')}` : handed.result);
    text = setSection(text, 'Reviews', renderReviews(reviews));
    if (deferred) text = setSection(text, 'Bugs', deferred);
    await save(file, text, 'planner');
    await updateTask({ status: 'done', assigned: executor });
    if (next && (handed.context || deferred)) await save(next.file, setSection(next.text, `From step ${step.number}`, [handed.context, deferred].filter(Boolean).join('\n\n')), 'planner');
    overviewText = markIndexDone(overviewText, file);
    await save(OVERVIEW_FILE, overviewText, 'planner');
    if (options.onStepCompleted) await options.onStepCompleted();

    progress('planner', `Step ${step.number} done`);
    trace('completed', { step: step.number, file, handed, files: [...saved], openBugs });
    summaries.push(`- Step ${step.number}, ${step.title}: ${clip(firstLine(handed.result), 200)}`);
  }

  return [
    `All ${pending.length} remaining step${pending.length === 1 ? '' : 's'} in ${PLAN_DIR}/ completed their reviews and are marked done.`,
    ...summaries,
    ...(reassigned.length ? ['Steps reassigned so their files could be saved:', ...reassigned.map((line) => `- ${line}`)] : []),
    `The reviews and test runs are in the step files in ${PLAN_DIR}/.`,
    ...(bugs.some((bug) => bug.status === 'open') ? [`Non-blocking bugs remain open in ${PLAN_DIR}/${BUG_LOG_FILE}; they have not been fixed.`] : []),
  ].join('\n');
}
