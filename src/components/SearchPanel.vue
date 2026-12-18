<script setup>
// Live progress for the web search agent: a blue, chat-style card that lists each
// step as a bubble (searching, opening a page, reviewing results).
import globeIcon from '../assets/icons/globe.svg?raw';
import WaveDots from './WaveDots.vue';

import { ref } from 'vue';

defineProps({
  steps: { type: Array, default: () => [] },
  // true while the reply is still pending
  active: { type: Boolean, default: false },
});

// Status steps collapse into one bubble that shows the latest step; the caret opens the rest.
const expanded = ref(false);
</script>

<template>
  <aside class="search-panel" aria-label="Web search progress">
    <div class="search-head">
      <span class="globe" aria-hidden="true" v-html="globeIcon"></span>
      <h2>Let's Google that.</h2>
    </div>
    <div class="bubbles" role="log" aria-live="polite">
      <div v-if="steps.length" class="bubble status-bubble" :class="{ open: expanded }">
        <button
          type="button"
          class="status-toggle"
          :aria-expanded="expanded"
          :disabled="steps.length < 2"
          @click="expanded = !expanded"
        >
          <span class="status-latest">{{ steps[steps.length - 1] }}</span>
          <span v-if="steps.length > 1" class="status-count">{{ steps.length }}</span>
          <span v-if="steps.length > 1" class="caret" aria-hidden="true"></span>
        </button>
        <ol v-if="expanded" class="status-list">
          <li v-for="(step, i) in steps" :key="i">{{ step }}</li>
        </ol>
      </div>
      <div v-if="active" class="bubble typing" aria-label="Working"><WaveDots /></div>
      <p v-if="!steps.length && !active" class="empty">No web search for the last message.</p>
    </div>
  </aside>
</template>

<style scoped lang="scss">
@use '../styles/variables' as *;

.search-panel {
  flex: 0 0 300px;
  min-width: 300px;
  position: sticky;
  top: 1.5rem;
  display: flex;
  flex-direction: column;
  gap: .75rem;
  padding: 1rem 1.1rem;
  background: var(--blue-soft);
  border: 2px solid var(--blue);
  border-radius: $radius-lg;
  box-shadow: 0 10px 30px -12px rgba(40, 90, 160, 0.3);
  animation: pop-in .2s ease-out;
}
@keyframes pop-in {
  from { opacity: 0; transform: translateY(6px) scale(.98); }
  to { opacity: 1; transform: none; }
}
.search-head {
  display: flex;
  align-items: center;
  gap: .6rem;
}
.globe {
  flex: none;
  width: 1.75rem;
  height: 1.75rem;
  color: var(--blue);
}
.globe :deep(svg) {
  display: block;
  width: 100%;
  height: 100%;
}
h2 {
  flex: 1;
  margin: 0;
  font-family: $font-heading;
  font-size: $size-heading;
  line-height: 1.25;
  color: var(--blue);
}
.bubbles {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: .4rem;
  // A finished search is only as tall as its content, capped at 400px (then it scrolls).
  // The live search raises this to 75vh in style.scss so it can grow while it works.
  height: auto;
  max-height: 400px;
  overflow-y: auto;
}
.bubble {
  max-width: 100%;
  padding: .7rem 1rem;
  font-size: 1rem;
  line-height: 1.5;
  color: var(--ink);
  background: var(--blue-soft);
  border-radius: $radius-lg;
  border-bottom-left-radius: $radius-sm;
  overflow-wrap: anywhere;
}
.status-bubble {
  width: 100%;
  padding: .35rem .8rem;
}
.status-toggle {
  display: flex;
  align-items: center;
  gap: .5rem;
  width: 100%;
  min-width: 0;
  padding: 0;
  font: inherit;
  line-height: 1.5;
  color: inherit;
  text-align: left;
  background: none;
  border: none;
  cursor: pointer;
}
.status-toggle:disabled { cursor: default; }
.status-toggle:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; border-radius: $radius-sm; }
.status-latest {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.status-count {
  flex: none;
  min-width: 1.5em;
  padding: 0 .4em;
  font-size: .8em;
  line-height: 1.5em;
  text-align: center;
  color: var(--blue);
  background: var(--card);
  border-radius: $radius-full;
}
.caret {
  flex: none;
  width: .45em;
  height: .45em;
  margin-right: .2em;
  border-right: 2px solid currentColor;
  border-bottom: 2px solid currentColor;
  transform: rotate(45deg);
  transition: transform .15s;
}
.status-bubble.open .caret { transform: rotate(-135deg); }
.status-list {
  margin: .4rem 0 .1rem;
  padding-left: 1.2em;
  color: var(--ink);
}
.status-list li { margin: .2rem 0; overflow-wrap: anywhere; }
// The waiting indicator is one compact row that stays in a single slot at the end of the list.
.typing {
  padding: .35rem .8rem;
  line-height: 1.2;
  white-space: nowrap;
  color: var(--blue);
}
.empty { margin: 0; font-size: 1rem; color: var(--muted); }
@media (max-width: 820px) {
  .search-panel { flex: none; width: 100%; position: static; }
}
</style>
