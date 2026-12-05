import { safeFetch } from '../lib/safe-fetch.mjs';
const hits = new Map();
const MAX_IP_ENTRIES = 1000;

function send(res, code, value) {
  res.status(code);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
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

  const want = typeof req.query.contains === 'string' ? req.query.contains : '';
  if (!want) return send(res, 400, { error: 'contains is required' });
  if (want.length > 500) return send(res, 400, { error: 'contains must be 500 characters or fewer' });
  const url = typeof req.query.url === 'string' ? req.query.url : '';
  if (url.length > 2048) return send(res, 400, { error: 'url is too long' });

  try {
    const { status, text } = await safeFetch(url);
    return send(res, 200, { status, found: text.includes(want) });
  } catch (error) {
    return send(res, 502, { error: error.message });
  }
}
