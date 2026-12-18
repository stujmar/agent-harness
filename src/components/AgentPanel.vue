<script setup>
// Live progress for a specialist agent (planner, QA reviewer, designer), with its icon and steps.
import { ref, computed } from 'vue';
import { AGENTS } from '../agents.js';
import WaveDots from './WaveDots.vue';

const props = defineProps({
  // A key of AGENTS, e.g. 'planner'.
  agent: { type: String, required: true },
  steps: { type: Array, default: () => [] },
  // true while the reply is still pending
  active: { type: Boolean, default: false },
});

const look = computed(() => AGENTS[props.agent]);

// Status steps collapse into one bubble that shows the latest step. The count and caret
// sit in the header, on the far right, so they stay visible while the bubble scrolls.
const expanded = ref(false);
</script>

<template>
  <aside
    class="agent-panel"
    :style="{ '--agent': look.color }"
    :aria-label="`${look.label} progress`"
  >
    <div class="agent-head">
      <span class="agent-icon" aria-hidden="true" v-html="look.icon"></span>
      <h2>{{ look.title }}</h2>
      <button
        v-if="steps.length > 1"
        type="button"
        class="status-toggle"
        :aria-expanded="expanded"
        :aria-label="`${expanded ? 'Collapse' : 'Expand'} ${steps.length} steps`"
        @click="expanded = !expanded"
      >
        <span class="status-count">{{ steps.length }}</span>
        <span class="caret" aria-hidden="true"></span>
      </button>
    </div>
    <div class="bubbles" role="log" aria-live="polite">
      <div v-if="steps.length" class="bubble status-bubble" :class="{ open: expanded }">
        <span class="status-latest">{{ steps[steps.length - 1] }}</span>
        <ol v-if="expanded" class="status-list">
          <li v-for="(step, i) in steps" :key="i">{{ step }}</li>
        </ol>
      </div>
      <div v-if="active" class="bubble typing" aria-label="Working"><WaveDots /></div>
    </div>
  </aside>
</template>

<style scoped lang="scss">
@use '../styles/variables' as *;

.agent-panel {
  flex: 0 0 300px;
  min-width: 300px;
  position: sticky;
  top: 1.5rem;
  display: flex;
  flex-direction: column;
  gap: .4rem;
  animation: pop-in .2s ease-out;
}
@keyframes pop-in {
  from { opacity: 0; transform: translateY(6px) scale(.98); }
  to { opacity: 1; transform: none; }
}
.agent-head {
  display: flex;
  align-items: center;
  gap: .6rem;
}
.agent-icon {
  flex: none;
  width: 1.75rem;
  height: 1.75rem;
  color: var(--agent);
}
.agent-icon :deep(svg) {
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
  color: var(--agent);
}
.bubbles {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: .4rem;
  max-height: 400px;
  overflow-y: auto;
}
.bubble {
  max-width: 100%;
  font-size: 1rem;
  line-height: 1.5;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.status-bubble {
  width: 100%;
}
// Count and caret: pinned to the far right of the header (h2 takes the free space).
.status-toggle {
  display: flex;
  flex: none;
  align-items: center;
  gap: .4rem;
  margin: 0;
  padding: .25rem .35rem;
  font: inherit;
  line-height: 1;
  color: var(--agent);
  background: none;
  border: none;
  border-radius: $radius-sm;
  cursor: pointer;
}
.status-toggle:focus-visible { outline: 2px solid var(--agent); outline-offset: 2px; }
.status-latest {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.status-count {
  flex: none;
  min-width: 1.25em;
  font-size: .75rem;
  line-height: 1.25rem;
  text-align: center;
  color: var(--agent);
}
.caret {
  flex: none;
  width: .45em;
  height: .45em;
  border-right: 2px solid currentColor;
  border-bottom: 2px solid currentColor;
  transform: rotate(45deg);
  transition: transform .15s;
}
.status-toggle[aria-expanded="true"] .caret { transform: rotate(-135deg); }
.status-list {
  margin: .4rem 0 .1rem;
  padding-left: 1.2em;
  color: var(--ink);
}
.status-list li { margin: .2rem 0; overflow-wrap: anywhere; }
.typing {
  line-height: 1.2;
  white-space: nowrap;
  color: var(--agent);
}
@media (max-width: 820px) {
  .agent-panel { flex: none; width: 100%; position: static; }
}
</style>
