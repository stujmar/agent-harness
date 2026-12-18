import { ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { getPlan } from '../api.js';
import { subscribe } from '../workspaceEvents.js';

export function usePlan(workDir) {
  const plan = ref(null);
  const file = ref('plan.md');
  const error = ref('');
  let unsubscribe = () => {};
  let generation = 0;
  let disposed = false;

  async function refresh() {
    const request = ++generation;
    try {
      const data = await getPlan(file.value);
      if (disposed || request !== generation) return;
      plan.value = data.plan;
      error.value = '';
    } catch (e) {
      if (disposed || request !== generation) return;
      error.value = `Could not load the plan: ${e.message}`;
    }
  }

  watch(workDir, () => {
    plan.value = null;
    file.value = 'plan.md';
    refresh();
  });
  watch(file, () => {
    plan.value = null;
    error.value = '';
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

  return { plan, file, error };
}
