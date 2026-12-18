// Loads the agent definitions in ../agents/<name>/settings.json. The chat page reads the same
// files (src/agents.js), so each agent is defined in one place.
//
// settings.json (backend part; the "frontend" part is only read by the page):
//   name          the agent's name; must match its folder
//   description   what it does (shown to the model when the agent is used as a tool)
//   systemPrompt  a string, or an array of strings joined with a space (easier to read and edit)
//   tools         names of built-in tools (see TOOLS in server.js) and/or other agents it can call
//   fanout        true if /api/fanout should include it by default
//   steps         optional { start, done }: the text the chat page shows when a tool call to this
//                 agent starts and finishes (no "start" means no step is shown when it starts)

import fs from 'node:fs';
import path from 'node:path';

const NAME = /^[A-Za-z0-9_-]{1,40}$/;

function fail(file, problem) {
  throw new Error(`${file}: ${problem}`);
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// Returns Map<name, { name, description, systemPrompt, tools, fanout, steps?, frontend? }>.
export function loadAgentSettings(dir) {
  const agents = new Map();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, 'settings.json');

    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      fail(file, err.message);
    }

    if (typeof raw.name !== 'string' || !NAME.test(raw.name)) fail(file, '"name" must be letters, digits, "_" or "-" (max 40)');
    if (raw.name !== entry.name) fail(file, `"name" is "${raw.name}" but the folder is "${entry.name}"`);
    if (!isText(raw.description)) fail(file, '"description" must be a non-empty string');

    const systemPrompt = Array.isArray(raw.systemPrompt) ? raw.systemPrompt.join(' ') : raw.systemPrompt;
    if (!isText(systemPrompt)) fail(file, '"systemPrompt" must be a non-empty string or array of strings');

    const tools = raw.tools ?? [];
    if (!Array.isArray(tools) || !tools.every(isText)) fail(file, '"tools" must be an array of names');

    for (const key of ['start', 'done']) {
      if (raw.steps?.[key] !== undefined && !isText(raw.steps[key])) fail(file, `"steps.${key}" must be a non-empty string`);
    }

    agents.set(raw.name, {
      name: raw.name,
      description: raw.description,
      systemPrompt,
      tools,
      fanout: raw.fanout === true,
      steps: raw.steps,
      frontend: raw.frontend,
    });
  }
  if (agents.size === 0) fail(dir, 'no agent folders with a settings.json found');
  return agents;
}
