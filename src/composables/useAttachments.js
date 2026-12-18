import { ref } from 'vue';
import { MAX_FILE_BYTES } from '../config.js';

// File attachments: their text is sent to the model as system context.
export function useAttachments() {
  const attachments = ref([]);
  const notice = ref('');
  const fileInput = ref(null);

  function openPicker() {
    fileInput.value.click();
  }

  async function onFilesPicked(e) {
    notice.value = '';
    for (const file of Array.from(e.target.files)) {
      if (file.size > MAX_FILE_BYTES) {
        notice.value = `"${file.name}" is over ${MAX_FILE_BYTES / 1024} KB, so it wasn't attached.`;
        continue;
      }
      try {
        attachments.value.push({ name: file.name, text: await file.text() });
      } catch (err) {
        notice.value = `Couldn't read "${file.name}": ${err.message}`;
      }
    }
    e.target.value = ''; // allow picking the same file again later
  }

  function removeAttachment(i) {
    attachments.value.splice(i, 1);
  }

  function clearAttachments() {
    attachments.value = [];
    notice.value = '';
  }

  // Attachments as system messages, ready to prepend to the chat history.
  function fileContext() {
    return attachments.value.map(a => ({
      role: 'system',
      content: `The user attached a file named "${a.name}". Use it as context:\n\n${a.text}`,
    }));
  }

  return {
    attachments, notice, fileInput,
    openPicker, onFilesPicked, removeAttachment, clearAttachments, fileContext,
  };
}
