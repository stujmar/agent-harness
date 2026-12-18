import { ref } from 'vue';
import { getWorkDir, pickWorkDir } from '../api.js';

// The folder the file agent reads and writes, chosen with the folder button.
export function useWorkDir() {
  const workDir = ref('');
  const picking = ref(false);
  const error = ref('');

  // Fails quietly when the harness isn't running; the button then reports the error when used.
  getWorkDir().then((data) => { workDir.value = data.path; }).catch(() => {});

  async function pick() {
    picking.value = true;
    error.value = '';
    try {
      const data = await pickWorkDir();
      if (data.path) workDir.value = data.path;
    } catch (e) {
      error.value = `Could not set the working folder: ${e.message}`;
    } finally {
      picking.value = false;
    }
  }

  return { workDir, picking, error, pick };
}
