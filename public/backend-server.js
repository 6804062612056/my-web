// Talks to server/ over HTTP, with live events over a WebSocket.
async function api(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'โหลดข้อมูลไม่สำเร็จ');
  return data;
}

const withUrls = (message) => ({
  ...message,
  attachments: message.attachments.map((file) => {
    const url = `files/${file.id}/${encodeURIComponent(file.name)}`;
    return { ...file, url, downloadUrl: `${url}?download` };
  }),
});

let socket;
let me;

export function setMe(user) {
  me = user;
  if (socket?.readyState === WebSocket.OPEN && me.name) {
    socket.send(JSON.stringify({ type: 'hello', userId: me.id, name: me.name }));
  }
}

/** Calls onConnect after every (re)connect, so missed changes can be loaded. */
export function connect({ onConnect, onDisconnect, onEvent }) {
  let retryMs = 500;
  const open = () => {
    const url = new URL('ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(url);
    socket.onopen = () => {
      retryMs = 500;
      setMe(me);
      onConnect();
    };
    socket.onmessage = ({ data }) => {
      const event = JSON.parse(data);
      onEvent(event.type === 'message' ? { ...event, message: withUrls(event.message) } : event);
    };
    socket.onclose = () => {
      onDisconnect();
      setTimeout(open, retryMs);
      retryMs = Math.min(retryMs * 2, 10_000);
    };
  };
  open();
}

export const loadChannels = () => api('api/channels');

export const createChannel = (name) => api('api/channels', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name }),
});

export async function loadMessages(channelId, before) {
  const page = await api(`api/channels/${channelId}/messages${before ? `?before=${before}` : ''}`);
  return { ...page, messages: page.messages.map(withUrls) };
}

// XMLHttpRequest because fetch cannot report upload progress.
export function sendMessage(channelId, content, files, onProgress) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('userId', me.id);
    form.append('author', me.name);
    form.append('content', content);
    for (const file of files) form.append('files', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `api/channels/${channelId}/messages`);
    xhr.responseType = 'json';
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(event.loaded / event.total); };
    xhr.onload = () => (xhr.status === 201
      ? resolve(withUrls(xhr.response))
      : reject(new Error(xhr.response?.error ?? 'ส่งไม่สำเร็จ ลองใหม่อีกครั้ง')));
    xhr.onerror = () => reject(new Error('ส่งไม่สำเร็จ เชื่อมต่อเซิร์ฟเวอร์ไม่ได้'));
    xhr.send(form);
  });
}
