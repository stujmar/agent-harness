export function requestedCoordinator(message) {
  // Only an explicit request at the start of the message bypasses model routing.
  const match = /^(?:please\s+)?(?:have|ask|let|get)\s+(?:the\s+)?(tech[\s-]+lead|scrum[\s-]+master)\b|^(?:please\s+)?(tech[\s-]+lead|scrum[\s-]+master)\s*[:,]/i.exec(message.trim());
  return (match?.[1] ?? match?.[2])?.toLowerCase().replace(/\s+/g, '-') ?? null;
}

export function wantsTickets(message) {
  return /\b(?:tickets?|backlog|user stories)\b/i.test(message);
}

export function wantsPlanExecution(message) {
  const text = message.trim().replace(/[.!]+$/, '');
  return /^(?:please\s+)?(?:proceed|continue|resume|go ahead|carry on)(?:\s+(?:with\s+)?(?:the\s+)?plan)?$/i.test(text) ||
    /^(?:please\s+)?(?:run|execute|carry out|work through|resume|continue)\s+(?:the\s+|this\s+|our\s+)?plan\b/i.test(text);
}
