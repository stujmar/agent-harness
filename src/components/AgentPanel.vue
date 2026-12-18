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

// Status steps collapse into one bubble that shows the latest step; the caret opens the rest.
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
.status-toggle:focus-visible { outline: 2px solid var(--agent); outline-offset: 2px; border-radius: $radius-sm; }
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
  font-size: .8em;
  line-height: 1.5em;
  text-align: center;
  color: var(--agent);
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
.typing {
  line-height: 1.2;
  white-space: nowrap;
  color: var(--agent);
}
@media (max-width: 820px) {
  .agent-panel { flex: none; width: 100%; position: static; }
}
</style>
