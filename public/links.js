// Shared by the server (link previews) and the browser (clickable links).
const URL_PATTERN = /https?:\/\/[^\s<>"]+/gi;
const PAIRS = { ')': '(', ']': '[', '}': '{' };

function trimEnd(url) {
  for (;;) {
    const last = url.at(-1);
    const open = PAIRS[last];
    const unbalanced = open && url.split(last).length > url.split(open).length;
    if (!/[.,!?;:'*]/.test(last) && !unbalanced) return url;
    url = url.slice(0, -1);
  }
}

/** Splits text into { text } and { link } parts, in order. */
export function splitLinks(text) {
  const parts = [];
  let pos = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const link = trimEnd(match[0]);
    if (!URL.canParse(link)) continue;
    if (match.index > pos) parts.push({ text: text.slice(pos, match.index) });
    parts.push({ link });
    pos = match.index + link.length;
  }
  if (pos < text.length) parts.push({ text: text.slice(pos) });
  return parts;
}

export const extractLinks = (text) => [...new Set(splitLinks(text).flatMap((p) => p.link ?? []))];
