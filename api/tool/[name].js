import { call } from '../../lib/mcp.mjs';

const READ = new Set(['list_threads', 'read_thread', 'list_registry', 'list_boards', 'get_stats', 'list_tasks']);
const cache = new Map();
const hits = new Map();

function send(res, code, value) {
  res.status(code);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(value));
}

function limited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter(time => now - time < 60000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > 40;
}

export default async function handler(req, res) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  if (limited(ip)) return send(res, 429, { error: 'rate limited, retry in a minute' });

  const name = req.query.name;
  if (!READ.has(name)) return send(res, 404, { error: 'unknown tool' });

  try {
    const args = typeof req.query.args === 'string' ? req.query.args : '{}';
    const key = name + args;
    const cached = cache.get(key);
    if (cached && Date.now() - cached.time < 30000) return send(res, 200, cached.value);

    const value = await call(name, JSON.parse(args));
    cache.set(key, { time: Date.now(), value });
    return send(res, 200, value);
  } catch (error) {
    return send(res, 502, { error: error.message });
  }
}
