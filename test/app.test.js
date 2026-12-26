import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';
import { extractLinks } from '../public/links.js';
import { createApp, LIMITS } from '../server/app.js';
import { fetchPreview, isPublicAddress, parsePreview } from '../server/preview.js';

let app, base, dataDir;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-test-'));
  app = createApp({ dataDir, preview: async (url) => ({ type: 'link', url, title: 'ตัวอย่าง', description: '', site: 'x', image: null }) });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => {
  await app.close();
  fs.rmSync(dataDir, { recursive: true });
});

const send = (fields, files = [], channel = 1, headers = {}) => {
  const form = new FormData();
  for (const [k, v] of Object.entries({ userId: 'user-0001', author: 'กาย', ...fields })) form.append(k, v);
  for (const f of files) form.append('files', f);
  return fetch(`${base}/api/channels/${channel}/messages`, { method: 'POST', body: form, headers });
};
const uploads = () => fs.readdirSync(path.join(dataDir, 'uploads')).length;

test('message reaches other clients, then again with its link preview', async () => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
  await new Promise((resolve) => ws.once('open', resolve));
  const events = [];
  const done = new Promise((resolve) => ws.on('message', (d) => { if (events.push(JSON.parse(d)) === 2) resolve(); }));
  assert.equal((await send({ content: 'ดู https://example.com' })).status, 201);
  await done;
  ws.close();
  assert.equal(events[0].message.content, 'ดู https://example.com');
  assert.deepEqual(events.map((e) => e.message.embeds.length), [0, 1]);
});

test('Thai file names and bytes survive a round trip', async () => {
  const message = await (await send({}, [new File(['สวัสดี'], 'รายงาน.txt', { type: 'text/plain' })])).json();
  const [file] = message.attachments;
  assert.equal(file.name, 'รายงาน.txt');
  const res = await fetch(`${base}/files/${file.id}/x`);
  assert.match(res.headers.get('content-disposition'), /^attachment/);
  assert.equal(await res.text(), 'สวัสดี');
});

test('images display inline, but HTML and SVG are download-only', async () => {
  for (const [type, inline] of [['image/png', true], ['text/html', false], ['image/svg+xml', false]]) {
    const { attachments: [file] } = await (await send({}, [new File(['<script>1</script>'], 'a', { type })])).json();
    const res = await fetch(`${base}/files/${file.id}/a`);
    assert.equal(res.headers.get('content-type'), inline ? type : 'application/octet-stream');
    assert.equal(res.headers.get('content-disposition') === null, inline);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
});

test('rejected messages leave no files behind', async () => {
  const count = uploads();
  const small = new File(['x'], 'x.txt');
  assert.equal((await send({ content: '  ' })).status, 400);
  assert.equal((await send({ author: '' }, [small])).status, 400);
  assert.equal((await send({ content: 'x'.repeat(LIMITS.content + 1) }, [small])).status, 400);
  assert.equal((await send({}, [new File([new Uint8Array(LIMITS.fileBytes + 1)], 'big')])).status, 413);
  assert.equal((await send({ content: 'hi' }, [small], 999)).status, 404);
  assert.equal((await send({ content: 'hi' }, [small], 1, { origin: 'https://evil.example' })).status, 403);
  assert.equal(uploads(), count);
});

test('line breaks from browser forms are stored as plain newlines', async () => {
  const message = await (await send({ content: 'a\r\nb' })).json();
  assert.equal(message.content, 'a\nb');
});

test('history pages backwards without gaps', async () => {
  for (let i = 0; i < 55; i++) await send({ content: `m${i}` }, [], 2);
  const get = async (q = '') => (await fetch(`${base}/api/channels/2/messages${q}`)).json();
  const newest = await get();
  const older = await get(`?before=${newest.messages[0].id}`);
  assert.deepEqual([newest.hasMore, older.hasMore], [true, false]);
  assert.deepEqual([...older.messages, ...newest.messages].map((m) => m.content), Array.from({ length: 55 }, (_, i) => `m${i}`));
});

test('channels: names are cleaned and unique', async () => {
  const create = (name) => fetch(`${base}/api/channels`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }),
  });
  assert.equal((await (await create(' คุย เล่น! ')).json()).name, 'คุย-เล่น');
  assert.equal((await create('คุย เล่น')).status, 409);
  assert.equal((await create('!!!')).status, 400);
});

test('extractLinks drops trailing punctuation and keeps balanced brackets', () => {
  assert.deepEqual(
    extractLinks('(https://a.com/x). https://en.wikipedia.org/wiki/A_(b) javascript:alert(1) https://a.com/x'),
    ['https://a.com/x', 'https://en.wikipedia.org/wiki/A_(b)'],
  );
});

test('only public addresses may be previewed', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '64:ff9b::7f00:1', '2002:7f00:1::']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
});

test('fetchPreview reads a page through a redirect, and refuses private hosts', async () => {
  let hits = 0;
  const site = http.createServer((req, res) => {
    hits++;
    if (req.url === '/go') return res.writeHead(302, { location: '/page' }).end();
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<title>x</title><meta property="og:title" content="แมว &amp; หมา"><meta content="/a.png" property="og:image">');
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  const { port } = site.address();
  try {
    for (const host of ['127.0.0.1', 'localhost', '2130706433']) assert.equal(await fetchPreview(`http://${host}:${port}/page`), null);
    assert.equal(hits, 0);
    const preview = await fetchPreview(`http://localhost:${port}/go`, { allow: () => true });
    assert.equal(preview.title, 'แมว & หมา');
    assert.equal(preview.image, `http://localhost:${port}/a.png`);
  } finally {
    site.close();
  }
  assert.equal(parsePreview('<p>no title</p>', 'https://a.com'), null);
});
