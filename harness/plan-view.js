// Authorship is tracked from actual writes, not the agents' descriptions of their work.
export function updatePlanSnapshot(previous, content, agent = null) {
  if (previous?.content === content) return previous;
  const lines = content.split('\n');
  const old = previous?.content.split('\n') ?? [];
  const authors = lines.map(() => agent);
  let start = 0;
  while (start < old.length && start < lines.length && old[start] === lines[start]) {
    authors[start] = previous.authors[start];
    start++;
  }
  let oldEnd = old.length;
  let end = lines.length;
  while (oldEnd > start && end > start && old[oldEnd - 1] === lines[end - 1]) {
    authors[--end] = previous.authors[--oldEnd];
  }

  // Match unchanged lines between edits in their original order.
  const positions = new Map();
  for (let i = start; i < oldEnd; i++) {
    if (!positions.has(old[i])) positions.set(old[i], []);
    positions.get(old[i]).push(i);
  }
  let cursor = start;
  for (let i = start; i < end; i++) {
    const candidates = positions.get(lines[i]);
    const at = candidates?.find((index) => index >= cursor);
    if (at !== undefined) {
      authors[i] = previous.authors[at];
      cursor = at + 1;
    }
  }
  return { content, authors };
}
