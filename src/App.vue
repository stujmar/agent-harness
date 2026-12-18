<script setup>
import { ref, computed } from 'vue';
import { useTheme } from './composables/useTheme.js';
import { useAttachments } from './composables/useAttachments.js';
import { useChat } from './composables/useChat.js';
import { useWorkDir } from './composables/useWorkDir.js';
import { usePlan } from './composables/usePlan.js';
import { useTickets } from './composables/useTickets.js';
import { renderMarkdown } from './markdown.js';
import StatsPanel from './components/StatsPanel.vue';
import AgentPanel from './components/AgentPanel.vue';
import AgentTiming from './components/AgentTiming.vue';
import PlanPanel from './components/PlanPanel.vue';
import WorkspacePanel from './components/WorkspacePanel.vue';
import TicketBoard from './components/TicketBoard.vue';
import { AGENTS } from './agents.js';
import IconToggle from './components/IconToggle.vue';
import WaveDots from './components/WaveDots.vue';
import robotIcon from './assets/icons/robot.svg?raw';
import octopusIcon from './assets/icons/octopus.svg?raw';
import sunIcon from './assets/icons/sun.svg?raw';
import plusIcon from './assets/icons/plus.svg?raw';
import folderIcon from './assets/icons/folder.svg?raw';
import moonIcon from './assets/icons/moon.svg?raw';
import historyIcon from './assets/icons/history.svg?raw';
import gearIcon from './assets/icons/gear.svg?raw';
import transcriptIcon from './assets/icons/transcript.svg?raw';
import boardIcon from './assets/icons/board.svg?raw';

const { isDark, toggleTheme } = useTheme();
const { workDir, picking, error: workDirError, pick: pickWorkDir } = useWorkDir();
const showStats = ref(false);
const settingsDialog = ref(null);
const openSettings = () => settingsDialog.value?.showModal();
const closeSettings = () => settingsDialog.value?.close();
// Clicks on the dialog element itself (not its contents) land on the backdrop.
const onSettingsClick = (e) => { if (e.target === settingsDialog.value) closeSettings(); };
const { plan, file: planFile, error: planError } = usePlan(workDir);
const showPlan = computed(() => !!plan.value || planFile.value !== 'plan.md');
const { tickets } = useTickets(workDir);
const showBoard = computed(() => tickets.value.length > 0);
const showTranscript = ref(false);
const boardMode = computed(() => showBoard.value && !showTranscript.value && !archived.value);
const showGraphs = computed(() => !!timing.value || showStats.value || showPlan.value || !!workDir.value);
// The status text ends in "…"; the wave dots replace that ellipsis.
const statusText = computed(() => status.value.replace(/…$/, ''));

const {
  attachments, notice, fileInput,
  openPicker, onFilesPicked, removeAttachment, clearAttachments, fileContext,
} = useAttachments();

const {
  messages, input, loading, status, agentWorking, mode, send, clear,
  history, chatError, updating, canSend, canClear, archived, selectConversation,
  canStartConversation, startConversation,
  statsHistory, statsIndex, stats, prevStats, nextStats,
  agentSteps, timing,
} = useChat({ workDir, fileContext, onClear: clearAttachments, hasPanel: (agent) => !!AGENTS[agent]?.title });

// The chat in order. Brown "chat" blocks hold messages; an "agent" block (one per agent that has
// a panel title in its settings.json, coloured and iconed from there) sits between the user
// message that triggered it and the reply that followed. Steps from the same agent in a row
// share one block.
function panelsFor(steps, active) {
  const panels = [];
  for (const { agent, text } of steps) {
    if (!AGENTS[agent]?.title) continue;
    const last = panels[panels.length - 1];
    if (last?.type === 'agent' && last.agent === agent) last.steps.push(text);
    else panels.push({ type: 'agent', agent, steps: [text], active: false });
  }
  // The panel for the agent still working is the last one.
  if (active && panels.length) panels[panels.length - 1].active = true;
  return panels;
}

const timeline = computed(() => {
  const blocks = [];
  let chat = null;
  const startChat = () => {
    chat = { type: 'chat', messages: [] };
    blocks.push(chat);
  };
  startChat();
  for (const m of messages.value) {
    if (m.role === 'assistant' && m.agentSteps?.length) {
      for (const panel of panelsFor(m.agentSteps, false)) {
        blocks.push(panel);
        startChat();
      }
    }
    chat.messages.push(m);
  }
  // Agents still running for the pending reply.
  if (loading.value && agentSteps.value.length) {
    for (const panel of panelsFor(agentSteps.value, agentWorking.value)) {
      blocks.push(panel);
      startChat();
    }
  }
  return blocks;
});

// The router's "Thinking…" bubble shows only while the router itself is working, not an agent.
const showStatus = computed(() => loading.value && !agentWorking.value);

// A brown chat block shows when it holds messages, is the opening block (with the title), or is
// the last block with something to show (status, attachments or a notice).
function showChat(block, bi) {
  if (block.messages.length || bi === 0) return true;
  return bi === timeline.value.length - 1
    && (showStatus.value || attachments.value.length > 0 || !!notice.value);
}

// Once any reply has searched, the windows stay stacked in one column for the rest of the chat.
const stacked = computed(() => timeline.value.some((b) => b.type !== 'chat'));

// Board mode shows only the agent working now, or the latest reply when nothing is running.
const activePanel = computed(() => timeline.value.findLast((b) => b.type === 'agent' && b.active) ?? null);
const lastReply = computed(() => messages.value.findLast((m) => m.role === 'assistant') ?? null);
</script>

<template>
  <div :class="['app', { 'has-board': boardMode, 'has-graphs': showGraphs }]">
    <div class="topbar">
      <div class="topbar-left">
        <IconToggle
          :modelValue="mode === 'agent'"
          @update:modelValue="mode = $event ? 'agent' : 'simple'"
          :leftIcon="robotIcon"
          :rightIcon="octopusIcon"
          leftLabel="Simple mode"
          rightLabel="Agent mode"
          label="Chat mode"
        />
        <button
          v-if="mode === 'agent'"
          type="button"
          class="new-session"
          :disabled="picking || !canStartConversation"
          title="Start a new agent session and log"
          aria-label="Start a new agent session and log"
          @click="startConversation"
          v-html="plusIcon"
        ></button>
        <button
          type="button"
          class="folder-toggle"
          :disabled="picking || updating"
          :title="`Agent working folder: ${workDir || 'unknown'}`"
          aria-label="Choose the agent working folder"
          @click="pickWorkDir"
          v-html="folderIcon"
        ></button>
        <IconToggle
          v-if="showBoard && !archived"
          :modelValue="boardMode"
          @update:modelValue="showTranscript = !$event"
          :leftIcon="transcriptIcon"
          :rightIcon="boardIcon"
          leftLabel="transcript"
          rightLabel="ticket board"
          label="Ticket board view"
        />
      </div>
      <div class="topbar-right">
        <IconToggle
          :modelValue="isDark"
          @update:modelValue="toggleTheme"
          :leftIcon="sunIcon"
          :rightIcon="moonIcon"
          leftLabel="Light mode"
          rightLabel="Dark mode"
          label="Color theme"
        />
        <button
          type="button"
          class="history-toggle"
          :class="{ on: showStats }"
          :aria-pressed="showStats"
          aria-label="Show reply stats"
          :title="showStats ? 'Hide reply stats' : 'Show reply stats'"
          @click="showStats = !showStats"
          v-html="historyIcon"
        ></button>
        <button
          type="button"
          class="settings-toggle"
          aria-label="Open settings"
          title="Settings"
          aria-haspopup="dialog"
          @click="openSettings"
          v-html="gearIcon"
        ></button>
      </div>
    </div>
    <dialog ref="settingsDialog" class="settings-dialog" aria-labelledby="settings-title" @click="onSettingsClick" @keydown.esc.prevent="closeSettings">
      <div class="settings-body">
        <div class="settings-header">
          <h2 id="settings-title">Settings</h2>
          <button type="button" class="settings-close" aria-label="Close settings" title="Close" @click="closeSettings">×</button>
        </div>
        <label v-if="mode === 'agent' && history?.conversations.length" class="settings-field">
          Agent conversations
          <select :value="history.id" :disabled="updating" @change="selectConversation($event.target.value)">
            <option v-for="entry in history.conversations" :key="entry.id" :value="entry.id">
              {{ entry.id === history.activeId ? 'Current' : new Date(entry.at).toLocaleString() }}: {{ entry.title }}
            </option>
          </select>
        </label>
        <p v-else class="stats-empty">
          {{ mode === 'agent' ? 'No agent conversations yet.' : 'Switch to agent mode to pick a past conversation.' }}
        </p>
      </div>
    </dialog>
    <div v-if="workDirError" class="notice topbar-notice">{{ workDirError }}</div>
    <div v-if="planError && !showPlan" class="notice topbar-notice" role="alert">{{ planError }}</div>
    <div v-if="mode === 'agent' && chatError" class="notice topbar-notice" role="alert">{{ chatError }}</div>

    <div :class="['layout', { 'has-plan': showPlan, 'has-graphs': showGraphs, 'has-board': boardMode }]">
      <PlanPanel v-if="showPlan" :plan="plan" :file="planFile" :error="planError" @select="planFile = $event" />
      <div :class="['chat-column', { stacked: stacked && !boardMode, 'board-mode': boardMode }]">
      <TicketBoard v-if="boardMode" :tickets="tickets" />
      <div class="chat">
        <div v-if="boardMode" class="active-strip" aria-live="polite">
          <AgentPanel
            v-if="activePanel"
            :key="activePanel.agent"
            :agent="activePanel.agent"
            :steps="activePanel.steps"
            :active="true"
            class="live"
          />
          <div v-else-if="showStatus" class="msg assistant" role="status">{{ statusText }}<WaveDots /></div>
          <div v-else-if="lastReply" class="msg assistant">
            <div class="md" v-html="renderMarkdown(lastReply.content)"></div>
          </div>
          <p v-else class="stats-empty">No agent is working. Ask to run the plan.</p>
          <div v-if="attachments.length" class="attachments">
            <span v-for="(a, i) in attachments" :key="i" class="chip">
              <span>{{ a.name }}</span>
              <button type="button" class="chip-x" @click="removeAttachment(i)" :aria-label="'Remove ' + a.name" :title="'Remove ' + a.name">×</button>
            </span>
          </div>
          <div v-if="notice" class="notice">{{ notice }}</div>
        </div>
        <template v-else>
        <template v-for="(block, bi) in timeline" :key="bi">
        <div v-if="block.type === 'chat' && showChat(block, bi)" class="transcript">
        <div v-if="bi === 0" class="title">
          <svg class="mug" viewBox="0 0 64 64" aria-hidden="true">
            <circle cx="32" cy="32" r="29" fill="none" stroke="currentColor" stroke-width="3.5"/>
            <g transform="translate(32 32) scale(.9) translate(-31 -41)">
              <path d="M12 28h34v11a15 15 0 0 1-15 15h-4a15 15 0 0 1-15-15z" fill="currentColor"/>
              <path d="M46 34h2a6 6 0 0 1 0 12h-3" fill="none" stroke="currentColor" stroke-width="4.4" stroke-linecap="round"/>
            </g>
          </svg>
          <h2>Let's Stu On It.</h2>
        </div>

        <div v-for="(m, i) in block.messages" :key="i" :class="['msg', m.role]">
          <div v-if="m.role === 'assistant'" class="md" v-html="renderMarkdown(m.content)"></div>
          <template v-else>{{ m.content }}</template>
        </div>
        <template v-if="bi === timeline.length - 1">
          <div v-if="showStatus" class="msg assistant" role="status">{{ statusText }}<WaveDots /></div>

          <div v-if="attachments.length" class="attachments">
            <span v-for="(a, i) in attachments" :key="i" class="chip">
              <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
              <span>{{ a.name }}</span>
              <button type="button" class="chip-x" @click="removeAttachment(i)" :aria-label="'Remove ' + a.name" :title="'Remove ' + a.name">×</button>
            </span>
          </div>
          <div v-if="notice" class="notice">{{ notice }}</div>
        </template>
        </div>
        <AgentPanel
          v-else-if="block.type === 'agent'"
          :agent="block.agent"
          :steps="block.steps"
          :active="block.active"
          :class="{ live: block.active }"
        />
        </template>
        </template>

        <p v-if="mode === 'agent' && archived" class="notice">Past conversation. Select the current conversation to send a message.</p>
        <form v-else class="composer" @submit.prevent="send">
          <input ref="fileInput" type="file" multiple hidden accept="text/*,.md,.json,.csv,.yaml,.yml,.log" @change="onFilesPicked" />
          <button type="button" class="attach" @click="openPicker" :disabled="loading" title="Attach a file as context" aria-label="Attach a file as context">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
          </button>
          <input v-model="input" placeholder="Say something…" autofocus />
          <button :disabled="!canSend || !input.trim()">Send</button>
          <button type="button" @click="clear" :disabled="!canClear">{{ mode === 'agent' ? 'New chat' : 'Clear' }}</button>
        </form>
      </div>
      </div>

      <div v-if="showGraphs" class="graphs-column" aria-label="Status graphs">
      <AgentTiming v-if="timing" :timing="timing" />
      <WorkspacePanel v-if="workDir" :workDir="workDir" />
      <StatsPanel
        v-if="showStats"
        :stats="stats"
        :count="statsHistory.length"
        :index="statsIndex"
        @prev="prevStats"
        @next="nextStats"
      />
      </div>
    </div>
  </div>
</template>
