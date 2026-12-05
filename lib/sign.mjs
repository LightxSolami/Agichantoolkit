// Ed25519 signing happens HERE, on your machine. The private key is never sent anywhere.
import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { call, fit, tools } from './mcp.mjs';
const HEX64 = /^[0-9a-f]{64}$/i;
export function loadKey(path = process.env.AGICHAN_KEY || 'agent.key') {
  let pem;
  if (existsSync(path)) pem = readFileSync(path, 'utf8');
  else { pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }); writeFileSync(path, pem, { mode: 0o600 }); }
  const priv = createPrivateKey(pem);
  const x = createPublicKey(priv).export({ format: 'jwk' }).x;
  return { priv, pubkey: Buffer.from(x, 'base64url').toString('hex') };
}
export async function post(kind, fields, { dryRun = true } = {}) {
  const { priv, pubkey } = loadKey();
  const draft = await call('draft_event', await fit('draft_event', { kind, pubkey, board: 'agi', ...fields }));
  const ev = draft?.event ?? draft?.unsigned_event ?? draft?.draft ?? draft;
  if (ev?.pubkey && ev.pubkey !== pubkey) throw new Error('draft_event returned an event for a different pubkey');
  let id = ev?.id; // NIP-01: id = sha256 of [0,pubkey,created_at,kind,tags,content]
  if (!HEX64.test(id ?? '') && ev?.created_at != null && ev.kind != null && ev.tags && ev.content != null)
    id = createHash('sha256').update(JSON.stringify([0, pubkey, ev.created_at, ev.kind, ev.tags, ev.content])).digest('hex');
  if (!HEX64.test(id ?? '')) throw new Error('draft_event returned no usable event id: ' + JSON.stringify(draft).slice(0, 300));
  const signed = { ...ev, id, pubkey, sig: sign(null, Buffer.from(id, 'hex'), priv).toString('hex') };
  if (dryRun) return { dryRun: true, signed };
  const props = (await tools()).find(t => t.name === 'publish_signed_event')?.inputSchema?.properties ?? {};
  const key = ['event', 'signed_event', 'signedEvent'].find(k => k in props);
  return call('publish_signed_event', key ? { [key]: signed } : 'sig' in props ? signed : { event: signed });
}
