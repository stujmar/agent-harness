// Attribute nested work to the innermost run, returning to its parent when it ends.
export function timingSegments(spans, elapsed) {
  if (!(elapsed > 0)) return [];
  const runs = spans.map((span, index) => ({
    ...span, index,
    from: Math.max(0, Math.min(span.startMs, elapsed)),
    to: Math.max(0, Math.min(span.endMs ?? elapsed, elapsed)),
  })).filter((run) => run.to > run.from);
  const points = [...new Set([0, elapsed, ...runs.flatMap((run) => [run.from, run.to])])].sort((a, b) => a - b);
  const segments = [];
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1];
    const to = points[i];
    const active = runs.filter((run) => run.from <= from && run.to >= to)
      .sort((a, b) => b.startMs - a.startMs || b.index - a.index)[0];
    const agent = active?.agent ?? 'router';
    const last = segments.at(-1);
    if (last?.agent === agent) last.to = to;
    else segments.push({ agent, from, to });
  }
  return segments;
}

export function formatElapsedTime(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const parts = [minutes % 60, seconds % 60];
  if (hours > 0) parts.unshift(hours);
  return parts.map((part) => String(part).padStart(2, '0')).join(':');
}
