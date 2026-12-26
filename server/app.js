import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { WebSocket, WebSocketServer } from 'ws';
import { extractLinks } from '../public/links.js';
import { openDb } from './db.js';
import { fetchPreview } from './preview.js';

export const LIMITS = { fileBytes: 25 * 1024 * 1024, files: 10, content: 4000, name: 32, channel: 40 };
const PAGE_SIZE = 50;
const MAX_PREVIEWS = 3;

// Only these are shown in the browser. Everything else (HTML and SVG included)
// is download-only, so an uploaded file can never run script on this site.
const INLINE_TYPES = /^(image\/(png|jpeg|gif|webp|avif)|video\/(mp4|webm|ogg)|audio\/(mpeg|mp4|ogg|wav|webm|x-wav|x-m4a))$/;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sameOrigin = (req) => {
  const { origin, host } = req.headers;
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
};

const cleanName = (value) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, LIMITS.name) : '';
const cleanUserId = (value) => (typeof value === 'string' && /^[\w-]{8,64}$/.test(value) ? value : null);

export function createApp({ dataDir, preview = fetchPreview }) {
  const uploadDir = path.resolve(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const db = openDb(path.join(dataDir, 'chat.db'));

  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096, verifyClient: ({ req }) => sameOrigin(req) });

  // --- Realtime ---------------------------------------------------------
  const online = new Map(); // socket -> { id, name }

  const broadcast = (event) => {
    const data = JSON.stringify(event);
    for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(data);
  };
  const broadcastPresence = () => {
    const users = new Map([...online.values()].map((u) => [u.id, u]));
    broadcast({ type: 'presence', users: [...users.values()] });
  };

  wss.on('connection', (socket) => {
    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });
    socket.on('error', () => {});
    socket.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      const id = cleanUserId(msg?.userId);
      const name = cleanName(msg?.name);
      if (msg?.type !== 'hello' || !id || !name) return;
      online.set(socket, { id, name });
      broadcastPresence();
    });
    socket.on('close', () => { if (online.delete(socket)) broadcastPresence(); });
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) { socket.terminate(); continue; }
      socket.isAlive = false;
      socket.ping();
    }
  }, 30_000);
  heartbeat.unref();

  // --- HTTP -------------------------------------------------------------
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' https: http: blob:; media-src 'self' blob:; "
        + "object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) throw new HttpError(403, 'ไม่อนุญาต');
    next();
  });
  app.use(express.static(path.join(import.meta.dirname, '../public'), { cacheControl: false }));
  app.use('/api', express.json({ limit: '10kb' }));

  app.param('channelId', (req, res, next, id) => {
    req.channel = /^\d{1,15}$/.test(id) ? db.channel(Number(id)) : undefined;
    next(req.channel ? undefined : new HttpError(404, 'ไม่พบห้องนี้'));
  });

  app.get('/api/channels', (req, res) => res.json({ store: db.storeId, channels: db.channels(), limits: LIMITS }));

  app.post('/api/channels', (req, res) => {
    const raw = typeof req.body?.name === 'string' ? req.body.name : '';
    const name = raw.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{M}\p{N}_-]/gu, '').slice(0, LIMITS.channel);
    if (!name) throw new HttpError(400, 'กรุณาตั้งชื่อห้องด้วยตัวอักษรหรือตัวเลข');
    if (db.channelByName(name)) throw new HttpError(409, 'มีห้องชื่อนี้แล้ว');
    const channel = db.addChannel(name);
    broadcast({ type: 'channel', channel });
    res.status(201).json(channel);
  });

  app.get('/api/channels/:channelId/messages', (req, res) => {
    const before = /^\d{1,15}$/.test(req.query.before) ? Number(req.query.before) : Number.MAX_SAFE_INTEGER;
    const rows = db.messages(req.channel.id, before, PAGE_SIZE + 1);
    const hasMore = rows.length > PAGE_SIZE;
    res.json({ messages: hasMore ? rows.slice(1) : rows, hasMore });
  });

  const upload = multer({
    storage: multer.diskStorage({ destination: uploadDir, filename: (req, file, cb) => cb(null, randomUUID()) }),
    limits: { fileSize: LIMITS.fileBytes, files: LIMITS.files, fieldSize: 64 * 1024 },
  }).array('files');

  app.post('/api/channels/:channelId/messages', upload, async (req, res) => {
    const files = req.files ?? [];
    let message;
    try {
      const author = cleanName(req.body?.author);
      const userId = cleanUserId(req.body?.userId);
      // Browsers send line breaks in form fields as CRLF.
      const content = typeof req.body?.content === 'string' ? req.body.content.replace(/\r\n?/g, '\n').trim() : '';
      if (!author || !userId) throw new HttpError(400, 'กรุณาตั้งชื่อก่อนส่งข้อความ');
      if (!content && files.length === 0) throw new HttpError(400, 'ข้อความว่างเปล่า');
      if (content.length > LIMITS.content) throw new HttpError(400, `ข้อความยาวเกิน ${LIMITS.content} ตัวอักษร`);
      message = db.addMessage({
        channelId: req.channel.id,
        userId,
        author,
        content,
        files: files.map((f) => ({
          id: f.filename,
          // Multipart headers arrive as latin1; restore UTF-8 so Thai names survive.
          name: Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 200) || 'file',
          mime: f.mimetype,
          size: f.size,
        })),
      });
    } catch (err) {
      await Promise.all(files.map((f) => fs.promises.rm(f.path, { force: true })));
      throw err;
    }
    broadcast({ type: 'message', message });
    res.status(201).json(message);
    addPreviews(message);
  });

  async function addPreviews(message) {
    const links = extractLinks(message.content).slice(0, MAX_PREVIEWS);
    if (links.length === 0) return;
    try {
      const embeds = (await Promise.all(links.map((link) => preview(link)))).filter(Boolean);
      if (embeds.length === 0 || closed) return;
      broadcast({ type: 'message', message: db.setEmbeds(message.id, embeds) });
    } catch (err) {
      console.error('Link preview failed:', err);
    }
  }

  // The name in the URL is only cosmetic; the stored one is used.
  app.get('/files/:id/:name', (req, res) => {
    const file = db.attachment(req.params.id);
    if (!file) throw new HttpError(404, 'ไม่พบไฟล์');
    const inline = INLINE_TYPES.test(file.mime) && !('download' in req.query);
    if (!inline) res.attachment(file.name);
    res.set({
      'Content-Type': INLINE_TYPES.test(file.mime) ? file.mime : 'application/octet-stream',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    res.sendFile(file.id, { root: uploadDir, cacheControl: false });
  });

  app.use((req, res) => res.status(404).json({ error: 'ไม่พบหน้านี้' }));

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    let status = err.status ?? 500;
    let message = err.message;
    if (err instanceof multer.MulterError) {
      status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      message = {
        LIMIT_FILE_SIZE: `ไฟล์ใหญ่เกิน ${LIMITS.fileBytes / 1024 / 1024} MB`,
        LIMIT_FILE_COUNT: `ส่งได้ครั้งละไม่เกิน ${LIMITS.files} ไฟล์`,
      }[err.code] ?? 'อัปโหลดไม่สำเร็จ';
    } else if (status >= 500) {
      console.error(err);
      message = 'เซิร์ฟเวอร์มีปัญหา ลองใหม่อีกครั้ง';
    }
    res.status(status).json({ error: message });
  });

  let closed = false;
  const close = () => new Promise((resolve) => {
    closed = true;
    clearInterval(heartbeat);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    server.close(() => { db.close(); resolve(); });
    server.closeAllConnections();
  });

  return { server, close };
}
