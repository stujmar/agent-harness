import { ref, shallowRef, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { chat, getChatHistory, sendAgentMessage, newAgentConversation, logReply } from '../api.js';
import { projectChat } from '../chatHistory.js';
import { subscribe } from '../workspaceEvents.js';

export function useChat({ workDir, fileContext, onClear, hasPanel }) {
  const mode = ref('agent');
  const input = ref('');
  const simpleMessages = ref([]);
  const simpleLoading = ref(false);
  const snapshot = shallowRef(null);
  const selected = ref('');
  const updating = ref(false);
  const historyError = ref('');
  const actionError = ref('');
  const statsHistory = ref([]);
  const statsIndex = ref(-1);
  const stats = computed(() => statsHistory.value[statsIndex.value] ?? null);

  const agentMode = computed(() => mode.value === 'agent');
  const view = computed(() => projectChat(snapshot.value?.turns ?? [], hasPanel));
  const messages = computed(() => agentMode.value ? view.value.messages : simpleMessages.value);
  const archived = computed(() => !!snapshot.value && snapshot.value.id !== snapshot.value.activeId);
  const loading = computed(() => agentMode.value ? view.value.pending : simpleLoading.value);
  const canSend = computed(() => agentMode.value
    ? !!snapshot.value && !historyError.value && !selected.value && !archived.value && !updating.value && !loading.value
    : !loading.value);
  const canStartConversation = computed(() => !!snapshot.value && !historyError.value && !updating.value && !snapshot.value.activePending);
  const canClear = computed(() => agentMode.value
    ? canSend.value && messages.value.length > 0
    : !loading.value && messages.value.length > 0);

  let generation = 0;
  let unsubscribe = () => {};
  let disposed = false;
  function apply(data) {
    const current = snapshot.value;
    if (current?.workDir !== data.workDir || current.id !== data.id || current.revision !== data.revision) {
      snapshot.value = data;
    }
    if (selected.value !== data.id || data.id === data.activeId) selected.value = '';
    workDir.value = data.workDir;
    historyError.value = '';
  }

  async function refresh() {
    if (updating.value) return;
    const request = ++generation;
    try {
      const data = await getChatHistory(workDir.value, selected.value);
      if (!disposed && request === generation) apply(data);
    } catch (error) {
      if (!disposed && request === generation) historyError.value = `Could not load agent history: ${error.message}`;
    }
  }

  watch(workDir, (path) => {
    if (snapshot.value?.workDir === path) return;
    snapshot.value = null;
    selected.value = '';
    actionError.value = '';
    refresh();
  });
  // The journal changes whenever a reply makes progress, so a reply in flight still streams in
  // without polling. Reloads only when the chat journal changes or the stream asks for a full refetch.
  onMounted(() => {
    unsubscribe = subscribe((event) => {
      if (disposed) return;
      if (event.kind === 'resync' || event.chat) refresh();
    });
    refresh();
  });
  onBeforeUnmount(() => {
    disposed = true;
    unsubscribe();
  });

  function selectConversation(id) {
    selected.value = id === snapshot.value?.activeId ? '' : id;
    actionError.value = '';
    refresh();
  }

  async function updateHistory(action, data = {}) {
    const { workDir: path, activeId: id } = snapshot.value;
    generation++;
    updating.value = true;
    actionError.value = '';
    try {
      const result = await action({ ...data, id, workDir: path });
      if (!disposed && workDir.value === path) apply(result);
      return true;
    } catch (error) {
      if (!disposed) actionError.value = error.message;
      return false;
    } finally {
      updating.value = false;
      if (!disposed) refresh();
    }
  }

  async function send() {
    const text = input.value;
    if (!text.trim() || !canSend.value) return;
    if (agentMode.value) {
      const context = fileContext().map((entry) => entry.content).join('\n\n');
      if (await updateHistory(sendAgentMessage, { text, message: context ? `${context}\n\n${text}` : text })
        && input.value === text) input.value = '';
      return;
    }
    simpleMessages.value.push({ role: 'user', content: text });
    input.value = '';
    simpleLoading.value = true;
    try {
      const data = await chat([...fileContext(), ...simpleMessages.value]);
      const content = data.message.content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      const entry = {
        at: new Date().toISOString(),
        model: data.model ?? '',
        promptTokens: data.prompt_eval_count ?? 0,
        replyTokens: data.eval_count ?? 0,
        totalSec: (data.total_duration ?? 0) / 1e9,
        tokensPerSec: data.eval_duration ? (data.eval_count ?? 0) / (data.eval_duration / 1e9) : 0,
      };
      statsHistory.value.push(entry);
      statsIndex.value = statsHistory.value.length - 1;
      logReply(entry);
      simpleMessages.value.push({ role: 'assistant', content });
    } catch (error) {
      simpleMessages.value.push({ role: 'assistant', content: `Error: ${error.message}` });
    } finally {
      simpleLoading.value = false;
    }
  }

  async function clear() {
    if (!canClear.value) return;
    if (agentMode.value) return startConversation();
    simpleMessages.value = [];
    statsHistory.value = [];
    statsIndex.value = -1;
    onClear?.();
  }

  async function startConversation() {
    if (!canStartConversation.value || !await updateHistory(newAgentConversation)) return;
    input.value = '';
    onClear?.();
  }

  function prevStats() {
    if (statsIndex.value > 0) statsIndex.value--;
  }

  function nextStats() {
    if (statsIndex.value < statsHistory.value.length - 1) statsIndex.value++;
  }

  return {
    messages, input, loading, mode, send, clear, updating, canSend, canClear, archived, selectConversation,
    canStartConversation, startConversation,
    history: snapshot, chatError: computed(() => actionError.value || historyError.value),
    statsHistory, statsIndex, stats, prevStats, nextStats,
    status: computed(() => agentMode.value ? view.value.status : 'Thinking…'),
    agentWorking: computed(() => agentMode.value && view.value.agentWorking),
    agentSteps: computed(() => agentMode.value ? view.value.agentSteps : []),
    timing: computed(() => agentMode.value ? view.value.timing : null),
  };
}
