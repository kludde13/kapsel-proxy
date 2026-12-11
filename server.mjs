// Kapsel Cookie-fri Proxy för Render.com (Zero dependencies, Node 20+)
import http from 'node:http';
import dns from 'node:dns/promises';
import net from 'node:net';

const PORT = Number(process.env.PORT) || 10000;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 4;

const ALLOWED_IMAGES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

function isBlockedIpv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return a >= 224;
}

function isBlockedIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return isBlockedIpv4(ip);
  if (v === 6) {
    const low = ip.toLowerCase();
    if (low === '::1' || low === '::') return true;
    if (low.startsWith('::ffff:')) return isBlockedIpv4(low.slice(7));
    return low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb');
  }
  return true;
}

async function assertSafeUrl(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Endast http/https stöds.');
  const h = u.hostname.toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    throw new Error('Lokala adresser är blockerade.');
  }
  if (net.isIP(h) !== 0) {
    if (isBlockedIp(h)) throw new Error('Privat IP blockerad.');
    return u.toString();
  }
  const recs = await dns.lookup(h, { all: true });
  if (!recs.length) throw new Error('Kunde inte slå upp domänen.');
  for (const r of recs) {
    if (isBlockedIp(r.address)) throw new Error('Domänen pekar mot blockerad IP.');
  }
  return u.toString();
}

async function safeFetch(rawUrl, accept) {
  let current = await assertSafeUrl(rawUrl);
  let resp = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const ac = new AbortController();
    const tm = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      resp = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: ac.signal,
        headers: {
          'User-Agent': 'KapselRenderProxy/1.0 (+CookieFree)',
          Accept: accept,
          'Accept-Language': 'sv-SE,sv;q=0.9,en;q=0.8',
        },
      });
    } finally {
      clearTimeout(tm);
    }
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) throw new Error('Omdirigering saknar mål.');
      current = await assertSafeUrl(new URL(loc, current).toString());
      continue;
    }
    break;
  }
  if (!resp || !resp.ok) throw new Error('Webbservern svarade med fel.');
  return { resp, finalUrl: current };
}

async function readLimitedBuffer(resp) {
  const reader = resp.body?.getReader();
  const chunks = [];
  let total = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_BYTES) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
  }
  return Buffer.concat(chunks);
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripTags(s) {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function unwrapLink(rawHref, baseUrl) {
  try {
    const u = new URL(rawHref, baseUrl);
    if ((u.hostname === 'duckduckgo.com' || u.hostname === 'html.duckduckgo.com') && u.pathname === '/l/') {
      const target = u.searchParams.get('uddg');
      if (target) {
        const inner = new URL(target);
        if (inner.protocol === 'http:' || inner.protocol === 'https:') return inner.toString();
      }
    }
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url || '/', 'http://localhost');

  if (reqUrl.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, service: 'kapsel-render-proxy' }));
    return;
  }

  if (reqUrl.pathname === '/api/browse') {
    const target = reqUrl.searchParams.get('url') || '';
    try {
      const t0 = Date.now();
      const { resp, finalUrl } = await safeFetch(target, 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8');
      const buf = await readLimitedBuffer(resp);
      const html = buf.toString('utf8');
      const title = stripTags(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '') || new URL(finalUrl).hostname;
      const clean = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<svg[\s\S]*?<\/svg>/gi, ' ');

      const blocks = [];
      const seen = new Set();
      const re = /<(h1|h2|h3|h4|p|blockquote|li)\b[^>]*>([\s\S]*?)<\/\1>/gi;
      let m;
      while ((m = re.exec(clean)) !== null && blocks.length < 160) {
        const tag = m[1].toLowerCase();
        const text = stripTags(m[2]);
        if (text.length < 6 || seen.has(text)) continue;
        seen.add(text);
        if (tag.startsWith('h')) blocks.push({ type: 'heading', level: Number(tag.slice(1)) || 2, text });
        else if (tag === 'blockquote') blocks.push({ type: 'quote', text });
        else if (tag === 'li') blocks.push({ type: 'list-item', text });
        else if (text.length >= 14) blocks.push({ type: 'paragraph', text });
      }

      const links = [];
      const seenLinks = new Set();
      const lre = /<a\b[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
      while ((m = lre.exec(clean)) !== null && links.length < 80) {
        const href = unwrapLink(decodeEntities(m[1]).trim(), finalUrl);
        const label = stripTags(m[2]);
        if (!href || !label || seenLinks.has(href)) continue;
        seenLinks.add(href);
        links.push({ label: label.slice(0, 120), href });
      }

      const images = [];
      const seenImgs = new Set();
      const ire = /<img\b[^>]*>/gi;
      while ((m = ire.exec(clean)) !== null && images.length < 16) {
        const srcM = m[0].match(/\bsrc=["']([^"']+)["']/i);
        if (!srcM) continue;
        const src = unwrapLink(decodeEntities(srcM[1]).trim(), finalUrl);
        if (!src || seenImgs.has(src)) continue;
        seenImgs.add(src);
        const altM = m[0].match(/\balt=["']([^"']*)["']/i);
        images.push({ src, alt: altM ? decodeEntities(altM[1]).trim() : '' });
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        requestedUrl: target,
        finalUrl,
        hostname: new URL(finalUrl).hostname,
        title,
        description: '',
        contentType: resp.headers.get('content-type') || 'text/html',
        loadTimeMs: Date.now() - t0,
        byteSize: buf.byteLength,
        blocks,
        links,
        images,
      }));
    } catch (err) {
      res.writeHead(422, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Fel vid hämtning.' }));
    }
    return;
  }

  if (reqUrl.pathname === '/api/media') {
    const target = reqUrl.searchParams.get('url') || '';
    try {
      const { resp } = await safeFetch(target, 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5');
      const ct = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!ALLOWED_IMAGES.has(ct)) throw new Error('Otillåten bildtyp');
      const buf = await readLimitedBuffer(resp);
      res.writeHead(200, {
        'Content-Type': ct,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
      });
      res.end(buf);
    } catch {
      res.writeHead(422);
      res.end();
    }
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Kapsel Render Proxy är aktiv. Klistra in denna URL i Kapsel-ChromeOS.html.');
}).listen(PORT, '0.0.0.0', () => {
  console.log('Kapsel Render Proxy lyssnar på port ' + PORT);
});
