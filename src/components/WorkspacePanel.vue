<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { clearWorkspace, getWorkspaceDirectory } from '../api.js';
import { subscribe } from '../workspaceEvents.js';
import { affectedFolders, sameListing } from '../workspaceChanges.js';

const props = defineProps({ workDir: { type: String, default: '' } });
const directories = ref({});
const errors = ref({});
const expanded = ref(new Set());
const clearing = ref(false);
const clearError = ref('');
const clearMessage = ref('');
let generation = 0;
// Bumped when the listings are cleared or the folder switches, so a reload already in flight cannot repopulate them.
let folderEpoch = 0;
let unsubscribe = () => {};
let disposed = false;

// Keeps the old listing object when nothing in it changed, so unchanged rows are not re-rendered.
function setListing(folder, listing) {
  if (!sameListing(directories.value[folder], listing)) {
    directories.value = { ...directories.value, [folder]: listing };
  }
  if (errors.value[folder]) {
    const nextErrors = { ...errors.value };
    delete nextErrors[folder];
    errors.value = nextErrors;
  }
}

// Full refetch of the root and every expanded folder. Runs on load, on a folder switch, and after the stream reconnects.
async function refresh() {
  const request = ++generation;
  async function load(folder) {
    try {
      const result = await getWorkspaceDirectory(folder);
      if (disposed || request !== generation) return;
      setListing(folder, result);
      await Promise.all(result.entries
        .filter((entry) => entry.type === 'directory')
        .map((entry) => folder ? `${folder}/${entry.name}` : entry.name)
        .filter((path) => expanded.value.has(path))
        .map(load));
    } catch (error) {
      if (disposed || request !== generation) return;
      errors.value = { ...errors.value, [folder]: error.message };
    }
  }
  await load('');
}

// Forget a folder that no longer exists, along with anything loaded beneath it.
function dropFolder(folder) {
  const keep = (path) => path !== folder && !path.startsWith(`${folder}/`);
  directories.value = Object.fromEntries(Object.entries(directories.value).filter(([path]) => keep(path)));
  const nextExpanded = new Set([...expanded.value].filter(keep));
  if (nextExpanded.size !== expanded.value.size) expanded.value = nextExpanded;
}

// Refetch only the loaded folders a batch of changed paths touches.
async function reloadAffected(paths) {
  const epoch = folderEpoch;
  const folders = affectedFolders(paths, new Set(Object.keys(directories.value)));
  await Promise.all(folders.map(async (folder) => {
    try {
      const result = await getWorkspaceDirectory(folder);
      if (disposed || epoch !== folderEpoch) return;
      setListing(folder, result);
    } catch (error) {
      if (disposed || epoch !== folderEpoch) return;
      if (folder === '') errors.value = { ...errors.value, '': error.message };
      else dropFolder(folder);
    }
  }));
}

function toggle(path) {
  const next = new Set(expanded.value);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  expanded.value = next;
  refresh();
}

async function clearFolder() {
  const dir = props.workDir;
  if (!dir || clearing.value || !window.confirm(`Clear ${dir}?\n\nFiles, plans and tickets will move to a recovery folder. Chat history will stay.`)) return;
  clearing.value = true;
  clearError.value = '';
  clearMessage.value = '';
  try {
    const { moved, archive } = await clearWorkspace(dir);
    if (disposed || props.workDir !== dir) return;
    folderEpoch++;
    expanded.value = new Set();
    directories.value = {};
    errors.value = {};
    clearMessage.value = moved ? `Moved ${moved} ${moved === 1 ? 'entry' : 'entries'} to ${archive}` : 'Nothing to clear.';
  } catch (error) {
    if (!disposed && props.workDir === dir) clearError.value = error.message;
  } finally {
    clearing.value = false;
    if (!disposed && props.workDir === dir) refresh();
  }
}

const rows = computed(() => {
  const result = [];
  function add(folder, depth) {
    const listing = directories.value[folder];
    if (errors.value[folder]) result.push({ key: `${folder}:error`, depth, message: errors.value[folder], error: true });
    if (!listing) {
      if (!errors.value[folder]) result.push({ key: `${folder}:loading`, depth, message: 'Loading…' });
      return;
    }
    if (!listing.entries.length && !errors.value[folder]) result.push({ key: `${folder}:empty`, depth, message: 'Empty folder' });
    for (const entry of listing.entries) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      const open = expanded.value.has(path);
      result.push({ ...entry, path, key: path, depth, open });
      if (entry.type === 'directory' && open) add(path, depth + 1);
    }
    if (listing.truncated) result.push({ key: `${folder}:truncated`, depth, message: 'More entries omitted (10,000 entry limit).' });
  }
  add('', 0);
  return result;
});

watch(() => props.workDir, () => {
  folderEpoch++;
  directories.value = {};
  errors.value = {};
  expanded.value = new Set();
  clearError.value = '';
  clearMessage.value = '';
  refresh();
}, { immediate: true });

// Live updates: the harness pushes changed paths, so the panel does not poll the whole tree on a timer.
onMounted(() => {
  unsubscribe = subscribe((event) => {
    if (disposed) return;
    if (event.workDir && props.workDir && event.workDir !== props.workDir) return;
    if (event.kind === 'resync') refresh();
    else reloadAffected(event.paths);
  });
});

onBeforeUnmount(() => {
  disposed = true;
  generation++;
  folderEpoch++;
  unsubscribe();
});
</script>

<template>
  <aside class="workspace-panel" aria-label="Working directory">
    <div class="workspace-heading">
      <h3>Working directory</h3>
      <button
        v-if="workDir"
        type="button"
        class="clear-folder"
        title="Clear working directory"
        aria-label="Clear working directory"
        :disabled="clearing"
        @click="clearFolder"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 6h18m-15 0 1 14h10l1-14M9 6V3h6v3m-5 4v6m4-6v6" />
        </svg>
      </button>
    </div>
    <p v-if="workDir" class="root" :title="workDir">{{ workDir }}</p>
    <p v-if="clearError" class="message error" role="alert">{{ clearError }}</p>
    <p v-else-if="clearing || clearMessage" class="message" role="status">{{ clearing ? 'Clearing working directory…' : clearMessage }}</p>
    <ul class="tree">
      <li v-for="row in rows" :key="row.key" :style="{ paddingLeft: `${row.depth * 1.1}rem` }">
        <span v-if="row.message" :class="['message', { error: row.error }]" :role="row.error ? 'alert' : undefined">{{ row.message }}</span>
        <button
          v-else-if="row.type === 'directory'"
          type="button"
          class="folder"
          :aria-expanded="row.open"
          @click="toggle(row.path)"
        ><span class="arrow" aria-hidden="true">{{ row.open ? '▾' : '▸' }}</span><span class="name">{{ row.name }}/</span></button>
        <span v-else class="file"><span class="file-marker" aria-hidden="true">·</span><span class="name">{{ row.name }}</span><span v-if="row.type === 'symlink'" class="link-label"> (link)</span></span>
      </li>
    </ul>
  </aside>
</template>

<style scoped lang="scss">
@use '../styles/variables' as *;

.workspace-panel {
  min-width: 0;
  padding: .9rem 1rem 1rem;
  background: var(--card);
  border: 2px solid var(--line);
  border-radius: $radius-lg;
  box-shadow: 0 10px 30px -12px rgba(120, 75, 40, 0.3);
}
.workspace-heading { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
h3 { margin: 0; font-family: $font-heading; font-size: 1rem; color: var(--ink); }
.clear-folder {
  display: grid;
  place-items: center;
  flex: none;
  width: 1.75rem;
  height: 1.75rem;
  padding: .3rem;
  border: 0;
  border-radius: .3rem;
  background: transparent;
  color: #b42318;
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
}
.clear-folder svg { width: 100%; height: 100%; }
.workspace-panel:hover .clear-folder, .clear-folder:focus-visible {
  opacity: 1;
  pointer-events: auto;
}
.clear-folder:hover, .clear-folder:focus-visible { background: color-mix(in srgb, currentColor 12%, transparent); }
.clear-folder:focus-visible { outline: 2px solid currentColor; }
.clear-folder:disabled { cursor: wait; }
.root { margin: .35rem 0 .6rem; color: var(--muted); font-size: .75rem; overflow-wrap: anywhere; }
.tree { max-height: 360px; overflow: auto; margin: .5rem 0 0; padding: 0; list-style: none; font-size: .82rem; }
.tree li { min-width: 0; }
.folder, .file { display: flex; align-items: baseline; gap: .3rem; padding: .2rem 0; min-width: 0; color: var(--ink); }
.folder { width: 100%; background: none; border: 0; font: inherit; text-align: left; cursor: pointer; }
.folder:hover { color: var(--terracotta-dark); }
.folder:focus-visible { outline: 2px solid var(--terracotta); outline-offset: 1px; }
.arrow, .file-marker { width: .75rem; flex: none; text-align: center; color: var(--muted); }
.name { overflow-wrap: anywhere; }
.link-label, .message { color: var(--muted); }
.message { display: block; padding: .2rem 0; overflow-wrap: anywhere; }
.error { color: var(--terracotta-dark); }
</style>
