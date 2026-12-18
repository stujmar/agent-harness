import { marked } from 'marked';
import DOMPurify from 'dompurify';

// Markdown for assistant replies. Output is sanitised before it reaches the DOM.
export function renderMarkdown(text) {
  return DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }));
}
