function stepLabel({ state, detail }) {
  switch (state) {
    case 'working':
    case 'done': return detail;
    case 'searching': return detail ? `Searching for “${detail}”` : 'Starting a web search';
    case 'reading': return detail ? `Opening ${detail}` : 'Opening a page';
    case 'analyzing': return 'Reviewing what I found';
    case 'listing': return detail ? `Looking in ${detail}` : 'Looking at the working folder';
    case 'opening': return detail ? `Reading ${detail}` : 'Reading a file';
    case 'writing': return detail ? `Writing ${detail}` : 'Writing a file';
    case 'running': return detail ? `Running ${detail}` : 'Running a command';
    case 'checking': return 'Checking the plan files';
    default: return null;
  }
}

export function projectChat(turns, hasPanel, now = Date.now(), clock = performance.now()) {
  const messages = [];
  let timing = null;
  let status = 'Thinking…';
  let agentWorking = false;
  let agentSteps = [];
  let pending = false;
  for (const { at, text, events, result } of turns) {
    messages.push({ role: 'user', content: text });
    const bankedMs = timing?.totalMs ?? 0;
    const spans = timing?.spans ?? [];
    agentSteps = [];
    status = 'Thinking…';
    agentWorking = false;
    for (const event of events) {
      if (event.type === 'status') {
        const label = stepLabel(event);
        status = event.state === 'done' ? 'Thinking…' : (label || 'Thinking…');
        agentWorking = event.state !== 'done' && !!label && hasPanel(event.agent);
        if (label) {
          const entry = { agent: event.agent, text: label, progress: !!event.progress };
          const previous = agentSteps.at(-1);
          if (entry.progress && previous?.progress && previous.agent === entry.agent) agentSteps[agentSteps.length - 1] = entry;
          else agentSteps.push(entry);
        }
      } else if (event.type === 'agent') {
        const elapsed = bankedMs + Math.max(0, event.at - at);
        if (event.phase === 'start') spans.push({ agent: event.agent, startMs: elapsed, endMs: null });
        else {
          const open = spans.findLast((span) => span.agent === event.agent && span.endMs === null);
          if (open) open.endMs = elapsed;
        }
      }
    }
    const totalMs = result ? bankedMs + Math.max(0, result.at - at) : null;
    timing = { bankedMs, resumedAt: clock - Math.max(0, now - at), totalMs, spans };
    pending = !result;
    if (result) {
      for (const span of spans) span.endMs ??= totalMs;
      messages.push({ role: 'assistant', content: 'error' in result ? `Error: ${result.error}` : result.reply, agentSteps });
      agentSteps = [];
    }
  }
  return { messages, pending, timing, agentSteps, status, agentWorking };
}
