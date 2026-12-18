// Which loaded folders a batch of changed working-folder paths can affect. `loaded` is a Set of folder
// keys ('' is the root). A change to a path alters its parent's listing and, when the path is itself a
// folder, that folder's own listing.
export function affectedFolders(paths, loaded) {
  const hit = new Set();
  for (const path of paths) {
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    for (const folder of [parent, path]) {
      if (loaded.has(folder)) hit.add(folder);
    }
  }
  return [...hit];
}

// True when two folder listings show the same entries, so the page can keep the old object and skip a re-render.
export function sameListing(a, b) {
  if (!a || !b) return false;
  if (a.truncated !== b.truncated || a.entries.length !== b.entries.length) return false;
  return a.entries.every((entry, i) => entry.name === b.entries[i].name && entry.type === b.entries[i].type);
}
