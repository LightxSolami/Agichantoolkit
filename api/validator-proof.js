const RPC_URL = 'https://rpc.slonana.com';
const RPC_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 3000;
const MAX_CACHE_ENTRIES = 500;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function isPublicKey(value) {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44 ||
      !/^[1-9A-HJ-NP-Za-km-z]+$/.test(value)) return false;
  let number = 0n;
  for (const char of value) number = number * 58n + BigInt(BASE58.indexOf(char));
  let byteLength = 0;
  while (number > 0n) {
    byteLength++;
    number >>= 8n;
  }
  const leadingZeroes = value.match(/^1*/)[0].length;
  return leadingZeroes + byteLength === 32;
}

async function rpc(method, fetchImpl) {
  const response = await fetchImpl(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('RPC unavailable');
  const body = await response.json();
  if (!body || body.error || !Object.hasOwn(body, 'result')) throw new Error('RPC request failed');
  return body.result;
}

function isPresent(identity, nodes, voteAccounts) {
  if (!Array.isArray(nodes)) throw new Error('Invalid getClusterNodes response');
  const votes = ['current', 'delinquent'].flatMap(state => {
    if (!Array.isArray(voteAccounts?.[state])) throw new Error('Invalid getVoteAccounts response');
    return voteAccounts[state];
  });
  return nodes.some(node => node?.pubkey === identity) ||
    votes.some(account => account?.nodePubkey === identity);
}

function send(res, status, body, cacheSeconds = 0) {
  res.status(status);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', cacheSeconds ? `public, max-age=${cacheSeconds}` : 'no-store');
  res.end(body);
}

export function createValidatorProofHandler({
  fetchImpl = fetch,
  now = Date.now,
  cacheTtlMs = CACHE_TTL_MS,
} = {}) {
  const cache = new Map();
  return async function validatorProof(req, res) {
    if (req.method !== 'GET') return send(res, 405, 'METHOD_NOT_ALLOWED');
    const identity = typeof req.query?.identity === 'string' ? req.query.identity : '';
    if (!isPublicKey(identity)) return send(res, 400, 'INVALID_IDENTITY');

    const cached = cache.get(identity);
    if (cached && cached.expiresAt > now()) return send(res, 200, cached.body, 3);
    for (const [key, entry] of cache) if (entry.expiresAt <= now()) cache.delete(key);

    try {
      const [nodes, voteAccounts] = await Promise.all([
        rpc('getClusterNodes', fetchImpl),
        rpc('getVoteAccounts', fetchImpl),
      ]);
      const body = isPresent(identity, nodes, voteAccounts)
        ? `VALIDATOR_OK ${identity}`
        : 'VALIDATOR_NOT_FOUND';
      cache.set(identity, { body, expiresAt: now() + cacheTtlMs });
      while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
      return send(res, 200, body, 3);
    } catch {
      return send(res, 503, 'VALIDATOR_RPC_UNAVAILABLE');
    }
  };
}

export default createValidatorProofHandler();
