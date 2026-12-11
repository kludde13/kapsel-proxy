// Kapsel Cookie-fri Proxy för Render.com (Zero dependencies, Node 20+)
import http from 'node:http';
import dns from 'node:dns/promises';
import net from 'node:net';
import zlib from 'node:zlib';

const PORT = Number(process.env.PORT) || 10000;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 4;
const safeDnsCache = new Map();

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});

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
  const exp = safeDnsCache.get(h);
  if (exp && exp > Date.now()) {
    return u.toString();
  }
  const recs = await dns.lookup(h, { all: true });
  if (!recs.length) throw new Error('Kunde inte slå upp domänen.');
  for (const r of recs) {
    if (isBlockedIp(r.address)) throw new Error('Domänen pekar mot blockerad IP.');
  }
  if (safeDnsCache.size > 500) safeDnsCache.clear();
  safeDnsCache.set(h, Date.now() + 60000);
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

const MAX_PROXY_BYTES = 8 * 1024 * 1024;

function resolveProxyUrl(raw, baseUrl) {
  const t = (raw || '').trim();
  if (!t || t[0] === '#' || /^(?:javascript|mailto|tel|sms|data|blob|about):/i.test(t)) return null;
  return unwrapLink(decodeEntities(t), baseUrl);
}

function rewriteCss(css, baseUrl) {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, _q, rawUrl) => {
    const abs = resolveProxyUrl(rawUrl, baseUrl);
    return abs ? 'url("' + abs + '")' : full;
  });
}

function buildShimScript(finalUrl) {
  const tp = new URL(finalUrl);
  const tPath = tp.pathname + tp.search + tp.hash;
  return '<meta name="referrer" content="no-referrer"><script data-kapsel-shim="1">(function(){' +
    'var TU=' + JSON.stringify(finalUrl) + ';' +
    'var TO=' + JSON.stringify(tp.origin) + ';' +
    'var TP=' + JSON.stringify(tPath) + ';' +
    'var PP="/api/proxy?url=";' +
    'try{if(location.pathname.indexOf("/api/proxy")===0)history.replaceState(null,"",TP||"/");}catch(e){}' +
    'function isTel(u){return /(?:generate_204|\/log_event|\/ptracking|\/api\/stats\/|doubleclick\.net|google-analytics\.com|googlesyndication\.com)/i.test(u);}' +
    'function toAbs(raw){' +
      'if(!raw||typeof raw!=="string")return null;' +
      'var s=raw.trim();if(!s||s[0]==="#"||/^(?:javascript|mailto|tel|data|blob|about):/i.test(s))return null;' +
      'if(s.indexOf(PP)===0||s.indexOf("/api/proxy?url=")>=0)return null;' +
      'try{var u=new URL(s,TU);if(u.origin===location.origin&&u.pathname.indexOf("/api/proxy")!==0)return new URL(u.pathname+u.search+u.hash,TO).toString();return(u.protocol==="http:"||u.protocol==="https:")?u.toString():null;}catch(e){return null;}' +
    '}' +
    'function wrap(r){var a=toAbs(r);return a?(PP+encodeURIComponent(a)):r;}' +
    'var of=window.fetch;if(of){window.fetch=function(inp,init){try{var ru=typeof inp==="string"?inp:(inp&&inp.url)||"";var ab=toAbs(ru);if(ab&&isTel(ab))return Promise.resolve(new Response("",{status:204}));if(typeof inp==="string")inp=wrap(inp);else if(inp&&typeof inp.url==="string"){var w=wrap(inp.url);if(w!==inp.url)inp=new Request(w,inp);}}catch(e){}return of.call(this,inp,init);};}' +
    'var oo=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){try{if(typeof u==="string")arguments[1]=wrap(u);}catch(e){}return oo.apply(this,arguments);};' +
    'document.addEventListener("click",function(ev){var a=ev.target&&ev.target.closest?ev.target.closest("a[href]"):null;if(!a)return;var h=a.getAttribute("href")||"";if(!h||h[0]==="#")return;if(h.indexOf(PP)===0){try{var ru=new URL(h,location.origin).searchParams.get("url");if(ru)parent.postMessage({type:"kapsel-navigate",url:ru},"*");}catch(e){}return;}var ab=toAbs(h);if(ab){ev.preventDefault();try{parent.postMessage({type:"kapsel-navigate",url:ab},"*");}catch(e){}location.href=PP+encodeURIComponent(ab);}},true);' +
    'document.addEventListener("submit",function(ev){var f=ev.target;if(!f||f.tagName!=="FORM")return;if((f.getAttribute("method")||"GET").toUpperCase()!=="GET")return;var ra=f.getAttribute("action")||TU;if(ra.indexOf(PP)===0){try{ra=new URL(ra,location.origin).searchParams.get("url")||TU;}catch(e){}}var aa=toAbs(ra)||TU;try{var tg=new URL(aa);new FormData(f).forEach(function(v,k){if(typeof v==="string")tg.searchParams.set(k,v);});ev.preventDefault();var nu=tg.toString();try{parent.postMessage({type:"kapsel-navigate",url:nu},"*");}catch(e){}location.href=PP+encodeURIComponent(nu);}catch(e){}},true);' +
    '})();<\/script>';
}

function rewriteHtml(html, finalUrl) {
  let out = html
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, '')
    .replace(/\s+(?:integrity|nonce)=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  out = out.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_m, attrs, css) => {
    return '<style' + attrs + '>' + rewriteCss(css, finalUrl) + '</style>';
  });

  out = out.replace(/<([a-z0-9]+)\b([^>]*)>/gi, (full, tagName, attrs) => {
    const tag = tagName.toLowerCase();
    if (!attrs || !/(?:href|src|action|poster|srcset|data-src)\s*=/i.test(attrs)) {
      return full;
    }
    const proxyDocTag = tag === 'a' || tag === 'form' || tag === 'iframe' || tag === 'area';
    let upd = attrs.replace(/\b(href|src|action|poster|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (af, attr, dq, sq) => {
      const abs = resolveProxyUrl(dq !== undefined ? dq : (sq || ''), finalUrl);
      if (!abs) return af;
      const la = attr.toLowerCase();
      if (proxyDocTag && (la === 'href' || la === 'action' || la === 'src')) {
        return attr + '="/api/proxy?url=' + encodeURIComponent(abs) + '"';
      }
      return attr + '="' + abs + '"';
    });
    upd = upd.replace(/\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (_m, dq, sq) => {
      const raw = dq !== undefined ? dq : (sq || '');
      const rewritten = raw.split(',').map((part) => {
        const tr = part.trim();
        if (!tr) return '';
        const sp = tr.search(/\s/);
        const uPart = sp === -1 ? tr : tr.slice(0, sp);
        const desc = sp === -1 ? '' : tr.slice(sp);
        const abs = resolveProxyUrl(uPart, finalUrl);
        return abs ? (abs + desc) : tr;
      }).filter(Boolean).join(', ');
      return 'srcset="' + rewritten + '"';
    });
    return '<' + tagName + upd + '>';
  });

  const shim = buildShimScript(finalUrl);
  return /<head\b[^>]*>/i.test(out) ? out.replace(/<head\b([^>]*)>/i, '<head$1>' + shim) : (shim + out);
}

async function readProxyBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) break;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function safeProxyFetch(rawUrl, method, reqBody, headers) {
  let current = await assertSafeUrl(rawUrl);
  let resp = null;
  const targetOrigin = new URL(current).origin;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const ac = new AbortController();
    const tm = setTimeout(() => ac.abort(), TIMEOUT_MS);
    const outHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: headers.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'sv-SE,sv;q=0.9,en;q=0.8',
    };
    if (method === 'POST' && headers.contentType) outHeaders['Content-Type'] = headers.contentType;
    if (headers.clientId) {
      outHeaders['Client-Id'] = headers.clientId;
      outHeaders['Origin'] = targetOrigin;
      outHeaders['Referer'] = targetOrigin + '/';
    }
    try {
      resp = await fetch(current, {
        method,
        redirect: 'manual',
        signal: ac.signal,
        headers: outHeaders,
        body: method === 'POST' && reqBody && reqBody.length > 0 ? reqBody : undefined,
      });
    } finally {
      clearTimeout(tm);
    }
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) break;
      current = await assertSafeUrl(new URL(loc, current).toString());
      continue;
    }
    break;
  }
  if (!resp) throw new Error('Inget svar från webbservern.');
  const reader = resp.body?.getReader();
  const chunks = [];
  let total = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_PROXY_BYTES) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
  }
  return { resp, finalUrl: current, buf: Buffer.concat(chunks) };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Client-Id, X-Requested-With');
  res.setHeader('Access-Control-Expose-Headers', 'X-Kapsel-Proxy, X-Kapsel-Final-Url');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url || '/', 'http://localhost');

  if (reqUrl.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, service: 'kapsel-render-proxy', version: 2, capabilities: ['browse', 'media', 'proxy'] }));
    return;
  }

  if (reqUrl.pathname === '/api/proxy') {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.writeHead(405);
      res.end('Method not allowed');
      return;
    }
    const target = reqUrl.searchParams.get('url') || '';
    try {
      const reqBody = req.method === 'POST' ? await readProxyBody(req) : undefined;
      const { resp, finalUrl, buf } = await safeProxyFetch(target, req.method, reqBody, {
        contentType: req.headers['content-type'],
        accept: req.headers['accept'],
        clientId: req.headers['client-id'],
      });
      const ct = resp.headers.get('content-type') || 'application/octet-stream';
      const lowerCt = ct.toLowerCase();
      let outBuf = buf;
      let outCt = ct;
      if (lowerCt.includes('text/html') || lowerCt.includes('application/xhtml+xml')) {
        outBuf = Buffer.from(rewriteHtml(buf.toString('utf8'), finalUrl), 'utf8');
        outCt = 'text/html; charset=utf-8';
      } else if (lowerCt.includes('text/css')) {
        outBuf = Buffer.from(rewriteCss(buf.toString('utf8'), finalUrl), 'utf8');
        outCt = 'text/css; charset=utf-8';
      }
      const resHeaders = {
        'Content-Type': outCt,
        'X-Kapsel-Proxy': '2',
        'X-Kapsel-Final-Url': finalUrl,
      };
      const ae = String(req.headers['accept-encoding'] || '');
      if (ae.includes('gzip') && outBuf.length > 2048 && (lowerCt.includes('text/') || lowerCt.includes('json') || lowerCt.includes('xml'))) {
        outBuf = zlib.gzipSync(outBuf);
        resHeaders['Content-Encoding'] = 'gzip';
        resHeaders['Vary'] = 'Accept-Encoding';
      }
      res.writeHead(resp.status, resHeaders);
      res.end(outBuf);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Kunde inte öppna sidan.';
      res.writeHead(422, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html lang="sv"><body style="font-family:sans-serif;padding:32px;background:#0f172a;color:#f8fafc"><h2>Kunde inte öppna sidan</h2><p>' + msg.replace(/</g, '&lt;') + '</p></body></html>');
    }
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
      const descMatch =
        html.match(/<meta\b[^>]*(?:name=["']description["']|property=["']og:description["'])[^>]*content=["']([^"']*)["'][^>]*>/i) ||
        html.match(/<meta\b[^>]*content=["']([^"']*)["'][^>]*(?:name=["']description["']|property=["']og:description["'])[^>]*>/i);
      const description = descMatch ? decodeEntities(descMatch[1]).trim() : '';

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
      if (blocks.length === 0 && description) {
        blocks.push({ type: 'paragraph', text: description });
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
      const ogImg =
        html.match(/<meta\b[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["'][^>]*>/i) ||
        html.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["'][^>]*>/i);
      if (ogImg) {
        const ogSrc = unwrapLink(decodeEntities(ogImg[1]).trim(), finalUrl);
        if (ogSrc) {
          seenImgs.add(ogSrc);
          images.push({ src: ogSrc, alt: title });
        }
      }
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
        description,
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
  res.end('Kapsel Render Proxy v2 är aktiv (Full webbvy + Läsläge). Klistra in denna URL i Kapsel-ChromeOS.html.');
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 30000;
server.listen(PORT, '0.0.0.0', () => {
  console.log('Kapsel Render Proxy lyssnar på port ' + PORT);
});
