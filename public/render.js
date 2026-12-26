// Builds message DOM. User text only ever goes in through text nodes, never innerHTML.
import { splitLinks } from './links.js';

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c != null));
  return node;
}

const COLORS = ['#e8795a', '#d99a2b', '#5fa85c', '#2f9e95', '#4a8fd6', '#8b7be0', '#c86bb0', '#d9607a'];
export function colorFor(id) {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return COLORS[Math.abs(hash) % COLORS.length];
}

const graphemes = new Intl.Segmenter('th', { granularity: 'grapheme' });
export function avatar(user) {
  const first = graphemes.segment(user.name)[Symbol.iterator]().next().value.segment.toUpperCase();
  const node = el('span', { className: 'avatar', ariaHidden: 'true' }, first);
  node.style.background = colorFor(user.id);
  return node;
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

const timeFormat = new Intl.DateTimeFormat('th-TH', { hour: '2-digit', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat('th-TH', { dateStyle: 'long' });
const fullFormat = new Intl.DateTimeFormat('th-TH', { dateStyle: 'full', timeStyle: 'short' });
export const formatDay = (ms) => dayFormat.format(ms);

const outLink = (href, ...children) => el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, ...children);

function inline(text) {
  return splitLinks(text).flatMap((part) => {
    if (part.link) return [outLink(part.link, part.link)];
    const nodes = [];
    let pos = 0;
    for (const m of part.text.matchAll(/`([^`\n]+)`|\*\*(.+?)\*\*|~~(.+?)~~|\*([^*\s](?:[^*\n]*[^*\s])?)\*/g)) {
      nodes.push(part.text.slice(pos, m.index));
      if (m[1]) nodes.push(el('code', {}, m[1]));
      else if (m[2]) nodes.push(el('strong', {}, m[2]));
      else if (m[3]) nodes.push(el('s', {}, m[3]));
      else nodes.push(el('em', {}, m[4]));
      pos = m.index + m[0].length;
    }
    nodes.push(part.text.slice(pos));
    return nodes;
  });
}

function body(content) {
  const node = el('div', { className: 'text' });
  content.split(/```(?:\w*\n)?([\s\S]+?)```/).forEach((chunk, i) => {
    if (i % 2) node.append(el('pre', {}, el('code', {}, chunk.replace(/\n$/, ''))));
    else if (chunk) node.append(...inline(chunk));
  });
  return node;
}

function imageButton(src, alt, onImage) {
  const img = el('img', { src, alt, referrerPolicy: 'no-referrer' });
  const button = el('button', { type: 'button', className: 'image', title: 'ดูรูปขนาดเต็ม', onclick: () => onImage(src, alt) }, img);
  img.onerror = () => button.remove();
  return button;
}

function attachment(file, onImage) {
  const src = `/files/${file.id}/${encodeURIComponent(file.name)}`;
  if (/^image\/(png|jpeg|gif|webp|avif)$/.test(file.mime)) return imageButton(src, file.name, onImage);
  if (/^video\/(mp4|webm|ogg)$/.test(file.mime)) return el('video', { src, controls: true, preload: 'metadata' });
  const card = el('a', { className: 'file', href: `${src}?download`, download: file.name },
    el('span', { className: 'file-ext', ariaHidden: 'true' }, (file.name.match(/\.(\w{1,4})$/)?.[1] ?? 'ไฟล์').toUpperCase()),
    el('span', { className: 'file-info' },
      el('span', { className: 'file-name' }, file.name),
      el('span', { className: 'file-size' }, `${formatSize(file.size)} · ดาวน์โหลด`)));
  if (!/^audio\/(mpeg|mp4|ogg|wav|webm|x-wav|x-m4a)$/.test(file.mime)) return card;
  return el('div', { className: 'audio' }, card, el('audio', { src, controls: true, preload: 'metadata' }));
}

function embed(data, onImage) {
  if (data.type === 'image') return imageButton(data.image, data.url, onImage);
  const image = data.image && el('img', { src: data.image, alt: '', referrerPolicy: 'no-referrer' });
  if (image) image.onerror = () => image.remove();
  return el('div', { className: 'embed' },
    el('span', { className: 'embed-site' }, data.site),
    outLink(data.url, data.title),
    data.description ? el('p', {}, data.description) : null,
    image);
}

export function messageNode(message, { compact, onImage }) {
  const time = el('time', {
    dateTime: new Date(message.createdAt).toISOString(),
    title: fullFormat.format(message.createdAt),
  }, timeFormat.format(message.createdAt));
  const main = el('div', { className: 'message-main' });
  if (!compact) {
    const name = el('span', { className: 'author' }, message.author);
    name.style.color = colorFor(message.userId);
    main.append(el('div', { className: 'message-head' }, name, time));
  }
  if (message.content) main.append(body(message.content));
  if (message.attachments.length) {
    main.append(el('div', { className: 'attachments' }, ...message.attachments.map((f) => attachment(f, onImage))));
  }
  main.append(...message.embeds.map((e) => embed(e, onImage)));
  return el('li', { className: compact ? 'message compact' : 'message' },
    compact ? time : avatar({ id: message.userId, name: message.author }), main);
}
