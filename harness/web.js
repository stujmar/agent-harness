// Fetches a web page and reduces it to plain text for a small local model.

const MAX_BYTES = 1_500_000;   // stop reading a response after this much
const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; local-agent-harness/0.1)';

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&deg;': '°' };

export function htmlToText(html) {
  return html
    // Page chrome (menus, site headers and footers, sidebars) is dropped entirely: on finance
    // sites it is most of the text and pushes the actual figures past the length cap.
    .replace(/<(script|style|noscript|svg|head|template|nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?(p|div|br|li|ul|ol|tr|table|section|article|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|nbsp|deg|#39);/g, (m) => ENTITIES[m])
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&middot;/g, '·')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

// Keep the model from being pointed at this machine or the local network.
function assertPublicHttpUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('only http(s) URLs are allowed');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const privateV4 = /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
      privateV4.test(host) || host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
    throw new Error('local and private addresses are not allowed');
  }
  return url;
}

// Returns the page's text, truncated to maxChars.
// The default cap is small on purpose: a local model's context window is limited
// (Ollama defaults to 4096 tokens and silently drops the overflow).
export async function fetchPageText(rawUrl, maxChars = 5000) {
  const url = assertPublicHttpUrl(rawUrl);
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5', 'Accept-Language': 'en-US,en;q=0.9' },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  const body = Buffer.concat(chunks).toString('utf8');

  const type = res.headers.get('content-type') ?? '';
  const text = /html/i.test(type) || /^\s*<(!doctype|html)/i.test(body) ? htmlToText(body) : body.trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[truncated: page has ${text.length} characters]`;
}
