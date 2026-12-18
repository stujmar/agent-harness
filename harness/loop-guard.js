// Stops an agent that keeps making the same tool call with nothing else in between, such as a
// planner calling check_plan over and over without writing the files it lists. A repeated call is
// skipped with a nudge; one more repeat after that ends the agent's turn.
export const MAX_IDENTICAL_CALLS = 3;

export function createLoopGuard(max = MAX_IDENTICAL_CALLS) {
  let lastKey = null;
  let count = 0;
  return (name, input) => {
    const key = `${name}:${JSON.stringify(input ?? {})}`;
    count = key === lastKey ? count + 1 : 1;
    lastKey = key;
    if (count >= max) return { action: 'stop', count };
    if (count > 1) {
      return {
        action: 'skip',
        count,
        message: `Not run: this is the same ${name} call as the last one, and nothing has changed since, so the result would be the same. ` +
          'Use the previous result and follow the current workflow instructions. Calling it again unchanged ends your turn.',
      };
    }
    return { action: 'run', count };
  };
}
