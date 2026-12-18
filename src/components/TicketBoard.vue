<script setup>
// The plan's tickets as a bulletin board: one swim lane per state, each card coloured by the agent
// it is assigned to.
import { computed } from 'vue';
import { AGENTS } from '../agents.js';

const props = defineProps({
  tickets: { type: Array, default: () => [] },
});

const LANES = [
  { key: 'todo', label: 'To do', statuses: ['pending', 'open'] },
  { key: 'escalated', label: 'Tech lead', statuses: ['escalated'] },
  { key: 'doing', label: 'In progress', statuses: ['in progress'] },
  { key: 'review', label: 'Review', statuses: ['review'] },
  { key: 'stuck', label: 'Stuck', statuses: ['needs work', 'blocked'], optional: true },
  { key: 'done', label: 'Done', statuses: ['done', 'fixed'] },
  { key: 'superseded', label: 'Superseded', statuses: ['superseded'], optional: true },
];

const lanes = computed(() => {
  const byLane = new Map(LANES.map((lane) => [lane.key, []]));
  for (const ticket of props.tickets) {
    const lane = LANES.find((l) => l.statuses.includes(ticket.status)) ?? LANES[0];
    byLane.get(lane.key).push(ticket);
  }
  return LANES
    .map((lane) => ({ ...lane, tickets: byLane.get(lane.key) }))
    .filter((lane) => !lane.optional || lane.tickets.length);
});

const look = (ticket) => AGENTS[ticket.assigned];
const live = (ticket) => ['in progress', 'review', 'escalated'].includes(ticket.status);
</script>

<template>
  <section class="ticket-board" aria-label="Ticket board">
    <header class="board-head">
      <h2>Tickets</h2>
      <ul class="legend" aria-label="Agent colours">
        <li v-for="name in [...new Set(tickets.map((t) => t.assigned))].filter((n) => AGENTS[n])" :key="name">
          <span class="swatch" :style="{ background: AGENTS[name].color }"></span>{{ AGENTS[name].label }}
        </li>
      </ul>
    </header>
    <div class="lanes" :style="{ '--lanes': lanes.length }">
      <div v-for="lane in lanes" :key="lane.key" :class="['lane', lane.key]" :aria-label="`${lane.label}: ${lane.tickets.length}`">
        <h3>{{ lane.label }} <span class="count">{{ lane.tickets.length }}</span></h3>
        <ol>
          <li
            v-for="ticket in lane.tickets"
            :key="ticket.id"
            :class="['card', ticket.kind, { live: live(ticket) }]"
            :style="{
              '--agent': look(ticket)?.color ?? 'var(--muted)',
              '--agent-soft': look(ticket)?.soft ?? 'var(--latte)',
            }"
            :title="`${ticket.id}: ${ticket.title}\nAssigned: ${look(ticket)?.label ?? (ticket.assigned || 'unassigned')}\nStatus: ${ticket.status}`"
          >
            <div class="card-top">
              <span class="card-id">{{ ticket.id }}</span>
              <span v-if="ticket.priority" :class="['priority', ticket.priority]">{{ ticket.priority }}</span>
            </div>
            <p class="card-title">{{ ticket.title }}</p>
            <span class="card-owner">{{ look(ticket)?.label ?? (ticket.assigned || 'unassigned') }}</span>
          </li>
        </ol>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
@use '../styles/variables' as *;

.ticket-board {
  display: flex;
  flex-direction: column;
  gap: .6rem;
  min-height: 0;
  padding: 1rem 1.1rem;
  background: var(--card);
  border: 2px solid var(--line);
  border-radius: $radius-lg;
  box-shadow: 0 10px 30px -12px rgba(120, 75, 40, 0.25);
}
.board-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
.board-head h2 { margin: 0; }
.legend { display: flex; flex-wrap: wrap; gap: .3rem .8rem; margin: 0; padding: 0; list-style: none; font-size: .8rem; color: var(--muted); }
.legend li { display: inline-flex; align-items: center; gap: .3rem; }
.swatch { width: .7rem; height: .7rem; border-radius: $radius-full; }
.lanes {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(var(--lanes), minmax(8.5rem, 1fr));
  gap: .5rem;
  overflow: auto;
}
.lane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: .5rem;
  background: var(--cream);
  border: 1px dashed var(--line);
  border-radius: $radius-md;
}
.lane.escalated { border-color: var(--agent-tech-lead-color, var(--line)); }
.lane.stuck { border-color: var(--terracotta); }
h3 {
  display: flex;
  justify-content: space-between;
  margin: 0 0 .5rem;
  font-size: .8rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: .04em;
  color: var(--muted);
}
.count { font-variant-numeric: tabular-nums; }
ol { display: flex; flex-direction: column; gap: .45rem; margin: 0; padding: 0; list-style: none; overflow-y: auto; }
.card {
  padding: .45rem .55rem;
  font-size: .85rem;
  color: var(--ink);
  background: var(--agent-soft);
  border-left: 5px solid var(--agent);
  border-radius: $radius-sm;
  box-shadow: 0 2px 6px -3px rgba(120, 75, 40, 0.3);
}
.card.bug .card-id::before { content: '🐞 '; }
.card.live { outline: 2px solid var(--agent); animation: glow 1.6s ease-in-out infinite alternate; }
@keyframes glow { from { box-shadow: 0 0 0 0 transparent; } to { box-shadow: 0 0 10px -2px var(--agent); } }
.card-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: .2rem .3rem; }
.card-id { font-weight: 700; color: var(--agent); white-space: nowrap; }
.priority { flex: none; padding: 0 .35rem; font-size: .7rem; border-radius: $radius-full; background: var(--card); color: var(--muted); }
.priority.critical, .priority.blocking { color: #fffaf2; background: var(--terracotta); }
.card-title {
  margin: .2rem 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.card-owner { font-size: .75rem; color: var(--muted); }
@media (prefers-reduced-motion: reduce) { .card.live { animation: none; } }
</style>
