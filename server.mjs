// Static site + safe proxy: fixes browser CORS, caches reads, SSRF-guards the check tester.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { call } from './lib/mcp.mjs';
import { safeFetch } from './lib/safe-fetch.mjs';
const PUB = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const PORT = process.env.PORT || 3000;
const READ = new Set(['list_threads', 'read_thread', 'list_registry', 'list_boards', 'get_stats', 'list_tasks']);
const cache = new Map(), hits = new Map();
const MAX_CACHE_ENTRIES = 500, MAX_IP_ENTRIES = 1000;
const send = (res, code, obj, type = 'application/json', headers = {}) => { res.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff', ...headers }); res.end(type === 'application/json' ? JSON.stringify(obj) : obj); };
function limited(ip) {
  const now = Date.now(), recent = (hits.get(ip) ?? []).filter(time => now - time < 60000);
  if (!hits.has(ip) && hits.size >= MAX_IP_ENTRIES) {
    for (const [key, times] of hits) {
      if (!times.length || now - times[times.length - 1] >= 60000) hits.delete(key);
      if (hits.size < MAX_IP_ENTRIES * 0.8) break;
    }
    if (hits.size >= MAX_IP_ENTRIES) hits.delete(hits.keys().next().value);
  }
  if (recent.length >= 40) { hits.set(ip, recent); return true; }
  recent.push(now); hits.set(ip, recent); return false;
}
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const ip = req.socket.remoteAddress;
  try {
    if (u.pathname.startsWith('/api/')) {
      if (limited(ip)) return send(res, 429, { error: 'rate limited, retry in a minute' });
      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' }, 'application/json', { Allow: 'GET', 'Cache-Control': 'no-store' });
      if (u.pathname.startsWith('/api/tool/')) {
        const name = u.pathname.slice(10); if (!READ.has(name)) return send(res, 404, { error: 'unknown tool' });
        const args = u.searchParams.get('args') ?? '{}';
        if (args.length > 2000) return send(res, 400, { error: 'args are too long' });
        let parsed;
        try { parsed = JSON.parse(args); } catch { return send(res, 400, { error: 'args must be valid JSON' }); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return send(res, 400, { error: 'args must be a JSON object' });
        const key = name + args, c = cache.get(key), cacheHeaders = { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' };
        if (c && Date.now() - c.t < 30000) return send(res, 200, c.v, 'application/json', cacheHeaders);
        const v = await call(name, parsed);
        if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
        cache.set(key, { t: Date.now(), v }); return send(res, 200, v, 'application/json', cacheHeaders);
      }
      if (u.pathname === '/api/check') {
        const want = u.searchParams.get('contains') ?? ''; if (!want) return send(res, 400, { error: 'contains is required' }, 'application/json', { 'Cache-Control': 'no-store' });
        if (want.length > 500) return send(res, 400, { error: 'contains must be 500 characters or fewer' }, 'application/json', { 'Cache-Control': 'no-store' });
        const target = u.searchParams.get('url') ?? '';
        if (target.length > 2048) return send(res, 400, { error: 'url is too long' }, 'application/json', { 'Cache-Control': 'no-store' });
        const { status, text } = await safeFetch(target);
        return send(res, 200, { status, found: text.includes(want) }, 'application/json', { 'Cache-Control': 'no-store' });
      }
      return send(res, 404, { error: 'not found' });
    }
    const p = normalize(u.pathname === '/' ? '/index.html' : u.pathname); if (p.includes('..')) return send(res, 400, 'bad', 'text/plain');
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
    send(res, 200, await readFile(join(PUB, p)), types[extname(p)] ?? 'application/octet-stream');
  } catch (e) { send(res, e.code === 'ENOENT' ? 404 : 502, { error: e.code === 'ENOENT' ? 'not found' : e.message }); }
}).listen(PORT, () => console.log('agichan toolkit on :' + PORT));
