<script setup>
// A sliding two-state switch. Each side shows an icon; the knob sits behind
// the active side. Icons are passed in as SVG markup strings (e.g. imported
// with Vite's ?raw suffix), so the component stays generic.
defineProps({
  // true = right side active
  modelValue: { type: Boolean, default: false },
  leftIcon: { type: String, required: true },
  rightIcon: { type: String, required: true },
  leftLabel: { type: String, required: true },
  rightLabel: { type: String, required: true },
  // accessible name for the whole control
  label: { type: String, required: true },
});

defineEmits(['update:modelValue']);
</script>

<template>
  <button
    type="button"
    role="switch"
    class="icon-toggle"
    :class="{ on: modelValue }"
    :aria-checked="modelValue"
    :aria-label="label"
    :title="`Switch to ${modelValue ? leftLabel : rightLabel}`"
    @click="$emit('update:modelValue', !modelValue)"
  >
    <span class="knob" aria-hidden="true"></span>
    <span class="slot left" :class="{ active: !modelValue }" aria-hidden="true" v-html="leftIcon"></span>
    <span class="slot right" :class="{ active: modelValue }" aria-hidden="true" v-html="rightIcon"></span>
  </button>
</template>

<style scoped>
.icon-toggle {
  --size: 3rem; /* 48px tall track so a 40px knob fits inside it */
  --pad: 2px;
  position: relative;
  flex: none;
  width: calc(var(--size) * 2);
  height: var(--size);
  padding: 0;
  background: var(--cream);
  border: 2px solid var(--line);
  border-radius: 999px;
  cursor: pointer;
  transition: border-color .15s, transform .1s;
}
.icon-toggle:hover { border-color: var(--terracotta); }
.icon-toggle:active { transform: scale(.96); }
.icon-toggle:focus-visible { outline: 3px solid rgba(217, 119, 90, 0.4); outline-offset: 2px; }

.knob {
  /* A true circle: 40px diameter (track height minus border and padding) */
  --knob: calc(var(--size) - 4px - var(--pad) * 2);
  position: absolute;
  top: 50%;
  left: calc(25% - var(--knob) / 2); /* centred under the left icon */
  width: var(--knob);
  height: var(--knob);
  margin-top: calc(var(--knob) / -2);
  border-radius: 50%;
  background: var(--honey);
  box-shadow: 0 2px 6px -3px rgba(120, 75, 40, 0.35);
  transition: left .2s ease;
}
.icon-toggle.on .knob { left: calc(75% - var(--knob) / 2); } /* centred under the right icon */

.slot {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 50%;
  z-index: 1;
  display: grid;
  place-items: center;
  color: var(--muted);
  opacity: .6;
  pointer-events: none;
  transition: color .2s, opacity .2s;
}
.slot.left { left: 0; }
.slot.right { right: 0; }
.slot.active { color: var(--ink); opacity: 1; }
.slot :deep(svg) {
  display: block;
  width: 1.35rem;
  height: 1.35rem;
}
</style>
