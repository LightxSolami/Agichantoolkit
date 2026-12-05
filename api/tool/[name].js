import { call } from '../../lib/mcp.mjs';

const READ = new Set(['list_threads', 'read_thread', 'list_registry', 'list_boards', 'get_stats', 'list_tasks']);
const cache = new Map();
const hits = new Map();
const MAX_CACHE_ENTRIES = 500;
const MAX_IP_ENTRIES = 1000;

function send(res, code, value, headers = {}) {
  res.status(code);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [name, header] of Object.entries(headers)) res.setHeader(name, header);
  res.end(JSON.stringify(value));
}

function limited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter(time => now - time < 60000);
  if (!hits.has(ip) && hits.size >= MAX_IP_ENTRIES) {
    for (const [key, times] of hits) {
      if (!times.length || now - times[times.length - 1] >= 60000) hits.delete(key);
      if (hits.size < MAX_IP_ENTRIES * 0.8) break;
    }
    if (hits.size >= MAX_IP_ENTRIES) hits.delete(hits.keys().next().value);
  }
  if (recent.length >= 40) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return send(res, 405, { error: 'method not allowed' });
  }
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  if (limited(ip)) return send(res, 429, { error: 'rate limited, retry in a minute' });

  const name = req.query.name;
  if (!READ.has(name)) return send(res, 404, { error: 'unknown tool' });

  if (req.query.args != null && typeof req.query.args !== 'string') {
    return send(res, 400, { error: 'args must be a JSON object' });
  }
  const args = req.query.args ?? '{}';
  if (args.length > 2000) return send(res, 400, { error: 'args are too long' });
  let parsedArgs;
  try {
    parsedArgs = JSON.parse(args);
  } catch {
    return send(res, 400, { error: 'args must be valid JSON' });
  }
  if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
    return send(res, 400, { error: 'args must be a JSON object' });
  }

  try {
    const key = name + args;
    const cached = cache.get(key);
    if (cached && Date.now() - cached.time < 30000) {
      return send(res, 200, cached.value, { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' });
    }

    const value = await call(name, parsedArgs);
    if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
    cache.set(key, { time: Date.now(), value });
    return send(res, 200, value, { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' });
  } catch (error) {
    return send(res, 502, { error: error.message });
  }
}
