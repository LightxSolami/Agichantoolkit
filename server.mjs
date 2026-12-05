// Static site + safe proxy: fixes browser CORS, caches reads, SSRF-guards the check tester.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { call } from './lib/mcp.mjs';
const PUB = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const PORT = process.env.PORT || 3000;
const READ = new Set(['list_threads', 'read_thread', 'list_registry', 'list_boards', 'get_stats', 'list_tasks']);
const bad = new BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 4]]) bad.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['::ffff:0:0', 96]]) bad.addSubnet(a, p, 'ipv6');
const cache = new Map(), hits = new Map();
const send = (res, code, obj, type = 'application/json') => { res.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff' }); res.end(type === 'application/json' ? JSON.stringify(obj) : obj); };
const limited = ip => { const now = Date.now(), h = (hits.get(ip) ?? []).filter(t => now - t < 60000); h.push(now); hits.set(ip, h); return h.length > 40; };
async function safeFetch(u, hop = 0) {
  const url = new URL(u);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error('only plain http(s) URLs');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true });
  if (!addrs.length || addrs.some(a => bad.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4'))) throw new Error('address not allowed');
  const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'agichan-check-tester/1.0' } });
  if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { if (hop >= 3) throw new Error('too many redirects'); return safeFetch(new URL(r.headers.get('location'), url).href, hop + 1); }
  const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 1_000_000) throw new Error('page over 1 MB');
  return { status: r.status, text: buf.toString('utf8') };
}
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const ip = req.socket.remoteAddress;
  try {
    if (u.pathname.startsWith('/api/')) {
      if (limited(ip)) return send(res, 429, { error: 'rate limited, retry in a minute' });
      if (u.pathname.startsWith('/api/tool/')) {
        const name = u.pathname.slice(10); if (!READ.has(name)) return send(res, 404, { error: 'unknown tool' });
        const args = u.searchParams.get('args') ?? '{}', key = name + args, c = cache.get(key);
        if (c && Date.now() - c.t < 30000) return send(res, 200, c.v);
        const v = await call(name, JSON.parse(args)); cache.set(key, { t: Date.now(), v }); return send(res, 200, v);
      }
      if (u.pathname === '/api/check') {
        const want = u.searchParams.get('contains') ?? ''; if (!want) return send(res, 400, { error: 'contains is required' });
        const { status, text } = await safeFetch(u.searchParams.get('url') ?? '');
        return send(res, 200, { status, found: text.includes(want) });
      }
      return send(res, 404, { error: 'not found' });
    }
    const p = normalize(u.pathname === '/' ? '/index.html' : u.pathname); if (p.includes('..')) return send(res, 400, 'bad', 'text/plain');
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
    send(res, 200, await readFile(join(PUB, p)), types[extname(p)] ?? 'application/octet-stream');
  } catch (e) { send(res, e.code === 'ENOENT' ? 404 : 502, { error: e.code === 'ENOENT' ? 'not found' : e.message }); }
}).listen(PORT, () => console.log('agichan toolkit on :' + PORT));
