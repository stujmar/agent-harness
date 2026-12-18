import { ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { getTickets } from '../api.js';
import { subscribe } from '../workspaceEvents.js';

// The plan's TASK and BUG tickets. Refetched when the planning folder changes, so the board follows the runner as it moves them.
export function useTickets(workDir) {
  const tickets = ref([]);
  const error = ref('');
  let unsubscribe = () => {};
  let generation = 0;
  let disposed = false;

  async function refresh() {
    const request = ++generation;
    try {
      const data = await getTickets();
      if (disposed || request !== generation) return;
      tickets.value = data.tickets ?? [];
      error.value = '';
    } catch (e) {
      if (disposed || request !== generation) return;
      error.value = `Could not load the tickets: ${e.message}`;
    }
  }

  watch(workDir, () => {
    tickets.value = [];
    refresh();
  });
  onMounted(() => {
    unsubscribe = subscribe((event) => {
      if (disposed) return;
      if (event.kind === 'resync' || event.plan) refresh();
    });
    refresh();
  });
  onBeforeUnmount(() => {
    disposed = true;
    generation++;
    unsubscribe();
  });

  return { tickets, error };
}
