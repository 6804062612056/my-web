// Link previews. The server fetches URLs that users type, so every connection
// is limited to public addresses; otherwise a chat message could be used to
// read services on this machine or its network.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 6000;
const MAX_REDIRECTS = 4;

const blocked = new net.BlockList();
for (const [addr, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, bits, 'ipv4');
for (const [addr, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16]]) blocked.addSubnet(addr, bits, 'ipv6');
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return false;
}

// Checked at connect time, on the address actually used, so DNS cannot change in between.
const guardedLookup = (allow) => (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const ok = addresses.filter((a) => allow(a.address));
    if (ok.length === 0) return callback(new Error('address not allowed'));
    if (options.all) callback(null, ok);
    else callback(null, ok[0].address, ok[0].family);
  });
};

function get(url, allow, signal) {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !allow(host)) return reject(new Error('address not allowed'));
    const req = (url.protocol === 'https:' ? https : http).get(
      url,
      {
        signal,
        lookup: guardedLookup(allow),
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; LinkPreviewBot/1.0)', accept: 'text/html,image/*' },
      },
      resolve,
    );
    req.on('error', reject);
  });
}

async function readHead(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_BYTES) break;
  }
  return Buffer.concat(chunks);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeEntities = (s) =>
  s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (all, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? all;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

export function parsePreview(html, pageUrl) {
  const meta = {};
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = {};
    for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4];
    }
    const key = (attrs.property ?? attrs.name)?.toLowerCase();
    if (key && attrs.content && !(key in meta)) meta[key] = attrs.content;
  }
  const clean = (s, max) => {
    const text = decodeEntities(s ?? '').replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const title = clean(meta['og:title'] ?? meta['twitter:title'] ?? html.match(/<title[^>]*>([^<]*)/i)?.[1], 200);
  if (!title) return null;

  let image = null;
  try {
    const raw = meta['og:image'] ?? meta['twitter:image'];
    const parsed = raw && new URL(decodeEntities(raw), pageUrl);
    if (parsed && /^https?:$/.test(parsed.protocol)) image = parsed.href;
  } catch { /* A broken image URL just means no image. */ }

  return {
    type: 'link',
    title,
    description: clean(meta['og:description'] ?? meta['twitter:description'] ?? meta.description, 300),
    site: clean(meta['og:site_name'], 80) || new URL(pageUrl).hostname,
    image,
  };
}

/** Returns an embed for the URL, or null when there is nothing to show. */
export async function fetchPreview(link, { allow = isPublicAddress } = {}) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    let url = new URL(link);
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      if (!/^https?:$/.test(url.protocol)) return null;
      const res = await get(url, allow, signal);
      try {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          url = new URL(res.headers.location, url);
          continue;
        }
        if (res.statusCode !== 200) return null;
        const type = res.headers['content-type'] ?? '';
        if (/^image\/(png|jpeg|gif|webp|avif)\b/i.test(type)) return { type: 'image', url: link, image: url.href };
        if (!/^(text\/html|application\/xhtml\+xml)\b/i.test(type)) return null;
        const body = await readHead(res);
        const charset = type.match(/charset=["']?([\w-]+)/i)?.[1]
          ?? body.toString('latin1', 0, 2048).match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1]
          ?? 'utf-8';
        const preview = parsePreview(new TextDecoder(charset).decode(body), url.href);
        return preview && { ...preview, url: link };
      } finally {
        res.destroy();
      }
    }
  } catch { /* Unreachable, blocked or malformed: the message simply has no preview. */ }
  return null;
}
