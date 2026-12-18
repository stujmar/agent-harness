<script setup>
// Three dots that rise in turn, so a wave travels left to right while the bot is thinking.
</script>

<template>
  <span class="wave-dots" aria-hidden="true"><span></span><span></span><span></span></span>
</template>

<style scoped>
.wave-dots {
  display: inline-flex;
  align-items: center;
  gap: .45em;
  margin-left: .3em;
  vertical-align: baseline;
}
.wave-dots span {
  width: .34em;
  height: .34em;
  border-radius: 50%;
  background: currentColor;
  animation: wave 1.3s ease-in-out infinite;
}
.wave-dots span:nth-child(2) { animation-delay: .18s; }
.wave-dots span:nth-child(3) { animation-delay: .36s; }
@keyframes wave {
  0%, 60%, 100% { transform: translateY(0); opacity: .35; }
  30% { transform: translateY(-.5em); opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .wave-dots span { animation: none; opacity: .7; }
}
</style>
