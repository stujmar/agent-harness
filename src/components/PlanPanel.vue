<script setup>
import { computed } from 'vue';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { AGENTS } from '../agents.js';

const props = defineProps({
  plan: { type: Object, default: null },
  file: { type: String, required: true },
  error: { type: String, default: '' },
});
const emit = defineEmits(['select']);
function authorsFor(text, offset, raw) {
  const start = text.slice(0, offset).split('\n').length - 1;
  const end = text.slice(0, offset + raw.length).split('\n').length - 1;
  return [...new Set(props.plan.authors.slice(start, end + (raw.endsWith('\n') ? 0 : 1)).filter(Boolean))];
}

const blocks = computed(() => {
  if (!props.plan) return [];
  const tokens = marked.lexer(props.plan.content, { gfm: true, breaks: true });
  let offset = 0;
  return tokens.map((token) => {
    const authors = authorsFor(props.plan.content, offset, token.raw);
    const renderer = new marked.Renderer();
    if (token.type === 'list') {
      const itemAuthors = new Map();
      let cursor = 0;
      for (const item of token.items) {
        const at = token.raw.indexOf(item.raw, cursor);
        if (at < 0) continue;
        itemAuthors.set(item, authorsFor(props.plan.content, offset + at, item.raw));
        cursor = at + item.raw.length;
      }
      const listitem = renderer.listitem;
      renderer.listitem = function (item) {
        const html = listitem.call(this, item);
        const markers = document.createElement('span');
        markers.className = 'plan-item-authors';
        for (const author of itemAuthors.get(item) ?? []) {
          const marker = document.createElement('span');
          marker.className = 'plan-item-author';
          marker.style.background = AGENTS[author]?.color ?? 'var(--muted)';
          marker.title = `Edited by ${AGENTS[author]?.label ?? author}`;
          marker.setAttribute('aria-label', marker.title);
          marker.setAttribute('role', 'img');
          markers.append(marker);
        }
        return markers.childElementCount ? html.replace(/^(<li[^>]*>)/, `$1${markers.outerHTML}`) : html;
      };
    }
    offset += token.raw.length;
    const fragment = [token];
    fragment.links = tokens.links;
    return {
      html: DOMPurify.sanitize(marked.parser(fragment, { gfm: true, breaks: true, renderer })),
      authors: token.type === 'list' ? [] : authors,
    };
  }).filter((block) => block.html.trim());
});

function followLink(event) {
  const link = event.target.closest('a');
  const href = link?.getAttribute('href');
  if (href && /^(?:\.\/)?[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(href)) {
    event.preventDefault();
    emit('select', href.replace(/^\.\//, ''));
  }
}
</script>

<template>
  <aside class="plan-panel" aria-label="Plan">
    <header class="plan-head">
      <h2>Plan</h2>
      <button v-if="file !== 'plan.md'" class="nav" aria-label="Back to plan overview" @click="emit('select', 'plan.md')">←</button>
    </header>
    <p class="plan-file">{{ file }}</p>
    <p v-if="error" class="notice" role="alert">{{ error }}</p>
    <div v-if="plan" @click="followLink">
      <div v-for="(block, i) in blocks" :key="i" class="plan-block">
        <div class="plan-authors">
          <span
            v-for="author in block.authors"
            :key="author"
            class="plan-author"
            :style="{ background: AGENTS[author]?.color ?? 'var(--muted)' }"
            :title="`Edited by ${AGENTS[author]?.label ?? author}`"
            :aria-label="`Edited by ${AGENTS[author]?.label ?? author}`"
            role="img"
          ></span>
        </div>
        <div class="md" v-html="block.html"></div>
      </div>
    </div>
    <p v-else-if="!error" class="stats-empty">This plan file is no longer available.</p>
  </aside>
</template>

<style scoped lang="scss">
@use '../styles/variables' as *;
.plan-panel {
  min-width: 0;
  padding: 1rem;
  background: var(--card);
  border: 2px solid var(--line);
  border-radius: $radius-lg;
  overflow-wrap: anywhere;
}
.plan-head { display: flex; justify-content: space-between; align-items: center; }
.plan-file { margin: 0 0 1rem; color: var(--muted); font-size: .85rem; }
.plan-block { display: grid; grid-template-columns: .6rem minmax(0, 1fr); gap: .6rem; margin-bottom: .7rem; }
.plan-authors { display: flex; flex-direction: column; gap: .2rem; padding-top: .35rem; }
// .plan-author { width: .6rem; min-height: 1rem; flex: 1; border-radius: $radius-full; }
// :deep(.plan-item-authors) { display: inline-flex; gap: .2rem; margin-right: .4rem; vertical-align: middle; }
// :deep(.plan-item-author) { display: inline-block; width: .35rem; height: 1em; border-radius: $radius-full; }
</style>
