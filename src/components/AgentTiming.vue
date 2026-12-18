<script setup>
// Pie chart of the conversation's active reply time. The circle is the time elapsed so far: each agent
// fills its share of it with its own color, and the total time sits above the chart.
// While the reply is pending the pie redraws every frame, so the colors keep filling in.
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { AGENTS } from '../agents.js';
import { formatElapsedTime, timingSegments } from '../agentTiming.js';

// Each agent's label and colour come from its settings.json (see agents.js), so the slices match
// the colours of its chat panel. An agent without settings falls back to a muted grey.
// The router runs the whole reply; every other agent is a span nested inside its time.

// SVG disc: a circle with a stroke wide enough to cover the middle, so a dash of the
// circumference is a pie slice.
const RADIUS = 25;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

const props = defineProps({
  // { bankedMs, resumedAt, totalMs, spans: [{ agent, startMs, endMs }] }; totalMs is null while the
  // clock runs. The clock is bankedMs + the time since resumedAt (see chatHistory.js).
  timing: { type: Object, required: true },
});

const live = computed(() => props.timing.totalMs == null);

// Clock for the live chart: redraws each frame while the reply is pending.
const now = ref(0);
let frame = null;
function tick() {
  now.value = props.timing.bankedMs + performance.now() - props.timing.resumedAt;
  frame = requestAnimationFrame(tick);
}
function stopClock() {
  if (frame !== null) cancelAnimationFrame(frame);
  frame = null;
}
watch(
  [() => props.timing, live],
  () => {
    stopClock();
    if (live.value) tick();
  },
  { immediate: true },
);
onBeforeUnmount(stopClock);

// Time covered by the chart so far, in ms.
const elapsed = computed(() => (live.value ? now.value : props.timing.totalMs));

// Split the elapsed time into runs: the base agent between spans, and each span's agent.
// Spans that overlap are cut so no time is counted twice.
const segments = computed(() => timingSegments(props.timing.spans, elapsed.value));

// One row per agent: its total time and share of the reply.
const rows = computed(() => {
  const totals = new Map();
  for (const seg of segments.value) {
    totals.set(seg.agent, (totals.get(seg.agent) ?? 0) + (seg.to - seg.from));
  }
  return [...totals].map(([agent, ms]) => ({
    agent,
    label: AGENTS[agent]?.label ?? agent,
    color: AGENTS[agent]?.color ?? 'var(--muted)',
    ms,
    share: elapsed.value > 0 ? ms / elapsed.value : 0,
  }));
});

// One slice per agent, sized by its total time. Each slice starts where the previous one ends,
// so an agent that runs several times still gets a single slice.
const slices = computed(() => {
  let start = 0;
  return rows.value.map((row) => {
    const slice = {
      key: row.agent,
      color: row.color,
      dash: `${row.share * CIRCUMFERENCE} ${CIRCUMFERENCE}`,
      offset: -start * CIRCUMFERENCE,
    };
    start += row.share;
    return slice;
  });
});

// The timeline bar: one section per run, in the order they happened. Sections are placed by
// their start and end as a share of the time elapsed, so a new run is added on the right.
const bars = computed(() => {
  const end = elapsed.value;
  return segments.value.map((seg) => ({
    key: seg.from,
    color: AGENTS[seg.agent]?.color ?? 'var(--muted)',
    label: AGENTS[seg.agent]?.label ?? seg.agent,
    left: (seg.from / end) * 100,
    width: ((seg.to - seg.from) / end) * 100,
  }));
});

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)} s`;
}
</script>

<template>
  <aside class="agent-timing" :class="{ live }" aria-label="Agent timing">
    <div class="head">
      <h3>{{ live ? 'Working…' : 'Conversation time' }}</h3>
      <span class="total">{{ formatElapsedTime(elapsed) }}</span>
    </div>

    <svg class="pie" viewBox="0 0 100 100" role="img" aria-label="Time spent by each agent">
      <g transform="rotate(-90 50 50)">
        <circle class="track" cx="50" cy="50" :r="RADIUS" :stroke-width="RADIUS * 2" />
        <circle
          v-for="slice in slices"
          :key="slice.key"
          class="slice"
          cx="50"
          cy="50"
          :r="RADIUS"
          :stroke-width="RADIUS * 2"
          :style="{ stroke: slice.color, strokeDasharray: slice.dash, strokeDashoffset: slice.offset }"
        />
      </g>
    </svg>

    <div class="timeline" role="img" aria-label="Agent runs over time">
      <span
        v-for="bar in bars"
        :key="bar.key"
        class="bar"
        :title="bar.label"
        :style="{ left: bar.left + '%', width: bar.width + '%', background: bar.color }"
      ></span>
    </div>

    <ul class="legend">
      <li v-for="row in rows" :key="row.agent">
        <span class="dot" :style="{ background: row.color }" aria-hidden="true"></span>
        <span class="name">{{ row.label }}</span>
        <span class="share">{{ Math.round(row.share * 100) }}%</span>
        <span class="time">{{ formatSeconds(row.ms) }}</span>
      </li>
    </ul>
  </aside>
</template>

<style scoped lang="scss">
@use '../styles/variables' as *;

.agent-timing {
  width: 100%;
  padding: .9rem 1rem 1rem;
  display: flex;
  flex-direction: column;
  gap: .6rem;
  background: var(--card);
  border: 2px solid var(--line);
  border-radius: $radius-lg;
  box-shadow: 0 10px 30px -12px rgba(120, 75, 40, 0.3);
  animation: agent-timing-in .2s ease-out;
}
@keyframes agent-timing-in {
  from { opacity: 0; transform: translateY(6px) scale(.98); }
  to { opacity: 1; transform: none; }
}
.head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: .5rem;
}
h3 {
  margin: 0;
  font-family: $font-heading;
  font-size: 1rem;
  color: var(--ink);
}
.total {
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  color: var(--ink);
}
.live .total { color: var(--terracotta-dark); }
.pie {
  display: block;
  width: 150px;
  height: 150px;
  margin: .2rem auto;
}
.track { fill: none; stroke: var(--latte); }
.slice { fill: none; }
.timeline {
  position: relative;
  height: .7rem;
  background: var(--latte);
  border-radius: $radius-full;
  overflow: hidden;
}
.bar {
  position: absolute;
  top: 0;
  bottom: 0;
  min-width: 2px;
}
.legend {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: .3rem;
  font-size: .85rem;
  font-variant-numeric: tabular-nums;
}
.legend li {
  display: grid;
  grid-template-columns: auto 1fr auto auto;
  align-items: center;
  gap: .4rem;
}
.dot {
  width: .7rem;
  height: .7rem;
  border-radius: $radius-full;
}
.share { color: var(--muted); }
.time { min-width: 4.5em; text-align: right; }
</style>
