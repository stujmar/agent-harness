// One shared connection to the harness's /api/events stream. Listeners receive:
//   { kind: 'changed', paths, plan, chat, workDir }  for a batch of changed working-folder paths
//   { kind: 'resync' }  when the folder switches, the server asks for a full refetch, or the stream
//                        reconnects after a drop (events may have been missed while it was down)
// EventSource reconnects by itself; the connection closes once no listener is left.
const listeners = new Set();
let source = null;
let droppedSinceOpen = false;

function notify(event) {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch (error) {
      console.error(error);
    }
  }
}

function connect() {
  if (source || typeof EventSource === 'undefined') return;
  source = new EventSource('/api/events');
  source.addEventListener('changed', (event) => {
    const batch = JSON.parse(event.data);
    notify(batch.all ? { kind: 'resync' } : { kind: 'changed', ...batch });
  });
  source.addEventListener('folder', () => notify({ kind: 'resync' }));
  source.onopen = () => {
    if (!droppedSinceOpen) return;
    droppedSinceOpen = false;
    notify({ kind: 'resync' });
  };
  source.onerror = () => {
    droppedSinceOpen = true;
  };
}

export function subscribe(listener) {
  listeners.add(listener);
  connect();
  return () => {
    listeners.delete(listener);
    if (listeners.size || !source) return;
    source.close();
    source = null;
    droppedSinceOpen = false;
  };
}
