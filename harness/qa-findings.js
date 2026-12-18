export const BUG_LOG_FILE = 'bugs.md';
const PRIORITIES = ['critical', 'blocking', 'high', 'medium', 'low'];

export const isUrgent = ({ priority }) => priority === 'critical' || priority === 'blocking';

// Unclassified failures must not be silently treated as minor bugs.
export function qaFindings(text, verdict, commands) {
  const findings = [];
  for (const raw of text.split('\n')) {
    // Follow-ups share the existing ticket store and priority rules. A label
    // alone cannot downgrade a blocker or an unclassified finding.
    const line = raw.replace(/^(\s*(?:[-*]\s*)?)Follow[- ]up:/i, '$1Bug:');
    if (!/^\s*(?:[-*]\s*)?Bug:/i.test(line)) continue;
    const match = line.match(/^\s*(?:[-*]\s*)?Bug:\s*\[([^\]]+)\]\s*(.+)$/i);
    if (!match) {
      findings.push({ priority: 'blocking', finding: `Unclassified bug: ${line.trim()}` });
      continue;
    }
    const priority = match[1].toLowerCase();
    findings.push({
      priority: PRIORITIES.includes(priority) ? priority : 'blocking',
      finding: PRIORITIES.includes(priority) ? match[2].trim() : `Unrecognized priority "${match[1]}": ${match[2].trim()}`,
    });
  }
  const explicit = findings.length > 0;
  const failed = commands.find((command) => command.timedOut || command.signal || command.exitCode !== 0);
  const dependency = text.match(/^\s*Dependency:\s*\[(credential|decision|input|service)\]\s*(\S.+)$/im);
  const external = verdict === 'BLOCKED' && Boolean(dependency) && !explicit && !failed;
  if (!explicit && !external && (verdict !== 'GOOD' || failed)) {
    findings.push({
      priority: 'blocking',
      finding: failed
        ? `Test command "${failed.command}" failed: ${failed.output.trim() || failed.signal || 'no output'}. ${text.trim()}`
        : text.trim(),
    });
  }
  return { findings, explicit, external };
}

export function renderBugLog(bugs) {
  return [
    '# QA bug log',
    'Critical and blocking bugs require a developer fix and QA verification. Other bugs remain open while the plan continues.',
    ...bugs.map(({ id, priority, status, step, finding }) => [
      `## BUG-${id}`,
      `Priority: ${priority}`,
      `Status: ${status}`,
      `Step: ${step}`,
      `Finding: ${finding.replace(/\s+/g, ' ').trim()}`,
    ].join('\n')),
  ].join('\n\n') + '\n';
}

export function parseBugLog(text) {
  if (!text.startsWith('# QA bug log\n')) throw new Error('The QA bug log has an invalid header; fix it before running the plan.');
  const blocks = text.replace(/\r\n/g, '\n').split(/^## BUG-/m).slice(1);
  return blocks.map((block) => {
    const match = block.match(/^(\d+)\nPriority: (critical|blocking|high|medium|low)\nStatus: (open|fixed|superseded)\nStep: (\d+)\nFinding: (.+)/);
    if (!match) throw new Error('The QA bug log has an invalid entry; fix it before running the plan.');
    return { id: Number(match[1]), priority: match[2], status: match[3], step: Number(match[4]), finding: match[5] };
  });
}
