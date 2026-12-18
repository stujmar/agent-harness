import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { CHAT_JOURNAL_GLOBS } from './harness/chat-history.js';

export default defineConfig({
  plugins: [vue()],
  server: {
    fs: {
      // Setting deny replaces Vite's defaults.
      deny: ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**', ...CHAT_JOURNAL_GLOBS],
    },
    proxy: {
      // Reply stats are POSTed to /log. In dev, forward that to the harness server (see harness/server.js).
      '/log': 'http://127.0.0.1:8000',
      // Agent mode talks to the Strands harness.
      '/api': 'http://127.0.0.1:8000',
    },
  },
});
