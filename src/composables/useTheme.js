import { ref } from 'vue';

const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

// Start from any saved choice (already applied to <html> by the inline script in index.html),
// otherwise follow the system preference.
export function useTheme() {
  const savedTheme = document.documentElement.dataset.theme;
  const isDark = ref(savedTheme ? savedTheme === 'dark' : systemDark.matches);

  function toggleTheme() {
    isDark.value = !isDark.value;
    const theme = isDark.value ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('theme', theme);
    } catch (e) {}
  }

  return { isDark, toggleTheme };
}
