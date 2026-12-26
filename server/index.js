import os from 'node:os';
import path from 'node:path';
import { createApp } from './app.js';

const lan = process.argv.includes('--lan');
const port = Number(process.env.PORT) || 3000;
// There is no login, so by default only this computer can connect.
const host = process.env.HOST || (lan ? '0.0.0.0' : '127.0.0.1');
const dataDir = process.env.DATA_DIR || path.join(import.meta.dirname, '../data');

const { server, close } = createApp({ dataDir });

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `พอร์ต ${port} ถูกใช้อยู่ ลองตั้ง PORT เป็นเลขอื่น` : err);
  process.exit(1);
});
server.listen(port, host, () => {
  console.log(`เปิดเว็บได้ที่ http://localhost:${port}`);
  if (!lan) return;
  for (const { family, internal, address } of Object.values(os.networkInterfaces()).flat()) {
    if (family === 'IPv4' && !internal) console.log(`เครื่องอื่นใน Wi-Fi เดียวกัน: http://${address}:${port}`);
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => close().then(() => process.exit(0)));
