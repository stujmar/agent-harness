export function createWriteBudget(limit, onExceeded = () => {}) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error('Write budget must be a positive integer.');
  }
  let writes = 0;
  return (file) => {
    if (writes >= limit) {
      onExceeded(file);
      throw new Error(`This agent run reached its limit of ${limit} file writes. Stop creating files and report the required deliverables.`);
    }
    writes++;
    return file;
  };
}
