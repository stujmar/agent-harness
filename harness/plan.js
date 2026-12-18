// Reads and updates the planning folder: the markdown the planner writes into the working folder
// and run_plan works through. Pure functions, no model or file access, so they are easy to test.
//
//   planning/
//     plan.md                 the plan: title, goal, risks, decisions, and the list of step files
//     01-design-the-board.md  one file per step
//     02-build-the-rules.md
//
// plan.md (the step files listed under "## Steps" are the plan; other files in the folder are ignored):
//
//   # Plan: Checkers in the browser
//   Goal: A two-player checkers game that runs in a web page.
//   ## Risks
//   - ...
//   ## Decisions
//   - ...
//   ## Steps
//   1. [ ] [Design the board](01-design-the-board.md)
//
// A step file. The planner writes everything down to Context. The runner adds the "From step N"
// sections (what earlier steps handed on), then Result and Reviews as the step is worked:
//
//   # Step 2: Build the rules
//   Agent: developer
//   Review: qa
//   Files: src/rules.js
//   Status: pending
//   Done when: the rules module passes a test for every kind of move.
//   ## Context
//   ...

import path from 'node:path';
import { parseCommand } from './terminal.js';
import { isTextFile } from './file-types.js';

export const PLAN_DIR = 'planning';
export const OVERVIEW_FILE = 'plan.md';
export const REVIEW_KINDS = ['qa', 'design'];

const STEP_FILE_IN_TEXT = /\b(\d{2}-[A-Za-z0-9][A-Za-z0-9._-]*\.md)\b/;
const STATUSES = ['pending', 'in progress', 'needs work', 'blocked', 'done'];
const REVIEW_NAMES = { qa: 'qa', design: 'design', designer: 'design' };
// Words that may appear in a "Review:" line without naming a review ("none", "n/a", "qa and design").
const REVIEW_FILLER = new Set(['none', 'no', 'n', 'a', 'na', 'and']);

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

// The fence state after `line`: { char, len } while inside a code fence, otherwise null. A fence is
// closed only by a bare fence line at least as long as the one that opened it, so a "```js" line
// inside a fence is just text (a model writing a README example inside a fence relies on that).
function nextFence(open, line) {
  const m = line.match(FENCE);
  if (!m) return open;
  if (!open) return { char: m[1][0], len: m[1].length };
  const closes = m[1][0] === open.char && m[1].length >= open.len && line.trim() === m[1];
  return closes ? null : open;
}

// The "## Heading" lines that are not inside a code fence, as { index, heading }.
function findHeadings(lines) {
  const found = [];
  let fence = null;
  lines.forEach((line, index) => {
    const before = fence;
    fence = nextFence(fence, line);
    if (before || fence) return;
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) found.push({ index, heading: m[1] });
  });
  return found;
}

// The text under "## name", up to the next "## " heading. Empty if there is no such section.
export function sectionBody(markdown, name) {
  const lines = markdown.split('\n');
  const headings = findHeadings(lines);
  const at = headings.findIndex((h) => h.heading.toLowerCase() === name.toLowerCase());
  if (at < 0) return '';
  const end = headings[at + 1]?.index ?? lines.length;
  return lines.slice(headings[at].index + 1, end).join('\n').trim();
}

export function stepInstructions(markdown) {
  const lines = markdown.split('\n');
  const headings = findHeadings(lines);
  for (let i = headings.length - 1; i >= 0; i--) {
    if (!/^(Result|Reviews|Bugs)$/i.test(headings[i].heading)) continue;
    const end = headings[i + 1]?.index ?? lines.length;
    lines.splice(headings[i].index, end - headings[i].index);
  }
  return lines.join('\n').trim();
}

// Model text goes inside a section, so a "# " or "## " line in it must not start a new section.
function demoteHeadings(text) {
  let fence = null;
  return text
    .split('\n')
    .map((line) => {
      const before = fence;
      fence = nextFence(fence, line);
      if (before || fence) return line;
      return line.replace(/^#{1,2}\s+(.*)$/, '**$1**');
    })
    .join('\n');
}

// The file as text with "## name" set to `body`: replaced if the section exists, added at the end if not.
export function setSection(markdown, name, body) {
  const lines = markdown.replace(/\s+$/, '').split('\n');
  const block = [`## ${name}`, '', ...demoteHeadings(body.trim()).split('\n'), ''];
  const headings = findHeadings(lines);
  const at = headings.findIndex((h) => h.heading.toLowerCase() === name.toLowerCase());
  if (at < 0) {
    // A model's code fence that was never closed would swallow the new section.
    const open = lines.reduce(nextFence, null);
    if (open) lines.push(open.char.repeat(open.len));
    lines.push('', ...block);
  } else {
    const end = headings[at + 1]?.index ?? lines.length;
    lines.splice(headings[at].index, end - headings[at].index, ...block);
  }
  return `${lines.join('\n').replace(/\s+$/, '')}\n`;
}

// The file as text with a header line ("Status: done") set: replaced if present, added to the
// header (the lines above the first "## " heading) if not.
export function setField(markdown, key, value) {
  const lines = markdown.split('\n');
  const headerEnd = findHeadings(lines)[0]?.index ?? lines.length;
  const at = lines.slice(0, headerEnd).findIndex((line) => line.toLowerCase().startsWith(`${key.toLowerCase()}:`));
  if (at >= 0) {
    lines[at] = `${key}: ${value}`;
  } else {
    let insertAt = headerEnd;
    while (insertAt > 0 && lines[insertAt - 1].trim() === '') insertAt--;
    lines.splice(insertAt, 0, `${key}: ${value}`);
  }
  return lines.join('\n');
}

// plan.md -> { title, goal, files }. `files` are the step files named under "## Steps", in order.
export function parseOverview(markdown) {
  const title = (markdown.match(/^#\s+(?:Plan:\s*)?(.+?)\s*$/im)?.[1] ?? '').trim();
  const goal = (markdown.match(/^Goal:\s*(.+?)\s*$/im)?.[1] ?? '').trim();
  const files = [];
  for (const line of sectionBody(markdown, 'Steps').split('\n')) {
    const file = line.match(STEP_FILE_IN_TEXT)?.[1];
    if (file && !files.includes(file)) files.push(file);
  }
  return { title, goal, files };
}

// plan.md as text with the line for `file` ticked off.
export function markIndexDone(markdown, file) {
  return markdown
    .split('\n')
    .map((line) => (line.includes(file) ? line.replace('[ ]', '[x]') : line))
    .join('\n');
}

const EXTENSIONLESS_FILES = /^(?:makefile|gnumakefile|dockerfile|containerfile|procfile|gemfile|rakefile|jenkinsfile|vagrantfile|brewfile|license|licence|readme|changelog|authors|notice|copying|cname|version)$/i;

function looksLikeFolder(file) {
  const name = file.split(/[\\/]/).pop();
  return Boolean(name) && !name.includes('.') && !EXTENSIONLESS_FILES.test(name);
}

// Shared with the runner so existing partitions keep the same scope on resume.
export function partitionCriterion(files) {
  return `${files.join(' and ')} ${files.length > 1 ? 'are' : 'is'} created with the structure required for these paths.`;
}

export function isStructurePartition(step) {
  if (step.type !== 'implementation' || step.verify || !step.files.length ||
      !/\b(?:structure|scaffolding|scaffold|boilerplate)\b/i.test(step.title) ||
      step.doneWhen !== partitionCriterion(step.files) ||
      !step.context.startsWith(`Create only ${step.files.join(' and ')}.`)) return false;

  // Ignore path names like "bin/run" when looking for runtime requirements.
  const instructions = step.files.reduce((text, file) => text.replaceAll(file, ''), step.context)
    .replace(/\binitialize (?:the )?(?:project )?(?:folder|directory|structure)\b/gi, '');
  return !/\b(?:implement|executes?|runs?|loads?|initializes?|renders?|responds?|tests?|tested)\b/i.test(instructions);
}

// A step file -> { file, number, title, agent, reviews, unknownReviews, hasReviewLine, files,
// hasFilesLine, doneWhen, status, context, result }. `number` comes from the file name, so the order never depends on
// what the model wrote inside the file.
export function parseStep(markdown, file) {
  const lines = markdown.split('\n');
  const header = lines.slice(0, findHeadings(lines)[0]?.index ?? lines.length);
  const field = (name) => {
    for (const line of header) {
      const m = line.match(new RegExp(`^${name}:\\s*(.*)$`, 'i'));
      if (m) return m[1].trim();
    }
    return null;
  };

  const reviewText = field('Reviews?');
  const reviews = [];
  const unknownReviews = [];
  for (const word of (reviewText ?? '').toLowerCase().split(/[^a-z]+/).filter(Boolean)) {
    if (REVIEW_FILLER.has(word)) continue;
    const kind = REVIEW_NAMES[word];
    if (!kind) unknownReviews.push(word);
    else if (!reviews.includes(kind)) reviews.push(kind);
  }
  reviews.sort((a, b) => REVIEW_KINDS.indexOf(a) - REVIEW_KINDS.indexOf(b));

  const filesText = field('Files?');
  // Explicit slash markers take precedence. A folder mentioned in a review
  // or handoff must never change an extensionless file into a folder on resume.
  const mentionsFolders = /\b(?:folders?|director(?:y|ies))\b/i.test(header.join('\n') + '\n' + sectionBody(markdown, 'Context'));
  const explicitFolders = /[\\/][`'"]*\s*(?:,|$)/.test(filesText ?? '');
  const files = (filesText ?? '')
    .split(',')
    .map((f) => {
      const name = f.trim().replace(/^[`'"]+|[`'"]+$/g, '');
      return /^\.([\\/])?$/.test(name) ? './' : name.replace(/^\.\//, '');
    })
    .filter((f) => f && !/^(none|n\/a)\.?$/i.test(f))
    // Models often list folders without the trailing slash ("src"); treat those as directories
    // so the runner checks for a real folder instead of asking for a file called "src".
    .map((f) => (mentionsFolders && !explicitFolders && looksLikeFolder(f) ? `${f}/` : f));

  const status = (field('Status') ?? '').toLowerCase();
  return {
    file,
    number: Number(file.slice(0, 2)),
    title: (header.find((line) => /^#\s/.test(line)) ?? '').replace(/^#\s*(?:Step\s*\d+\s*[:.\-–]?\s*)?/i, '').trim(),
    agent: (field('Agent') ?? '').match(/^[A-Za-z0-9_-]+/)?.[0] ?? '',
    reviews,
    unknownReviews,
    hasReviewLine: reviewText !== null,
    files,
    hasFilesLine: filesText !== null,
    doneWhen: field('Done when') ?? '',
    type: (field('Type') ?? 'implementation').toLowerCase(),
    verify: field('Verify') ?? '',
    status: STATUSES.includes(status) ? status : 'pending',
    context: sectionBody(markdown, 'Context'),
    result: sectionBody(markdown, 'Result'),
  };
}

export function canSaveFiles(agent, files, writers) {
  return (!writers || writers.has(agent)) &&
    (agent !== 'designer' || files.every((file) =>
      !/[\\/]$/.test(file) && (isTextFile(file) || /\.png$/i.test(file)))) &&
    (agent !== 'writer' || files.every(isTextFile));
}

// Problems that would stop the runner (or make a step useless), as sentences the planner can act
// on. `plan` is { overview, steps: [{ file, step }] } where `step` is null for a missing file.
// `executors` is the set of agent names that may do a step; `writers` (optional) is the set of agents
// that can save files. An empty list means the plan is fine.
export function validatePlan({ overview, steps }, executors, writers = null) {
  const problems = [];
  if (!overview.goal) problems.push(`${OVERVIEW_FILE} has no "Goal:" line.`);
  if (steps.length === 0) {
    problems.push(`${OVERVIEW_FILE} lists no step files. Under "## Steps", write one line per step such as: 1. [ ] [Step title](01-step-title.md)`);
    return problems;
  }

  const numbers = steps.map(({ file }) => Number(file.slice(0, 2)));
  if (numbers.some((n, i) => i > 0 && n <= numbers[i - 1])) {
    problems.push(`The step files in ${OVERVIEW_FILE} must be numbered in order (01, 02, ...) with no repeats.`);
  }

  for (const { file, step } of steps) {
    if (!step) {
      problems.push(`${file} is listed in ${OVERVIEW_FILE} but the file does not exist.`);
      continue;
    }
    if (!step.title) problems.push(`${file} has no "# Step N: <title>" heading.`);
    if (!step.agent) problems.push(`${file} has no "Agent:" line.`);
    else if (!executors.has(step.agent)) {
      problems.push(`${file} names agent "${step.agent}", which cannot do steps. Use one of: ${[...executors].join(', ')}.`);
    }
    if (!step.hasReviewLine) problems.push(`${file} has no "Review:" line. Write "Review: qa", "Review: design", "Review: qa, design" or "Review: none".`);
    if (step.unknownReviews.length) {
      problems.push(`${file} has unknown reviews (${step.unknownReviews.join(', ')}). "Review:" can list qa and design, or say none.`);
    }
    if (writers && step.agent && executors.has(step.agent)) {
      if (step.files.length && !canSaveFiles(step.agent, step.files, writers)) {
        const capable = [...writers].filter((agent) => canSaveFiles(agent, step.files, writers));
        problems.push(`${file} lists files to save, but agent "${step.agent}" cannot save the listed file types. Use one of: ${capable.join(', ') || 'none available'}.`);
      }
      if (writers.has(step.agent) && !step.hasFilesLine) {
        problems.push(`${file} has no "Files:" line. List the files this step saves, comma-separated, or write "Files: none".`);
      }
    }
    if (!step.doneWhen) problems.push(`${file} has no "Done when:" line.`);
    if (!['implementation', 'feature', 'decision', 'verification', 'scaffold'].includes(step.type ?? 'implementation')) {
      problems.push(`${file} Type must be implementation, feature, decision, verification or scaffold.`);
    }
    if (step.type === 'scaffold' && !step.files.length) {
      problems.push(`${file} is a scaffold: list the initial files or directories under Files.`);
    }
    if ((step.type === 'feature' || (step.type === 'scaffold' && step.files.some((name) => /\.(?:[cm]?[jt]sx?|py|go)$/i.test(name)))) &&
        !step.reviews.includes('qa')) {
      problems.push(`${file} needs QA review for its ${step.type} task.`);
    }
    if (step.type === 'decision') {
      if (!step.files.length || step.files.some((name) => !/\.(?:md|txt|json)$/i.test(name))) {
        problems.push(`${file} is a decision: list its saved decision document under Files.`);
      }
      if (step.verify) problems.push(`${file} is a decision: move installation/runtime verification to a separate verification step.`);
    }
    if (step.type === 'verification' && !step.verify) {
      problems.push(`${file} is a verification step: specify its checkable command in Verify.`);
    }
    if (step.status !== 'done' && step.verify) {
      const command = parseCommand(step.verify);
      if (command.error) problems.push(`${file} capability_blocked: Verify command cannot run: ${command.error}`);
    }
    if (step.files.some((name) => /^planning(?:\/|$)/i.test(path.posix.normalize(name.replaceAll('\\', '/'))))) {
      problems.push(`${file} lists runner-owned planning records as deliverables. Save artifacts outside planning/.`);
    }
    if (!step.context) problems.push(`${file} has an empty "## Context" section.`);
  }
  // A path cannot be both a file and a folder, so a plan that asks for both can never pass.
  const kinds = new Map();
  for (const { file, step } of steps) {
    for (const name of step?.files ?? []) {
      const key = path.posix.normalize(name.replaceAll('\\', '/').replace(/\/+$/, ''));
      const kind = /[\\/]$/.test(name) ? 'folder' : 'file';
      const seen = kinds.get(key);
      if (seen && seen.kind !== kind) {
        const advice = 'one path cannot be both. Files lists paths that must exist when the step is done, so do not list a path a step removes.';
        problems.push(`${file} lists ${name} as a ${kind}, but ${seen.file} lists it as a ${seen.kind}; ${advice}`);
        problems.push(`${seen.file} lists ${seen.name} as a ${seen.kind}, but ${file} lists it as a ${kind}; ${advice}`);
      } else if (!seen) kinds.set(key, { kind, file, name });
    }
  }
  return problems;
}

// The planner's hand-off reply -> { result, context }, or null if it is not in the form
//   RESULT:
//   <clean summary of the finished step>
//   CONTEXT:
//   <what the next step needs, or NONE>
export function parseHandoff(reply) {
  const m = reply.match(/^[ \t]*[*_#]*RESULT[*_]*:[*_]*[ \t]*([\s\S]*?)^[ \t]*[*_#]*CONTEXT[*_]*:[*_]*[ \t]*([\s\S]*)$/im);
  if (!m) return null;
  const result = m[1].trim();
  if (!result) return null;
  const context = m[2].trim();
  return { result, context: /^none\.?$/i.test(context) ? '' : context };
}
