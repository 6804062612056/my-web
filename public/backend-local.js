// Runs without a server: messages and files live in this browser's IndexedDB,
// and tabs of the same browser stay in sync. Nobody else sees them.
// Same exports as backend-server.js.
import { extractLinks } from './links.js';

const DEFAULT_CHANNELS = ['ทั่วไป', 'รูปภาพ', 'ลิงก์น่าสนใจ'];
const PAGE_SIZE = 50;
const LIMITS = { fileBytes: 25 * 1024 * 1024, files: 10, content: 4000 };

const tabs = new BroadcastChannel('my-web-chat');
let me;

const result = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

let opening;
function database() {
  opening ??= (() => {
    const request = indexedDB.open('my-web-chat', 1);
    request.onupgradeneeded = () => {
      const channels = request.result.createObjectStore('channels', { keyPath: 'id', autoIncrement: true });
      channels.createIndex('name', 'name', { unique: true });
      for (const name of DEFAULT_CHANNELS) channels.add({ name });
      const messages = request.result.createObjectStore('messages', { keyPath: 'id', autoIncrement: true });
      messages.createIndex('channelId', 'channelId');
    };
    return result(request).catch(() => {
      opening = undefined;
      throw new Error('เบราว์เซอร์นี้ไม่ให้เก็บข้อมูล ลองออกจากโหมดไม่ระบุตัวตน');
    });
  })();
  return opening;
}
const store = async (name, mode = 'readonly') => (await database()).transaction(name, mode).objectStore(name);

/** Runs one write and waits until it is really saved. */
async function add(name, value) {
  const target = await store(name, 'readwrite');
  const { transaction } = target;
  const request = target.add(value);
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
  return { ...value, id: request.result };
}

// One object URL per file for the life of the page.
const urls = new Map();
function withUrls(message) {
  return {
    ...message,
    attachments: message.attachments.map(({ blob, ...file }, i) => {
      const key = `${message.id}/${i}`;
      if (!urls.has(key)) urls.set(key, URL.createObjectURL(blob));
      return { ...file, url: urls.get(key), downloadUrl: urls.get(key) };
    }),
  };
}

// Reading other sites needs a server, so only direct image links get a preview.
const imageEmbeds = (content) => extractLinks(content)
  .filter((link) => /\.(png|jpe?g|gif|webp|avif)$/i.test(new URL(link).pathname))
  .slice(0, 3)
  .map((url) => ({ type: 'image', url, image: url }));

export function setMe(user) { me = user; }

export function connect({ onConnect, onEvent }) {
  tabs.onmessage = async ({ data }) => {
    if (data.channel) return onEvent({ type: 'channel', channel: data.channel });
    const message = await result((await store('messages')).get(data.messageId));
    if (message) onEvent({ type: 'message', message: withUrls(message) });
  };
  onConnect();
}

export const loadChannels = async () => ({ limits: LIMITS, channels: await result((await store('channels')).getAll()) });

export async function createChannel(raw) {
  const name = raw.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{M}\p{N}_-]/gu, '');
  if (!name) throw new Error('กรุณาตั้งชื่อห้องด้วยตัวอักษรหรือตัวเลข');
  let channel;
  try {
    channel = await add('channels', { name });
  } catch (err) {
    throw err?.name === 'ConstraintError' ? new Error('มีห้องชื่อนี้แล้ว') : new Error('สร้างห้องไม่สำเร็จ');
  }
  tabs.postMessage({ channel });
  return channel;
}

export async function loadMessages(channelId, before = Infinity) {
  const messages = await store('messages');
  const ids = (await result(messages.index('channelId').getAllKeys(channelId))).filter((id) => id < before);
  const page = await Promise.all(ids.slice(-PAGE_SIZE).map((id) => result(messages.get(id))));
  return { messages: page.map(withUrls), hasMore: ids.length > PAGE_SIZE };
}

export async function sendMessage(channelId, content, files) {
  // Ask the browser not to clear this data when space runs low.
  navigator.storage?.persist?.();
  let message;
  try {
    message = await add('messages', {
      channelId,
      userId: me.id,
      author: me.name,
      content,
      createdAt: Date.now(),
      embeds: imageEmbeds(content),
      attachments: files.map((file) => ({ name: file.name, mime: file.type, size: file.size, blob: file })),
    });
  } catch (err) {
    throw new Error(err?.name === 'QuotaExceededError' ? 'พื้นที่เก็บข้อมูลของเบราว์เซอร์เต็มแล้ว' : 'บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง');
  }
  tabs.postMessage({ messageId: message.id });
  return withUrls(message);
}
