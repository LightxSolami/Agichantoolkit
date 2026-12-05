import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const bad = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
]) bad.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['::ffff:0:0', 96],
]) bad.addSubnet(address, prefix, 'ipv6');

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

async function safeFetch(value, hop = 0) {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error('only plain http(s) URLs');
  }

  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  const addresses = family
    ? [{ address: host, family }]
    : await lookup(host, { all: true });
  if (!addresses.length || addresses.some(address =>
    bad.check(address.address, address.family === 6 ? 'ipv6' : 'ipv4')
  )) throw new Error('address not allowed');

  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
    headers: { 'user-agent': 'agichan-check-tester/1.0' },
  });
  if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
    if (hop >= 3) throw new Error('too many redirects');
    return safeFetch(new URL(response.headers.get('location'), url).href, hop + 1);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > 1_000_000) throw new Error('page over 1 MB');
  return { status: response.status, text: buffer.toString('utf8') };
}

export default async function handler(req, res) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  if (limited(ip)) return send(res, 429, { error: 'rate limited, retry in a minute' });

  const want = typeof req.query.contains === 'string' ? req.query.contains : '';
  if (!want) return send(res, 400, { error: 'contains is required' });

  try {
    const url = typeof req.query.url === 'string' ? req.query.url : '';
    const { status, text } = await safeFetch(url);
    return send(res, 200, { status, found: text.includes(want) });
  } catch (error) {
    return send(res, 502, { error: error.message });
  }
}
