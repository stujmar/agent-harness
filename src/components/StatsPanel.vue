<script setup>
import { CONTEXT_WINDOW } from '../config.js';

defineProps({
  stats: { type: Object, default: null },
  count: { type: Number, default: 0 },
  index: { type: Number, default: -1 },
});
defineEmits(['prev', 'next']);
</script>

<template>
  <aside class="stats" aria-label="Last response stats">
    <div class="stats-head">
      <button v-if="count" type="button" class="nav" @click="$emit('prev')" :disabled="index <= 0" aria-label="Previous reply stats" title="Previous reply">‹</button>
      <h3>
        <template v-if="count">Reply {{ index + 1 }} of {{ count }}</template>
        <template v-else>Last reply</template>
      </h3>
      <button v-if="count" type="button" class="nav" @click="$emit('next')" :disabled="index >= count - 1" aria-label="Next reply stats" title="Next reply">›</button>
    </div>
    <dl v-if="stats">
      <dt>Model</dt><dd>{{ stats.model }}</dd>
      <dt>Prompt tokens</dt><dd>{{ stats.promptTokens.toLocaleString() }}</dd>
      <dt>Reply tokens</dt><dd>{{ stats.replyTokens.toLocaleString() }}</dd>
      <dt>Context used</dt><dd>{{ (stats.promptTokens + stats.replyTokens).toLocaleString() }}</dd>
      <template v-if="CONTEXT_WINDOW">
        <dt>Of window</dt><dd>{{ Math.round((stats.promptTokens + stats.replyTokens) / CONTEXT_WINDOW * 100) }}%</dd>
      </template>
      <dt>Speed</dt><dd>{{ stats.tokensPerSec.toFixed(1) }} tok/s</dd>
      <dt>Time</dt><dd>{{ stats.totalSec.toFixed(2) }} s</dd>
    </dl>
    <p v-else class="stats-empty">Stats appear here after a reply.</p>
  </aside>
</template>
