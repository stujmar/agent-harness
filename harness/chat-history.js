import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const CHAT_JOURNAL = '.local-agent-chat.jsonl';
const SESSION_PREFIX = '.local-agent-chat-';
export const CHAT_JOURNAL_GLOBS = [CHAT_JOURNAL, `${SESSION_PREFIX}*.jsonl`];

export function isChatJournal(name) {
  const lower = name.toLowerCase();
  return lower === CHAT_JOURNAL || (lower.startsWith(SESSION_PREFIX) && lower.endsWith('.jsonl'));
}

function readJournal(file) {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error(`Not a regular chat journal: ${file}`);
    return fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function openChatHistory(workDir, legacyDir, warn) {
  const journals = fs.readdirSync(workDir)
    .map((name) => ({ name, number: Number(/^\.local-agent-chat-([1-9]\d*)\.jsonl$/.exec(name)?.[1]) }))
    .filter(({ number }) => Number.isSafeInteger(number))
    .sort((a, b) => a.number - b.number);
  let sequence = journals.at(-1)?.number ?? 0;
  let file;
  let journalText = '';
  const conversations = new Map();
  let activeId = null;
  let revision = 0;
  let writeError;
  const activeTurn = () => conversations.get(activeId)?.turns.at(-1);
  const pending = () => activeTurn()?.result === null;

  function apply(record) {
    const { type, id, at } = record;
    if (type === 'new') {
      activeId = id;
      conversations.set(id, { id, at, turns: [] });
    } else {
      const { turns } = conversations.get(id);
      if (type === 'start') turns.push({ at, text: record.text, prompt: record.prompt, events: [], result: null });
      else if (type === 'event') turns.at(-1).events.push({ ...record.event, at });
      else if (type === 'finish') turns.at(-1).result = { ...record.result, at };
      else throw new Error(`Unknown chat journal record: ${type}`);
    }
    revision++;
  }

  function append(record, newFile) {
    if (writeError) throw writeError;
    const entry = { at: Date.now(), ...record };
    const line = JSON.stringify(entry) + '\n';
    try {
      try {
        fs.writeFileSync(newFile ?? file, line, {
          mode: 0o600,
          flag: newFile ? 'wx' : fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
        });
      } catch (error) {
        if (newFile || error.code !== 'ENOENT') throw error;
        fs.writeFileSync(file, journalText + line, { flag: 'wx', mode: 0o600 });
        warn?.('Restored a missing chat journal from memory. Keep chat journals in place while the harness is running.');
      }
    } catch (error) {
      writeError = new Error('Could not write agent history. Check the working folder and restart the harness.', { cause: error });
      throw writeError;
    }
    journalText = newFile ? line : journalText + line;
    apply(entry);
  }

  const legacyFile = path.join(workDir, CHAT_JOURNAL);
  let legacy = readJournal(legacyFile);
  if (!legacy && !journals.length && legacyDir) {
    const key = createHash('sha256').update(workDir).digest('hex');
    legacy = readJournal(path.join(legacyDir, `chat-${key}.jsonl`));
    if (legacy) fs.writeFileSync(legacyFile, legacy, { flag: 'wx', mode: 0o600 });
  }

  function replay(journal, contents) {
    if (!contents?.length) return;
    const end = contents.lastIndexOf(10) + 1;
    const before = revision;
    for (const line of contents.subarray(0, end).toString('utf8').trimEnd().split('\n')) {
      if (line) apply(JSON.parse(line));
    }
    if (revision !== before) {
      file = journal;
      journalText = contents.subarray(0, end).toString('utf8');
    }
    if (end < contents.length) {
      warn('Discarding an incomplete final chat journal record.');
      fs.truncateSync(journal, end);
    }
  }

  replay(legacyFile, legacy);
  for (const { name } of journals) {
    const journal = path.join(workDir, name);
    replay(journal, readJournal(journal));
  }
  const last = activeTurn();
  if (last?.result === null) {
    append({
      type: 'finish', id: activeId, at: last.events.at(-1)?.at ?? last.at,
      result: { error: 'The harness stopped before this reply finished.' },
    });
  }

  return {
    get activeId() { return activeId; },
    get pending() { return pending(); },
    newConversation() {
      const id = randomUUID();
      const newFile = path.join(workDir, `${SESSION_PREFIX}${sequence + 1}.jsonl`);
      append({ type: 'new', id }, newFile);
      sequence++;
      file = newFile;
      return id;
    },
    start(id, text, prompt) { append({ type: 'start', id, text, prompt }); },
    event(id, event) { append({ type: 'event', id, event }); },
    finish(id, result) { append({ type: 'finish', id, result }); },
    modelMessages(id) {
      return (conversations.get(id)?.turns ?? []).flatMap(({ prompt, result }) => typeof result?.reply === 'string'
        ? [{ role: 'user', content: [{ text: prompt }] }, { role: 'assistant', content: [{ text: result.reply }] }]
        : []);
    },
    snapshot(id = activeId) {
      if (writeError) throw writeError;
      const conversation = conversations.get(id);
      return {
        workDir, activeId, id, revision, activePending: pending(),
        conversations: [...conversations.values()].reverse().map(({ id, at, turns }) => ({
          id, at, title: turns[0]?.text.trim().replace(/\s+/g, ' ').slice(0, 60) || 'New conversation',
        })),
        turns: (conversation?.turns ?? []).map(({ at, text, events, result }) => ({ at, text, events, result })),
      };
    },
    has(id) { return conversations.has(id); },
  };
}
