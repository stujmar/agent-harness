import { OLLAMA_URL, MODEL } from './config.js';

// Send the conversation to Ollama and return the raw (non-streamed) response.
export async function chat(messages) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, stream: false, think: false }),
  });
  if (!res.ok) throw new Error(`Ollama returned HTTP ${res.status}`);
  return res.json();
}

async function historyRequest(suffix = '', body) {
  const res = await fetch(`/api/chat/history${suffix}`, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : null;
  if (!res.ok || !data) throw new Error(data?.error ?? `Harness returned HTTP ${res.status}; check that the updated harness is running.`);
  return data;
}

export const getChatHistory = (workDir, id) => historyRequest(id ? `?${new URLSearchParams({ workDir, id })}` : '');
export const sendAgentMessage = (body) => historyRequest('', body);
export const newAgentConversation = (body) => historyRequest('/new', body);

// Save one reply's stats via the harness server. Fails silently when no server is running.
export function logReply(entry) {
  fetch('/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(entry),
  }).catch(() => {});
}

// The file agent's working folder, as an absolute path.
export async function getWorkDir() {
  const res = await fetch('/api/workdir');
  if (!res.ok) throw new Error(`Harness returned HTTP ${res.status}`);
  return res.json();
}

export async function getPlan(file = 'plan.md') {
  const res = await fetch(`/api/plan?file=${encodeURIComponent(file)}`);
  if (!res.ok) {
    const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : null;
    throw new Error(data?.error ?? `Harness returned HTTP ${res.status}${res.status === 404 ? '; restart the harness to enable the plan viewer' : ''}`);
  }
  return res.json();
}

export async function getWorkspaceDirectory(folder = '') {
  const res = await fetch(`/api/workspace?folder=${encodeURIComponent(folder)}`);
  if (!res.ok) {
    const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : null;
    throw new Error(data?.error ?? `Harness returned HTTP ${res.status}`);
  }
  return res.json();
}

export async function clearWorkspace(workDir) {
  const res = await fetch('/api/workspace', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workDir }),
  });
  const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : null;
  if (!res.ok || !data) throw new Error(data?.error ?? `Harness returned HTTP ${res.status}; check that the updated harness is running.`);
  return data;
}

export async function getTickets() {
  const res = await fetch('/api/tickets');
  if (!res.ok) {
    const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : null;
    throw new Error(data?.error ?? `Harness returned HTTP ${res.status}${res.status === 404 ? '; restart the harness to enable the ticket board' : ''}`);
  }
  return res.json();
}

// Opens the folder chooser on the harness machine (macOS). Resolves with { path } or { cancelled, path }.
export async function pickWorkDir() {
  const res = await fetch('/api/workdir/pick', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Harness returned HTTP ${res.status}`);
  return data;
}
