import { avatar, el, formatDay, formatSize, messageNode } from './render.js';

const $ = (id) => document.getElementById(id);
const scroller = $('scroller');
const input = $('input');
const GROUP_MS = 5 * 60 * 1000;

const state = {
  // crypto.randomUUID is missing on plain-HTTP LAN addresses, getRandomValues is not.
  me: { id: localStorage.userId ??= [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''), name: localStorage.name ?? '' },
  channels: [],
  current: null,
  unread: new Set(),
  messages: new Map(), // id -> message, current channel only
  hasMore: false,
  loading: false,
  files: [], // { file, url }
  limits: { fileBytes: Infinity, files: Infinity, content: Infinity },
  sending: false,
};
const drafts = new Map(); // channel id -> text

async function api(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'โหลดข้อมูลไม่สำเร็จ');
  return data;
}

function showError(text) {
  $('error').textContent = text ?? '';
  $('error').hidden = !text;
}

// --- Messages -------------------------------------------------------------
const nodes = new Map(); // key -> { source, node }
let stick = true;

const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; stick = true; $('jump').hidden = true; };

function cached(key, source, build) {
  const hit = nodes.get(key);
  if (hit?.source === source) return hit.node;
  const node = build();
  nodes.set(key, { source, node });
  return node;
}

function renderMessages() {
  const wanted = [];
  let previous;
  for (const message of [...state.messages.values()].sort((a, b) => a.id - b.id)) {
    const newDay = !previous || new Date(previous.createdAt).toDateString() !== new Date(message.createdAt).toDateString();
    if (newDay) {
      const day = formatDay(message.createdAt);
      wanted.push(cached(`day ${day}`, day, () => el('li', { className: 'day' }, day)));
    }
    const compact = !newDay && previous.userId === message.userId && previous.author === message.author
      && message.createdAt - previous.createdAt < GROUP_MS;
    wanted.push(cached(`${message.id} ${compact}`, message, () => messageNode(message, { compact, onImage: openViewer })));
    previous = message;
  }
  // Touch only what changed, so a playing video is never restarted.
  const list = $('messages');
  const keep = new Set(wanted);
  for (const child of [...list.children]) if (!keep.has(child)) child.remove();
  wanted.forEach((node, i) => { if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null); });

  $('intro').hidden = state.hasMore || state.loading;
  if (stick) toBottom();
}

async function loadMessages({ older = false } = {}) {
  const channel = state.current;
  if (older && (state.loading || !state.hasMore)) return;
  state.loading = true;
  try {
    const before = older ? `?before=${Math.min(...state.messages.keys())}` : '';
    const { messages, hasMore } = await api(`/api/channels/${channel.id}/messages${before}`);
    if (state.current !== channel) return;
    if (!older) {
      // After a long disconnect the newest page may not reach what is on screen; drop the old part instead of hiding a gap.
      if (messages.length && hasMore && !state.messages.has(messages[0].id)) {
        for (const id of state.messages.keys()) if (id < messages[0].id) state.messages.delete(id);
      }
      if (!state.messages.size || !messages.length || Math.min(...state.messages.keys()) >= messages[0].id) state.hasMore = hasMore;
    } else {
      state.hasMore = hasMore;
    }
    for (const message of messages) state.messages.set(message.id, message);
    state.loading = false;
    const height = scroller.scrollHeight;
    const top = scroller.scrollTop;
    renderMessages();
    if (older) scroller.scrollTop = top + scroller.scrollHeight - height;
    showError();
  } catch (err) {
    if (state.current === channel) showError(err.message);
  } finally {
    if (state.current === channel) state.loading = false;
  }
}

function receive(message) {
  if (message.channelId !== state.current?.id) {
    state.unread.add(message.channelId);
    renderChannels();
    return;
  }
  const isNew = !state.messages.has(message.id);
  // A late preview for a message that has not been scrolled to yet would leave a gap.
  if (isNew && state.hasMore && message.id < Math.min(...state.messages.keys())) return;
  state.messages.set(message.id, message);
  renderMessages();
  if (isNew && !stick) $('jump').hidden = false;
}

scroller.addEventListener('scroll', () => {
  stick = atBottom();
  if (stick) $('jump').hidden = true;
  if (scroller.scrollTop < 200) loadMessages({ older: true });
}, { passive: true });
// Images and previews grow the list after it is drawn.
const observer = new ResizeObserver(() => { if (stick) toBottom(); });
observer.observe($('scroll-inner'));
observer.observe(scroller);
$('jump').onclick = toBottom;

// --- Channels -------------------------------------------------------------
function renderChannels() {
  $('channels').replaceChildren(...state.channels.map((channel) => {
    const active = channel.id === state.current?.id;
    const button = el('button', {
      type: 'button',
      className: state.unread.has(channel.id) ? 'unread' : '',
      onclick: () => { selectChannel(channel); closeMenu(); },
    }, el('span', { ariaHidden: 'true' }, '#'), el('span', { className: 'channel-name' }, channel.name));
    if (active) button.setAttribute('aria-current', 'page');
    return el('li', {}, button);
  }));
}

function addChannel(channel) {
  if (!state.channels.some((c) => c.id === channel.id)) state.channels.push(channel);
  renderChannels();
}

function selectChannel(channel) {
  if (channel.id === state.current?.id) return;
  if (state.current) drafts.set(state.current.id, input.value);
  state.current = channel;
  state.unread.delete(channel.id);
  state.messages.clear();
  nodes.clear();
  state.hasMore = false;
  state.loading = true;
  stick = true;
  localStorage.channel = channel.id;
  $('channel-title').textContent = `# ${channel.name}`;
  document.title = `#${channel.name} · คุยกัน`;
  $('intro').replaceChildren(el('strong', {}, `# ${channel.name}`), 'นี่คือจุดเริ่มต้นของห้องนี้ พิมพ์ข้อความแรก หรือกด + เพื่อแนบรูปและไฟล์');
  input.placeholder = `ส่งข้อความใน #${channel.name}`;
  input.value = drafts.get(channel.id) ?? '';
  resizeInput();
  renderChannels();
  renderMessages();
  loadMessages();
}

$('add-channel').onclick = () => {
  $('channel-input').value = '';
  $('channel-error').hidden = true;
  $('channel-dialog').showModal();
};
$('channel-cancel').onclick = () => $('channel-dialog').close();
$('channel-dialog').querySelector('form').onsubmit = async (event) => {
  event.preventDefault();
  try {
    const channel = await api('/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: $('channel-input').value }),
    });
    addChannel(channel);
    selectChannel(channel);
    $('channel-dialog').close();
    closeMenu();
  } catch (err) {
    $('channel-error').textContent = err.message;
    $('channel-error').hidden = false;
  }
};

function setMenu(open) {
  document.body.classList.toggle('menu-open', open);
  $('menu').setAttribute('aria-expanded', open);
}
const closeMenu = () => setMenu(false);
$('menu').onclick = () => setMenu(true);
$('scrim').onclick = closeMenu;
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMenu(); });

// --- Name -----------------------------------------------------------------
function renderMe() {
  $('me').replaceChildren(...(state.me.name
    ? [avatar(state.me), el('span', { className: 'person-name' }, state.me.name, el('small', {}, 'กดเพื่อเปลี่ยนชื่อ'))]
    : ['ตั้งชื่อของคุณ']));
}
function askName() {
  $('name-input').value = state.me.name;
  $('name-dialog').showModal();
}
$('me').onclick = askName;
$('name-dialog').querySelector('form').onsubmit = (event) => {
  const name = $('name-input').value.replace(/\s+/g, ' ').trim();
  if (!name) return event.preventDefault();
  state.me.name = localStorage.name = name;
  renderMe();
  sayHello();
  setTimeout(() => input.focus());
};

// --- Composer -------------------------------------------------------------
function resizeInput() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
}
input.addEventListener('input', resizeInput);

function renderFiles() {
  $('pending').hidden = state.files.length === 0;
  $('pending').replaceChildren(...state.files.map((item) => el('li', {},
    item.url ? el('img', { src: item.url, alt: '' }) : null,
    el('span', { className: 'file-info' },
      el('span', { className: 'file-name' }, item.file.name),
      el('span', { className: 'file-size' }, formatSize(item.file.size))),
    el('button', {
      type: 'button',
      className: 'icon-button',
      ariaLabel: `เอา ${item.file.name} ออก`,
      onclick: () => {
        URL.revokeObjectURL(item.url);
        state.files = state.files.filter((f) => f !== item);
        renderFiles();
      },
    }, '✕'))));
}

function addFiles(files) {
  showError();
  for (const file of files) {
    if (file.size > state.limits.fileBytes) {
      showError(`${file.name} ใหญ่เกิน ${state.limits.fileBytes / 1024 / 1024} MB`);
    } else if (state.files.length >= state.limits.files) {
      showError(`ส่งได้ครั้งละไม่เกิน ${state.limits.files} ไฟล์`);
      break;
    } else {
      state.files.push({ file, url: file.type.startsWith('image/') ? URL.createObjectURL(file) : '' });
    }
  }
  renderFiles();
  input.focus();
}

$('attach').onclick = () => $('file-input').click();
$('file-input').onchange = (event) => { addFiles(event.target.files); event.target.value = ''; };
input.addEventListener('paste', (event) => {
  // Office apps put a picture next to copied text; prefer the text then.
  if (!event.clipboardData.files.length || event.clipboardData.types.includes('text/plain')) return;
  event.preventDefault();
  addFiles(event.clipboardData.files);
});

let dragDepth = 0;
const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (event) => { if (hasFiles(event)) { dragDepth++; $('drop').hidden = false; } });
addEventListener('dragleave', (event) => { if (hasFiles(event) && --dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
addEventListener('dragover', (event) => { if (hasFiles(event)) event.preventDefault(); });
addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  addFiles(event.dataTransfer.files);
});

// XMLHttpRequest because fetch cannot report upload progress.
function postMessage(channelId, content, files) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('userId', state.me.id);
    form.append('author', state.me.name);
    form.append('content', content);
    for (const { file } of files) form.append('files', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/channels/${channelId}/messages`);
    xhr.responseType = 'json';
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) $('progress').value = event.loaded / event.total; };
    xhr.onload = () => (xhr.status === 201 ? resolve(xhr.response) : reject(new Error(xhr.response?.error ?? 'ส่งไม่สำเร็จ ลองใหม่อีกครั้ง')));
    xhr.onerror = () => reject(new Error('ส่งไม่สำเร็จ เชื่อมต่อเซิร์ฟเวอร์ไม่ได้'));
    xhr.send(form);
  });
}

$('composer').onsubmit = async (event) => {
  event.preventDefault();
  if (state.sending || !state.current) return;
  if (!state.me.name) return askName();
  const channel = state.current;
  const content = input.value.trim();
  const files = state.files;
  if (!content && !files.length) return;
  if (content.length > state.limits.content) return showError(`ข้อความยาวเกิน ${state.limits.content} ตัวอักษร`);

  state.sending = true;
  $('send').disabled = true;
  showError();
  input.value = '';
  state.files = [];
  resizeInput();
  renderFiles();
  $('progress').value = 0;
  $('progress').hidden = files.length === 0;
  try {
    const message = await postMessage(channel.id, content, files);
    files.forEach((f) => URL.revokeObjectURL(f.url));
    if (state.current === channel) {
      stick = true;
      // The live update may already have delivered a newer copy with previews.
      if (!state.messages.has(message.id)) receive(message);
      toBottom();
    }
  } catch (err) {
    // Give back what was typed, ahead of anything typed meanwhile.
    const restore = (text) => [content, text].filter(Boolean).join('\n');
    if (state.current === channel) input.value = restore(input.value);
    else drafts.set(channel.id, restore(drafts.get(channel.id)));
    state.files = [...files, ...state.files];
    resizeInput();
    renderFiles();
    showError(err.message);
  } finally {
    state.sending = false;
    $('send').disabled = false;
    $('progress').hidden = true;
  }
};
const touch = matchMedia('(pointer: coarse)');
input.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || touch.matches) return;
  event.preventDefault();
  $('composer').requestSubmit();
});

// --- Image viewer ---------------------------------------------------------
const viewer = $('viewer');
function openViewer(src, alt) {
  Object.assign(viewer.querySelector('img'), { src, alt });
  viewer.querySelector('a').href = src;
  viewer.showModal();
}
viewer.onclick = (event) => { if (event.target === viewer || event.target.tagName === 'BUTTON') viewer.close(); };

// --- Connection -----------------------------------------------------------
let socket;
let retryMs = 500;

function sayHello() {
  if (socket?.readyState === WebSocket.OPEN && state.me.name) {
    socket.send(JSON.stringify({ type: 'hello', userId: state.me.id, name: state.me.name }));
  }
}

function connect() {
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  socket.onopen = async () => {
    retryMs = 500;
    $('offline').hidden = true;
    sayHello();
    // Runs on every connect, so anything sent while offline is picked up.
    try {
      const { store, channels, limits } = await api('/api/channels');
      if (state.store && state.store !== store) return location.reload();
      state.store = store;
      state.limits = limits;
      state.channels = channels;
      renderChannels();
      if (state.current) loadMessages();
      else selectChannel(channels.find((c) => c.id === Number(localStorage.channel)) ?? channels[0]);
    } catch (err) {
      showError(err.message);
    }
  };
  socket.onmessage = ({ data }) => {
    const event = JSON.parse(data);
    if (event.type === 'message') receive(event.message);
    else if (event.type === 'channel') addChannel(event.channel);
    else if (event.type === 'presence') {
      $('online-count').textContent = `ออนไลน์ ${event.users.length} คน`;
      $('member-list').replaceChildren(...event.users.map((user) =>
        el('li', {}, avatar(user), el('span', { className: 'person-name' }, user.name))));
    }
  };
  socket.onclose = () => {
    $('offline').hidden = false;
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 10_000);
  };
}

renderMe();
connect();
if (!state.me.name) askName();
